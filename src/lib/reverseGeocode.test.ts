import { describe, expect, it } from "vitest";
import { mapUrl, placeName, reverseGeocode } from "./reverseGeocode.js";

describe("placeName", () => {
  it("joins the spot and its town, without repeating one", () => {
    expect(placeName({ name: "Ben Shemen Forest", address: { town: "Modiin" } })).toBe(
      "Ben Shemen Forest, Modiin",
    );
    expect(placeName({ name: "Modiin", address: { city: "Modiin" } })).toBe("Modiin");
    expect(placeName({ address: { road: "Route 443", village: "Shilat" } })).toBe(
      "Route 443, Shilat",
    );
  });
  it("suggests nothing when there is nothing to name", () => {
    expect(placeName({})).toBeNull();
  });
});

describe("reverseGeocode", () => {
  it("never leaves the machine under test", async () => {
    expect(await reverseGeocode(31.9, 35)).toBeNull();
  });
  it("builds a map link for the exact point", () => {
    expect(mapUrl(31.9, 35)).toContain("mlat=31.90000&mlon=35.00000");
  });
});
