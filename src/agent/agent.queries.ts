import { execute, queryOne } from "../db/pool.js";
import type { AgentScope } from "./agent.config.js";

export interface AgentTokenRow {
  id: number;
  user_id: number;
  name: string;
  scopes: AgentScope[];
  expires_at: Date;
  revoked_at: Date | null;
}

export function selectAgentTokenByHash(tokenHash: string): Promise<AgentTokenRow | null> {
  return queryOne<AgentTokenRow>(
    `SELECT t.id, t.user_id, t.name, t.scopes, t.expires_at, t.revoked_at
       FROM agent_tokens t
       JOIN users u ON u.id = t.user_id AND u.is_active
      WHERE t.token_hash = $1`,
    [tokenHash],
  );
}

export async function touchAgentToken(tokenId: number): Promise<void> {
  await execute("UPDATE agent_tokens SET last_used_at = NOW() WHERE id = $1", [tokenId]);
}

export async function revokeAgentToken(tokenId: number): Promise<void> {
  await execute("UPDATE agent_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL", [
    tokenId,
  ]);
}

export interface AgentRequestRow {
  id: number;
  operation: string;
  request_hash: string;
  state: "in_progress" | "succeeded" | "failed";
  attempt: number;
  route_id: number | null;
  event_id: string | null;
  response_status: number | null;
  response_body: unknown;
  updated_at: Date;
}

/** Null when the key is already taken. */
export function insertAgentRequest(input: {
  userId: number;
  tokenId: number;
  key: string;
  operation: string;
  requestHash: string;
}): Promise<AgentRequestRow | null> {
  return queryOne<AgentRequestRow>(
    `INSERT INTO agent_requests (user_id, token_id, idempotency_key, operation, request_hash)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [input.userId, input.tokenId, input.key, input.operation, input.requestHash],
  );
}

export function selectAgentRequest(userId: number, key: string): Promise<AgentRequestRow | null> {
  return queryOne<AgentRequestRow>(
    "SELECT * FROM agent_requests WHERE user_id = $1 AND idempotency_key = $2",
    [userId, key],
  );
}

/** Takes over a failed or abandoned request. `attempt` makes two concurrent retries exclusive. */
export function reclaimAgentRequest(
  row: AgentRequestRow,
  tokenId: number,
  operation: string,
  requestHash: string,
): Promise<AgentRequestRow | null> {
  return queryOne<AgentRequestRow>(
    `UPDATE agent_requests
        SET state = 'in_progress', attempt = attempt + 1, token_id = $3, operation = $4,
            request_hash = $5, updated_at = NOW()
      WHERE id = $1 AND attempt = $2
      RETURNING *`,
    [row.id, row.attempt, tokenId, operation, requestHash],
  );
}

export async function recordAgentResource(
  requestId: number,
  resource: { routeId?: number; eventId?: string },
): Promise<void> {
  await execute(
    `UPDATE agent_requests
        SET route_id = COALESCE($2, route_id), event_id = COALESCE($3, event_id),
            updated_at = NOW()
      WHERE id = $1`,
    [requestId, resource.routeId ?? null, resource.eventId ?? null],
  );
}

export async function finishAgentRequest(
  requestId: number,
  state: "succeeded" | "failed",
  status: number,
  body: unknown,
): Promise<void> {
  await execute(
    `UPDATE agent_requests
        SET state = $2, response_status = $3, response_body = $4::jsonb, updated_at = NOW()
      WHERE id = $1`,
    [requestId, state, status, body === null ? null : JSON.stringify(body)],
  );
}

export async function insertAgentAudit(entry: {
  tokenId: number;
  userId: number;
  method: string;
  path: string;
  status: number;
  errorCode: string | null;
  routeId: number | null;
  eventId: string | null;
  requestId: string | null;
  ip: string | null;
}): Promise<void> {
  await execute(
    `INSERT INTO agent_audit_log
       (token_id, user_id, method, path, status, error_code, route_id, event_id, request_id, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      entry.tokenId,
      entry.userId,
      entry.method,
      entry.path.slice(0, 200),
      entry.status,
      entry.errorCode,
      entry.routeId,
      entry.eventId,
      entry.requestId?.slice(0, 100) ?? null,
      entry.ip,
    ],
  );
}

/** The climb the web client would have stored for this file (see elevation.ts). */
export async function updateRouteElevation(
  routeId: number,
  elevationM: number | null,
): Promise<void> {
  await execute("UPDATE routes SET elevation_m = $2, updated_at = NOW() WHERE id = $1", [
    routeId,
    elevationM,
  ]);
}
