// Authentication for /api/v1/agent/* only. An agent token is not a JWT, so requireAuth rejects it
// everywhere else: what an agent can do is exactly what agent.routes.ts exposes.

import type { NextFunction, Request, Response } from "express";
import { sha256Hex } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { type AgentScope, TOKEN_PATTERN } from "./agent.config.js";
import { AgentError } from "./agent.errors.js";
import { insertAgentAudit, selectAgentTokenByHash, touchAgentToken } from "./agent.queries.js";

export interface AgentContext {
  tokenId: number;
  tokenName: string;
  userId: number;
  scopes: AgentScope[];
  expiresAt: Date;
}

/** Filled in by the handlers, written to the audit log when the response finishes. */
export interface AgentAuditFacts {
  errorCode?: string;
  routeId?: number;
  eventId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      agent?: AgentContext;
      agentAudit?: AgentAuditFacts;
    }
  }
}

export async function requireAgent(req: Request, res: Response, next: NextFunction) {
  try {
    const [scheme, token] = (req.header("authorization") ?? "").split(" ");
    if (scheme !== "Bearer" || !token || !TOKEN_PATTERN.test(token)) {
      throw new AgentError(401, "invalid_token", "A valid agent token is required");
    }
    const row = await selectAgentTokenByHash(sha256Hex(token));
    if (!row) throw new AgentError(401, "invalid_token", "A valid agent token is required");

    req.agent = {
      tokenId: row.id,
      tokenName: row.name,
      userId: row.user_id,
      scopes: row.scopes,
      expiresAt: row.expires_at,
    };
    req.agentAudit = {};
    auditOnFinish(req, res);

    if (row.revoked_at) {
      throw new AgentError(401, "token_revoked", "This agent token has been revoked");
    }
    if (row.expires_at.getTime() <= Date.now()) {
      throw new AgentError(401, "token_expired", "This agent token has expired");
    }

    touchAgentToken(row.id).catch((err: unknown) => {
      logger.warn({ err, tokenId: row.id }, "could not record agent token use");
    });
    next();
  } catch (err) {
    next(err);
  }
}

export function requireScope(scope: AgentScope) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.agent?.scopes.includes(scope)) {
      return next(new AgentError(403, "missing_scope", `This token does not have "${scope}"`));
    }
    next();
  };
}

function auditOnFinish(req: Request, res: Response): void {
  const path = `${req.baseUrl}${req.path}`;
  res.on("finish", () => {
    const agent = req.agent!;
    insertAgentAudit({
      tokenId: agent.tokenId,
      userId: agent.userId,
      method: req.method,
      path,
      status: res.statusCode,
      errorCode: req.agentAudit?.errorCode ?? null,
      routeId: req.agentAudit?.routeId ?? null,
      eventId: req.agentAudit?.eventId ?? null,
      requestId: req.id ? String(req.id) : null,
      ip: req.ip ?? null,
    }).catch((err: unknown) => {
      logger.error({ err, tokenId: agent.tokenId }, "could not write the agent audit log");
    });
  });
}
