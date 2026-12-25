import { z } from "zod";
import {
  ACTIVITY_TYPES,
  DISPLAY_MODES,
  EVENT_STATUSES,
  EVENT_TYPES,
  EVENT_VISIBILITIES,
  RIDER_LEVELS,
  ROUTE_DIFFICULTIES,
  TRAIL_SEASONS,
  TRAIL_SHADES,
} from "../db/types.js";
import {
  countWords,
  MEDAL_COLOR_IDS,
  MEDAL_STYLE_IDS,
  MEDAL_TEXT_MAX_CHARS,
  MEDAL_TEXT_MAX_WORDS,
} from "../lib/medal-text.js";
import { REGION_KEYS } from "../lib/regions.js";

/**
 * events.description is TEXT with no length constraint in the database, so this cap exists only
 * here. 4000 is the value this schema has always used and is kept deliberately: lowering it
 * would make every stored description longer than the new limit unsaveable the next time its
 * organizer opened Edit, which is a silent break on real rides rather than a new rule.
 *
 * MIRRORED in elnino-client/src/lib/event-limits.ts — keep the two in step.
 */
export const DESCRIPTION_MAX_CHARS = 4000;

/**
 * Trimmed BEFORE the length check, so trailing whitespace can never be what pushes a description
 * over the cap.
 *
 * Three input states, deliberately distinct — this is what lets a description be REMOVED rather
 * than only replaced:
 *
 *   omitted      leave the stored description exactly as it is
 *   null or ""   clear it
 *   a string     set it
 *
 * "" normalizes to null so a cleared description is ONE state in the database rather than two
 * that render identically. Nullable for the same reason: without it a client had no way to say
 * "remove this" — an emptied field was indistinguishable from an untouched one, and the stored
 * text came back on the next load.
 *
 * Deliberately nothing more: no character blacklist, no HTML stripping. Descriptions are stored
 * as plain text, rendered as escaped React text children, and written with parameterized SQL,
 * so punctuation, quotes, emoji, Hebrew and Arabic are all just text and must stay valid.
 */
const description = z
  .string()
  .trim()
  .max(DESCRIPTION_MAX_CHARS)
  .nullable()
  .transform((value) => (value === "" ? null : value));

/**
 * The organizer's meeting-point override — see sql/050-events-meeting-point.sql. `null` clears
 * it (fall back to the attached route's start point); an object sets it; omitted leaves the
 * stored value alone. Always both coordinates together — there is no "just one".
 */
/** Free text that may be cleared: blank or whitespace-only becomes null (= use the default). */
const blankToNull = (max: number) =>
  z
    .string()
    .max(max)
    .nullable()
    .optional()
    .transform((value) => (value == null ? value : value.trim() || null));
const organizerDisplayName = blankToNull(200);
const promoteRegistrationMessage = blankToNull(1000);
/** Completion-medal dedication (sql/061). Blank = null. At most 30 words — lib/medal-text.ts. */
const medalText = blankToNull(MEDAL_TEXT_MAX_CHARS).refine(
  (value) => value == null || countWords(value) <= MEDAL_TEXT_MAX_WORDS,
  { message: `The medal dedication can be at most ${MEDAL_TEXT_MAX_WORDS} words` },
);
/** The medal's background (sql/061): one of the known ids, or null = the original look. */
const medalColorId = z.enum(MEDAL_COLOR_IDS).nullable().optional();
const medalStyleId = z.enum(MEDAL_STYLE_IDS).nullable().optional();

const meetingInstructions = z.string().trim().max(500).nullable().optional();

// Optional AUTO START / AUTO FINISH (sql/065). Finish is a fixed time OR a length, never both.
const autoStart = z.boolean().optional();
const autoFinishAt = z.coerce.date().nullable().optional();
const autoFinishAfterMin = z.number().int().min(1).max(10080).nullable().optional();

const meetingPoint = z
  .object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
  .nullable()
  .optional();

/**
 * The invitation customization (sql/062). Only overrides — every key optional, absent = automatic —
 * and never ride facts. Unknown keys are stripped so nothing but these ever reaches the column;
 * `v` is stamped here, not trusted from the client. `null` resets to fully automatic.
 */
export const INVITATION_TEMPLATE_IDS = [
  "italian_escape",
  "golden_morning",
  "grand_invitation",
  "the_experience",
] as const;

export const invitationConfigSchema = z
  .object({
    template: z.enum(INVITATION_TEMPLATE_IDS).optional(),
    imageId: z
      .string()
      .regex(/^[a-z0-9_]{2,48}$/, "imageId must be lowercase letters, digits and underscores")
      .optional(),
    // Legacy: the title is always the ride's own name; an old value is shown as the subtitle.
    headline: z.string().trim().min(1).max(80).optional(),
    subtitle: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(280).optional(),
    textSeed: z.number().int().min(0).max(9999).optional(),
    locale: z.enum(["he", "en"]).optional(),
  })
  .transform((value) => ({ v: 1 as const, ...value }));

const invitationConfig = invitationConfigSchema.nullable().optional();

/** ISO 3166-1 alpha-2, uppercased on the way in — the same shape used everywhere else. */
const countryCode = z
  .string()
  .length(2)
  .regex(/^[A-Za-z]{2}$/, "country must be two letters")
  .transform((value) => value.toUpperCase());

/**
 * The organizer's choice of a built-in ride cover photo — see sql/051-events-ride-image.sql and
 * sql/052-ride-images-registry.sql. `null` (or omitted) means "no built-in image chosen" — the
 * client falls back to its existing cover chain (owner's avatar/cover, then a generated
 * placeholder).
 *
 * This is deliberately just a safe charset, not a `z.enum` of known keys: the registry is now a
 * table an admin can grow at runtime (ride_images, /admin2026), not a compiled list, so "is this
 * key one the server currently publishes" is an async DB check the schema layer cannot make.
 * services/event.service.ts calls isKnownRideImageKey() before this ever reaches the database —
 * exactly the same split as setPreset/setGalleryImage validating against their own registries in
 * services/user-image.service.ts rather than in a Zod enum. What IS enforced here, synchronously,
 * is that nothing resembling a path, a URL or a traversal attempt can even reach that check.
 */
const rideImageKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "not a valid ride-image key")
  .nullable()
  .optional();

export const eventCodeParamSchema = z.object({
  code: z.string().min(1).max(32),
});

export const eventIdParamSchema = z.object({
  eventId: z.string().uuid(),
});

/**
 * The codes in a /share/<codeA>-<codeB> link.
 *
 * "-" is the separator the client writes, chosen because an event code is DDMMYYYY plus
 * letters (sql/001-init.sql) and so can never contain one — the split is unambiguous. "," and
 * "+" are accepted too, because this string survives being pasted into a chat, a calendar
 * entry and a poster, and any of the three is what a person might type back by hand. Being
 * lenient here costs nothing and turns a dead link into a working one.
 *
 * Capped at MAX_LINK_GROUP_RIDES (3) so a hand-written URL with fifty codes is refused before
 * it becomes fifty database lookups. Empty segments are dropped rather than refused, so a
 * trailing separator still resolves.
 */
export const shareCodesParamSchema = z.object({
  codes: z
    .string()
    .min(1)
    .max(120)
    .transform((value) =>
      value
        .split(/[-,+]/)
        .map((code) => code.trim().toUpperCase())
        .filter((code) => code.length > 0),
    )
    .refine((codes) => codes.length >= 1 && codes.length <= 3, {
      message: "A shared link covers between 1 and 3 rides",
    })
    .refine((codes) => codes.every((code) => code.length <= 32), {
      message: "That does not look like a ride code",
    }),
});

/**
 * The rides to share alongside this one — the OTHER rides, so [] means "share this ride on its
 * own" and dissolves the group.
 *
 * Capped at 2 because the anchor ride is implicit: the service's own ceiling is 3 rides in
 * total. The service re-checks it against the set it actually assembles, since a client may
 * legitimately include the anchor's own id here.
 */
export const linkGroupBodySchema = z.object({
  eventIds: z.array(z.string().uuid()).max(2).default([]),
});

export const createEventSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(EVENT_TYPES).optional().default("RIDE"),

  // There is no draft workflow in this product: the create form is one screen of mandatory
  // fields, so an event is complete the moment it is POSTed. Defaulting to "published" is what
  // makes the ride's code resolve straight away (is_active is false for a draft), and removes
  // the create-then-PATCH-status round trip the client used to need. `draft` stays available
  // for a caller that explicitly wants to stage one, and stays in the transition graph so the
  // manual Publish step remains the escape hatch for an event that somehow lands there.
  //
  // Only these two: creating directly into `live` would skip the concurrent-live entitlement
  // check that only changeEventStatus performs.
  status: z.enum(["draft", "published"]).optional().default("published"),

  requiresBib: z.boolean().optional().default(false),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
  displayMode: z.enum(DISPLAY_MODES).optional().default("standard"),
  visibility: z.enum(EVENT_VISIBILITIES).optional().default("private"),
  description: description.optional(),
  location: z.string().max(255).optional(),
  area: z.string().max(255).optional(),
  // The ride's country (defaults to 'IL' server-side when absent) and its coarse region key
  // (src/lib/regions.ts). Both stored via updateEventCountryRegion — see sql/030-country.sql.
  country: countryCode.optional(),
  region: z.enum(REGION_KEYS).optional(),
  requiresApproval: z.boolean().optional().default(false),

  // "I'm riding too" on the create form. The organizer is on event_members as owner either
  // way; this is the separate question of whether they are also ON THE START LIST, and it
  // is the only way to put them there as themselves. Without it the client's only option
  // was the manual-add endpoint, which writes user_id NULL — an anonymous rider row that no
  // client can match against the signed-in user. Optional and defaulting to false, so an
  // organizer who is not riding, and every existing caller, are unaffected.
  joinAsRider: z.boolean().optional().default(false),

  // The create form collects these too — "riders can see the list" in particular. Left off
  // this schema they were stripped silently (zod objects drop unknown keys), so the organizer's
  // choice was lost until they happened to open Edit. Optional, not defaulted: undefined means
  // "use the column default" rather than "set it to false".
  showEventInfo: z.boolean().optional(),
  showParticipants: z.boolean().optional(),
  showRoute: z.boolean().optional(),
  showLiveLocations: z.boolean().optional(),
  showHistoryLocations: z.boolean().optional(),
  showResults: z.boolean().optional(),

  // Collected by the create form all along; the server had nowhere to put them until
  // sql/010-event-profile.sql.
  activityType: z.enum(ACTIVITY_TYPES).optional(),
  level: z.enum(RIDER_LEVELS).optional(),
  // Display name only — never an owner (events.owner_id is untouched). Blank/whitespace = null =
  // "show the creator's own name".
  organizerGroup: organizerDisplayName,

  // The organizer's elevation-gain value (metres). Imported from a GPX by the client, or typed
  // by hand — either way this is the number they chose to publish. `null` clears it (fall back
  // to the attached route's climb). Omitted = leave the stored value alone. Stored in
  // events.elevation_gain_m; see sql/021-events-elevation-gain.sql.
  elevationGainM: z.number().nonnegative().max(100000).nullable().optional(),

  meetingPoint,
  meetingInstructions,
  autoStart,
  autoFinishAt,
  autoFinishAfterMin,

  // PROMOTE (sql/053). System Admin only — the service rejects anyone else, even for `false`.
  promoteOnly: z.boolean().optional(),
  // Text shown instead of Join on a PROMOTE event (sql/055). System Admin only, like promoteOnly.
  // Blank = null = the default message.
  promoteRegistrationMessage,

  // Chat on/off for this ride (sql/056). Independent of PROMOTE. Omitted = leave alone (create:
  // enabled). The owner sets it; turning it off keeps the messages.
  chatEnabled: z.boolean().optional(),

  // Completion medal (sql/061). Off unless sent as true; the service requires a dedication then.
  medalEnabled: z.boolean().optional(),
  medalText,
  medalColorId,
  medalStyleId,

  // Organizer-set ride plan — see sql/022-event-ride-plan.sql. All three: `null` (or omitted)
  // means "not stated / leave alone", a value sets it. duration in whole minutes.
  durationMin: z.number().int().positive().max(2880).nullable().optional(),
  restStops: z.number().int().min(0).max(20).nullable().optional(),
  isAccessible: z.boolean().optional(),
  /**
   * How technical the ground is, 1-5 (sql/038). Null clears it back to "not stated"; an absent
   * key leaves the stored value alone, same as every other ride-plan field here.
   *
   * The range is the whole validation. Which disciplines OFFER a grade is a product rule the
   * client owns, and refusing one on a road ride here would also mean an organizer who flips a
   * ride's discipline back and forth loses what they set.
   */
  terrainGrade: z.number().int().min(1).max(5).nullable().optional(),

  // How hard the TRACK is, and when / how shaded — see sql/041-event-trail-metadata.sql. Collected
  // for mtb / gravel; null clears, omitted leaves the stored value alone. Orthogonal to `level`
  // and `terrainGrade`.
  routeDifficulty: z.enum(ROUTE_DIFFICULTIES).nullable().optional(),
  season: z.enum(TRAIL_SEASONS).nullable().optional(),
  shade: z.enum(TRAIL_SHADES).nullable().optional(),

  // The organizer states a support / sag vehicle follows the ride — see
  // sql/024-event-support-vehicle.sql. Omitted means "not set", which the column stores as
  // false. Never nullable: unlike duration there is no third state worth keeping.
  hasSupportVehicle: z.boolean().optional(),

  // Auto check-in at the start — see sql/040-auto-check-in.sql. Omitted leaves the column default
  // (on) on create and leaves the stored value alone on edit. Only the on/off choice is per ride:
  // the radius and time window are server config (config/auto-check-in.ts).
  autoCheckIn: z.boolean().optional(),

  // How many riders the organizer expects — see sql/028-events-expected-participants.sql. `null`
  // (or omitted) means "not stated"; a positive number sets it. NOT a capacity — the plan limit
  // is the real ceiling and is never sent to viewers.
  expectedParticipants: z.number().int().positive().max(100000).nullable().optional(),

  rideImageKey,
});

export const updateEventSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  type: z.enum(EVENT_TYPES).optional(),
  requiresBib: z.boolean().optional(),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
  displayMode: z.enum(DISPLAY_MODES).optional(),
  visibility: z.enum(EVENT_VISIBILITIES).optional(),
  description: description.optional(),
  location: z.string().max(255).optional(),
  area: z.string().max(255).optional(),
  country: countryCode.optional(),
  // null clears the region; omitted leaves it.
  region: z.enum(REGION_KEYS).nullable().optional(),
  showEventInfo: z.boolean().optional(),
  showParticipants: z.boolean().optional(),
  showRoute: z.boolean().optional(),
  showLiveLocations: z.boolean().optional(),
  showHistoryLocations: z.boolean().optional(),
  showResults: z.boolean().optional(),
  requiresApproval: z.boolean().optional(),
  activityType: z.enum(ACTIVITY_TYPES).optional(),
  level: z.enum(RIDER_LEVELS).optional(),
  // Display name only — never an owner (events.owner_id is untouched). Blank/whitespace = null =
  // "show the creator's own name".
  organizerGroup: organizerDisplayName,

  // See createEventSchema. `null` clears the organizer's value; omitted leaves it untouched.
  elevationGainM: z.number().nonnegative().max(100000).nullable().optional(),

  meetingPoint,
  meetingInstructions,
  autoStart,
  autoFinishAt,
  autoFinishAfterMin,
  // Invitation-image customization (sql/062). Update only: it is set after a ride exists.
  invitationConfig,

  // PROMOTE (sql/053). System Admin only — the service rejects anyone else, even for `false`.
  promoteOnly: z.boolean().optional(),
  // Text shown instead of Join on a PROMOTE event (sql/055). System Admin only, like promoteOnly.
  // Blank = null = the default message.
  promoteRegistrationMessage,

  // Chat on/off for this ride (sql/056). Independent of PROMOTE. Omitted = leave alone (create:
  // enabled). The owner sets it; turning it off keeps the messages.
  chatEnabled: z.boolean().optional(),

  // Completion medal (sql/061). Omitted = leave alone. Owner or ride manager, like every detail.
  medalEnabled: z.boolean().optional(),
  medalText,
  medalColorId,
  medalStyleId,

  // See createEventSchema. `null` clears the field; omitted leaves it untouched.
  durationMin: z.number().int().positive().max(2880).nullable().optional(),
  restStops: z.number().int().min(0).max(20).nullable().optional(),
  isAccessible: z.boolean().optional(),
  /**
   * How technical the ground is, 1-5 (sql/038). Null clears it back to "not stated"; an absent
   * key leaves the stored value alone, same as every other ride-plan field here.
   *
   * The range is the whole validation. Which disciplines OFFER a grade is a product rule the
   * client owns, and refusing one on a road ride here would also mean an organizer who flips a
   * ride's discipline back and forth loses what they set.
   */
  terrainGrade: z.number().int().min(1).max(5).nullable().optional(),

  // How hard the TRACK is, and when / how shaded — see sql/041-event-trail-metadata.sql. Collected
  // for mtb / gravel; null clears, omitted leaves the stored value alone. Orthogonal to `level`
  // and `terrainGrade`.
  routeDifficulty: z.enum(ROUTE_DIFFICULTIES).nullable().optional(),
  season: z.enum(TRAIL_SEASONS).nullable().optional(),
  shade: z.enum(TRAIL_SHADES).nullable().optional(),

  // See createEventSchema. Omitted leaves it untouched; false turns the badge off again.
  hasSupportVehicle: z.boolean().optional(),

  // See createEventSchema. Omitted leaves it untouched; false turns auto check-in off.
  autoCheckIn: z.boolean().optional(),

  // See createEventSchema. `null` clears it; omitted leaves it untouched.
  expectedParticipants: z.number().int().positive().max(100000).nullable().optional(),

  // See createEventSchema's rideImageKey. `null` clears the chosen image (falls back to the
  // cover chain); omitted leaves it untouched.
  rideImageKey,
});

export const changeEventStatusSchema = z.object({
  status: z.enum(EVENT_STATUSES),
});

export const pauseEventSchema = z.object({
  paused: z.boolean(),
});

/** ?riders=1,2,3 on GET /:eventId/live — invalid/non-positive ids are dropped rather than 400ing. */
export const liveQuerySchema = z.object({
  riders: z
    .string()
    .optional()
    .transform((value): number[] | null => {
      if (!value) return null;
      return value
        .split(",")
        .map((part) => Number(part))
        .filter((n) => Number.isInteger(n) && n > 0);
    }),
});

export const listEventsQuerySchema = z.object({
  filter: z
    .enum(["mine", "joined", "upcoming", "live", "past", "following"])
    .optional()
    .default("mine"),
  // Opt-in: carry each ride's 60-point route `preview` (and its track's `downloads` count). Off by
  // default because this list is unpaginated and most callers draw no maps. Lenient on purpose —
  // anything but "true"/"1" is off rather than a 400, like the other list params here.
  includePreview: z
    .string()
    .optional()
    .transform((value) => value === "true" || value === "1"),
});

/** The ride-duration filter offers ranges, not a free number — see the client's DURATION_BUCKETS
 *  and selectPublicEvents' OR-group. Whole hours, matched against events.duration_min. */
export const DURATION_BUCKET_KEYS = ["lt1", "1to2", "2to3", "3to5", "gt5"] as const;
export type DurationBucketKey = (typeof DURATION_BUCKET_KEYS)[number];

/**
 * A comma-separated list of enum values → a de-duplicated array, dropping anything not in the
 * vocabulary rather than 400ing (a stale filter chip in a saved URL must not break the list).
 * `undefined` when the param is absent or nothing valid survived, so the query treats it as
 * "no filter". A bare single value (what "Find Rides" sends) still parses to a one-element list.
 */
function csvEnum<const T extends readonly string[]>(allowed: T) {
  const set = new Set<string>(allowed);
  return z
    .string()
    .max(200)
    .optional()
    .transform((raw): T[number][] | undefined => {
      if (!raw) return undefined;
      const picked = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part): part is T[number] => set.has(part));
      return picked.length > 0 ? [...new Set(picked)] : undefined;
    });
}

/** Like csvEnum but for a free-text list (areas) — trims, drops blanks, de-dupes, caps length. */
function csvStrings(maxLen: number) {
  return z
    .string()
    .max(maxLen)
    .optional()
    .transform((raw): string[] | undefined => {
      if (!raw) return undefined;
      const picked = raw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => part.slice(0, 200));
      return picked.length > 0 ? [...new Set(picked)] : undefined;
    });
}

/**
 * The public "Find Rides" browser and the event-create "Browse tracks" picker. Every one of
 * these used to run in the client's memory over whatever the first 20 rows happened to be — so
 * a "Finished" filter could render empty while finished rides sat at row 21. Doing it here is
 * the only way the answer can be right, and the only way the "Browse tracks" picker scales past
 * a few hundred rides.
 *
 * `bucket` is the Live / Upcoming / Finished pill, expressed as the question a rider is
 * actually asking rather than as a raw status: "upcoming" spans three statuses, and "finished"
 * has to include a ride whose end time has passed but whose status nobody flipped.
 *
 * `activityType` / `level` accept a comma list for the picker's multi-select, but a single
 * value (the Find Rides pill) is just a one-element list. The distance / climb / duration
 * filters are the picker's — Find Rides never sends them.
 */
export const publicEventsQuerySchema = z.object({
  q: z.string().max(200).optional(),
  type: z.enum(EVENT_TYPES).optional(),
  bucket: z.enum(["live", "upcoming", "finished"]).optional(),
  activityType: csvEnum(ACTIVITY_TYPES),
  level: csvEnum(RIDER_LEVELS),
  /** Exact match against one or more values from GET /events/public/areas. Superseded by
   *  `region` for the picker; still accepted. */
  areas: csvStrings(400),
  /** Exact match against events.country (2-letter). */
  country: countryCode.optional(),
  /** Exact match against events.region (src/lib/regions.ts). */
  region: z.enum(REGION_KEYS).optional(),
  /** One row per distinct attached route (the origin ride) — the picker sends "1". Not
   *  z.coerce.boolean(): that maps the string "false" to true. */
  uniqueTracks: z
    .string()
    .optional()
    .transform((value) => value === "1" || value === "true"),
  /** Only tracks the caller has hearted. Same string-not-boolean handling as uniqueTracks, and
   *  the same reason. Silently ignored for a signed-out caller — see listPublicEvents. */
  favoritesOnly: z
    .string()
    .optional()
    .transform((value) => value === "1" || value === "true"),
  /** The attached route's distance, km. */
  minDistanceKm: z.coerce.number().nonnegative().max(100000).optional(),
  maxDistanceKm: z.coerce.number().nonnegative().max(100000).optional(),
  /** EFFECTIVE climb: the organizer's elevation_gain_m, else the attached route's, metres. */
  minClimbM: z.coerce.number().nonnegative().max(100000).optional(),
  maxClimbM: z.coerce.number().nonnegative().max(100000).optional(),
  durationBuckets: csvEnum(DURATION_BUCKET_KEYS),
  /** Any of the listed values (sql/041). Unknown values are dropped, like every csvEnum. */
  routeDifficulty: csvEnum(ROUTE_DIFFICULTIES),
  season: csvEnum(TRAIL_SEASONS),
  shade: csvEnum(TRAIL_SHADES),
  /** One track (routes.id) — a shared /mtb/<trackId> link opens exactly this track. */
  routeId: z.coerce.number().int().positive().optional(),
  /** Default depends on the bucket — see listPublicEvents. The distance/elevation/duration/
   *  downloads/likes orders sink a NULL metric to the bottom and tie-break on created_at
   *  DESC, id. */
  sort: z
    .enum([
      "soonest",
      "latest",
      "newest",
      "oldest",
      "distance_asc",
      "distance_desc",
      "elevation_asc",
      "elevation_desc",
      "duration_asc",
      "duration_desc",
      "downloads_asc",
      "downloads_desc",
      "likes_asc",
      "likes_desc",
      "name_asc",
      "near_me",
    ])
    .optional(),
  limit: z.coerce.number().int().positive().max(100).optional().default(20),
  offset: z.coerce.number().int().nonnegative().optional().default(0),
  // "Near me" — the caller's own device position, sent only when they tap the toggle (never on
  // page load). radiusKm without both lat/lon is ignored server-side rather than excluding
  // every row — see selectPublicEvents.
  nearLat: z.coerce.number().min(-90).max(90).optional(),
  nearLon: z.coerce.number().min(-180).max(180).optional(),
  nearRadiusKm: z.coerce.number().positive().max(500).optional(),
});

export const joinEventSchema = z.object({
  eventCode: z.string().min(1).max(32),
  bib: z.string().min(1).max(16).optional(),
});

export const locationPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().nonnegative().optional(),
  recordedAt: z.coerce.date(),
  emergency: z.boolean().optional().default(false),
});

export const locationBatchSchema = z.object({
  participantId: z.number().int().positive(),
  points: z.array(locationPointSchema).min(1).max(200),
});
