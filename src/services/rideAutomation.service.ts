// AUTO START / AUTO FINISH — the organizer's optional schedule for the two buttons.
//
// Runs on the server, from the database, so it works with every phone offline and picks up after a
// restart. Each transition is claimed atomically first (so it happens once) and then goes through
// changeEventStatus — the very same START and FINISH the organizer's buttons use. It changes the
// RIDE's status only: no rider is marked as started, present or finished.
//
// Grace: a start missed by more than AUTO_START_GRACE_MIN is not run (nobody wants a ride going
// live hours late); it is recorded. A finish missed by more than AUTO_FINISH_GRACE_MIN is left to
// the 24h safety sweeper (autoFinish.service.ts). Times are absolute instants (TIMESTAMPTZ).

import { logger } from "../lib/logger.js";
import {
  claimAutoFinish,
  claimAutoStart,
  type DueRide,
  insertHistory,
  recordMissedAutoStarts,
  releaseClaim,
  selectDueAutoFinishes,
  selectDueAutoStarts,
} from "../queries/automation.queries.js";
import { changeEventStatus } from "./event.service.js";

export const AUTO_START_GRACE_MIN = 60;
export const AUTO_FINISH_GRACE_MIN = 24 * 60;
export const AUTOMATION_INTERVAL_MS = 30 * 1000;

async function run(ride: DueRide, kind: "start" | "finish"): Promise<boolean> {
  const [claim, status, action] =
    kind === "start"
      ? ([claimAutoStart, "live", "AUTO_START"] as const)
      : ([claimAutoFinish, "finished", "AUTO_FINISH"] as const);
  if (!(await claim(ride.id))) return false; // done already, or the organizer got there first
  try {
    await changeEventStatus(ride.id, ride.ownerId, status);
    await insertHistory(ride.id, action, ride.scheduledFor);
    logger.info({ eventId: ride.id, action }, "ride automation");
    return true;
  } catch (err) {
    // Released so the next pass retries within the grace period; recorded once per scheduled time.
    await releaseClaim(ride.id, kind);
    const reason = err instanceof Error ? err.message : "unknown error";
    await insertHistory(ride.id, `${action}_FAILED`, ride.scheduledFor, { reason });
    logger.warn({ err, eventId: ride.id, action }, "ride automation failed");
    return false;
  }
}

/** One pass. Returns how many rides changed. Never throws. */
export async function runAutomationSweep(): Promise<number> {
  let changed = 0;
  try {
    for (const ride of await selectDueAutoStarts(AUTO_START_GRACE_MIN)) {
      if (await run(ride, "start")) changed += 1;
    }
    for (const ride of await selectDueAutoFinishes(AUTO_FINISH_GRACE_MIN)) {
      if (await run(ride, "finish")) changed += 1;
    }
    await recordMissedAutoStarts(AUTO_START_GRACE_MIN);
  } catch (err) {
    // Includes a database that has not had sql/065 applied.
    logger.warn({ err }, "ride automation: sweep failed");
  }
  return changed;
}

export function startRideAutomation(): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runAutomationSweep();
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 10_000);
  const every = setInterval(() => void tick(), AUTOMATION_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
