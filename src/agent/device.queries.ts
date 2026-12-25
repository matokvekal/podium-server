// SQL for self-service authorization (sql/066) and a user's own list of connected assistants.

import { execute, query, queryOne } from "../db/pool.js";

export interface DeviceRequest {
  id: number;
  agent_name: string;
  scopes: string[];
  status: "pending" | "approved" | "denied" | "consumed";
  user_id: number | null;
  created_at: Date;
  expires_at: Date;
}

export async function insertDeviceRequest(input: {
  deviceHash: string;
  userCodeHash: string;
  agentName: string;
  scopes: string[];
  ttlSeconds: number;
}): Promise<void> {
  // Old requests are useless the moment they expire; clearing them here needs no scheduler.
  await execute("DELETE FROM agent_device_requests WHERE expires_at < NOW() - INTERVAL '1 day'");
  await execute(
    `INSERT INTO agent_device_requests
       (device_code_hash, user_code_hash, agent_name, scopes, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + $5 * INTERVAL '1 second')`,
    [input.deviceHash, input.userCodeHash, input.agentName, input.scopes, input.ttlSeconds],
  );
}

export function selectByDeviceHash(hash: string): Promise<DeviceRequest | null> {
  return queryOne<DeviceRequest>(
    "SELECT * FROM agent_device_requests WHERE device_code_hash = $1",
    [hash],
  );
}

export function selectPendingByUserCodeHash(hash: string): Promise<DeviceRequest | null> {
  return queryOne<DeviceRequest>(
    `SELECT * FROM agent_device_requests
      WHERE user_code_hash = $1 AND status = 'pending' AND expires_at > NOW()`,
    [hash],
  );
}

/** Approve or deny, once: only a pending, unexpired request can be decided. */
export async function decideRequest(
  codeHash: string,
  userId: number,
  status: "approved" | "denied",
): Promise<boolean> {
  return (
    (await execute(
      `UPDATE agent_device_requests SET status = $3, user_id = $2
        WHERE user_code_hash = $1 AND status = 'pending' AND expires_at > NOW()`,
      [codeHash, userId, status],
    )) > 0
  );
}

/**
 * Turns an approved request into a token in ONE statement, so it can be collected exactly once
 * and a failed insert leaves it collectable.
 */
export async function issueTokenForRequest(
  requestId: number,
  tokenHash: string,
  lifetimeDays: number,
): Promise<{ expires_at: Date; scopes: string[] } | null> {
  return queryOne<{ expires_at: Date; scopes: string[] }>(
    `WITH claimed AS (
       UPDATE agent_device_requests SET status = 'consumed'
        WHERE id = $1 AND status = 'approved' AND expires_at > NOW()
        RETURNING user_id, agent_name, scopes)
     INSERT INTO agent_tokens (user_id, name, token_hash, scopes, expires_at)
     SELECT user_id, agent_name, $2, scopes, NOW() + $3 * INTERVAL '1 day' FROM claimed
     RETURNING expires_at, scopes`,
    [requestId, tokenHash, lifetimeDays],
  );
}

/** Tokens in use, plus approvals not yet collected. */
export async function countActiveTokens(userId: number): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT ((SELECT COUNT(*) FROM agent_tokens
               WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW())
           + (SELECT COUNT(*) FROM agent_device_requests
               WHERE user_id = $1 AND status = 'approved' AND expires_at > NOW()))::int AS n`,
    [userId],
  );
  return row?.n ?? 0;
}

export function selectUserTokens(userId: number) {
  return query<{
    id: number;
    name: string;
    scopes: string[];
    created_at: Date;
    expires_at: Date;
    last_used_at: Date | null;
  }>(
    `SELECT id, name, scopes, created_at, expires_at, last_used_at FROM agent_tokens
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
      ORDER BY created_at DESC`,
    [userId],
  );
}

/** Scoped to the owner: another user's token id revokes nothing. */
export async function revokeUserToken(tokenId: number, userId: number): Promise<boolean> {
  return (
    (await execute(
      `UPDATE agent_tokens SET revoked_at = NOW()
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [tokenId, userId],
    )) > 0
  );
}
