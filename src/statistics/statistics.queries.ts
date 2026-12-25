// Rider Statistics — raw facts from the real tables, and the cache built from them.
//
// "COUNTS AS A RIDE" — Phase 1 product decision: event_participants (registered or approved,
// never left) joined to an events row that reached status='finished'. NO requirement that the
// rider's app ever sent a GPS point, and no requirement that anyone marked their individual
// result_status='finished'. Trusting participation is deliberate for now — deeper verification
// (GPS, duration, route matching) is an explicit future improvement, not a Phase 1 gap to close
// silently. See sql/035's header for the cache this feeds.

import { query, type Transaction } from "../db/pool.js";

export interface FinishedRideFacts {
  eventId: string;
  /** Calendar year the ride finished in — EXTRACT(YEAR FROM events.finished_at), never
   *  starts_at (which is when the ride was PLANNED, not when it happened). */
  year: number;
  /** Calendar month (1-12) the ride finished in, UTC — same clock as `year`. */
  month: number;
  /** COALESCE(participant_tracks.distance_km, attached route.distance_km, 0) — measured beats
   *  organizer-declared beats "unknown", never invented beyond that. */
  distanceKm: number;
  /** COALESCE(events.elevation_gain_m, attached route.elevation_m, 0) — there is no per-rider
   *  measured climb anywhere in the schema, so this is always the event's own value, credited
   *  to every finisher alike. An approximation by design, not a bug. */
  elevationM: number;
  /** Real elapsed time from participant_tracks (ended_at - started_at), in hours — null when
   *  the rider has no track. */
  durationHours: number | null;
  /** The organizer's stated ride time (events.duration_min), for a speed/hours estimate when
   *  there is no real GPS duration. */
  organizerDurationMin: number | null;
  /** The event's rider level, the last-resort speed guess when neither a real nor an
   *  organizer-stated duration exists. */
  level: string | null;
}

interface FinishedRideFactsRow {
  event_id: string;
  year: number;
  month: number;
  distance_km: string | number;
  elevation_m: string | number;
  duration_hours: string | number | null;
  organizer_duration_min: number | null;
  level: string | null;
}

/**
 * The live check-in rule (app_flags stats_require_live_checkin + stats_live_checkin_from, sql/039
 * and sql/044): a rider only "did" a ride when they are recorded as having TURNED UP —
 * event_participants.attendance_status 'present' (or 'started').
 *
 * PROSPECTIVE ONLY. The rule applies to rides that STARTED at/after `requireCheckinFrom`; a ride
 * that started earlier counts on registration alone, whatever its attendance says. Auto check-in
 * did not exist for those rides, so demanding it of them would erase real history.
 * COALESCE(starts_at, finished_at) because auto check-in acts in a window around starts_at, so a
 * ride that started before the rollout could never have been checked in automatically.
 * Shared by the facts query, the first-ride lookup and the backfill's ignored-ride report, so
 * they can never disagree about what counts.
 *
 * attendance_status is the app's one definition of "arrived", so this reuses it instead of
 * inferring arrival a second way from GPS points. It is written by whichever of these applies:
 *   - auto check-in (sql/040, src/lib/auto-check-in.ts): the rider's own GPS fix was near the
 *     route start, inside the window around the start time — "clicked live at the place, around
 *     the start time";
 *   - the organizer ticking the rider off by hand (which also lets an organizer fix a rider whose
 *     phone never got a fix).
 * A rider nobody marked stays 'unknown' and does not count for a ride the rule applies to.
 */
export function checkinRuleSql(paramIndex: number): string {
  return `(ep.attendance_status IN ('present', 'started')
            OR COALESCE(e.starts_at, e.finished_at) < $${paramIndex})`;
}

export interface FactsOptions {
  /** Apply the check-in rule above to rides that started at/after this instant. null/undefined =
   *  the rule is off: registration alone counts (Phase 1). */
  requireCheckinFrom?: Date | null;
}

/**
 * A ride the server finished on schedule (sql/065) says nothing about who turned up, so it counts
 * only for a rider with a check-in or their own recorded track. Reads the column through jsonb so
 * it is a no-op on a database without the migration.
 */
export const AUTO_FINISH_EVIDENCE_SQL = `(to_jsonb(e)->>'auto_finished_at' IS NULL
            OR ep.attendance_status IN ('present', 'started')
            OR EXISTS (SELECT 1 FROM participant_tracks own WHERE own.participant_id = ep.id))`;

/** The extra WHERE clause (and its bind values) for the check-in rule — empty when it is off. */
function checkinClause(
  options: FactsOptions,
  paramIndex: number,
): { sql: string; params: unknown[] } {
  const evidence = `\n       AND ${AUTO_FINISH_EVIDENCE_SQL}`;
  return options.requireCheckinFrom
    ? {
        sql: `${evidence}\n       AND ${checkinRuleSql(paramIndex)}`,
        params: [options.requireCheckinFrom],
      }
    : { sql: evidence, params: [] };
}

/** One row per ride this user has "completed" per the rule above. */
export async function selectFinishedRideFactsForUser(
  userId: number,
  options: FactsOptions = {},
): Promise<FinishedRideFacts[]> {
  const checkin = checkinClause(options, 2);
  const rows = await query<FinishedRideFactsRow>(
    `SELECT
        e.id AS event_id,
        EXTRACT(YEAR FROM e.finished_at AT TIME ZONE 'UTC')::int AS year,
        EXTRACT(MONTH FROM e.finished_at AT TIME ZONE 'UTC')::int AS month,
        COALESCE(pt.distance_km, r.distance_km, 0) AS distance_km,
        COALESCE(e.elevation_gain_m, r.elevation_m, 0) AS elevation_m,
        CASE
          WHEN pt.started_at IS NOT NULL AND pt.ended_at IS NOT NULL AND pt.ended_at > pt.started_at
          THEN EXTRACT(EPOCH FROM (pt.ended_at - pt.started_at)) / 3600.0
          ELSE NULL
        END AS duration_hours,
        e.duration_min AS organizer_duration_min,
        e.level AS level
      FROM event_participants ep
      JOIN events e ON e.id = ep.event_id AND e.status = 'finished'
      LEFT JOIN participant_tracks pt ON pt.event_id = e.id AND pt.participant_id = ep.id
      LEFT JOIN LATERAL (
        SELECT r.distance_km, r.elevation_m
          FROM event_routes er
          JOIN routes r ON r.id = er.route_id
         WHERE er.event_id = e.id
         ORDER BY er.created_at DESC
         LIMIT 1
      ) r ON TRUE
     WHERE ep.user_id = $1
       AND ep.registration_status IN ('registered', 'approved')
       AND ep.left_at IS NULL
       AND e.finished_at IS NOT NULL${checkin.sql}`,
    [userId, ...checkin.params],
  );
  return rows.map((row) => ({
    eventId: row.event_id,
    year: row.year,
    month: row.month,
    distanceKm: Number(row.distance_km),
    elevationM: Number(row.elevation_m),
    durationHours: row.duration_hours == null ? null : Number(row.duration_hours),
    organizerDurationMin: row.organizer_duration_min,
    level: row.level,
  }));
}

/**
 * Every rider actually on the start list for one event, with an account to credit — used only
 * by the finish hook (statistics.service.ts's refreshStatsForFinishedEvent) to know whose cache
 * to eagerly recompute. Same registration filter as selectFinishedRideFactsForUser, read the
 * other direction (one event -> its riders, instead of one rider -> their events).
 */
export async function selectFinishedEventParticipantUserIds(eventId: string): Promise<number[]> {
  const rows = await query<{ user_id: number }>(
    `SELECT user_id FROM event_participants
      WHERE event_id = $1 AND user_id IS NOT NULL
        AND registration_status IN ('registered', 'approved')
        AND left_at IS NULL`,
    [eventId],
  );
  return rows.map((row) => row.user_id);
}

/** When the event finished. The finish hook needs it because an AUTO-finished ride is stamped
 *  with the ride's own end time, which can fall in an earlier month than "now". */
export async function selectEventFinishedAt(eventId: string): Promise<Date | null> {
  const rows = await query<{ finished_at: Date | null }>(
    "SELECT finished_at FROM events WHERE id = $1",
    [eventId],
  );
  return rows[0]?.finished_at ?? null;
}

export interface RiderStatsTotals {
  ridesCount: number;
  totalKm: number;
  totalClimbM: number;
  totalHours: number;
  /** null when the rider has no weight_kg set — never a number built on a guessed weight. */
  totalCalories: number | null;
}

interface StatsCacheRow {
  user_id: number;
  year: number;
  country: string | null;
  rides_count: number;
  total_km: string | number;
  total_climb_m: string | number;
  total_hours: string | number;
  total_calories: number | null;
  computed_at: Date;
}

export interface CachedRiderStats extends RiderStatsTotals {
  computedAt: Date;
}

/** `year = 0` is the lifetime row — see sql/035's header for why 0, not NULL. */
export const LIFETIME_YEAR = 0;

export async function selectStatsCache(
  userId: number,
  year: number,
): Promise<CachedRiderStats | null> {
  const rows = await query<StatsCacheRow>(
    `SELECT user_id, year, country, rides_count, total_km, total_climb_m, total_hours,
            total_calories, computed_at
       FROM rider_stats_cache
      WHERE user_id = $1 AND year = $2`,
    [userId, year],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ridesCount: row.rides_count,
    totalKm: Number(row.total_km),
    totalClimbM: Number(row.total_climb_m),
    totalHours: Number(row.total_hours),
    totalCalories: row.total_calories,
    computedAt: row.computed_at,
  };
}

/**
 * Overwrites this rider's cache row for one scope — including a fresh snapshot of their
 * current users.country, so the leaderboard's denormalized country (sql/035's header) never
 * drifts more than one recompute behind the real value. Called after recomputing from the raw
 * tables — never called with a value nobody just derived from them.
 */
export async function upsertStatsCache(
  userId: number,
  year: number,
  country: string | null,
  totals: RiderStatsTotals,
  tx?: Transaction,
): Promise<void> {
  const runner = tx ?? { query };
  await runner.query(
    `INSERT INTO rider_stats_cache
        (user_id, year, country, rides_count, total_km, total_climb_m, total_hours,
         total_calories, computed_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      ON CONFLICT (user_id, year) DO UPDATE
         SET country        = EXCLUDED.country,
             rides_count    = EXCLUDED.rides_count,
             total_km       = EXCLUDED.total_km,
             total_climb_m  = EXCLUDED.total_climb_m,
             total_hours    = EXCLUDED.total_hours,
             total_calories = EXCLUDED.total_calories,
             computed_at    = NOW()`,
    [
      userId,
      year,
      country,
      totals.ridesCount,
      totals.totalKm,
      totals.totalClimbM,
      totals.totalHours,
      totals.totalCalories,
    ],
  );
}

export type PeriodType = "month" | "year";

interface PeriodStatsRow {
  period: string;
  rides_count: number;
  total_km: string | number;
  total_climb_m: string | number;
  total_hours: string | number;
  total_calories: number | null;
  computed_at: Date;
}

/** Cached rows for one rider and period type, keyed by period ('2026-08' / '2026'). */
export async function selectPeriodStats(
  userId: number,
  periodType: PeriodType,
  periods: readonly string[],
): Promise<Map<string, CachedRiderStats>> {
  if (periods.length === 0) return new Map();
  const rows = await query<PeriodStatsRow>(
    `SELECT period, rides_count, total_km, total_climb_m, total_hours, total_calories, computed_at
       FROM rider_period_stats
      WHERE user_id = $1 AND period_type = $2 AND period = ANY($3::text[])`,
    [userId, periodType, periods],
  );
  return new Map(
    rows.map((row) => [
      row.period,
      {
        ridesCount: row.rides_count,
        totalKm: Number(row.total_km),
        totalClimbM: Number(row.total_climb_m),
        totalHours: Number(row.total_hours),
        totalCalories: row.total_calories,
        computedAt: row.computed_at,
      },
    ]),
  );
}

export async function upsertPeriodStats(
  userId: number,
  periodType: PeriodType,
  period: string,
  totals: RiderStatsTotals,
): Promise<void> {
  await query(
    `INSERT INTO rider_period_stats
        (user_id, period_type, period, rides_count, total_km, total_climb_m, total_hours,
         total_calories, computed_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      ON CONFLICT (user_id, period_type, period) DO UPDATE
         SET rides_count    = EXCLUDED.rides_count,
             total_km       = EXCLUDED.total_km,
             total_climb_m  = EXCLUDED.total_climb_m,
             total_hours    = EXCLUDED.total_hours,
             total_calories = EXCLUDED.total_calories,
             computed_at    = NOW()`,
    [
      userId,
      periodType,
      period,
      totals.ridesCount,
      totals.totalKm,
      totals.totalClimbM,
      totals.totalHours,
      totals.totalCalories,
    ],
  );
}

/** The 'YYYY-MM' of this rider's earliest counted ride — the timeline's lower bound. Null when
 *  they have none. Same eligibility as selectFinishedRideFactsForUser, one cheap MIN. */
export async function selectFirstRidePeriod(
  userId: number,
  options: FactsOptions = {},
): Promise<string | null> {
  const checkin = checkinClause(options, 2);
  const rows = await query<{ first: string | null }>(
    `SELECT TO_CHAR(MIN(e.finished_at) AT TIME ZONE 'UTC', 'YYYY-MM') AS first
       FROM event_participants ep
       JOIN events e ON e.id = ep.event_id AND e.status = 'finished'
      WHERE ep.user_id = $1
        AND ep.registration_status IN ('registered', 'approved')
        AND ep.left_at IS NULL
        AND e.finished_at IS NOT NULL${checkin.sql}`,
    [userId, ...checkin.params],
  );
  return rows[0]?.first ?? null;
}

/** Exactly the four National Leaderboard categories, in this order — no Calories (asked for
 *  directly: calories stay on the rider's own personal Statistics screen). */
export type LeaderboardCategory = "rides" | "distanceKm" | "climbM" | "hours";

const LEADERBOARD_COLUMN: Record<LeaderboardCategory, string> = {
  rides: "rides_count",
  distanceKm: "total_km",
  climbM: "total_climb_m",
  hours: "total_hours",
};

export interface LeaderboardRow {
  userId: number;
  displayName: string;
  avatarUrl: string | null;
  avatarType: string | null;
  avatarValue: string | null;
  value: number;
  rank: number;
}

/**
 * Top `limit` riders by `category`, for `year` (LIFETIME_YEAR for all-time) AND `country`, plus
 * — in the SAME query, so ranking is computed exactly once and can never disagree with itself —
 * the caller's own row even when it falls outside that limit. Reads rider_stats_cache directly
 * (this is the query the cache exists for): ranking every rider fresh from the raw tables on
 * every leaderboard view is exactly the repeated-aggregation cost the cache avoids.
 *
 * A rider who has never opened Statistics, or who has no country set, has no ranked row at all
 * — not a wrong rank, just not yet computed / not yet scoped to a country. See
 * statistics.service.ts's ensureCallerFresh for the one guarantee this table does give: the
 * CALLER's own row is always fresh by the time this runs, because the service refreshes it
 * first (only when the caller has a country to rank in).
 */
export async function selectLeaderboard(
  category: LeaderboardCategory,
  year: number,
  country: string,
  callerUserId: number,
  limit = 50,
): Promise<{ top: LeaderboardRow[]; me: LeaderboardRow | null }> {
  const column = LEADERBOARD_COLUMN[category];
  const rows = await query<{
    user_id: number;
    first_name: string | null;
    last_name: string | null;
    nickname: string | null;
    avatar_url: string | null;
    avatar_type: string | null;
    avatar_value: string | null;
    value: string | number | null;
    rank: string;
  }>(
    `WITH ranked AS (
        SELECT
          rsc.user_id,
          rsc.${column} AS value,
          RANK() OVER (ORDER BY rsc.${column} DESC NULLS LAST) AS rank
        FROM rider_stats_cache rsc
       WHERE rsc.year = $1 AND rsc.country = $2 AND rsc.${column} IS NOT NULL
     )
     SELECT
        ranked.user_id,
        u.first_name, u.last_name, u.nickname,
        u.avatar_url, u.avatar_type, u.avatar_value,
        ranked.value,
        ranked.rank
      FROM ranked
      JOIN users u ON u.id = ranked.user_id
     WHERE ranked.rank <= $3 OR ranked.user_id = $4
     ORDER BY ranked.rank ASC`,
    [year, country, limit, callerUserId],
  );

  const toRow = (row: (typeof rows)[number]): LeaderboardRow => ({
    userId: row.user_id,
    displayName:
      [row.first_name, row.last_name].filter(Boolean).join(" ").trim() || row.nickname || "A rider",
    avatarUrl: row.avatar_url,
    avatarType: row.avatar_type,
    avatarValue: row.avatar_value,
    value: Number(row.value ?? 0),
    rank: Number(row.rank),
  });

  const all = rows.map(toRow);
  return {
    top: all.filter((row) => row.rank <= limit),
    me: all.find((row) => row.userId === callerUserId) ?? null,
  };
}
