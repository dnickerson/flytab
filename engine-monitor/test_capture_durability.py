"""
Capture files must survive a power cut (2026-11-30: the Pi rebooted during the
engine crank and lost the pre-reboot capture's tail, the previous boot's
flight_active.csv, and could overwrite an earlier orphan of the same name).
Also: /download/ must only serve files directly inside DATA_DIR.

Stdlib unittest only. From the repo root:
    python3 -m unittest discover -s engine-monitor -p "test_*.py"
"""
import http.client
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engine_monitor as em

# Same real D-180 EMS line as test_status_contract.py.
REAL_EMS_LINE = ('2003554609651050660521400071010200357119120CRB00071TRE-0021'
                 'GPT-0046-1121008099610001009058000742682582692653209991103EA')


class _FixedNow(datetime):
    """The Pi has no RTC: every boot starts at the same clock time."""
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 2, 23, 18, 49, 25)


class _TempDataDir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.data = os.path.join(self.tmp, 'data')
        os.mkdir(self.data)
        patcher = mock.patch.dict(em.CONFIG, {'DATA_DIR': self.data, 'PLAYBACK_MODE': False})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.tmp)
        self.addCleanup(self._reset_state)

    def _reset_state(self):
        em.state.stop_event.set()
        if em.state.capture_thread:
            em.state.capture_thread.join(timeout=5)
        em.state.capturing = False
        em.state.capture_thread = None
        em.state.stop_event.clear()

    def _write(self, name, text):
        with open(os.path.join(self.data, name), 'w') as f:
            f.write(text)

    def _read(self, name):
        with open(os.path.join(self.data, name)) as f:
            return f.read()

    def _start_without_serial(self):
        # The capture thread itself needs a serial port; these tests are about
        # what start_capture() does with the files left by the previous boot.
        with mock.patch.object(em, 'capture_thread_func', lambda: None):
            em.start_capture()
        em.state.capture_thread.join(timeout=5)


class PreviousBootFilesTests(_TempDataDir):
    def test_previous_flight_csv_is_kept_not_truncated(self):
        old = em.CSV_HEADER + '\n8:15:36 PM,11.1,70\n8:15:37 PM,11.0,70\n'
        self._write('flight_active.csv', old)
        with mock.patch.object(em, 'datetime', _FixedNow):
            self._start_without_serial()
        self.assertEqual(self._read('flight_orphan_20260223_184925.csv'), old)

    def test_orphans_with_the_same_clock_time_do_not_overwrite(self):
        self._write('capture_orphan_20260223_184925.txt', 'boot 1 stream\n')
        self._write('flight_orphan_20260223_184925.csv', em.CSV_HEADER + '\nboot 1 row\n')
        self._write('capture_active.txt', 'boot 2 stream\n')
        self._write('flight_active.csv', em.CSV_HEADER + '\nboot 2 row\n')
        with mock.patch.object(em, 'datetime', _FixedNow):
            self._start_without_serial()
        self.assertEqual(self._read('capture_orphan_20260223_184925.txt'), 'boot 1 stream\n')
        self.assertEqual(self._read('capture_orphan_20260223_184925_1.txt'), 'boot 2 stream\n')
        self.assertEqual(self._read('flight_orphan_20260223_184925.csv'), em.CSV_HEADER + '\nboot 1 row\n')
        self.assertEqual(self._read('flight_orphan_20260223_184925_1.csv'), em.CSV_HEADER + '\nboot 2 row\n')

    def test_header_only_csv_is_not_kept(self):
        self._write('flight_active.csv', em.CSV_HEADER + '\n')
        with mock.patch.object(em, 'datetime', _FixedNow):
            self._start_without_serial()
        self.assertEqual([n for n in os.listdir(self.data) if n.startswith('flight_')], [])


class _FakeSerial:
    """Stands in for pyserial: one EMS line every 0.1 s, like the D-180's ~6 Hz feed."""
    def __init__(self, *args, **kwargs):
        self._next = time.monotonic()

    @property
    def in_waiting(self):
        return 0

    def read(self, n):
        delay = self._next - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        self._next = time.monotonic() + 0.1
        return (REAL_EMS_LINE + '\r\n').encode()

    def close(self):
        pass


class PeriodicFsyncTests(_TempDataDir):
    def test_both_capture_files_are_fsynced_about_once_a_second(self):
        port = os.path.join(self.tmp, 'ttyUSB0')
        open(port, 'w').close()
        synced = []
        real_fsync = os.fsync

        def record(fd):
            synced.append(os.path.basename(os.readlink(f'/proc/self/fd/{fd}')))
            real_fsync(fd)

        with mock.patch.dict(em.CONFIG, {'SERIAL_PORT': port}), \
                mock.patch('serial.Serial', _FakeSerial), \
                mock.patch.object(em.os, 'fsync', record):
            em.state.stop_event.clear()
            t = threading.Thread(target=em.capture_thread_func, daemon=True)
            t.start()
            time.sleep(2.6)
            during = list(synced)
            em.state.stop_event.set()
            t.join(timeout=5)

        # 2.6 s of capture at ~1 s per sync: 2 or 3 syncs of each file while it runs.
        self.assertIn(during.count('capture_active.txt'), (2, 3), during)
        self.assertIn(during.count('flight_active.csv'), (2, 3), during)


class DownloadPathTests(_TempDataDir):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), em.RequestHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def _get(self, path):
        # http.client sends the path verbatim (no '..' normalisation).
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_address[1], timeout=5)
        try:
            conn.request('GET', path)
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    def test_flight_file_in_data_dir_is_served(self):
        self._write('flight_2026-11-30_15-49-19.csv', 'a,b\n1,2\n')
        self.assertEqual(self._get('/download/flight_2026-11-30_15-49-19.csv'), (200, b'a,b\n1,2\n'))

    def test_dot_dot_through_a_flight_directory_cannot_leave_data_dir(self):
        os.mkdir(os.path.join(self.data, 'flight_x'))
        with open(os.path.join(self.tmp, 'secret.txt'), 'w') as f:
            f.write('outside DATA_DIR')
        status, body = self._get('/download/flight_x/../../secret.txt')
        self.assertEqual(status, 404)
        self.assertNotIn(b'outside DATA_DIR', body)

    def test_a_directory_is_not_served(self):
        os.mkdir(os.path.join(self.data, 'flight_x'))
        status, _ = self._get('/download/flight_x')
        self.assertEqual(status, 404)

    def test_other_prefixes_are_refused(self):
        self._write('engine_monitor.log', 'log')
        status, _ = self._get('/download/engine_monitor.log')
        self.assertEqual(status, 404)


if __name__ == '__main__':
    unittest.main()
