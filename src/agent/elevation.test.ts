import { describe, expect, it } from "vitest";
import { elevationGainFromSeries } from "./elevation.js";

// Same behaviour as elnino-client/src/lib/elevation.ts.
describe("elevationGainFromSeries", () => {
  it("ignores GPS jitter below the 5 m threshold", () => {
    expect(elevationGainFromSeries([100, 102, 99, 103, 100, 102])).toBe(0);
  });
  it("counts every real climb, not max minus min", () => {
    expect(elevationGainFromSeries([100, 150, 100, 150])).toBe(100);
  });
  it("counts a slow climb made of small steps", () => {
    expect(elevationGainFromSeries([100, 102, 104, 106, 108, 110])).toBe(6);
  });
  it("is null, not 0, without elevation data", () => {
    expect(elevationGainFromSeries([null, null, 12])).toBeNull();
  });
});
