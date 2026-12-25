// SQL for events, event_participants and location_points. No SQL lives anywhere else in
// this module.
//
// ⚠ event_participants.id is `participantId` in the frozen Android contract, and the
// location_points column names match that app's JSON. Neither may be renamed.

import { execute, query, queryOne, withTransaction } from "../db/pool.js";
import type {
  ActivityType,
  DisplayMode,
  Event,
  EventParticipant,
  EventStatus,
  EventType,
  EventVisibility,
  ParticipantLastLocation,
  RegistrationStatus,
  RiderLevel,
  RouteDifficulty,
  TrailSeason,
  TrailShade,
} from "../db/types.js";
import { ApiError } from "../lib/api-error.js";
import { logger } from "../lib/logger.js";
import { isMissingThumbColumn, previewFromStored, type RoutePreview } from "../lib/route-thumb.js";
import {
  buildTrackSearch,
  FUZZY_MIN_CHARS,
  MAX_ROUTE_BOOSTS,
  type TrackSearch,
  WORD_START,
} from "../lib/track-search.js";
import { resolveImageUrl } from "../lib/user-images.js";

interface EventRow {
  id: string;
  code: string;
  name: string;
  type: EventType;
  requires_bib: boolean;
  starts_at: Date | null;
  ends_at: Date | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  owner_id: number | null;
  display_mode: DisplayMode;
  status: EventStatus;
  visibility: EventVisibility;
  description: string | null;
  location: string | null;
  area: string | null;
  country: string | null;
  region: string | null;
  finished_at: Date | null;
  /** sql/048 — absent (undefined) on a database without it. */
  started_at?: Date | null;
  activity_type: ActivityType | null;
  level: RiderLevel | null;
  organizer_group: string | null;
  team_id: number | null;
  requires_approval: boolean;
  is_paused: boolean;
  elevation_gain_m: number | null;
  /** sql/050 — absent (undefined) on a database without it. */
  meeting_instructions?: string | null;
  auto_start?: boolean | null;
  auto_finish_at?: Date | null;
  auto_finish_after_min?: number | null;
  auto_started_at?: Date | null;
  auto_finished_at?: Date | null;
  meeting_lat?: number | null;
  meeting_lon?: number | null;
  /** sql/062 — absent (undefined) on a database without it. */
  invitation_config?: Record<string, unknown> | null;
  /** sql/053 — absent (undefined) on a database without it. */
  promote_only?: boolean;
  /** sql/055 — absent (undefined) on a database without it. */
  promote_registration_message?: string | null;
  /** sql/056 — absent (undefined) on a database without it, which reads as enabled. */
  chat_enabled?: boolean;
  /** sql/061 — absent (undefined) on a database without it, which reads as no medal. */
  medal_enabled?: boolean;
  medal_text?: string | null;
  medal_color_id?: string | null;
  medal_style_id?: string | null;
  duration_min: number | null;
  rest_stops: number | null;
  is_accessible: boolean;
  terrain_grade?: number | null;
  route_difficulty?: Event["routeDifficulty"];
  season?: Event["season"];
  shade?: Event["shade"];
  has_support_vehicle: boolean;
  auto_check_in?: boolean;
  expected_participants: number | null;
  /** sql/060 — absent (undefined) on a database without it. */
  max_participants?: number | null;
  copied_from_event_id: string | null;
  copied_from_route_id: number | null;
  link_group_id?: string | null;
  /** sql/051 — absent (undefined) on a database without it. */
  ride_image_key?: string | null;
  show_event_info: boolean;
  show_participants: boolean;
  show_route: boolean;
  show_live_locations: boolean;
  show_history_locations: boolean;
  show_results: boolean;
}

interface EventParticipantRow {
  id: number;
  event_id: string;
  user_id: number | null;
  bib: string | null;
  joined_at: Date;
  left_at: Date | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  category: string | null;
  team: string | null;
  country_code: string | null;
  group_id: number | null;
  registration_status: EventParticipant["registrationStatus"];
  attendance_status: EventParticipant["attendanceStatus"];
  // Absent on a database without sql/040 — mapParticipant reads that as null.
  attendance_source?: EventParticipant["attendanceSource"];
  result_status: EventParticipant["resultStatus"];
  finished_at: Date | null;
  finish_position: number | null;

  // Only present on the queries that join `users` — see PARTICIPANT_DISPLAY_COLUMNS. A plain
  // `SELECT *` leaves both undefined, which mapParticipant treats as "nothing to fall back to".
  display_name?: string | null;
  avatar_url?: string | null;
  avatar_type?: string | null;
  avatar_value?: string | null;
}

/**
 * A participant who joined through the app has no `event_participants.name` — that column is
 * only filled in by the organizer's manual-add path. sql/003-participants.sql states the rule:
 * the row's own name when set, otherwise the linked user's. Resolved here at read time rather
 * than copied at join time, so a rider who later corrects their profile is corrected in every
 * event they have ever ridden.
 *
 * Any query selecting participants for display must join `users AS u` and include this.
 */
export const PARTICIPANT_DISPLAY_COLUMNS = `
  COALESCE(
    ep.name,
    NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
    u.nickname
  ) AS display_name,
  u.avatar_url,
  -- The rider's own chosen avatar, resolved into avatarUrl by mapParticipant so every start
  -- list, LIVE payload and result row shows the same picture as their profile does.
  u.avatar_type,
  u.avatar_value`;

function mapEvent(row: EventRow): Event {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    requiresBib: row.requires_bib,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerId: row.owner_id,
    displayMode: row.display_mode,
    status: row.status,
    visibility: row.visibility,
    description: row.description,
    location: row.location,
    area: row.area,
    // undefined on a database without sql/030 — reads as null. country then falls back to the
    // client's default and region shows as "unspecified".
    country: row.country ?? null,
    region: row.region ?? null,
    finishedAt: row.finished_at,
    startedAt: row.started_at ?? null,
    activityType: row.activity_type,
    level: row.level,
    organizerGroup: row.organizer_group,
    teamId: row.team_id,
    requiresApproval: row.requires_approval,
    isPaused: row.is_paused,
    // undefined on a database that has not had sql/021 applied yet — treated as "not set".
    elevationGainM: row.elevation_gain_m ?? null,
    // undefined on a database without sql/050 — reads as null, i.e. "no meeting-point override,
    // use the route's start point", which is exactly today's behaviour on such a database.
    meetingInstructions: row.meeting_instructions ?? null,
    autoStart: row.auto_start ?? false,
    autoFinishAt: row.auto_finish_at ?? null,
    autoFinishAfterMin: row.auto_finish_after_min ?? null,
    autoStartedAt: row.auto_started_at ?? null,
    autoFinishedAt: row.auto_finished_at ?? null,
    meetingLat: row.meeting_lat ?? null,
    meetingLon: row.meeting_lon ?? null,
    invitationConfig: row.invitation_config ?? null,
    promoteOnly: row.promote_only ?? false,
    promoteRegistrationMessage: row.promote_registration_message ?? null,
    chatEnabled: row.chat_enabled ?? true,
    // undefined on a database without sql/061 — reads as "no medal", what every ride was before.
    medalEnabled: row.medal_enabled ?? false,
    medalText: row.medal_text ?? null,
    medalColorId: row.medal_color_id ?? null,
    medalStyleId: row.medal_style_id ?? null,
    // undefined on a database without sql/022 — duration/stops read as "not stated", the
    // accessibility marker as false (the safe default the column also backfills to).
    durationMin: row.duration_min ?? null,
    restStops: row.rest_stops ?? null,
    isAccessible: row.is_accessible ?? false,
    // undefined on a database without sql/038 — reads as null, i.e. "the organizer has not
    // stated how technical the ground is", which is what every ride is until they choose.
    terrainGrade: row.terrain_grade ?? null,
    // undefined on a database without sql/041 — all three read as null, "not stated".
    routeDifficulty: row.route_difficulty ?? null,
    season: row.season ?? null,
    shade: row.shade ?? null,
    // undefined on a database without sql/024 — reads as false, i.e. "no support vehicle
    // stated", which is the same thing the column itself backfills every existing ride to.
    hasSupportVehicle: row.has_support_vehicle ?? false,
    // undefined on a database without sql/040 — reads as false: auto check-in is OFF there, since
    // the column that says which rides opted in (and defaults to on) does not exist yet.
    autoCheckIn: row.auto_check_in ?? false,
    // undefined on a database without sql/028 — reads as null, i.e. "the organizer stated no
    // expected number", exactly what a blank field means.
    expectedParticipants: row.expected_participants ?? null,
    // undefined on a database without sql/060 — reads as null, i.e. "no admin override, the
    // owner's account cap applies", which is what every ride was before it.
    maxParticipants: row.max_participants ?? null,
    // undefined on a database without sql/025 — reads as null, i.e. "not copied from anywhere",
    // which is also what every ride whose track was uploaded or drawn genuinely is.
    copiedFromEventId: row.copied_from_event_id ?? null,
    copiedFromRouteId: row.copied_from_route_id ?? null,
    // undefined on a database without sql/037 — reads as null, i.e. "shared on its own",
    // which is what every ride is until an organizer connects it to another one.
    linkGroupId: row.link_group_id ?? null,
    // undefined on a database without sql/051 — reads as null, i.e. "no built-in image
    // chosen", which is what every existing ride genuinely is.
    rideImageKey: row.ride_image_key ?? null,
    showEventInfo: row.show_event_info,
    showParticipants: row.show_participants,
    showRoute: row.show_route,
    showLiveLocations: row.show_live_locations,
    showHistoryLocations: row.show_history_locations,
    showResults: row.show_results,
  };
}

/**
 * An event as it appears in a LIST response (GET /events, GET /events/public), carrying the
 * lightweight route + roster summary a card needs so it never has to open the event detail or
 * the route endpoint per card. All three come from existing tables — see EVENT_SUMMARY_*.
 */
export interface EventListItem extends Event {
  /** The attached route's distance, or null when the event has no route. */
  distanceKm: number | null;
  /** EFFECTIVE climb: the organizer's elevation_gain_m, else the attached route's, else null. */
  elevationGain: number | null;
  /** Approved + pending riders, still on the list (rejected / left excluded) — the same rule
   *  the join-capacity check and the event-detail payload use. */
  participantCount: number;
  /** The attached route's id, or null when the event has no route. */
  routeId: number | null;
  /** How many rides have been built on the attached route (route_copies count). Only populated
   *  by GET /events/public; null on the other list responses. */
  downloads: number | null;
  /** The organizer's display name, resolved the same way a participant's is. Null when the
   *  ride predates owner_id, or when the owner row has no name of any kind. */
  ownerName: string | null;
  /** Whether the CALLER received this ride's completion medal (sql/061). Only GET /events (my
   *  rides) fills it in — one batched lookup per list, never per card; absent elsewhere. */
  myMedal?: boolean;
  /** How many riders have liked the ATTACHED TRACK — not the ride. One count per route, shared
   *  by every ride built on it (sql/036). Only populated by GET /events/public; null elsewhere. */
  likes: number | null;
  /** Whether the CURRENT viewer has already liked / bookmarked that track. Null when nobody is
   *  signed in, which is different from false — the button renders inert rather than unpressed. */
  likedByMe: boolean | null;
  favoritedByMe: boolean | null;
  /** Great-circle distance (km) from the caller's `nearLat`/`nearLon` to the attached route's
   *  start point (routes.start_lat/start_lon), when a "near me" search asked for one. Only
   *  populated by GET /events/public when nearLat/nearLon were sent; null otherwise, and null
   *  for a ride with no route or whose route has no recorded start point — same "not answered"
   *  treatment as downloads/likes. */
  distanceFromMeKm: number | null;
  /** The attached route's 60-point card preview (routes.thumb_points, sql/046), so a card draws
   *  its map with no per-card geometry request. ABSENT unless the query asked for it: always on
   *  GET /events/public, and on GET /events only with ?includePreview=true — that list is
   *  unpaginated, so a caller that draws no maps must not pay ~1.4 KB per ride for them. Null
   *  when the ride has no route or the route has no drawable line. Never on the detail payload. */
  preview?: RoutePreview | null;
  /** The caller's role on the ride — 'owner' (creator), 'operator' (a manager the creator
   *  appointed) or null for a ride they only joined. Only on GET /events (the caller's own
   *  list); absent everywhere else. */
  myRole?: "owner" | "operator" | "viewer" | null;
}

/**
 * The two correlated lookups every list query bolts on: the newest attached route's
 * distance/climb, and the live roster count. Written as LEFT JOIN LATERAL so the list stays a
 * single round trip — never a route/participant query per row.
 *
 * `withThumb` adds the route's card preview to the route lateral. COALESCE(thumb_points,
 * preview_points) is what makes an unbackfilled route still draw: the stored 60-point line when
 * there is one, else the older 300-point preview, which previewFromStored thins at read time.
 * Only the queries that RETURN rows ask for it — the COUNT queries do not need it.
 */
const eventSummaryJoins = (withThumb: boolean) => `
  LEFT JOIN LATERAL (
    SELECT r.id AS route_id, r.distance_km, r.elevation_m, r.start_lat, r.start_lon${
      withThumb ? ", COALESCE(r.thumb_points, r.preview_points) AS thumb_source" : ""
    }
      FROM event_routes er
      JOIN routes r ON r.id = er.route_id
     WHERE er.event_id = e.id
     ORDER BY er.created_at DESC
     LIMIT 1
  ) route_summary ON TRUE
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS participant_count
      FROM event_participants epc
     WHERE epc.event_id = e.id
       AND epc.registration_status IN ('registered', 'approved', 'waiting_approval')
       AND epc.left_at IS NULL
  ) roster_summary ON TRUE
  LEFT JOIN LATERAL (
    SELECT COALESCE(
             NULLIF(TRIM(CONCAT_WS(' ', ow.first_name, ow.last_name)), ''),
             ow.nickname
           ) AS owner_name
      FROM users ow
     WHERE ow.id = e.owner_id
  ) owner_summary ON TRUE`;

// The reuse ("downloads") count for each row's attached route — its own lateral, kept out of
// the shared EVENT_SUMMARY_JOINS so a dev DB without sql/025's route_copies table cannot
// break the other list queries. Its two callers — selectPublicEvents and selectEventsForUser
// with includePreview — both catch a 42P01 and fall back without it.
//
// DISPLAYED downloads = the route's imported starting count (routes.imported_download_count,
// sql/043) + the real route_copies rows. The seed is added here at read time so the ledger stays
// purely real riders' actions. `withSeeds` is false only on the retry for a database that has
// not reached sql/043 (see the catch below).
const copySummaryJoin = (withSeeds: boolean) => `
  LEFT JOIN LATERAL (
    SELECT (COUNT(*)${
      withSeeds
        ? ` + COALESCE((SELECT r0.imported_download_count FROM routes r0
                          WHERE r0.id = route_summary.route_id), 0)`
        : ""
    })::int AS download_count
      FROM route_copies rc
     WHERE rc.route_id = route_summary.route_id
  ) copy_summary ON TRUE`;

/** The list queries that do not carry the preview (followed rides, the COUNT, the legacy path). */
const EVENT_SUMMARY_JOINS = eventSummaryJoins(false);

const eventSummaryColumns = (withThumb: boolean) => `
  route_summary.route_id AS route_id,
  route_summary.distance_km AS route_distance_km,
  route_summary.elevation_m AS route_elevation_m,${withThumb ? " route_summary.thumb_source AS thumb_source," : ""}
  COALESCE(roster_summary.participant_count, 0) AS participant_count,
  owner_summary.owner_name AS owner_name`;

const EVENT_SUMMARY_COLUMNS = eventSummaryColumns(false);

/**
 * Runs a list query WITH the route preview, and once more without it if the database has not
 * had sql/046 yet (42703 naming thumb_points). Every list endpoint shares the one lateral, so a
 * server deployed ahead of the migration would otherwise fail ALL of them. There is deliberately
 * no "remember the column is missing" flag: it would keep serving no previews after the
 * migration ran, until the process restarted. The cost of not caching is one failed statement per
 * request, and only while the migration is outstanding.
 */
async function withThumbFallback<T>(run: (withThumb: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (err) {
    if (!isMissingThumbColumn(err)) throw err;
    logger.warn({ err }, "routes.thumb_points missing — run sql/046-route-thumb.sql");
    return run(false);
  }
}

interface EventSummaryRow extends EventRow {
  route_id: number | null;
  route_distance_km: number | null;
  route_elevation_m: number | null;
  participant_count: number;
  owner_name: string | null;
  /** Only selected by selectPublicEvents (its own copy_summary lateral) — absent elsewhere. */
  download_count?: number | null;
  /** Only selected by selectPublicEvents (its like_summary / viewer_summary laterals). */
  like_count?: number | null;
  viewer_liked?: boolean | null;
  viewer_favorited?: boolean | null;
  /** routes.thumb_points, else routes.preview_points — see eventSummaryJoins. Absent when the
   *  query ran without the preview (COUNT queries, a database without sql/046). */
  thumb_source?: unknown;
  /** Only selected by selectPublicEvents's runList, computed from nearLat/nearLon — see
   *  NEAR_ME_DISTANCE_EXPR. Absent on every other query. */
  distance_from_me_km?: number | null;
  /** Only selected by selectEventsForUser: the caller's event_members role on the ride. */
  my_role?: "owner" | "operator" | "viewer" | null;
}

function mapEventListItem(row: EventSummaryRow): EventListItem {
  const event = mapEvent(row);
  return {
    ...event,
    distanceKm: row.route_distance_km ?? null,
    elevationGain: event.elevationGainM ?? row.route_elevation_m ?? null,
    participantCount: Number(row.participant_count ?? 0),
    routeId: row.route_id ?? null,
    // null on every list except GET /events/public, where the copy_summary lateral supplies it.
    downloads: row.download_count ?? null,
    ownerName: row.owner_name ?? null,
    // Same rule as downloads: only GET /events/public runs the laterals that fill these in.
    // `?? null` and not `?? 0` — "the server did not answer" must stay distinguishable from
    // "nobody has liked this", so a card can hold the slot rather than claim a real zero.
    likes: row.like_count ?? null,
    likedByMe: row.viewer_liked ?? null,
    favoritedByMe: row.viewer_favorited ?? null,
    // Same rule again: only present when a near-me search actually ran.
    distanceFromMeKm: row.distance_from_me_km ?? null,
    // Only when the query selected the preview column at all; a list that did not ask for it
    // keeps exactly the payload it always had (no `preview` key, not even a null).
    ...(row.thumb_source !== undefined ? { preview: previewFromStored(row.thumb_source) } : {}),
    // Only on the caller's own list (selectEventsForUser).
    ...(row.my_role !== undefined ? { myRole: row.my_role } : {}),
  };
}

/** Exported so the participants module can map the same table's rows without duplicating this. */
export function mapParticipant(row: EventParticipantRow): EventParticipant {
  return {
    id: row.id,
    eventId: row.event_id,
    userId: row.user_id,
    bib: row.bib,
    joinedAt: row.joined_at,
    leftAt: row.left_at,
    // display_name is undefined on queries that did not join `users`; the row's own name is
    // still the right answer there (manual entries always have one).
    name: row.display_name ?? row.name,
    // The EFFECTIVE avatar: their upload, else their chosen preset, else the Google picture.
    // Resolved here so the field keeps the exact shape every existing client already reads.
    avatarUrl: resolveImageUrl("avatar", row.avatar_type, row.avatar_value, row.avatar_url ?? null),
    email: row.email,
    phone: row.phone,
    category: row.category,
    team: row.team,
    countryCode: row.country_code,
    groupId: row.group_id,
    registrationStatus: row.registration_status,
    attendanceStatus: row.attendance_status,
    attendanceSource: row.attendance_source ?? null,
    resultStatus: row.result_status,
    finishedAt: row.finished_at,
    finishPosition: row.finish_position,
  };
}

export async function selectActiveEventByCode(code: string): Promise<Event | null> {
  const row = await queryOne<EventRow>(
    "SELECT * FROM events WHERE code = $1 AND is_active = TRUE LIMIT 1",
    [code],
  );
  return row ? mapEvent(row) : null;
}

export async function selectEventById(id: string): Promise<Event | null> {
  const row = await queryOne<EventRow>("SELECT * FROM events WHERE id = $1", [id]);
  return row ? mapEvent(row) : null;
}

/**
 * How many OTHER events this owner already has live, for the concurrent-live-events check in
 * changeEventStatus. `excludeEventId` is the event being moved to live itself — re-publishing
 * (stopped -> live again) must not count an event against its own limit.
 */
export async function countLiveEventsForOwner(
  ownerId: number,
  excludeEventId: string,
): Promise<number> {
  const row = await queryOne<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM events WHERE owner_id = $1 AND status = 'live' AND id != $2",
    [ownerId, excludeEventId],
  );
  return Number(row?.count ?? 0);
}

/**
 * Every event the user owns or has joined, excluding cancelled ones. Filtering into
 * mine/joined/upcoming/live/past happens in the service — event counts per user are small
 * enough that one simple query beats five subtly different ones.
 */
export interface MyEventsOptions {
  /**
   * Also carry each ride's route preview (`preview`) and its track's reuse count (`downloads`).
   * Opt-in because this list is UNPAGINATED and its main callers draw no maps: an account that
   * owns a thousand rides would otherwise pay ~1.4 KB per ride, on every home-screen load, for
   * geometry nothing displays. The Find Tracks "My rides" tab asks for it.
   */
  includePreview?: boolean;
}

export async function selectEventsForUser(
  userId: number,
  options: MyEventsOptions = {},
): Promise<EventListItem[]> {
  // The plain list: exactly the statement, columns and payload it has always had.
  if (!options.includePreview) {
    const rows = await query<EventSummaryRow>(
      // The rejected filter sits in the JOIN, not the WHERE: in the WHERE it would also drop
      // events this user OWNS but was rejected from, which cannot happen today but is exactly
      // the kind of thing that starts happening once co-organizers land.
      `SELECT DISTINCT e.*, ${EVENT_SUMMARY_COLUMNS}, em_me.role AS my_role
         FROM events e
         LEFT JOIN event_participants ep
                ON ep.event_id = e.id AND ep.user_id = $1 AND ep.registration_status != 'rejected'
         LEFT JOIN event_members em_me ON em_me.event_id = e.id AND em_me.user_id = $1
         ${EVENT_SUMMARY_JOINS}
        WHERE (e.owner_id = $1 OR ep.user_id = $1 OR em_me.role IN ('owner', 'operator'))
          AND e.status != 'cancelled'
        ORDER BY e.starts_at ASC NULLS LAST, e.created_at DESC`,
      [userId],
    );
    return rows.map(mapEventListItem);
  }

  // The gallery's list. Three optional features, each dropped on its own if this database lacks
  // what it needs — the same tolerance selectPublicEvents has, so a server deployed ahead of a
  // migration still answers: the preview (sql/046), the seeded download count (sql/043) and the
  // downloads count itself (route_copies, sql/025).
  const features = { thumb: true, seeds: true, downloads: true };
  for (;;) {
    try {
      const rows = await query<EventSummaryRow>(
        `SELECT DISTINCT e.*, ${eventSummaryColumns(features.thumb)}${
          features.downloads ? ", copy_summary.download_count" : ""
        }, em_me.role AS my_role
           FROM events e
           LEFT JOIN event_participants ep
                  ON ep.event_id = e.id AND ep.user_id = $1 AND ep.registration_status != 'rejected'
           LEFT JOIN event_members em_me ON em_me.event_id = e.id AND em_me.user_id = $1
           ${eventSummaryJoins(features.thumb)}
           ${features.downloads ? copySummaryJoin(features.seeds) : ""}
          WHERE (e.owner_id = $1 OR ep.user_id = $1 OR em_me.role IN ('owner', 'operator'))
            AND e.status != 'cancelled'
          ORDER BY e.starts_at ASC NULLS LAST, e.created_at DESC`,
        [userId],
      );
      return rows.map(mapEventListItem);
    } catch (err) {
      if (features.thumb && isMissingThumbColumn(err)) {
        logger.warn({ err }, "routes.thumb_points missing — run sql/046-route-thumb.sql");
        features.thumb = false;
      } else if (
        features.seeds &&
        isMissingColumnError(err) &&
        /imported_download_count/.test(err.message ?? "")
      ) {
        logger.warn({ err }, "routes.imported_download_count missing — run sql/043");
        features.seeds = false;
      } else if (features.downloads && isMissingRelationError(err)) {
        logger.warn({ err }, "route_copies missing — run sql/025; downloads omitted");
        features.downloads = false;
      } else {
        throw err;
      }
    }
  }
}

/**
 * Upcoming public rides by organizers this user follows, and by teams they belong to — the
 * "may see next future rides" half of following someone. Public only: following a person is
 * not an invitation to their private rides.
 */
export async function selectUpcomingEventsForFollowed(userId: number): Promise<EventListItem[]> {
  const rows = await query<EventSummaryRow>(
    `SELECT DISTINCT e.*, ${EVENT_SUMMARY_COLUMNS}
       FROM events e
       LEFT JOIN user_follows f ON f.followee_id = e.owner_id AND f.follower_id = $1
       LEFT JOIN team_members tm
              ON tm.team_id = e.team_id AND tm.user_id = $1 AND tm.status = 'approved'
       ${EVENT_SUMMARY_JOINS}
      WHERE e.visibility = 'public'
        AND e.status IN ('published', 'registration_open', 'ready', 'live')
        AND e.owner_id <> $1
        AND (f.follower_id IS NOT NULL OR tm.user_id IS NOT NULL)
      ORDER BY e.starts_at ASC NULLS LAST`,
    [userId],
  );
  return rows.map(mapEventListItem);
}

/** Rides this user created in the last 7 days — the free plan's rolling window. */
export async function countEventsCreatedSince(ownerId: number, since: Date): Promise<number> {
  const row = await queryOne<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM events WHERE owner_id = $1 AND created_at >= $2",
    [ownerId, since],
  );
  return Number(row?.count ?? 0);
}

/**
 * Layer 3 of gilad/agents/server-source-of-truth.md. Idempotent, because event creation may be retried and a
 * duplicate member row would be a unique-index violation rather than a no-op.
 */
export async function insertEventMember(
  eventId: string,
  userId: number,
  role: "owner" | "operator" | "viewer",
): Promise<void> {
  await execute(
    `INSERT INTO event_members (event_id, user_id, role) VALUES ($1, $2, $3)
      ON CONFLICT (event_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [eventId, userId, role],
  );
}

export type PublicEventSort =
  | "soonest"
  | "latest"
  | "newest"
  | "oldest"
  | "distance_asc"
  | "distance_desc"
  | "elevation_asc"
  | "elevation_desc"
  | "duration_asc"
  | "duration_desc"
  | "downloads_asc"
  | "downloads_desc"
  | "likes_asc"
  | "likes_desc"
  | "name_asc"
  | "near_me";

export interface PublicEventFilters {
  q?: string;
  type?: EventType;
  bucket?: "live" | "upcoming" | "finished";
  /** Multi-select: the "Browse tracks" picker sends a list, "Find Rides" sends one value. */
  activityType?: ActivityType[];
  level?: RiderLevel[];
  /** Exact match against events.area, from GET /events/public/areas. Superseded by `region`
   *  for the picker; kept for the shipped `areas` param. */
  areas?: string[];
  /** Exact match against events.country (2-letter). */
  country?: string;
  /** Exact match against events.region (a key from src/lib/regions.ts). */
  region?: string;
  /** The attached route's distance (km). */
  minDistanceKm?: number;
  maxDistanceKm?: number;
  /** EFFECTIVE climb (organizer's elevation_gain_m, else the route's), metres. */
  minClimbM?: number;
  maxClimbM?: number;
  /** Any of "lt1" | "1to2" | "2to3" | "3to5" | "gt5" — ranges over events.duration_min. */
  durationBuckets?: string[];
  /** Exact match against events.route_difficulty / season / shade (sql/041), any of the list.
   *  Each adds its WHERE clause ONLY when sent, so a database without sql/041 still lists. */
  routeDifficulty?: RouteDifficulty[];
  season?: TrailSeason[];
  shade?: TrailShade[];
  /** One row per distinct attached route — the origin ride. The "Browse tracks" picker sends
   *  this; "Find Rides" does not. */
  uniqueTracks?: boolean;
  /** users.id of whoever is asking, or undefined for a guest. Only ever used to answer "have
   *  I liked / bookmarked this track" and to scope `favoritesOnly` — never to widen what is
   *  visible, which stays `visibility = 'public'` for everyone. */
  viewerId?: number;
  /** Only tracks this viewer has bookmarked. Ignored without `viewerId` — a guest asking for
   *  their favourites gets the whole list rather than a 401, so the page still loads. */
  favoritesOnly?: boolean;
  /** Only rows riding this track (routes.id) — what a shared /mtb/<trackId> link opens. Like
   *  the sql/041 filters it is appended only when sent, so every other list is unchanged. */
  routeId?: number;
  /** "Near me" — the caller's own device position. Sorts/filters against the attached route's
   *  start point (routes.start_lat/start_lon, already indexed since sql/004). `nearRadiusKm`
   *  without both `nearLat`/`nearLon` is ignored rather than excluding everything — see
   *  listPublicEvents. */
  nearLat?: number;
  nearLon?: number;
  nearRadiusKm?: number;
  /** A search already prepared by services/trackSearch.service.ts (lexical groups plus any
   *  optional ranking boosts). When absent, `q` is tokenized here — same lexical search, no
   *  boosts. `q` itself is still what the code / id lookup matches. */
  search?: TrackSearch | null;
  sort: PublicEventSort;
  limit: number;
  offset: number;
}

export function isMissingColumnError(err: unknown): err is { code: string; message?: string } {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "42703";
}

/** Postgres 42P01 — undefined_table. `route_copies` (sql/025) and `route_likes` /
 *  `route_favorites` (sql/036) may be absent on a dev DB. */
function isMissingRelationError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "42P01";
}

// ─── free-text search (lib/track-search.ts) ─────────────────────────────────────────────────
//
// The searchable text of one row: the ride's own words plus its attached route's name, place and
// routes.ai_search_text (sql/057 — the knowledge every ride on that track contributed). Lower-
// cased once here so every test below is a plain strpos. `names` and `places` are the narrower
// columns the ranking weighs higher. Joined only when the request actually searches.
const TRACK_SEARCH_JOIN = `
  LEFT JOIN LATERAL (
    SELECT lower(COALESCE(rs.name, '')) AS route_name,
           lower(e.name) AS event_name,
           lower(CONCAT_WS(' ', e.name, rs.name)) AS names,
           lower(CONCAT_WS(' ', rs.place_name, e.location, e.area, replace(e.region, '_', ' '))) AS places,
           lower(CONCAT_WS(' ', e.name, e.location, e.area, replace(e.region, '_', ' '), e.description,
                           rs.name, rs.place_name, rs.ai_search_text)) AS doc
      FROM (SELECT 1) AS one
      LEFT JOIN routes rs ON rs.id = route_summary.route_id
  ) search_summary ON TRUE`;

/** word_similarity at or above this counts a word as a typo of one in the text. Measured on the
 *  production text: a one-letter slip in a 4-letter Hebrew place name scores 0.6. */
export const TRACK_SEARCH_FUZZY_THRESHOLD = 0.55;

/** Weight of an optional ranking boost (0..1 → 0..40). Sized to reorder within the lexical
 *  matches — a strong boost outweighs one extra word found in the names (20) — without beating
 *  an exact name match (100). */
export const TRACK_SEARCH_BOOST_WEIGHT = 40;

/** Is the alternative `alt.tok` in `column`? Anywhere for a plain word; at the start of a word
 *  for one marked WORD_START (a Hebrew word with its prefix letter removed). Tokens hold only
 *  letters and digits, so neither strpos nor the regex can be fed a wildcard or a pattern. */
function tokenFoundIn(column: string): string {
  return `CASE WHEN starts_with(alt.tok, '${WORD_START}')
                 THEN ${column} ~ ('(^|[^[:alnum:]])' || substr(alt.tok, 2))
                 ELSE strpos(${column}, alt.tok) > 0 END`;
}

/** How many of the search's groups have an alternative inside `column`. */
function groupsFoundIn(groups: string, column: string): string {
  return `(SELECT count(*) FROM jsonb_array_elements(${groups}) AS grp(alts)
             WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(grp.alts) AS alt(tok)
                            WHERE ${tokenFoundIn(column)}))`;
}

/**
 * The WHERE test and the ORDER BY score for a search.
 *
 *   match — EVERY group (word) is found in the row's text, as a substring of any alternative or,
 *           with `fuzzy`, as a close trigram match of a word in it (words of 4+ letters only).
 *   rank  — strongest first: the whole query IS the route's / ride's name (100) or starts it (60);
 *           then per word: found in the names (20), in the place / area / region (10), anywhere in
 *           the text (5); then overall trigram similarity of the query to the text (0..10).
 */
function trackSearchSql(
  search: TrackSearch,
  bind: (value: unknown) => string,
  fuzzy: boolean,
): { match: string; rank: string } {
  // ONE parameter for both: the COUNT query reads only the WHERE (groups), and a bound parameter
  // no statement uses has no type Postgres can infer (42P18).
  const boosts = (search.boosts ?? []).slice(0, MAX_ROUTE_BOOSTS);
  const spec = bind(
    JSON.stringify({
      phrase: search.phrase,
      groups: search.groups,
      ...(boosts.length > 0 ? { boosts } : {}),
    }),
  );
  const groups = `(${spec}::jsonb -> 'groups')`;
  const phrase = `(${spec}::jsonb ->> 'phrase')`;
  const threshold = fuzzy ? bind(TRACK_SEARCH_FUZZY_THRESHOLD) : null;
  const fuzzyTest = threshold
    ? `
                  OR (char_length(alt.tok) >= ${FUZZY_MIN_CHARS}
                      AND NOT starts_with(alt.tok, '${WORD_START}')
                      AND word_similarity(alt.tok, search_summary.doc) >= ${threshold}::float8)`
    : "";
  const match = `NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(${groups}) AS grp(alts)
                WHERE NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(grp.alts) AS alt(tok)
                   WHERE ${tokenFoundIn("search_summary.doc")}${fuzzyTest}))`;
  const rank = `(CASE
        WHEN search_summary.route_name = ${phrase} OR search_summary.event_name = ${phrase} THEN 100
        WHEN starts_with(search_summary.route_name, ${phrase})
          OR starts_with(search_summary.event_name, ${phrase}) THEN 60
        ELSE 0 END
      + 20 * ${groupsFoundIn(groups, "search_summary.names")}
      + 10 * ${groupsFoundIn(groups, "search_summary.places")}
      + 5 * ${groupsFoundIn(groups, "search_summary.doc")}${
        fuzzy ? `\n      + 10 * word_similarity(${phrase}, search_summary.doc)` : ""
      }${
        // Only when a ranking layer supplied boosts: a search without them is the same SQL.
        boosts.length > 0
          ? `
      + ${TRACK_SEARCH_BOOST_WEIGHT} * COALESCE((
          SELECT LEAST(GREATEST((b->>'score')::float8, 0), 1)
            FROM jsonb_array_elements(${spec}::jsonb -> 'boosts') AS b
           WHERE (b->>'routeId')::bigint = route_summary.route_id
           LIMIT 1), 0)`
          : ""
      })`;
  return { match, rank };
}

/** Postgres 42883 undefined_function naming a pg_trgm function — the extension is not installed. */
function isMissingTrigramFunction(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return code === "42883" && typeof message === "string" && /word_similarity/.test(message);
}

/**
 * Same "$n IS NULL OR <test>" shape as selectPublicRoutes: one constant statement rather than
 * SQL assembled at runtime, so the fake DB and a reader can both check it and Postgres can
 * cache one plan.
 *
 * The `finished` bucket deliberately also catches an event whose end time has passed while its
 * stored status never moved — nothing flips that automatically (see computeEffectiveStatus),
 * and a rider looking for last Saturday's ride does not care which of those it is.
 */
export async function selectPublicEvents(
  filters: PublicEventFilters,
): Promise<{ events: EventListItem[]; total: number }> {
  const search = filters.search !== undefined ? filters.search : buildTrackSearch(filters.q);

  // Everything is qualified (e.*, route_summary.*, copy_summary.*) and every filter param is
  // always bound — NULL when the caller left it out, and `$n IS NULL OR <test>` short-circuits
  // it — so this is one constant statement Postgres can cache a plan for, not SQL assembled per
  // request.
  //
  // $1  q            $2  type          $3  activityType[]   $4  level[]     $5  bucket
  // $6  areas[]      $7  minDistanceKm  $8  maxDistanceKm    $9  minClimbM   $10 maxClimbM
  // $11 durationBuckets[]  $12 country  $13 region           $14 uniqueTracks
  // $15 viewerId     $16 favoritesOnly
  // $17 nearLat      $18 nearLon       $19 nearRadiusKm
  // $20 limit        $21 offset
  //
  // "Near me" (routes.start_lat/start_lon, indexed since sql/004 — see idx_routes_public_start):
  // a plain-SQL haversine against the attached route's start point. $19 (nearRadiusKm) only
  // narrows the list when $17/$18 are ALSO both present — sending a radius with no position is
  // ignored rather than excluding every row, the same "missing half of a pair does nothing"
  // rule updateEventMeetingPoint uses. Mirrors src/lib/geo.ts's haversineDistanceKm exactly
  // (EARTH_RADIUS_KM = 6371) — written out in SQL because that file is plain JS, not callable
  // from a query string; keep the two in step if either changes.
  const NEAR_ME_DISTANCE_EXPR =
    "(2 * 6371 * ASIN(SQRT(POWER(SIN(RADIANS(route_summary.start_lat - $17::float8) / 2), 2) + COS(RADIANS($17::float8)) * COS(RADIANS(route_summary.start_lat)) * POWER(SIN(RADIANS(route_summary.start_lon - $18::float8) / 2), 2))))";
  // Everything below is built per attempt: `fuzzy` is dropped only for a database without
  // pg_trgm (see the retry at the bottom), and that changes which parameters are bound.
  const build = (fuzzy: boolean) => {
    // Parameters past $19 are bound in order of use; `bind` returns the placeholder.
    const extraParams: unknown[] = [];
    const bind = (value: unknown) => `$${19 + extraParams.push(value)}`;
    const searchSql = search ? trackSearchSql(search, bind, fuzzy) : null;
    const qMatch = searchSql
      ? searchSql.match
      : `e.name ILIKE '%' || $1 || '%'
             OR e.location ILIKE '%' || $1 || '%'
             OR e.area ILIKE '%' || $1 || '%'`;

    const where = `e.visibility = 'public'
        AND e.status NOT IN ('cancelled', 'draft')
        AND ($1::text IS NULL
             OR e.code ILIKE $1
             OR e.id::text = $1
             OR ${qMatch})
        AND ($2::text IS NULL OR e.type = $2)
        AND ($3::text[] IS NULL OR e.activity_type = ANY($3::text[]))
        AND ($4::text[] IS NULL OR e.level = ANY($4::text[]))
        AND (
          $5::text IS NULL
          OR ($5 = 'live' AND e.status = 'live')
          OR ($5 = 'upcoming'
              AND e.status IN ('published', 'registration_open', 'ready')
              AND (e.ends_at IS NULL OR e.ends_at >= NOW()))
          OR ($5 = 'finished'
              AND (e.status = 'finished' OR (e.ends_at IS NOT NULL AND e.ends_at < NOW())))
        )
        AND ($6::text[] IS NULL OR TRIM(e.area) = ANY($6::text[]))
        AND ($7::float8 IS NULL OR route_summary.distance_km >= $7)
        AND ($8::float8 IS NULL OR route_summary.distance_km <= $8)
        AND ($9::float8 IS NULL
             OR COALESCE(e.elevation_gain_m, route_summary.elevation_m) >= $9)
        AND ($10::float8 IS NULL
             OR COALESCE(e.elevation_gain_m, route_summary.elevation_m) <= $10)
        AND ($11::text[] IS NULL OR (e.duration_min IS NOT NULL AND (
             ('lt1'  = ANY($11::text[]) AND e.duration_min < 60)
          OR ('1to2' = ANY($11::text[]) AND e.duration_min >= 60  AND e.duration_min < 120)
          OR ('2to3' = ANY($11::text[]) AND e.duration_min >= 120 AND e.duration_min < 180)
          OR ('3to5' = ANY($11::text[]) AND e.duration_min >= 180 AND e.duration_min < 300)
          OR ('gt5'  = ANY($11::text[]) AND e.duration_min >= 300)
        )))
        AND ($12::text IS NULL OR e.country = $12)
        AND ($13::text IS NULL OR e.region = $13)
        AND ($14::boolean IS NOT TRUE OR route_summary.route_id IS NOT NULL)
        AND ($16::boolean IS NOT TRUE OR ($15::bigint IS NOT NULL AND EXISTS (
          SELECT 1 FROM route_favorites rf
           WHERE rf.route_id = route_summary.route_id AND rf.user_id = $15::bigint)))
        AND ($14::boolean IS NOT TRUE OR NOT EXISTS (
          SELECT 1 FROM event_routes er2 JOIN events e2 ON e2.id = er2.event_id
           WHERE er2.route_id = route_summary.route_id
             AND e2.visibility = 'public'
             AND e2.status NOT IN ('cancelled', 'draft')
             AND (
               CASE WHEN e2.copied_from_route_id IS NULL
                     AND e2.copied_from_event_id IS NULL THEN 0 ELSE 1 END,
               e2.created_at, e2.id
             ) < (
               CASE WHEN e.copied_from_route_id IS NULL
                     AND e.copied_from_event_id IS NULL THEN 0 ELSE 1 END,
               e.created_at, e.id
             )
        ))
        AND ($19::float8 IS NULL OR $17::float8 IS NULL OR $18::float8 IS NULL
             OR ${NEAR_ME_DISTANCE_EXPR} <= $19)`;

    // sql/041 filters: appended as $20.. only when the caller sent them, so the statement does not
    // reference columns a database without sql/041 lacks unless a rider actually filters on them.
    const trailFilters: [string, string[] | undefined][] = [
      ["route_difficulty", filters.routeDifficulty],
      ["season", filters.season],
      ["shade", filters.shade],
    ];
    let trailWhere = "";
    for (const [column, values] of trailFilters) {
      if (!values || values.length === 0) continue;
      trailWhere += `
        AND e.${column} = ANY(${bind(values)}::text[])`;
    }
    // One track by id — the share link. Same append-only-when-sent rule as the trail filters.
    if (filters.routeId !== undefined) {
      trailWhere += `
        AND route_summary.route_id = ${bind(filters.routeId)}::bigint`;
    }
    const limitParam = 20 + extraParams.length;
    const offsetParam = limitParam + 1;

    const params = [
      filters.q ?? null,
      filters.type ?? null,
      filters.activityType ?? null,
      filters.level ?? null,
      filters.bucket ?? null,
      filters.areas ?? null,
      filters.minDistanceKm ?? null,
      filters.maxDistanceKm ?? null,
      filters.minClimbM ?? null,
      filters.maxClimbM ?? null,
      filters.durationBuckets ?? null,
      filters.country ?? null,
      filters.region ?? null,
      filters.uniqueTracks ?? null,
      filters.viewerId ?? null,
      filters.favoritesOnly ?? null,
      filters.nearLat ?? null,
      filters.nearLon ?? null,
      filters.nearRadiusKm ?? null,
      ...extraParams,
    ];

    // Likes on the TRACK, and whether this viewer has already liked / bookmarked it. Its own
    // lateral for exactly the reason copy_summary has one: route_likes / route_favorites (sql/036)
    // may be absent on a dev DB, and a 42P01 here must fall to the legacy path below rather than
    // break every other list query that shares EVENT_SUMMARY_JOINS.
    //
    // The viewer flags are NULL rather than false for a guest. "Nobody is signed in" and "signed
    // in and has not liked this" are different answers, and the card renders the button inert for
    // the first and unpressed for the second.
    const likeSummaryJoin = (withSeeds: boolean) => `
    LEFT JOIN LATERAL (
      SELECT (COUNT(*)${
        withSeeds
          ? ` + COALESCE((SELECT r1.imported_like_count FROM routes r1
                            WHERE r1.id = route_summary.route_id), 0)`
          : ""
      })::int AS like_count
        FROM route_likes rl
       WHERE rl.route_id = route_summary.route_id
    ) like_summary ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        CASE WHEN $15::bigint IS NULL THEN NULL ELSE EXISTS (
          SELECT 1 FROM route_likes rl2
           WHERE rl2.route_id = route_summary.route_id AND rl2.user_id = $15::bigint
        ) END AS viewer_liked,
        CASE WHEN $15::bigint IS NULL THEN NULL ELSE EXISTS (
          SELECT 1 FROM route_favorites rf2
           WHERE rf2.route_id = route_summary.route_id AND rf2.user_id = $15::bigint
        ) END AS viewer_favorited
    ) viewer_summary ON TRUE`;

    // Whitelisted, never interpolated from user input — `sort` is a zod enum upstream. Each
    // non-date order sinks a missing metric to the bottom (NULLS LAST) and tie-breaks on
    // created_at DESC, id so a track cannot shuffle between pages while the rider scrolls.
    const sortOrder = {
      soonest: "e.starts_at ASC NULLS LAST, e.id",
      latest: "e.starts_at DESC NULLS LAST, e.id",
      newest: "e.created_at DESC, e.id",
      oldest: "e.created_at ASC, e.id",
      distance_asc: "route_summary.distance_km ASC NULLS LAST, e.created_at DESC, e.id",
      distance_desc: "route_summary.distance_km DESC NULLS LAST, e.created_at DESC, e.id",
      elevation_asc:
        "COALESCE(e.elevation_gain_m, route_summary.elevation_m) ASC NULLS LAST, e.created_at DESC, e.id",
      elevation_desc:
        "COALESCE(e.elevation_gain_m, route_summary.elevation_m) DESC NULLS LAST, e.created_at DESC, e.id",
      duration_asc: "e.duration_min ASC NULLS LAST, e.created_at DESC, e.id",
      duration_desc: "e.duration_min DESC NULLS LAST, e.created_at DESC, e.id",
      downloads_asc: "copy_summary.download_count ASC NULLS LAST, e.created_at DESC, e.id",
      downloads_desc: "copy_summary.download_count DESC NULLS LAST, e.created_at DESC, e.id",
      likes_asc: "like_summary.like_count ASC NULLS LAST, e.created_at DESC, e.id",
      likes_desc: "like_summary.like_count DESC NULLS LAST, e.created_at DESC, e.id",
      name_asc: "e.name ASC, e.id",
      // NULLS LAST here means "no route start point" sinks to the bottom, same as every other
      // metric sort — never mistaken for "0 km away".
      near_me: `${NEAR_ME_DISTANCE_EXPR} ASC NULLS LAST, e.created_at DESC, e.id`,
    }[filters.sort];
    // A search under the default order is ranked by relevance instead: "newest first" is what the
    // client sends when the rider has not picked an order, and for a search the best match is the
    // answer they want. Any order the rider did pick is kept as-is.
    const orderBy =
      searchSql && filters.sort === "newest"
        ? `${searchSql.rank} DESC, e.created_at DESC, e.id`
        : sortOrder;
    const searchJoin = searchSql ? TRACK_SEARCH_JOIN : "";

    const runList = (withSeeds: boolean, withThumb: boolean) =>
      query<EventSummaryRow>(
        `SELECT e.*, ${eventSummaryColumns(withThumb)}, copy_summary.download_count,
              like_summary.like_count, viewer_summary.viewer_liked, viewer_summary.viewer_favorited,
              ${NEAR_ME_DISTANCE_EXPR} AS distance_from_me_km
         FROM events e
         ${eventSummaryJoins(withThumb)}
         ${searchJoin}
         ${copySummaryJoin(withSeeds)}
         ${likeSummaryJoin(withSeeds)}
        WHERE ${where}${trailWhere} ORDER BY ${orderBy} LIMIT $${limitParam} OFFSET $${offsetParam}`,
        [...params, filters.limit, filters.offset],
      );
    return { where: `${where}${trailWhere}`, params, searchJoin, runList };
  };

  const runModern = async (fuzzy: boolean) => {
    const { where, params, searchJoin, runList } = build(fuzzy);
    // Two independent, optional migrations are tolerated here — sql/043 (seeded counts) and
    // sql/046 (the card preview). Each degrades ONLY its own feature instead of dropping every
    // filter (the legacy path below), which is what any other missing column would do.
    const rows = await withThumbFallback(async (withThumb) => {
      try {
        return await runList(true, withThumb);
      } catch (err) {
        if (
          !isMissingColumnError(err) ||
          !/imported_(download|like)_count/.test(err.message ?? "")
        ) {
          throw err;
        }
        logger.warn(
          { err },
          "routes.imported_*_count missing — run sql/043-route-imported-counts.sql",
        );
        return runList(false, withThumb);
      }
    });
    // The COUNT mirrors the SELECT's FROM: the distance / climb / dedup filters test
    // route_summary.*, so the count query needs the same lateral joins (LEFT ... ON TRUE keeps
    // one row per event, so COUNT(*) is still the number of matching events). It does NOT need
    // copy_summary or like_summary — nothing in the WHERE reads a count. `favoritesOnly` does
    // read route_favorites, but through its own EXISTS subquery rather than a lateral, so the
    // FROM stays the same here.
    const countRow = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM events e
         ${EVENT_SUMMARY_JOINS}
         ${searchJoin}
        WHERE ${where}`,
      params,
    );
    return { events: rows.map(mapEventListItem), total: Number(countRow?.count ?? 0) };
  };

  try {
    try {
      return await runModern(true);
    } catch (err) {
      // A database without pg_trgm (sql/057a): search still works — every word, any order,
      // partial words — just without typo tolerance. Every other error goes on as before.
      if (!search || !isMissingTrigramFunction(err)) throw err;
      logger.warn({ err }, "pg_trgm missing — searching without typo tolerance (sql/057a)");
      return await runModern(false);
    }
  } catch (err) {
    if (!isMissingColumnError(err) && !isMissingRelationError(err)) throw err;

    // Older local schemas may lack activity_type / level / elevation_gain_m / duration_min /
    // country / region, the route_copies table (sql/025), or route_likes / route_favorites
    // (sql/036). Drop every filter that needs one and fall the metric / downloads / likes sorts
    // back to newest — a dev database without the migrations has no route metrics, reuse counts
    // or likes to order by anyway. `favoritesOnly` is dropped with them, so it WIDENS to the
    // whole list rather than returning nothing; the client shows the count so that is visible.
    logger.warn({ err }, "events profile columns missing; using legacy public-events query");

    const legacyWhere = `visibility = 'public'
        AND status NOT IN ('cancelled', 'draft')
        AND ($1::text IS NULL OR name ILIKE '%' || $1 || '%' OR location ILIKE '%' || $1 || '%')
        AND ($2::text IS NULL OR type = $2)
        AND (
          $3::text IS NULL
          OR ($3 = 'live' AND status = 'live')
          OR ($3 = 'upcoming'
              AND status IN ('published', 'registration_open', 'ready')
              AND (ends_at IS NULL OR ends_at >= NOW()))
          OR ($3 = 'finished'
              AND (status = 'finished' OR (ends_at IS NOT NULL AND ends_at < NOW())))
        )`;
    const legacyParams = [filters.q ?? null, filters.type ?? null, filters.bucket ?? null];

    const legacyOrderBy =
      (
        {
          soonest: "starts_at ASC NULLS LAST, id",
          latest: "starts_at DESC NULLS LAST, id",
          newest: "created_at DESC, id",
          oldest: "created_at ASC, id",
          name_asc: "name ASC, id",
        } as Record<string, string>
      )[filters.sort] ?? "created_at DESC, id";

    const rows = await query<EventSummaryRow>(
      `SELECT e.*, ${EVENT_SUMMARY_COLUMNS}
         FROM events e
         ${EVENT_SUMMARY_JOINS}
        WHERE ${legacyWhere} ORDER BY ${legacyOrderBy} LIMIT $4 OFFSET $5`,
      [...legacyParams, filters.limit, filters.offset],
    );
    const countRow = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM events WHERE ${legacyWhere}`,
      legacyParams,
    );
    return { events: rows.map(mapEventListItem), total: Number(countRow?.count ?? 0) };
  }
}

/**
 * Distinct non-blank events.area values over the same public predicate the browse list uses —
 * the "Browse tracks" picker's Area filter is a multi-select of exactly these. Small and
 * cache-friendly: one column, no geometry, no paging.
 */
export async function selectPublicEventAreas(): Promise<string[]> {
  const rows = await query<{ area: string }>(
    `SELECT DISTINCT TRIM(area) AS area
       FROM events
      WHERE visibility = 'public'
        AND status NOT IN ('cancelled', 'draft')
        AND area IS NOT NULL
        AND TRIM(area) <> ''
      ORDER BY area`,
  );
  return rows.map((row) => row.area);
}

export interface CreateEventInput {
  id: string;
  code: string;
  name: string;
  type: EventType;
  requiresBib: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  ownerId: number;
  displayMode: DisplayMode;
  visibility: EventVisibility;
  description: string | null;
  location: string | null;
  area: string | null;
  activityType: ActivityType | null;
  level: RiderLevel | null;
  organizerGroup: string | null;
  requiresApproval: boolean;
  /** The status the event is created in, and whether that status counts as active. */
  status: EventStatus;
  isActive: boolean;
  /** null for any of these means "leave the column default alone" — see the COALESCEs below. */
  showEventInfo: boolean | null;
  showParticipants: boolean | null;
  showRoute: boolean | null;
  showLiveLocations: boolean | null;
  showHistoryLocations: boolean | null;
  showResults: boolean | null;
}

/** The caller picks the starting status (POST /events defaults to "published" — this product
 * has no draft workflow) and the matching is_active; the two stay in lockstep because
 * event.service.ts derives isActive from status with isActiveForStatus. */
export async function insertEvent(input: CreateEventInput): Promise<Event> {
  try {
    const row = await queryOne<EventRow>(
      // The COALESCE defaults repeat sql/002-events-podium.sql's column defaults on purpose: an
      // explicit INSERT column list cannot fall back to DEFAULT per-row, and the caller passes
      // null for anything the create form did not ask about.
      `INSERT INTO events
        (id, code, name, type, requires_bib, starts_at, ends_at, is_active,
         owner_id, display_mode, status, visibility, description, location, area, requires_approval,
         show_event_info, show_participants, show_route,
         show_live_locations, show_history_locations, show_results,
         activity_type, level, organizer_group)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
              COALESCE($17, TRUE), COALESCE($18, FALSE), COALESCE($19, TRUE),
              COALESCE($20, FALSE), COALESCE($21, FALSE), COALESCE($22, TRUE),
              $23, $24, $25)
      RETURNING *`,
      [
        input.id,
        input.code,
        input.name,
        input.type,
        input.requiresBib,
        input.startsAt,
        input.endsAt,
        input.isActive,
        input.ownerId,
        input.displayMode,
        input.status,
        input.visibility,
        input.description,
        input.location,
        input.area,
        input.requiresApproval,
        input.showEventInfo,
        input.showParticipants,
        input.showRoute,
        input.showLiveLocations,
        input.showHistoryLocations,
        input.showResults,
        input.activityType,
        input.level,
        input.organizerGroup,
      ],
    );
    if (!row) throw new Error("insertEvent returned no row");
    return mapEvent(row);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;

    // Legacy local schema fallback (before activity_type/level/organizer_group existed).
    logger.warn({ err }, "events profile columns missing; inserting event with legacy columns");

    const row = await queryOne<EventRow>(
      `INSERT INTO events
          (id, code, name, type, requires_bib, starts_at, ends_at, is_active,
           owner_id, display_mode, status, visibility, description, location, area, requires_approval,
           show_event_info, show_participants, show_route,
           show_live_locations, show_history_locations, show_results)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
          COALESCE($17, TRUE), COALESCE($18, FALSE), COALESCE($19, TRUE),
          COALESCE($20, FALSE), COALESCE($21, FALSE), COALESCE($22, TRUE))
        RETURNING *`,
      [
        input.id,
        input.code,
        input.name,
        input.type,
        input.requiresBib,
        input.startsAt,
        input.endsAt,
        input.isActive,
        input.ownerId,
        input.displayMode,
        input.status,
        input.visibility,
        input.description,
        input.location,
        input.area,
        input.requiresApproval,
        input.showEventInfo,
        input.showParticipants,
        input.showRoute,
        input.showLiveLocations,
        input.showHistoryLocations,
        input.showResults,
      ],
    );
    if (!row) throw new Error("insertEvent legacy fallback returned no row");
    return mapEvent(row);
  }
}

export interface UpdateEventInput {
  name?: string;
  type?: EventType;
  requiresBib?: boolean;
  startsAt?: Date | null;
  endsAt?: Date | null;
  displayMode?: DisplayMode;
  visibility?: EventVisibility;
  /** undefined = leave alone; null = clear it; a string = set it. See the CASE in updateEvent —
   *  COALESCE cannot express "clear", which is why this one column is not written like the rest. */
  description?: string | null;
  location?: string;
  area?: string;
  showEventInfo?: boolean;
  showParticipants?: boolean;
  showRoute?: boolean;
  showLiveLocations?: boolean;
  showHistoryLocations?: boolean;
  showResults?: boolean;
  requiresApproval?: boolean;
  activityType?: ActivityType;
  level?: RiderLevel;
  /** undefined = keep; null = clear (back to showing the creator's own name); a string sets it. */
  organizerGroup?: string | null;
  /** Handled by updateEventCountryRegion, NOT the updateEvent SQL below. undefined = leave
   *  alone; a value sets it; region null clears it. */
  country?: string;
  region?: string | null;
  /** Handled by updateEventElevationGain, NOT the updateEvent SQL below — it is listed here
   *  only so the service can pass the parsed body straight through. undefined = leave alone,
   *  null = clear. */
  elevationGainM?: number | null;
  /** Handled by updateEventMeetingPoint, NOT the updateEvent SQL below. undefined = leave alone;
   *  null = clear the override (fall back to the route's start point); a value sets it. Never
   *  touches the route/GPX. */
  meetingPoint?: { lat: number; lon: number } | null;
  /** Handled by updateEventMeetingInstructions. undefined = leave alone, null or "" = clear. */
  meetingInstructions?: string | null;
  /** Handled by updateEventAutomation (queries/automation.queries.ts). */
  autoStart?: boolean;
  autoFinishAt?: Date | null;
  autoFinishAfterMin?: number | null;
  /** Handled by updateEventInvitationConfig (sql/062). undefined = leave alone; null = reset to automatic. */
  invitationConfig?: Record<string, unknown> | null;
  /** PROMOTE (sql/053) — written by the service via updateEventPromoteOnly, not by updateEvent. */
  promoteOnly?: boolean;
  /** PROMOTE message (sql/055) — written via updateEventPromoteMessage. undefined = keep; null = clear. */
  promoteRegistrationMessage?: string | null;
  /** Chat on/off (sql/056) — written via updateEventChatEnabled. undefined = keep. */
  chatEnabled?: boolean;
  /** Completion medal (sql/061) — written via updateEventMedalConfig. undefined = keep. */
  medalEnabled?: boolean;
  medalText?: string | null;
  medalColorId?: string | null;
  medalStyleId?: string | null;
  /** Handled by updateEventRidePlan, NOT the updateEvent SQL below. undefined = leave alone;
   *  a value (null included, for duration/restStops/expectedParticipants) = set it. */
  durationMin?: number | null;
  restStops?: number | null;
  isAccessible?: boolean;
  hasSupportVehicle?: boolean;
  autoCheckIn?: boolean;
  expectedParticipants?: number | null;
  terrainGrade?: number | null;
  routeDifficulty?: Event["routeDifficulty"];
  season?: Event["season"];
  shade?: Event["shade"];
  /** Handled by updateEventRideImage, NOT the updateEvent SQL below. undefined = leave alone;
   *  null = clear the chosen image; a value (validated against RIDE_IMAGE_KEYS by the schema)
   *  sets it. */
  rideImageKey?: string | null;
}

/**
 * Partial update — COALESCE keeps the stored value for anything the caller left out.
 *
 * `description` is the one exception and is written with a CASE instead: it is the only column
 * here a caller can legitimately want to set back to nothing, and COALESCE cannot tell "clear
 * this" from "I did not mention it".
 */
export async function updateEvent(eventId: string, input: UpdateEventInput): Promise<Event | null> {
  const rows = await query<EventRow>(
    `UPDATE events
        SET name = COALESCE($2, name),
            type = COALESCE($3, type),
            requires_bib = COALESCE($4, requires_bib),
            starts_at = COALESCE($5, starts_at),
            ends_at = COALESCE($6, ends_at),
            display_mode = COALESCE($7, display_mode),
            visibility = COALESCE($8, visibility),
            -- NOT COALESCE, unlike every other column here. COALESCE reads null as "the
            -- caller left this out", which makes clearing a description impossible: the old
            -- text is restored and comes back on the next load. $23 carries whether the key was
            -- present at all, so an explicit null means clear and an absent key means keep.
            description = CASE WHEN $23::boolean THEN $9 ELSE description END,
            location = COALESCE($10, location),
            area = COALESCE($11, area),
            show_event_info = COALESCE($12, show_event_info),
            show_participants = COALESCE($13, show_participants),
            show_route = COALESCE($14, show_route),
            show_live_locations = COALESCE($15, show_live_locations),
            show_history_locations = COALESCE($16, show_history_locations),
            show_results = COALESCE($17, show_results),
            requires_approval = COALESCE($18, requires_approval),
            activity_type = COALESCE($19, activity_type),
            level = COALESCE($20, level),
            -- Clearable like description: null must be able to mean "back to the creator's name".
            organizer_group = CASE WHEN $22::boolean THEN $21 ELSE organizer_group END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      eventId,
      input.name ?? null,
      input.type ?? null,
      input.requiresBib ?? null,
      input.startsAt ?? null,
      input.endsAt ?? null,
      input.displayMode ?? null,
      input.visibility ?? null,
      input.description ?? null,
      input.location ?? null,
      input.area ?? null,
      input.showEventInfo ?? null,
      input.showParticipants ?? null,
      input.showRoute ?? null,
      input.showLiveLocations ?? null,
      input.showHistoryLocations ?? null,
      input.showResults ?? null,
      input.requiresApproval ?? null,
      input.activityType ?? null,
      input.level ?? null,
      input.organizerGroup ?? null,
      input.organizerGroup !== undefined,
      input.description !== undefined,
    ],
  );
  return rows[0] ? mapEvent(rows[0]) : null;
}

/**
 * Writes events.elevation_gain_m on its own. Kept separate from insertEvent/updateEvent, and
 * guarded against a database that has not had sql/021-events-elevation-gain.sql applied yet, so
 * the core create/edit path never depends on the new column. Pass null to clear the
 * organizer's value (reads then fall back to the attached route's climb, then to nothing).
 */
export async function updateEventElevationGain(
  eventId: string,
  elevationGainM: number | null,
): Promise<void> {
  try {
    await execute("UPDATE events SET elevation_gain_m = $2, updated_at = NOW() WHERE id = $1", [
      eventId,
      elevationGainM,
    ]);
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn(
        { err },
        "events.elevation_gain_m missing — run sql/021-events-elevation-gain.sql",
      );
      return;
    }
    throw err;
  }
}

/**
 * Writes events.ride_image_key on its own. Kept separate from insertEvent/updateEvent, and
 * guarded against a database that has not had sql/051-events-ride-image.sql applied yet, so the
 * core create/edit path never depends on the new column. Pass null to clear the organizer's
 * choice (reads then fall back to the owner-cover / generated-placeholder chain — see
 * app/event-visuals.ts on the client).
 */
export async function updateEventRideImage(
  eventId: string,
  rideImageKey: string | null,
): Promise<void> {
  try {
    await execute("UPDATE events SET ride_image_key = $2, updated_at = NOW() WHERE id = $1", [
      eventId,
      rideImageKey,
    ]);
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.ride_image_key missing — run sql/051-events-ride-image.sql");
      return;
    }
    throw err;
  }
}

/**
 * Writes events.promote_only on its own, guarded against a database without
 * sql/053-events-promote-only.sql so the core create/edit path never depends on the column.
 */
export async function updateEventPromoteOnly(
  eventId: string,
  promoteOnly: boolean,
): Promise<void> {
  try {
    await execute("UPDATE events SET promote_only = $2, updated_at = NOW() WHERE id = $1", [
      eventId,
      promoteOnly,
    ]);
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.promote_only missing — run sql/053-events-promote-only.sql");
      return;
    }
    throw err;
  }
}

/**
 * Writes events.promote_registration_message on its own, guarded against a database without
 * sql/055-events-promote-registration-message.sql. null clears it (the default message shows).
 */
export async function updateEventPromoteMessage(
  eventId: string,
  message: string | null,
): Promise<void> {
  try {
    await execute(
      "UPDATE events SET promote_registration_message = $2, updated_at = NOW() WHERE id = $1",
      [eventId, message],
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn(
        { err },
        "events.promote_registration_message missing — run sql/055-events-promote-registration-message.sql",
      );
      return;
    }
    throw err;
  }
}

/**
 * Writes events.chat_enabled on its own, guarded against a database without
 * sql/056-events-chat-enabled.sql. Only flips the flag: ride_chat_messages is never touched, so
 * turning chat off and on again keeps the history.
 */
export async function updateEventChatEnabled(eventId: string, chatEnabled: boolean): Promise<void> {
  try {
    await execute("UPDATE events SET chat_enabled = $2, updated_at = NOW() WHERE id = $1", [
      eventId,
      chatEnabled,
    ]);
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.chat_enabled missing — run sql/056-events-chat-enabled.sql");
      return;
    }
    throw err;
  }
}

/**
 * Writes the completion-medal switch and dedication (sql/061) on their own, guarded against a
 * database without them. undefined = keep that column as it is. Turning the medal off keeps the
 * dedication, so switching it back on does not make the organizer retype it. Medals already
 * awarded are never touched: they carry their own snapshot (event_medal_awards).
 */
export async function updateEventMedalConfig(
  eventId: string,
  config: {
    medalEnabled?: boolean;
    medalText?: string | null;
    medalColorId?: string | null;
    medalStyleId?: string | null;
  },
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [eventId];
  if (config.medalEnabled !== undefined) {
    params.push(config.medalEnabled);
    sets.push(`medal_enabled = $${params.length}`);
  }
  if (config.medalText !== undefined) {
    params.push(config.medalText);
    sets.push(`medal_text = $${params.length}`);
  }
  if (config.medalColorId !== undefined) {
    params.push(config.medalColorId);
    sets.push(`medal_color_id = $${params.length}`);
  }
  if (config.medalStyleId !== undefined) {
    params.push(config.medalStyleId);
    sets.push(`medal_style_id = $${params.length}`);
  }
  if (sets.length === 0) return;
  try {
    await execute(
      `UPDATE events SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`,
      params,
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.medal_enabled missing — run sql/061-event-medals.sql");
      return;
    }
    throw err;
  }
}

/**
 * Writes events.meeting_lat / meeting_lon as a pair. Kept separate from insertEvent/updateEvent,
 * and guarded against a database that has not had sql/050-events-meeting-point.sql applied yet,
 * so the core create/edit path never depends on the new columns.
 *
 * Pass `null` to clear the override (reads then fall back to the attached route's start point).
 * There is no "set only one" — the pair constraint means both or neither.
 */
export async function updateEventMeetingPoint(
  eventId: string,
  point: { lat: number; lon: number } | null,
): Promise<void> {
  try {
    await execute(
      "UPDATE events SET meeting_lat = $2, meeting_lon = $3, updated_at = NOW() WHERE id = $1",
      [eventId, point?.lat ?? null, point?.lon ?? null],
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn(
        { err },
        "events.meeting_lat/meeting_lon missing — run sql/050-events-meeting-point.sql",
      );
      return;
    }
    throw err;
  }
}

/**
 * Writes events.invitation_config (sql/062). Own statement, so the core edit path never depends
 * on the column. `null` clears every customization (the invitation is automatic again).
 *
 * A database WITHOUT the column is an explicit 503, never a silent success: the organizer must
 * not be told their design was saved when it was dropped. (Reads stay tolerant — a missing
 * column simply reads as null, i.e. automatic.)
 */
export async function updateEventInvitationConfig(
  eventId: string,
  config: Record<string, unknown> | null,
): Promise<void> {
  try {
    await execute(
      "UPDATE events SET invitation_config = $2::jsonb, updated_at = NOW() WHERE id = $1",
      [eventId, config === null ? null : JSON.stringify(config)],
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.error({ err }, "events.invitation_config missing — run sql/062-event-invitation-config.sql");
      throw new ApiError(503, "Saving invitation designs isn't available yet. Your invitation still works automatically.");
    }
    throw err;
  }
}

/**
 * The column name out of a 42703 raised by an UPDATE/INSERT target list, which Postgres words
 * as `column "expected_participants" of relation "events" does not exist`.
 *
 * Quoted form only, and on purpose: that is the shape transformUpdateTargetList produces. The
 * other 42703 wording — `column e.region does not exist`, from a SELECT list — names an alias
 * this function must never mistake for a column, so it deliberately does not match.
 */
function missingColumnName(err: { message?: string }): string | null {
  return /column "([^"]+)" of relation/i.exec(err.message ?? "")?.[1] ?? null;
}

/**
 * One additive UPDATE over events columns a given database may not have yet, writing every
 * column it DOES have.
 *
 * ⚠ WHY THE RETRY LOOP, AND WHY IT IS NOT AN OPTIMISATION
 *   These writers set several columns in one statement, and Postgres rejects the WHOLE
 *   statement for a single unknown column (42703). One try/catch around the batch therefore
 *   threw away every other column with it — silently, because the guard warns and returns so
 *   the PATCH still answers 200.
 *
 *   That is not hypothetical. A live database missing only events.expected_participants
 *   (sql/028) discarded duration_min, rest_stops, is_accessible AND has_support_vehicle on
 *   every single ride edit: the organizer set an estimated ride time, saved, got no error, and
 *   the ride page and every card kept showing "soon". The log said
 *   `events ride-plan columns missing` and named a column nobody had asked about.
 *
 *   So: drop only the column the error names, retry with the rest, and the four columns the
 *   database has are written. Each pass either returns or strictly shrinks `columns`, so this
 *   terminates in at most one attempt per column.
 *
 * Degrading rather than throwing is kept — the callers' whole reason for existing is that the
 * core create/edit path must not depend on a new column — but `hint` now reaches the log once
 * per genuinely absent column, naming that column, instead of once per batch naming all of them.
 */
async function updateEventColumns(
  eventId: string,
  columns: { column: string; value: unknown }[],
  hint: string,
): Promise<void> {
  let remaining = columns;

  while (remaining.length > 0) {
    const sets = remaining.map((c, i) => `${c.column} = $${i + 2}`);
    const values = [eventId, ...remaining.map((c) => c.value)];
    try {
      await execute(
        `UPDATE events SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`,
        values,
      );
      return;
    } catch (err) {
      if (!isMissingColumnError(err)) throw err;

      const absent = missingColumnName(err);
      const next = absent ? remaining.filter((c) => c.column !== absent) : remaining;
      // A 42703 naming nothing we are writing — an alias, a trigger, a column in some other
      // relation. There is nothing to drop, so stop instead of retrying the same statement.
      if (next.length === remaining.length) {
        logger.warn({ err, eventId, columns: remaining.map((c) => c.column) }, hint);
        return;
      }
      logger.warn(
        { err, eventId, missingColumn: absent, stillWriting: next.map((c) => c.column) },
        hint,
      );
      remaining = next;
    }
  }

  if (columns.length > 0) {
    logger.warn({ eventId, columns: columns.map((c) => c.column) }, hint);
  }
}

/**
 * Writes events.country / events.region on their own — same pattern as updateEventElevationGain
 * (own columns, own guarded statement), so create/edit never depends on sql/030-country.sql
 * having run. Each key: `undefined` leaves it; a string sets it; `null` clears `region` only
 * (country is never cleared — it always resolves to a real code). Builds the SET list from the
 * keys the caller passed so a partial edit never wipes the other.
 *
 * `country` (sql/030) and `region` (sql/032) arrived in SEPARATE migrations, so a database can
 * genuinely have one without the other — which is exactly the case updateEventColumns exists
 * for. Before it, a database with country but no region silently dropped BOTH on every edit
 * that sent them, and the client always sends both.
 */
export async function updateEventCountryRegion(
  eventId: string,
  input: { country?: string; region?: string | null },
): Promise<void> {
  const columns: { column: string; value: unknown }[] = [];
  if (input.country !== undefined) columns.push({ column: "country", value: input.country });
  if (input.region !== undefined) columns.push({ column: "region", value: input.region });

  await updateEventColumns(
    eventId,
    columns,
    "events country/region column missing — run sql/030-country.sql and sql/032-events-region.sql",
  );
}

/**
 * Writes the organizer's ride-plan columns (events.duration_min / rest_stops / is_accessible /
 * has_support_vehicle) on their own. Kept separate from insertEvent/updateEvent — exactly like
 * updateEventElevationGain — and guarded against a database that has not had
 * sql/022-event-ride-plan.sql (or sql/024-event-support-vehicle.sql) applied yet, so the core
 * create/edit path never depends on the new columns.
 *
 * Each key: `undefined` means "leave it alone"; any other value (null included, for
 * duration_min / rest_stops) is written as given. Builds the SET list from only the keys the
 * caller actually passed, so a partial PATCH never clears a field it did not mention.
 *
 * ⚠ THE FIVE COLUMNS COME FROM THREE DIFFERENT MIGRATIONS — sql/022 (duration_min, rest_stops,
 * is_accessible), sql/024 (has_support_vehicle) and sql/028 (expected_participants) — so a
 * database can have some and not others, and the client sends all five on every edit. They are
 * written through updateEventColumns for that reason; read its header before making this one
 * statement again.
 */
export async function updateEventRidePlan(
  eventId: string,
  input: {
    durationMin?: number | null;
    restStops?: number | null;
    isAccessible?: boolean;
    hasSupportVehicle?: boolean;
    autoCheckIn?: boolean;
    expectedParticipants?: number | null;
    terrainGrade?: number | null;
    routeDifficulty?: Event["routeDifficulty"];
    season?: Event["season"];
    shade?: Event["shade"];
  },
): Promise<void> {
  const columns: { column: string; value: unknown }[] = [];
  if (input.durationMin !== undefined) {
    columns.push({ column: "duration_min", value: input.durationMin });
  }
  if (input.restStops !== undefined) {
    columns.push({ column: "rest_stops", value: input.restStops });
  }
  if (input.isAccessible !== undefined) {
    columns.push({ column: "is_accessible", value: input.isAccessible });
  }
  if (input.hasSupportVehicle !== undefined) {
    columns.push({ column: "has_support_vehicle", value: input.hasSupportVehicle });
  }
  if (input.expectedParticipants !== undefined) {
    columns.push({ column: "expected_participants", value: input.expectedParticipants });
  }
  // Rides here, not in its own writer, precisely BECAUSE updateEventColumns drops only the
  // column a 42703 names: on a database without sql/038 the other five are still written and
  // just the grade is skipped. A separate writer would have been a second round trip for no gain.
  if (input.terrainGrade !== undefined) {
    columns.push({ column: "terrain_grade", value: input.terrainGrade });
  }
  // Same reasoning: sql/040 not having run skips only this column, never the rest of the plan.
  if (input.autoCheckIn !== undefined) {
    columns.push({ column: "auto_check_in", value: input.autoCheckIn });
  }
  // sql/041 — mtb / gravel track descriptors. null clears, undefined leaves alone.
  if (input.routeDifficulty !== undefined) {
    columns.push({ column: "route_difficulty", value: input.routeDifficulty });
  }
  if (input.season !== undefined) columns.push({ column: "season", value: input.season });
  if (input.shade !== undefined) columns.push({ column: "shade", value: input.shade });

  await updateEventColumns(
    eventId,
    columns,
    "events ride-plan column missing — run sql/022-event-ride-plan.sql, sql/024-event-support-vehicle.sql, sql/028-events-expected-participants.sql, sql/038-event-terrain-grade.sql, sql/040-auto-check-in.sql and sql/041-event-trail-metadata.sql",
  );
}

/**
 * Stamps where this ride's track came from — see sql/025-track-copy-lineage.sql.
 *
 * Kept separate from insertEvent/updateEvent for the same two reasons updateEventRidePlan is:
 * the create path must not depend on a column that may not exist yet, and a missing column here
 * must degrade rather than fail. If sql/025 has not been applied, this warns and returns — the
 * track still attaches, the lineage just does not persist. Nothing a rider did is lost.
 *
 * `sourceEventId` is null for a track picked from Find Tracks: no source ride exists in that
 * flow, and null is the honest answer rather than a fabricated id.
 */
export async function updateEventCopiedFrom(
  eventId: string,
  sourceEventId: string | null,
  routeId: number,
): Promise<void> {
  try {
    await execute(
      `UPDATE events
          SET copied_from_event_id = $2,
              copied_from_route_id = $3,
              updated_at = NOW()
        WHERE id = $1`,
      [eventId, sourceEventId, routeId],
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn(
        { err, eventId },
        "events lineage columns missing — run sql/025-track-copy-lineage.sql",
      );
      return;
    }
    throw err;
  }
}

/**
 * Link groups — the 2-3 rides that are shared under one /share link (sql/037).
 *
 * WHY ONE FUNCTION AND NOT "add" / "remove"
 *   The organizer's sheet submits the membership it is showing, so every save is a REPLACE:
 *   some rides join the group, some previously in it drop out, and both must land together or
 *   neither should. Splitting that into two exported calls would let a caller commit half of
 *   it — a ride released from its old group while the new group was never stamped.
 *
 *   `clearIds` and `assignIds` are therefore disjoint sets decided by the service, and both
 *   statements run inside one BEGIN/COMMIT.
 *
 * DISSOLVING is `assignIds: []` with the whole membership in `clearIds` — a group of one is
 * not a group, so the service passes the last remaining ride here too.
 *
 * WHY THIS DEGRADES INSTEAD OF THROWING (same reason as updateEventCopiedFrom above)
 *   events.link_group_id may not exist yet. A 42703 means only that sql/037 has not been run:
 *   connecting rides is unavailable, every ride keeps sharing on its own, and nothing a rider
 *   or an organizer did is lost. Returns false so the service can answer honestly rather than
 *   reporting a save that did not happen.
 */
export async function applyEventLinkGroup(input: {
  clearIds: string[];
  assignIds: string[];
  linkGroupId: string;
}): Promise<boolean> {
  const { clearIds, assignIds, linkGroupId } = input;
  if (clearIds.length === 0 && assignIds.length === 0) return true;

  try {
    await withTransaction(async (tx) => {
      // Released first: a ride moving from one group to another must not be stamped and then
      // cleared by its own id appearing in both lists. The service keeps them disjoint, and
      // this order means a bug there fails closed (ungrouped) rather than half-grouped.
      if (clearIds.length > 0) {
        await tx.query(
          "UPDATE events SET link_group_id = NULL, updated_at = NOW() WHERE id = ANY($1::uuid[])",
          [clearIds],
        );
      }
      if (assignIds.length > 0) {
        await tx.query(
          "UPDATE events SET link_group_id = $2, updated_at = NOW() WHERE id = ANY($1::uuid[])",
          [assignIds, linkGroupId],
        );
      }
    });
    return true;
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn(
        { err, clearIds, assignIds, missingColumn: "link_group_id" },
        "events.link_group_id missing — run sql/037-event-link-groups.sql",
      );
      return false;
    }
    throw err;
  }
}

/**
 * Every ride currently in one link group, oldest start first — the share endpoint's only read.
 *
 * `SELECT *`, like every other event read here, so the row carries whatever columns this
 * database has. Ordering by starts_at is what puts the chooser's cards in the order the day
 * actually runs; NULLS LAST is defensive only, since the service refuses to group a ride with
 * no start time.
 *
 * Returns [] rather than throwing when sql/037 has not been applied: a database with no such
 * column has no groups, which is exactly what an empty list says.
 */
export async function selectEventsByLinkGroup(linkGroupId: string): Promise<Event[]> {
  try {
    const rows = await query<EventRow>(
      `SELECT * FROM events
        WHERE link_group_id = $1
        ORDER BY starts_at ASC NULLS LAST, created_at ASC`,
      [linkGroupId],
    );
    return rows.map(mapEvent);
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.link_group_id missing — run sql/037-event-link-groups.sql");
      return [];
    }
    throw err;
  }
}

/**
 * Resolve several codes in one round trip — the /share/<codeA>-<codeB> link's entry point.
 *
 * Deliberately NOT filtered on is_active, unlike selectActiveEventByCode: a share link is read
 * long after the ride it names, and the chooser's own rules decide what to do with a finished
 * or cancelled member. Filtering here would make a group silently shrink for the wrong reason.
 */
export async function selectEventsByCodes(codes: string[]): Promise<Event[]> {
  if (codes.length === 0) return [];
  const rows = await query<EventRow>("SELECT * FROM events WHERE code = ANY($1)", [codes]);
  return rows.map(mapEvent);
}

/** Pause/resume only ever touches this one column — general edits are locked out while live. */
export async function updateEventPaused(eventId: string, isPaused: boolean): Promise<Event | null> {
  const rows = await query<EventRow>(
    "UPDATE events SET is_paused = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
    [eventId, isPaused],
  );
  return rows[0] ? mapEvent(rows[0]) : null;
}

/** Keeps is_active in step with status — the application's job, per plan/02-database-schema.md. */
export async function updateEventStatus(
  eventId: string,
  status: EventStatus,
  isActive: boolean,
  finishedAt: Date | null,
): Promise<Event | null> {
  const rows = await query<EventRow>(
    `UPDATE events SET status = $2, is_active = $3, finished_at = $4, updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [eventId, status, isActive, finishedAt],
  );
  return rows[0] ? mapEvent(rows[0]) : null;
}

/**
 * Stamp the moment a ride ACTUALLY went live (sql/048), once: `started_at IS NULL` keeps a
 * pause/resume or a replayed request from moving it. Returns the stored value.
 *
 * Tolerates a database without sql/048 (42703): logged and answered with null, so going live
 * never fails over the missing column — the client then falls back to the planned start.
 */
export async function markEventStarted(eventId: string): Promise<Date | null> {
  try {
    const rows = await query<{ started_at: Date | null }>(
      `UPDATE events SET started_at = COALESCE(started_at, NOW())
        WHERE id = $1
        RETURNING started_at`,
      [eventId],
    );
    return rows[0]?.started_at ?? null;
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    logger.warn({ err, eventId }, "events.started_at missing — run sql/048-events-started-at.sql");
    return null;
  }
}

/** Statuses an event can still be in while its ride is in the past. Mirrors ONGOING_STATUSES in
 *  event.service.ts (computeEffectiveStatus) — drafts and cancelled rides are never "rides". */
export const AUTO_FINISHABLE_STATUSES = ["published", "registration_open", "ready", "live"];

export interface AutoFinishCandidate {
  id: string;
  status: EventStatus;
  /** When the ride actually ended (or, with no end time, started) — becomes finished_at. */
  rideEndedAt: Date;
}

/**
 * Rides whose end time (or start time, when no end was set) is more than `graceHours` ago and
 * that nobody ever finished. Oldest first, bounded, so the first sweep after this ships works
 * through a backlog of old rides in batches instead of one enormous burst.
 */
export async function selectEventsDueForAutoFinish(
  graceHours: number,
  limit: number,
): Promise<AutoFinishCandidate[]> {
  const rows = await query<{ id: string; status: EventStatus; ride_ended_at: Date }>(
    `SELECT id, status, COALESCE(ends_at, starts_at) AS ride_ended_at
       FROM events
      WHERE status = ANY($1::text[])
        AND COALESCE(ends_at, starts_at) < NOW() - make_interval(hours => $2)
      ORDER BY COALESCE(ends_at, starts_at) ASC
      LIMIT $3`,
    [AUTO_FINISHABLE_STATUSES, graceHours, limit],
  );
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    rideEndedAt: row.ride_ended_at,
  }));
}

/**
 * Finish one ride on the sweeper's behalf. The status guard makes it race-safe: if the organizer
 * finished (or cancelled) it between the SELECT and now, no row matches and this returns false,
 * so the caller skips the finish hook instead of running it twice.
 */
export async function autoFinishEvent(eventId: string, finishedAt: Date): Promise<boolean> {
  const affected = await execute(
    `UPDATE events
        SET status = 'finished', is_active = FALSE, finished_at = $2, updated_at = NOW()
      WHERE id = $1 AND status = ANY($3::text[])`,
    [eventId, finishedAt, AUTO_FINISHABLE_STATUSES],
  );
  return affected > 0;
}

/**
 * Whether anyone actually rode this ride: a raw GPS point from any of its riders, or a saved
 * line (participant_tracks outlives location_points, which is purge-eligible). Used to tell an
 * auto-finished ride nobody rode — which its organizer may reopen with a new date — from a real
 * one.
 */
export async function eventHasRecordedRiding(eventId: string): Promise<boolean> {
  const row = await queryOne<{ ridden: boolean }>(
    `SELECT (EXISTS (SELECT 1 FROM location_points lp
                       JOIN event_participants ep ON ep.id = lp.participant_id
                      WHERE ep.event_id = $1)
          OR EXISTS (SELECT 1 FROM participant_tracks pt WHERE pt.event_id = $1)) AS ridden`,
    [eventId],
  );
  return row?.ridden === true;
}

/** Codes already handed out for a given DDMMYYYY prefix, so the next suffix can be picked. */
export async function selectEventCodesWithPrefix(prefix: string): Promise<string[]> {
  const rows = await query<{ code: string }>("SELECT code FROM events WHERE code LIKE $1", [
    `${prefix}%`,
  ]);
  return rows.map((row) => row.code);
}

/**
 * Idempotent join. A repeat join keeps the existing row — so `participantId` never changes
 * under the app — updates the bib only when a new one was supplied, and clears left_at.
 * `initialStatus` only takes effect on the INSERT branch: a repeat join must never un-approve
 * (or re-pend) someone by overwriting their existing registration_status.
 */
export async function upsertParticipant(input: {
  eventId: string;
  userId: number;
  bib: string | undefined;
  initialStatus: RegistrationStatus;
}): Promise<EventParticipant> {
  const row = await queryOne<EventParticipantRow>(
    `INSERT INTO event_participants (event_id, user_id, bib, registration_status)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (event_id, user_id)
      DO UPDATE SET bib = COALESCE($3, event_participants.bib), left_at = NULL
      RETURNING *`,
    [input.eventId, input.userId, input.bib ?? null, input.initialStatus],
  );
  if (!row) throw new Error("upsertParticipant returned no row");
  return mapParticipant(row);
}

/**
 * Start-list occupancy, split the way the capacity rule needs it (see
 * authz/participant-capacity.ts): `approved` = registration_status in ('registered','approved'),
 * `pending` = 'waiting_approval', both with left_at IS NULL. Rejected / left riders are excluded.
 * Plain read — the concurrency-safe path is insertParticipantIfRoom.
 */
export async function countJoinedParticipants(
  eventId: string,
): Promise<{ approved: number; pending: number }> {
  const row = await queryOne<{ approved: string; pending: string }>(
    `SELECT
        COUNT(*) FILTER (
          WHERE registration_status IN ('registered', 'approved') AND left_at IS NULL
        )::text AS approved,
        COUNT(*) FILTER (
          WHERE registration_status = 'waiting_approval' AND left_at IS NULL
        )::text AS pending
       FROM event_participants
      WHERE event_id = $1`,
    [eventId],
  );
  return { approved: Number(row?.approved ?? 0), pending: Number(row?.pending ?? 0) };
}

/**
 * The concurrency-safe join write. A per-event advisory lock (held to end of transaction)
 * serialises concurrent joins for the same event, so two riders cannot both pass the capacity
 * check and land on a full list.
 *
 * A rider who already has a row holds a slot: their join is idempotent and skips the capacity
 * check entirely (bib is updated if a new one was given, left_at is cleared). Only a genuinely
 * new rider is counted against `maxParticipants`.
 */
export async function insertParticipantIfRoom(input: {
  eventId: string;
  userId: number;
  bib: string | undefined;
  initialStatus: RegistrationStatus;
  maxParticipants: number;
}): Promise<
  | { ok: true; participant: EventParticipant }
  | { ok: false; approved: number; pending: number; limit: number }
> {
  return withTransaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`event-join:${input.eventId}`]);

    const existing = await tx.queryOne<EventParticipantRow>(
      "SELECT * FROM event_participants WHERE event_id = $1 AND user_id = $2",
      [input.eventId, input.userId],
    );
    if (existing) {
      const updated = await tx.queryOne<EventParticipantRow>(
        `UPDATE event_participants
            SET bib = COALESCE($3, bib), left_at = NULL
          WHERE event_id = $1 AND user_id = $2
          RETURNING *`,
        [input.eventId, input.userId, input.bib ?? null],
      );
      if (!updated) throw new Error("insertParticipantIfRoom: update returned no row");
      return { ok: true, participant: mapParticipant(updated) };
    }

    const countRow = await tx.queryOne<{ approved: string; pending: string }>(
      `SELECT
          COUNT(*) FILTER (
            WHERE registration_status IN ('registered', 'approved') AND left_at IS NULL
          )::text AS approved,
          COUNT(*) FILTER (
            WHERE registration_status = 'waiting_approval' AND left_at IS NULL
          )::text AS pending
         FROM event_participants
        WHERE event_id = $1`,
      [input.eventId],
    );
    const approved = Number(countRow?.approved ?? 0);
    const pending = Number(countRow?.pending ?? 0);
    if (approved + pending >= input.maxParticipants) {
      return { ok: false, approved, pending, limit: input.maxParticipants };
    }

    const inserted = await tx.queryOne<EventParticipantRow>(
      `INSERT INTO event_participants (event_id, user_id, bib, registration_status)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (event_id, user_id)
        DO UPDATE SET bib = COALESCE($3, event_participants.bib), left_at = NULL
        RETURNING *`,
      [input.eventId, input.userId, input.bib ?? null, input.initialStatus],
    );
    if (!inserted) throw new Error("insertParticipantIfRoom: insert returned no row");
    return { ok: true, participant: mapParticipant(inserted) };
  });
}

export async function selectParticipantForUser(
  participantId: number,
  userId: number,
): Promise<EventParticipant | null> {
  const row = await queryOne<EventParticipantRow>(
    "SELECT * FROM event_participants WHERE id = $1 AND user_id = $2",
    [participantId, userId],
  );
  return row ? mapParticipant(row) : null;
}

/** The viewer's own participation row, if any — drives the Register button and viewer tiering. */
/**
 * The rider leaves: stamp left_at on their own participant row.
 *
 * The exact inverse of upsertParticipant's `left_at = NULL` on re-join, which is why it sits
 * next to it — the pair has to stay readable as one story. Scoped by user_id as well as by id
 * so a mistaken caller cannot end someone else's participation; the service checks the
 * capability, this makes the SQL itself unable to do the wrong thing.
 *
 * Deliberately does NOT touch registration_status. Leaving is not being rejected, and a rider
 * who leaves and re-joins must come back to the status they had, not to a refusal.
 *
 * Idempotent: `AND left_at IS NULL` means a second call affects no row and reports false,
 * rather than moving the timestamp forward every time someone taps twice.
 */
export async function markParticipantLeft(participantId: number, userId: number): Promise<boolean> {
  const affected = await execute(
    `UPDATE event_participants
        SET left_at = NOW()
      WHERE id = $1 AND user_id = $2 AND left_at IS NULL`,
    [participantId, userId],
  );
  return affected > 0;
}

export async function selectParticipantByEventAndUser(
  eventId: string,
  userId: number,
): Promise<EventParticipant | null> {
  const row = await queryOne<EventParticipantRow>(
    `SELECT * FROM event_participants
      WHERE event_id = $1 AND user_id = $2
      ORDER BY
        CASE registration_status
          WHEN 'approved' THEN 1
          WHEN 'registered' THEN 2
          WHEN 'waiting_approval' THEN 3
          WHEN 'rejected' THEN 4
          ELSE 5
        END,
        CASE WHEN left_at IS NULL THEN 0 ELSE 1 END,
        joined_at DESC,
        id DESC
      LIMIT 1`,
    [eventId, userId],
  );
  return row ? mapParticipant(row) : null;
}

export interface LocationPointInput {
  lat: number;
  lng: number;
  accuracy?: number;
  recordedAt: Date;
  emergency: boolean;
}

/**
 * One statement for the whole batch (up to 200 points), not one per point. The arrays are
 * bound as five parameters and expanded by UNNEST, so the SQL text is identical for a
 * batch of 1 and a batch of 200 and the plan is cached.
 *
 * `recorded_at` is the device's own GPS time. It is stored exactly as sent — a batch that
 * waited out a dead zone must keep the time the rider was actually there.
 */
export async function insertLocationPoints(
  participantId: number,
  points: LocationPointInput[],
): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO location_points (participant_id, lat, lng, accuracy, recorded_at, emergency)
      SELECT $1, point.lat, point.lng, point.accuracy, point.recorded_at, point.emergency
        FROM UNNEST($2::double precision[], $3::double precision[], $4::double precision[],
                    $5::timestamptz[], $6::boolean[])
          AS point(lat, lng, accuracy, recorded_at, emergency)
      RETURNING id`,
    [
      participantId,
      points.map((point) => point.lat),
      points.map((point) => point.lng),
      points.map((point) => point.accuracy ?? null),
      points.map((point) => point.recordedAt),
      points.map((point) => point.emergency),
    ],
  );
  return rows.length;
}

// ---------------------------------------------------------------------------------------
// participant_last_location — where everyone is right now. See sql/005-tracking.sql.
// ---------------------------------------------------------------------------------------

interface ParticipantLastLocationRow {
  event_id: string;
  participant_id: number;
  recorded_at: Date | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  emergency: boolean;
  distance_travelled_km: number | null;
  updated_at: Date;
}

function mapLastLocation(row: ParticipantLastLocationRow): ParticipantLastLocation {
  return {
    eventId: row.event_id,
    participantId: row.participant_id,
    recordedAt: row.recorded_at,
    lat: row.lat,
    lng: row.lng,
    accuracy: row.accuracy,
    emergency: row.emergency,
    distanceTravelledKm: row.distance_travelled_km,
    updatedAt: row.updated_at,
  };
}

/** The rider's current position, used to compute the distance delta before each upsert. */
export async function selectLastLocation(
  eventId: string,
  participantId: number,
): Promise<ParticipantLastLocation | null> {
  const row = await queryOne<ParticipantLastLocationRow>(
    "SELECT * FROM participant_last_location WHERE event_id = $1 AND participant_id = $2",
    [eventId, participantId],
  );
  return row ? mapLastLocation(row) : null;
}

/**
 * GET /:eventId/live reads only this table (sql/005-tracking.sql). `participantIds === null`
 * means unrestricted (the owner); a non-null array is the caller's already-clamped selection.
 */
export async function selectLastLocationsForEvent(
  eventId: string,
  participantIds: number[] | null,
): Promise<ParticipantLastLocation[]> {
  const rows = await query<ParticipantLastLocationRow>(
    `SELECT * FROM participant_last_location
      WHERE event_id = $1
        AND ($2::bigint[] IS NULL OR participant_id = ANY($2::bigint[]))
      ORDER BY updated_at DESC`,
    [eventId, participantIds],
  );
  return rows.map(mapLastLocation);
}

/**
 * Newer-wins upsert — a batch that arrives late (queued through a dead zone) must never drag
 * a rider's marker backwards. Fire-and-forget: the WHERE clause silently no-ops a stale write,
 * and callers don't need the row back.
 */
export async function upsertParticipantLastLocation(
  eventId: string,
  participantId: number,
  point: { lat: number; lng: number; accuracy?: number; recordedAt: Date; emergency: boolean },
  distanceTravelledKm: number,
): Promise<void> {
  await execute(
    `INSERT INTO participant_last_location
        (event_id, participant_id, recorded_at, lat, lng, accuracy, emergency, distance_travelled_km)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (event_id, participant_id) DO UPDATE
        SET recorded_at = EXCLUDED.recorded_at,
            lat = EXCLUDED.lat,
            lng = EXCLUDED.lng,
            accuracy = EXCLUDED.accuracy,
            emergency = EXCLUDED.emergency,
            distance_travelled_km = EXCLUDED.distance_travelled_km,
            updated_at = NOW()
      WHERE participant_last_location.recorded_at IS NULL
         OR participant_last_location.recorded_at < EXCLUDED.recorded_at`,
    [
      eventId,
      participantId,
      point.recordedAt,
      point.lat,
      point.lng,
      point.accuracy ?? null,
      point.emergency,
      distanceTravelledKm,
    ],
  );
}

/**
 * Undo a ride whose create request failed part-way (event.service.ts createEvent): the ride row
 * plus the only rows createEvent itself adds for it — the owner's event_members row and the
 * organizer's own start-list row. One transaction, so it is all or nothing. Only ever called for
 * a ride that was inserted moments ago by the same request and never returned to anyone.
 */
export async function deleteHalfCreatedEvent(eventId: string): Promise<void> {
  await withTransaction(async (tx) => {
    await tx.query("DELETE FROM event_participants WHERE event_id = $1", [eventId]);
    await tx.query("DELETE FROM event_members WHERE event_id = $1", [eventId]);
    await tx.query("DELETE FROM events WHERE id = $1", [eventId]);
  });
}

/** Writes events.meeting_instructions (sql/064), tolerating a database that lacks the column. */
export async function updateEventMeetingInstructions(
  eventId: string,
  text: string | null,
): Promise<void> {
  try {
    await execute(
      "UPDATE events SET meeting_instructions = $2, updated_at = NOW() WHERE id = $1",
      [eventId, text || null],
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      logger.warn({ err }, "events.meeting_instructions missing — run sql/064");
      return;
    }
    throw err;
  }
}
