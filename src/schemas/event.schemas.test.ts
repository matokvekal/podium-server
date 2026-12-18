// The description cap is the one event field whose limit the client also carries a copy of
// (elnino-client/src/lib/event-limits.ts), so the boundary is pinned here rather than left to
// agreement by inspection: at the cap, one over, and on BOTH schemas — an edit that the create
// form would refuse must not slip through PATCH.
//
// The rest is about what must NOT be rejected. Descriptions are stored as plain text, rendered
// as escaped React text children and written with parameterized SQL, so the safety of the field
// comes from length and type validation, not from filtering characters. Hebrew, Arabic, emoji,
// quotes and angle brackets are ordinary content for a ride plan, and a test that lets someone
// "harden" this into a blacklist later is the point of the last few cases.

import { describe, expect, it } from "vitest";
import { createEventSchema, DESCRIPTION_MAX_CHARS, updateEventSchema } from "./event.schemas.js";

const base = { name: "Saturday ride" };

describe("description length", () => {
  it("accepts a description of exactly the maximum length", () => {
    const result = createEventSchema.safeParse({
      ...base,
      description: "x".repeat(DESCRIPTION_MAX_CHARS),
    });

    expect(result.success).toBe(true);
    expect(result.data?.description).toHaveLength(DESCRIPTION_MAX_CHARS);
  });

  it("rejects one character over the maximum", () => {
    const result = createEventSchema.safeParse({
      ...base,
      description: "x".repeat(DESCRIPTION_MAX_CHARS + 1),
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(["description"]);
  });

  it("rejects an over-long description on update too, not just on create", () => {
    const result = updateEventSchema.safeParse({
      description: "x".repeat(DESCRIPTION_MAX_CHARS + 1),
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(["description"]);
  });

  it("counts characters, not bytes — a Hebrew description gets the full allowance", () => {
    const result = createEventSchema.safeParse({
      ...base,
      description: "א".repeat(DESCRIPTION_MAX_CHARS),
    });

    expect(result.success).toBe(true);
  });
});

describe("description whitespace", () => {
  it("trims before measuring, so trailing spaces cannot push a valid description over", () => {
    const result = createEventSchema.safeParse({
      ...base,
      description: `${"x".repeat(DESCRIPTION_MAX_CHARS)}     `,
    });

    expect(result.success).toBe(true);
    expect(result.data?.description).toHaveLength(DESCRIPTION_MAX_CHARS);
  });

  it("keeps the organizer's own line breaks — they are the structure of a ride plan", () => {
    const plan = "06:00 meet at the square\n06:30 roll out\n\nCoffee stop at 40km";
    const result = createEventSchema.safeParse({ ...base, description: `  ${plan}  ` });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBe(plan);
  });

  it("collapses a whitespace-only description to null — one stored state for 'no description'", () => {
    const result = createEventSchema.safeParse({ ...base, description: "        " });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBeNull();
  });
});

describe("description content", () => {
  it("stays optional — creating a ride without one is normal", () => {
    const result = createEventSchema.safeParse(base);

    expect(result.success).toBe(true);
    expect(result.data?.description).toBeUndefined();
  });

  it("still accepts an empty string, and stores it as no description", () => {
    const result = createEventSchema.safeParse({ ...base, description: "" });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBeNull();
  });

  it("accepts Hebrew, Arabic, emoji, quotes, apostrophes and parentheses", () => {
    const real = 'יציאה 06:00 מ"הפארק" (50 ק"מ) 🚴 — نبدأ الساعة 6 — don\'t be late!';
    const result = createEventSchema.safeParse({ ...base, description: real });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBe(real);
  });

  it("passes HTML-looking text through verbatim rather than stripping or refusing it", () => {
    // Angle brackets are not a threat to a field that is never interpreted as markup, and a rider
    // writing "<3" or "pace < 30kph" must not be told their description is invalid.
    const markupish = "<script>alert('x')</script> pace < 30kph & climbing > 1000m";
    const result = createEventSchema.safeParse({ ...base, description: markupish });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBe(markupish);
  });

  it("rejects a non-string description rather than coercing it", () => {
    expect(createEventSchema.safeParse({ ...base, description: 42 }).success).toBe(false);
    expect(createEventSchema.safeParse({ ...base, description: true }).success).toBe(false);
    expect(createEventSchema.safeParse({ ...base, description: { text: "hi" } }).success).toBe(
      false,
    );
  });
});

// The three states a PATCH body can express. This is the distinction that makes a description
// removable: before it existed, "" and null were both rejected or ignored, an emptied field was
// indistinguishable from an untouched one, and the old text came back on the next load.
describe("clearing a description", () => {
  it("accepts an explicit null as 'remove this description'", () => {
    const result = updateEventSchema.safeParse({ description: null });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBeNull();
  });

  it("treats an emptied textarea the same as an explicit null", () => {
    const result = updateEventSchema.safeParse({ description: "   " });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBeNull();
  });

  it("leaves description undefined when the key is absent, so the stored text is kept", () => {
    const result = updateEventSchema.safeParse({ name: "New name" });

    expect(result.success).toBe(true);
    // undefined, NOT null — updateEvent's CASE reads exactly this difference to decide between
    // "leave it alone" and "clear it".
    expect(result.data?.description).toBeUndefined();
    expect("description" in (result.data ?? {})).toBe(false);
  });

  it("keeps a real description a real description", () => {
    const result = updateEventSchema.safeParse({ description: "  06:00 from the square  " });

    expect(result.success).toBe(true);
    expect(result.data?.description).toBe("06:00 from the square");
  });
});

// meetingPoint: same three-state shape as description (set / clear / leave alone), plus range
// validation on the pair — see sql/050-events-meeting-point.sql.
describe("meetingPoint", () => {
  it("accepts a valid coordinate pair on create", () => {
    const result = createEventSchema.safeParse({
      ...base,
      meetingPoint: { lat: 32.05, lon: 34.78 },
    });

    expect(result.success).toBe(true);
    expect(result.data?.meetingPoint).toEqual({ lat: 32.05, lon: 34.78 });
  });

  it("accepts an explicit null as 'clear the override' on update", () => {
    const result = updateEventSchema.safeParse({ meetingPoint: null });

    expect(result.success).toBe(true);
    expect(result.data?.meetingPoint).toBeNull();
  });

  it("leaves meetingPoint undefined when the key is absent, so the stored override is kept", () => {
    const result = updateEventSchema.safeParse({ name: "New name" });

    expect(result.success).toBe(true);
    expect(result.data?.meetingPoint).toBeUndefined();
    expect("meetingPoint" in (result.data ?? {})).toBe(false);
  });

  it("rejects latitude/longitude out of range", () => {
    expect(
      updateEventSchema.safeParse({ meetingPoint: { lat: 91, lon: 0 } }).success,
    ).toBe(false);
    expect(
      updateEventSchema.safeParse({ meetingPoint: { lat: 0, lon: 181 } }).success,
    ).toBe(false);
  });

  it("rejects a half-set pair — lat without lon or vice versa", () => {
    expect(
      updateEventSchema.safeParse({ meetingPoint: { lat: 32 } }).success,
    ).toBe(false);
    expect(
      updateEventSchema.safeParse({ meetingPoint: { lon: 34 } }).success,
    ).toBe(false);
  });
});

// invitationConfig (sql/062): overrides only; null resets; unknown keys never reach the column.
describe("invitationConfig", () => {
  it("accepts a partial override and stamps the shape version", () => {
    const r = updateEventSchema.safeParse({ invitationConfig: { template: "golden_morning", textSeed: 3 } });
    expect(r.success).toBe(true);
    expect(r.data?.invitationConfig).toEqual({ v: 1, template: "golden_morning", textSeed: 3 });
  });

  it("null resets to automatic and an absent key leaves the stored value alone", () => {
    expect(updateEventSchema.safeParse({ invitationConfig: null }).data?.invitationConfig).toBeNull();
    const absent = updateEventSchema.safeParse({ name: "x" });
    expect("invitationConfig" in (absent.data ?? {})).toBe(false);
  });

  it("strips unknown keys, including a client-supplied version or ride facts", () => {
    const r = updateEventSchema.safeParse({
      invitationConfig: { v: 99, distanceKm: 120, headline: "  Golden hour  " },
    });
    expect(r.data?.invitationConfig).toEqual({ v: 1, headline: "Golden hour" });
  });

  it("rejects an unknown template, a bad image id and over-long text", () => {
    for (const bad of [
      { template: "neon" },
      { imageId: "../etc/passwd" },
      { headline: "x".repeat(81) },
      { description: "x".repeat(281) },
      { textSeed: -1 },
      { locale: "fr" },
    ]) {
      expect(updateEventSchema.safeParse({ invitationConfig: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
