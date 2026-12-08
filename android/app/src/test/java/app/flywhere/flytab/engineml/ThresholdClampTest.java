package app.flywhere.flytab.engineml;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** The adapted threshold may loosen up to 1.5x trained but never drop below trained (2026-12-08). */
public class ThresholdClampTest {
    private static final float EPS = 1e-6f;

    @Test
    public void tighterThanTrainedIsRaisedToTrained() {
        // 12-08 tablet state: cruise adapted 0.0471 vs trained 0.0745
        assertEquals(0.0745f, ThresholdAdapter.clampAdapted(0.0471f, 0.0745f), EPS);
    }

    @Test
    public void withinRangeIsKept() {
        assertEquals(0.10f, ThresholdAdapter.clampAdapted(0.10f, 0.0745f), EPS);
    }

    @Test
    public void looserThanCapIsCappedAtOneAndAHalf() {
        // 12-08 tablet state: runup adapted 0.2115 = cap for trained 0.1410
        assertEquals(0.1410f * 1.5f, ThresholdAdapter.clampAdapted(0.30f, 0.1410f), EPS);
    }

    @Test
    public void exactlyTrainedIsKept() {
        assertEquals(0.0810f, ThresholdAdapter.clampAdapted(0.0810f, 0.0810f), EPS);
    }
}
