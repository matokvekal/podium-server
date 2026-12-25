// SQL for optional AUTO START / AUTO FINISH (sql/065) and the event history it writes.

import { execute, query } from "../db/pool.js";
import { isMissingColumnError } from "./event.queries.js";

const STARTABLE = "status IN ('published', 'ready')";
// Counted from when the ride really started, so a late (or early) start keeps its full length.
const FINISH_DUE = `COALESCE(auto_finish_at,
  COALESCE(started_at, starts_at) + auto_finish_after_min * INTERVAL '1 minute')`;
// A fixed time that had already passed when the organizer started the ride is not acted on.
const FINISH_SET = `(auto_finish_after_min IS NOT NULL
  OR (auto_finish_at IS NOT NULL AND (started_at IS NULL OR auto_finish_at > started_at)))`;

export interface DueRide {
  id: string;
  ownerId: number;
  scheduledFor: Date;
}

interface DueRow {
  id: string;
  owner_id: number;
  scheduled_for: Date;
}

const toDue = (row: DueRow): DueRide => ({
  id: row.id,
  ownerId: Number(row.owner_id),
  scheduledFor: row.scheduled_for,
});

export async function selectDueAutoStarts(graceMin: number): Promise<DueRide[]> {
  const rows = await query<DueRow>(
    `SELECT id, owner_id, starts_at AS scheduled_for FROM events
      WHERE auto_start AND auto_started_at IS NULL AND ${STARTABLE} AND owner_id IS NOT NULL
        AND starts_at <= NOW() AND starts_at > NOW() - $1 * INTERVAL '1 minute'
      ORDER BY starts_at LIMIT 50`,
    [graceMin],
  );
  return rows.map(toDue);
}

export async function selectDueAutoFinishes(graceMin: number): Promise<DueRide[]> {
  const rows = await query<DueRow>(
    `SELECT id, owner_id, ${FINISH_DUE} AS scheduled_for FROM events
      WHERE status = 'live' AND auto_finished_at IS NULL AND owner_id IS NOT NULL AND ${FINISH_SET}
        AND ${FINISH_DUE} <= NOW() AND ${FINISH_DUE} > NOW() - $1 * INTERVAL '1 minute'
      ORDER BY scheduled_for LIMIT 50`,
    [graceMin],
  );
  return rows.map(toDue);
}

/** Atomic claim: true for exactly one caller, and only while the ride may still be started. */
export async function claimAutoStart(eventId: string): Promise<boolean> {
  return (
    (await execute(
      `UPDATE events SET auto_started_at = NOW()
        WHERE id = $1 AND auto_start AND auto_started_at IS NULL AND ${STARTABLE}
          AND starts_at <= NOW()`,
      [eventId],
    )) > 0
  );
}

export async function claimAutoFinish(eventId: string): Promise<boolean> {
  return (
    (await execute(
      `UPDATE events SET auto_finished_at = NOW()
        WHERE id = $1 AND status = 'live' AND auto_finished_at IS NULL AND ${FINISH_SET}
          AND ${FINISH_DUE} <= NOW()`,
      [eventId],
    )) > 0
  );
}

export async function releaseClaim(eventId: string, kind: "start" | "finish"): Promise<void> {
  const column = kind === "start" ? "auto_started_at" : "auto_finished_at";
  await execute(`UPDATE events SET ${column} = NULL WHERE id = $1`, [eventId]);
}

export async function insertHistory(
  eventId: string,
  action: string,
  scheduledFor: Date,
  details: Record<string, unknown> = {},
): Promise<void> {
  await execute(
    `INSERT INTO event_history (event_id, action, scheduled_for, details)
     VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (event_id, action, scheduled_for) DO NOTHING`,
    [eventId, action, scheduledFor, JSON.stringify(details)],
  );
}

/** Auto starts whose grace period passed with the ride still not started: recorded, not run. */
export async function recordMissedAutoStarts(graceMin: number): Promise<void> {
  await execute(
    `INSERT INTO event_history (event_id, action, scheduled_for)
     SELECT id, 'AUTO_START_MISSED', starts_at FROM events
      WHERE auto_start AND auto_started_at IS NULL AND ${STARTABLE}
        AND starts_at <= NOW() - $1 * INTERVAL '1 minute'
        AND starts_at > NOW() - INTERVAL '7 days'
     ON CONFLICT (event_id, action, scheduled_for) DO NOTHING`,
    [graceMin],
  );
}

export interface HistoryEntry {
  action: string;
  scheduledFor: Date | null;
  at: Date;
  details: Record<string, unknown>;
}

export async function selectHistory(eventId: string): Promise<HistoryEntry[]> {
  const rows = await query<{
    action: string;
    scheduled_for: Date | null;
    created_at: Date;
    details: Record<string, unknown>;
  }>(
    `SELECT action, scheduled_for, created_at, details FROM event_history
      WHERE event_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [eventId],
  );
  return rows.map((r) => ({
    action: r.action,
    scheduledFor: r.scheduled_for,
    at: r.created_at,
    details: r.details,
  }));
}

export interface AutomationSettings {
  autoStart?: boolean;
  autoFinishAt?: Date | null;
  autoFinishAfterMin?: number | null;
}

/** Writes only the settings given. Tolerates a database without sql/065. */
export async function updateEventAutomation(
  eventId: string,
  settings: AutomationSettings,
): Promise<void> {
  const columns: [string, unknown][] = [
    ["auto_start", settings.autoStart],
    ["auto_finish_at", settings.autoFinishAt],
    ["auto_finish_after_min", settings.autoFinishAfterMin],
  ];
  const set = columns.filter(([, value]) => value !== undefined);
  if (set.length === 0) return;
  try {
    await execute(
      `UPDATE events SET ${set.map(([c], i) => `${c} = $${i + 2}`).join(", ")}, updated_at = NOW()
        WHERE id = $1`,
      [eventId, ...set.map(([, v]) => v)],
    );
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
  }
}

/** A moved start time may be auto-started again; the old claim belonged to the old time. */
export async function resetAutoStartClaim(eventId: string): Promise<void> {
  try {
    await execute("UPDATE events SET auto_started_at = NULL WHERE id = $1", [eventId]);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
  }
}
