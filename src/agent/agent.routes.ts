// Routes for EXTERNAL AI AGENTS — mounted by app.ts at "/api/v1/agent".
// Contract: agent.openapi.ts. Guides: docs/agent/.

// Routes for EXTERNAL AI AGENTS — mounted by app.ts at "/api/v1/agent".
// Contract: agent.openapi.ts. Guides: docs/agent/.

import express, { type NextFunction, type Request, type Response, Router } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { ZodError } from "zod";
import { ApiError } from "../lib/api-error.js";
import { sha256Hex } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { requireAgent, requireScope } from "./agent.auth.js";
import { AGENT_RATE_LIMITS, GPX_CONTENT_TYPES, GPX_MAX_BYTES } from "./agent.config.js";
import { AgentError } from "./agent.errors.js";
import { requireIdempotencyKey, runIdempotent } from "./agent.idempotency.js";
import { discoveryDocument, openApiDocument } from "./agent.openapi.js";
import { revokeAgentToken } from "./agent.queries.js";
import {
  draftPatchSchema,
  draftRideSchema,
  publishSchema,
  rideParamsSchema,
  uploadQuerySchema,
} from "./agent.schemas.js";
import {
  createDraftRide,
  describeAgent,
  previewRide,
  publishRide,
  updateDraftRide,
  uploadRoute,
} from "./agent.service.js";
import { deviceRouter } from "./device.routes.js";
import { parseUploadedGpx } from "./gpx.js";

export const agentRouter = Router();

type Handler = (req: Request, res: Response) => Promise<void> | void;
const handle = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};

function limiter(
  rule: { windowMs: number; limit: number },
  key: (req: Request) => string,
  countOnly?: (res: Response) => boolean,
) {
  return rateLimit({
    ...rule,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: key,
    ...(countOnly
      ? {
          skipSuccessfulRequests: true,
          requestWasSuccessful: (_req: Request, res: Response) => !countOnly(res),
        }
      : {}),
    handler: (req, _res, next) => {
      if (req.agentAudit) req.agentAudit.errorCode = "rate_limited";
      next(new AgentError(429, "rate_limited", "Too many requests; see the Retry-After header"));
    },
  });
}

const byToken = (req: Request) => `token:${req.agent!.tokenId}`;
const authFailures = limiter(
  AGENT_RATE_LIMITS.authFailures,
  (req) => ipKeyGenerator(req.ip ?? ""),
  (res) => res.statusCode === 401,
);
const authenticated = [authFailures, requireAgent, limiter(AGENT_RATE_LIMITS.requests, byToken)];
const uploads = limiter(AGENT_RATE_LIMITS.uploads, byToken);
const drafts = limiter(AGENT_RATE_LIMITS.drafts, byToken);
const publishes = limiter(AGENT_RATE_LIMITS.publishes, byToken);

// Public: how an agent finds out what exists. No user data.
agentRouter.get("/", (_req, res) => {
  res.status(200).json(discoveryDocument());
});
agentRouter.get("/openapi.json", (_req, res) => {
  res.status(200).json(openApiDocument());
});

agentRouter.get(
  "/me",
  ...authenticated,
  handle(async (req, res) => {
    res.status(200).json({ data: await describeAgent(req.agent!) });
  }),
);

// The holder of a token can always revoke it, whatever its scopes.
agentRouter.delete(
  "/token",
  ...authenticated,
  handle(async (req, res) => {
    await revokeAgentToken(req.agent!.tokenId);
    res.status(200).json({ data: { revoked: true } });
  }),
);

agentRouter.post(
  "/routes",
  ...authenticated,
  requireScope("routes:write"),
  uploads,
  // The body is read only after the caller is known and allowed.
  express.raw({ type: GPX_CONTENT_TYPES, limit: GPX_MAX_BYTES, inflate: false }),
  handle(async (req, res) => {
    requireIdempotencyKey(req);
    if (!Buffer.isBuffer(req.body)) {
      throw new AgentError(
        415,
        "unsupported_media_type",
        "Send the GPX file itself as the body, with Content-Type: application/gpx+xml",
      );
    }
    const options = uploadQuerySchema.parse(req.query);
    const gpx = parseUploadedGpx(req.body);
    const hash = sha256Hex(`${sha256Hex(req.body.toString("base64"))}:${JSON.stringify(options)}`);
    await runIdempotent(req, res, "upload_route", hash, 201, (attempt) =>
      uploadRoute(req.agent!.userId, gpx, options, attempt),
    );
  }),
);

agentRouter.post(
  "/rides",
  ...authenticated,
  requireScope("rides:draft"),
  drafts,
  handle(async (req, res) => {
    requireIdempotencyKey(req);
    const input = draftRideSchema.parse(req.body);
    await runIdempotent(req, res, "create_ride", sha256Hex(JSON.stringify(input)), 201, (attempt) =>
      createDraftRide(req.agent!.userId, input, attempt),
    );
  }),
);

agentRouter.get(
  "/rides/:rideId",
  ...authenticated,
  requireScope("rides:draft"),
  handle(async (req, res) => {
    const { rideId } = rideParamsSchema.parse(req.params);
    req.agentAudit!.eventId = rideId;
    res.status(200).json({ data: await previewRide(req.agent!.userId, rideId) });
  }),
);

// Corrections before publishing. Repeating the same change is harmless, so no Idempotency-Key.
agentRouter.patch(
  "/rides/:rideId",
  ...authenticated,
  requireScope("rides:draft"),
  drafts,
  handle(async (req, res) => {
    const { rideId } = rideParamsSchema.parse(req.params);
    const input = draftPatchSchema.parse(req.body);
    req.agentAudit!.eventId = rideId;
    res.status(200).json({ data: await updateDraftRide(req.agent!.userId, rideId, input) });
  }),
);

agentRouter.post(
  "/rides/:rideId/publish",
  ...authenticated,
  requireScope("rides:publish"),
  publishes,
  handle(async (req, res) => {
    requireIdempotencyKey(req);
    const { rideId } = rideParamsSchema.parse(req.params);
    const { previewHash } = publishSchema.parse(req.body);
    const hash = sha256Hex(`${rideId}:${previewHash}`);
    await runIdempotent(req, res, "publish_ride", hash, 200, (attempt) =>
      publishRide(req.agent!.userId, rideId, previewHash, attempt),
    );
  }),
);

// Self-service authorization; before the error handler so its errors have the same shape.
agentRouter.use(deviceRouter);

const STATUS_CODES: Record<number, string> = {
  400: "invalid_request",
  402: "plan_required",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "file_too_large",
  415: "unsupported_media_type",
  503: "unavailable",
};

// Agent errors always carry a stable `code`.
agentRouter.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  let status = 500;
  let code = "internal_error";
  let message = "Internal server error";
  let details: unknown;
  const carried = err as { status?: unknown; code?: unknown; type?: unknown };

  if (err instanceof ZodError) {
    status = 400;
    code = "invalid_request";
    message = err.issues[0]?.message ?? "Invalid request";
    details = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
  } else if (err instanceof ApiError) {
    status = err.status;
    code = err instanceof AgentError ? err.code : (STATUS_CODES[status] ?? "request_failed");
    message = err.message;
  } else if (carried.code === "42P01" && String((err as Error).message).includes("agent_")) {
    status = 503;
    code = "agent_access_not_configured";
    message = "Agent access is not set up on this server yet";
  } else if (typeof carried.status === "number" && carried.status >= 400 && carried.status < 500) {
    status = carried.status;
    code = STATUS_CODES[status] ?? "request_failed";
    message = (err as Error).message;
  }

  if (status >= 500) logger.error({ err, path: req.path }, "agent request failed");
  if (req.agentAudit) req.agentAudit.errorCode = code;
  if (code === "request_in_progress") res.setHeader("Retry-After", "5");
  res.status(status).json({ error: message, message, code, ...(details ? { details } : {}) });
});
