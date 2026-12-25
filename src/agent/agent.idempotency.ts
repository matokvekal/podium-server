// Every agent POST runs through here, keyed on (user, Idempotency-Key).
//
//   same key + same request, finished   -> the stored answer, replayed
//   same key + same request, running    -> 409 request_in_progress
//   same key + different request        -> 422 idempotency_key_reused
//   same key, earlier attempt failed    -> runs again, resuming from whatever it had created
//
// Residual window: a process that dies between creating a row and recording its id here would
// create a second (unpublished, unlisted) one on retry.

import type { Request, Response } from "express";
import { ApiError } from "../lib/api-error.js";
import { IDEMPOTENCY_KEY_PATTERN, IN_PROGRESS_STALE_MS } from "./agent.config.js";
import { AgentError } from "./agent.errors.js";
import {
  type AgentRequestRow,
  finishAgentRequest,
  insertAgentRequest,
  reclaimAgentRequest,
  recordAgentResource,
  selectAgentRequest,
} from "./agent.queries.js";

export interface Attempt {
  /** True when an earlier attempt with this key did not finish. */
  resumed: boolean;
  /** What that earlier attempt had already created. */
  routeId: number | null;
  eventId: string | null;
  record(resource: { routeId?: number; eventId?: string }): Promise<void>;
}

export function requireIdempotencyKey(req: Request): string {
  const key = req.header("idempotency-key");
  if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new AgentError(
      400,
      "idempotency_key_required",
      "Send an Idempotency-Key header of 8-128 letters, digits, '-' or '_' (a UUID works)",
    );
  }
  return key;
}

async function claim(
  req: Request,
  operation: string,
  requestHash: string,
): Promise<{ row: AgentRequestRow; replay: boolean; resumed: boolean }> {
  const key = requireIdempotencyKey(req);
  const { userId, tokenId } = req.agent!;

  const inserted = await insertAgentRequest({ userId, tokenId, key, operation, requestHash });
  if (inserted) return { row: inserted, replay: false, resumed: false };

  const existing = await selectAgentRequest(userId, key);
  if (!existing) throw new Error("agent request vanished after a key conflict");

  const same = existing.operation === operation && existing.request_hash === requestHash;
  const nothingCreated = !existing.route_id && !existing.event_id;
  if (!same && !(existing.state === "failed" && nothingCreated)) {
    throw new AgentError(
      422,
      "idempotency_key_reused",
      "This Idempotency-Key was already used for a different request",
    );
  }
  if (existing.state === "succeeded") return { row: existing, replay: true, resumed: false };

  const running =
    existing.state === "in_progress" &&
    Date.now() - existing.updated_at.getTime() < IN_PROGRESS_STALE_MS;
  const reclaimed = running
    ? null
    : await reclaimAgentRequest(existing, tokenId, operation, requestHash);
  if (!reclaimed) {
    throw new AgentError(
      409,
      "request_in_progress",
      "A request with this Idempotency-Key is still running; retry shortly with the same key",
    );
  }
  return { row: reclaimed, replay: false, resumed: true };
}

export async function runIdempotent(
  req: Request,
  res: Response,
  operation: string,
  requestHash: string,
  status: number,
  work: (attempt: Attempt) => Promise<unknown>,
): Promise<void> {
  const { row, replay, resumed } = await claim(req, operation, requestHash);
  if (row.route_id) req.agentAudit!.routeId = row.route_id;
  if (row.event_id) req.agentAudit!.eventId = row.event_id;

  if (replay) {
    res.setHeader("Idempotent-Replayed", "true");
    res.status(row.response_status ?? status).json(row.response_body);
    return;
  }

  const attempt: Attempt = {
    resumed,
    routeId: row.route_id,
    eventId: row.event_id,
    async record(resource) {
      if (resource.routeId) req.agentAudit!.routeId = resource.routeId;
      if (resource.eventId) req.agentAudit!.eventId = resource.eventId;
      await recordAgentResource(row.id, resource);
    },
  };

  let body: unknown;
  try {
    body = { data: await work(attempt) };
  } catch (err) {
    await finishAgentRequest(row.id, "failed", err instanceof ApiError ? err.status : 500, null);
    throw err;
  }
  await finishAgentRequest(row.id, "succeeded", status, body);
  res.status(status).json(body);
}
