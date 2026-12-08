package app.flywhere.flytab.engineml;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;

import java.util.Arrays;
import java.util.Collections;

import org.junit.Test;

/** Score = mean of the per-feature errors that are not excluded (2026-12-08). */
public class MlScoreTest {
    private static final String[] COLS = { "RPM", "EGT 1", "EGT 2", "EGT 3", "EGT 4",
            "CHT 1", "CHT 2", "CHT 3", "CHT 4", "Oil Temp", "Oil Pressure", "Fuel Flow" };
    private static final float EPS = 1e-6f;

    // 12-07 cruise means (engine_analysis feat_err.py): sum = 0.9827
    private static final float[] ERR = { 0.0105f, 0.0193f, 0.0201f, 0.0294f, 0.0276f,
            0.0222f, 0.1971f, 0.0285f, 0.1168f, 0.0645f, 0.3885f, 0.0582f };

    @Test
    public void nothingExcludedIsThePlainMean() {
        boolean[] none = MlScore.excludedMask(COLS, Collections.emptyList());
        assertEquals(0.9827f / 12f, MlScore.score(ERR, none), EPS);
    }

    @Test
    public void oilPressureExcludedIsTheMeanOfTheOtherEleven() {
        boolean[] m = MlScore.excludedMask(COLS, Collections.singletonList("Oil Pressure"));
        // 0.9827 - 0.3885 = 0.5942 over 11
        assertEquals(0.5942f / 11f, MlScore.score(ERR, m), EPS);
    }

    @Test
    public void maskMarksOnlyTheNamedFeature() {
        boolean[] m = MlScore.excludedMask(COLS, Arrays.asList("Oil Pressure"));
        boolean[] want = new boolean[12];
        want[10] = true;
        assertArrayEquals(want, m);
    }

    @Test
    public void unknownNamesAreIgnored() {
        boolean[] m = MlScore.excludedMask(COLS, Arrays.asList("Oil Press", "", null));
        assertArrayEquals(new boolean[12], m);
    }

    @Test
    public void everythingExcludedFallsBackToAllFeatures() {
        boolean[] all = new boolean[12];
        Arrays.fill(all, true);
        assertEquals(0.9827f / 12f, MlScore.score(ERR, all), EPS);
    }

    @Test
    public void noFeatureColumnsGivesAnEmptyMaskAndThePlainMean() {
        boolean[] m = MlScore.excludedMask(null, Collections.singletonList("Oil Pressure"));
        assertEquals(0, m.length);
        assertEquals(0.9827f / 12f, MlScore.score(ERR, m), EPS);
    }
}
