// Self-service authorization (RFC 8628 pattern). The assistant asks for a code; the person types
// it at el-nino.site/agent/authorize while signed in with their own account and approves; the
// assistant then collects a scoped 30-day token, once. No operator, no database step, and the
// token is never shown to a person.
//
//   anonymous (the assistant):  POST /device          POST /device/token
//   signed in (the app's JWT):  POST /authorizations/{lookup,approve,deny}
//                               GET /authorizations/tokens   DELETE /authorizations/tokens/:id

import { randomBytes, randomInt } from "node:crypto";
import { type NextFunction, type Request, type Response, Router } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { z } from "zod";
import { env } from "../config/env.js";
import { sha256Hex } from "../lib/crypto.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { AGENT_RATE_LIMITS, AGENT_SCOPES } from "./agent.config.js";
import { AgentError } from "./agent.errors.js";
import {
  countActiveTokens,
  decideRequest,
  insertDeviceRequest,
  issueTokenForRequest,
  revokeUserToken,
  selectByDeviceHash,
  selectPendingByUserCodeHash,
  selectUserTokens,
} from "./device.queries.js";

export const CODE_TTL_SECONDS = 600;
export const POLL_INTERVAL_SECONDS = 5;
export const TOKEN_LIFETIME_DAYS = 30;
export const MAX_ACTIVE_TOKENS = 5;
/** No vowels or look-alikes: a code never spells a word and is easy to read aloud. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

export const startSchema = z.strictObject({
  agentName: z
    .string()
    .trim()
    .min(1)
    .max(60)
    // Shown to the person who approves: plain text only, no control characters.
    .regex(/^[\p{L}\p{N} ._'()-]+$/u, "agentName may hold letters, digits and simple punctuation"),
  scopes: z.array(z.enum(AGENT_SCOPES)).min(1).optional(),
});
export const deviceTokenSchema = z.strictObject({ deviceCode: z.string().min(20).max(100) });
const userCodeSchema = z.strictObject({ userCode: z.string().min(8).max(20) });

const hashUserCode = (code: string) =>
  sha256Hex(`user-code:${code.toUpperCase().replace(/[^A-Z]/g, "")}`);
const hashDeviceCode = (code: string) => sha256Hex(`device-code:${code}`);

function limiter(limit: number, key: (req: Request) => string) {
  return rateLimit({
    windowMs: AGENT_RATE_LIMITS.requests.windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: key,
    handler: (_req, _res, next) =>
      next(new AgentError(429, "rate_limited", "Too many requests; see the Retry-After header")),
  });
}
const byIp = (req: Request) => ipKeyGenerator(req.ip ?? "");
const byUser = (req: Request) => `user:${req.auth!.userId}`;
const starts = limiter(10, byIp);
const polls = limiter(200, byIp);
const guesses = limiter(20, byUser); // bounds anyone trying codes from a signed-in account

type Handler = (req: Request, res: Response) => Promise<void>;
const handle = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};
const noStore = (_req: Request, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "no-store");
  next();
};

export const deviceRouter = Router();

deviceRouter.post(
  "/device",
  noStore,
  starts,
  handle(async (req, res) => {
    const input = startSchema.parse(req.body);
    const deviceCode = randomBytes(32).toString("base64url");
    const raw = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]);
    const userCode = `${raw.slice(0, 4).join("")}-${raw.slice(4).join("")}`;
    await insertDeviceRequest({
      deviceHash: hashDeviceCode(deviceCode),
      userCodeHash: hashUserCode(userCode),
      agentName: input.agentName,
      scopes: input.scopes ?? [...AGENT_SCOPES],
      ttlSeconds: CODE_TTL_SECONDS,
    });
    res.status(201).json({
      data: {
        deviceCode,
        userCode,
        // Deliberately without the code: the person must type what their own assistant told them.
        verificationUrl: `${env.AGENT_WEB_BASE_URL}/agent/authorize`,
        expiresIn: CODE_TTL_SECONDS,
        interval: POLL_INTERVAL_SECONDS,
      },
    });
  }),
);

deviceRouter.post(
  "/device/token",
  noStore,
  polls,
  handle(async (req, res) => {
    const { deviceCode } = deviceTokenSchema.parse(req.body);
    const request = await selectByDeviceHash(hashDeviceCode(deviceCode));
    if (!request || request.status === "consumed" || request.expires_at.getTime() <= Date.now()) {
      throw new AgentError(400, "expired_token", "This code is no longer valid; start again");
    }
    if (request.status === "denied") {
      throw new AgentError(403, "access_denied", "The person declined the connection");
    }
    if (request.status === "pending") {
      throw new AgentError(400, "authorization_pending", "Waiting for the person to approve");
    }
    const token = `eln_agent_${randomBytes(32).toString("base64url")}`;
    const issued = await issueTokenForRequest(request.id, sha256Hex(token), TOKEN_LIFETIME_DAYS);
    if (!issued) throw new AgentError(400, "expired_token", "This code has already been used");
    res.status(200).json({
      data: { token, scopes: issued.scopes, expiresAt: issued.expires_at.toISOString() },
    });
  }),
);

const signedIn = [noStore, requireAuth];
const NO_SUCH_CODE = () =>
  new AgentError(404, "code_not_found", "That code is wrong or has expired");

deviceRouter.post(
  "/authorizations/lookup",
  ...signedIn,
  guesses,
  handle(async (req, res) => {
    const { userCode } = userCodeSchema.parse(req.body);
    const request = await selectPendingByUserCodeHash(hashUserCode(userCode));
    if (!request) throw NO_SUCH_CODE();
    res.status(200).json({
      data: {
        agentName: request.agent_name,
        scopes: request.scopes,
        requestedAt: request.created_at,
        tokenLifetimeDays: TOKEN_LIFETIME_DAYS,
      },
    });
  }),
);

for (const [path, status] of [
  ["approve", "approved"],
  ["deny", "denied"],
] as const) {
  deviceRouter.post(
    `/authorizations/${path}`,
    ...signedIn,
    guesses,
    handle(async (req, res) => {
      const { userCode } = userCodeSchema.parse(req.body);
      const userId = req.auth!.userId;
      if (status === "approved" && (await countActiveTokens(userId)) >= MAX_ACTIVE_TOKENS) {
        throw new AgentError(
          409,
          "too_many_connections",
          `You already have ${MAX_ACTIVE_TOKENS} connected assistants; disconnect one first`,
        );
      }
      if (!(await decideRequest(hashUserCode(userCode), userId, status))) throw NO_SUCH_CODE();
      res.status(200).json({ data: { status } });
    }),
  );
}

deviceRouter.get(
  "/authorizations/tokens",
  ...signedIn,
  handle(async (req, res) => {
    const rows = await selectUserTokens(req.auth!.userId);
    res.status(200).json({
      data: rows.map((t) => ({
        id: Number(t.id),
        name: t.name,
        scopes: t.scopes,
        createdAt: t.created_at,
        expiresAt: t.expires_at,
        lastUsedAt: t.last_used_at,
      })),
    });
  }),
);

deviceRouter.delete(
  "/authorizations/tokens/:id",
  ...signedIn,
  handle(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    if (!(await revokeUserToken(id, req.auth!.userId))) {
      throw new AgentError(404, "connection_not_found", "Connection not found");
    }
    res.status(200).json({ data: { revoked: true } });
  }),
);
