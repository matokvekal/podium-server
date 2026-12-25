// Limits and fixed values of the agent API, in one place. The OpenAPI document and the
// discovery document are generated from these, so they cannot drift from what is enforced.

export const AGENT_SCOPES = ["routes:write", "rides:draft", "rides:publish"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** Recorded rides of 20,000+ points reach 7.5 MB as GPX. */
export const GPX_MAX_BYTES = 10 * 1024 * 1024;
export const GPX_MAX_POINTS = 50_000;
export const GPX_CONTENT_TYPES = [
  "application/gpx+xml",
  "application/xml",
  "text/xml",
  "application/octet-stream",
];

export const TOKEN_PREFIX = "eln_agent_";
export const TOKEN_PATTERN = /^eln_agent_[A-Za-z0-9_-]{43}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
/** After this long, a request still marked in progress is taken to have died. */
export const IN_PROGRESS_STALE_MS = 2 * 60 * 1000;

const MINUTE = 60 * 1000;
export const AGENT_RATE_LIMITS = {
  /** Rejected credentials, per IP. */
  authFailures: { windowMs: 15 * MINUTE, limit: 20 },
  /** All authenticated requests, per token. */
  requests: { windowMs: 15 * MINUTE, limit: 120 },
  uploads: { windowMs: 60 * MINUTE, limit: 20 },
  drafts: { windowMs: 60 * MINUTE, limit: 20 },
  publishes: { windowMs: 60 * MINUTE, limit: 20 },
};
