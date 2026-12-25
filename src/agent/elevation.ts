// Total climb, in metres — the SAME algorithm the web client uses for an uploaded GPX.
// MIRRORS elnino-client/src/lib/elevation.ts; keep the two in step.
//
// lib/geo.ts's sumClimbMeters sums every positive step, so GPS jitter inflates it. This one only
// counts a climb once it clears NOISE_THRESHOLD_M above the last low point.

const NOISE_THRESHOLD_M = 5;

export function elevationGainFromSeries(
  values: readonly (number | null | undefined)[],
): number | null {
  const series = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (series.length < 2) return null;

  let gain = 0;
  let anchor = series[0];
  for (let i = 1; i < series.length; i++) {
    const delta = series[i] - anchor;
    if (delta >= NOISE_THRESHOLD_M) {
      gain += delta;
      anchor = series[i];
    } else if (delta < 0) {
      anchor = series[i];
    }
  }
  return Math.round(gain);
}
