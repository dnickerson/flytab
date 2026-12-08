package app.flywhere.flytab.engineml;

import java.util.Collection;

/**
 * Anomaly score with some features left out (2026-12-08).
 *
 * The model's score is the mean squared reconstruction error over all features,
 * which equals the mean of the per-feature errors. A feature the pilot has marked
 * as a known-bad sensor (e.g. Oil Pressure reading high from a suspected sender)
 * is left out: the score becomes the mean of the remaining features' errors, so
 * it stays on the scale the trained thresholds were calibrated for.
 */
final class MlScore {
    private MlScore() {}

    /** true at each index of featureCols whose name is in names; unknown names are ignored. */
    static boolean[] excludedMask(String[] featureCols, Collection<String> names) {
        if (featureCols == null) return new boolean[0];
        boolean[] mask = new boolean[featureCols.length];
        if (names == null) return mask;
        for (int i = 0; i < featureCols.length; i++) {
            mask[i] = featureCols[i] != null && names.contains(featureCols[i]);
        }
        return mask;
    }

    /** Mean of featureErrors over the indices not excluded; all of them if every one is excluded. */
    static float score(float[] featureErrors, boolean[] excluded) {
        float sum = 0f;
        int n = 0;
        for (int i = 0; i < featureErrors.length; i++) {
            if (excluded != null && i < excluded.length && excluded[i]) continue;
            sum += featureErrors[i];
            n++;
        }
        if (n == 0) {
            for (float e : featureErrors) sum += e;
            n = featureErrors.length;
        }
        return n == 0 ? 0f : sum / n;
    }
}
