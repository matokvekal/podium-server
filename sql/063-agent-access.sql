-- 063-agent-access.sql — personal access tokens for external AI agents (/api/v1/agent/*).
--
-- Additive only: three new tables, nothing existing is read or changed. Safe to run on the live
-- database and safe to run twice. The API starts and behaves as before without it; only the
-- agent endpoints answer 503 until it has run.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/063-agent-access.sql
--
-- FK-free per the house rule.

-- One row per credential. Only the SHA-256 of the token is stored: the token itself is generated
-- on the holder's machine and never reaches this database.
CREATE TABLE IF NOT EXISTS agent_tokens (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id      BIGINT       NOT NULL,
    name         VARCHAR(100) NOT NULL,
    token_hash   CHAR(64)     NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    scopes       TEXT[]       NOT NULL
                 CHECK (scopes <@ ARRAY['routes:write', 'rides:draft', 'rides:publish']::TEXT[]),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    expires_at   TIMESTAMPTZ  NOT NULL,
    revoked_at   TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    CONSTRAINT agent_tokens_max_30_days CHECK (expires_at <= created_at + INTERVAL '30 days')
);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_user ON agent_tokens (user_id);

-- Retry protection: one row per (user, Idempotency-Key).
CREATE TABLE IF NOT EXISTS agent_requests (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id         BIGINT       NOT NULL,
    token_id        BIGINT       NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    operation       VARCHAR(40)  NOT NULL,
    request_hash    CHAR(64)     NOT NULL,
    state           VARCHAR(20)  NOT NULL DEFAULT 'in_progress'
                    CHECK (state IN ('in_progress', 'succeeded', 'failed')),
    attempt         INT          NOT NULL DEFAULT 1,
    route_id        BIGINT,
    event_id        UUID,
    response_status INT,
    response_body   JSONB,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key)
);

-- Append-only audit trail: every authenticated agent request, including refused ones.
CREATE TABLE IF NOT EXISTS agent_audit_log (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    token_id    BIGINT       NOT NULL,
    user_id     BIGINT       NOT NULL,
    method      VARCHAR(10)  NOT NULL,
    path        VARCHAR(200) NOT NULL,
    status      INT          NOT NULL,
    error_code  VARCHAR(60),
    route_id    BIGINT,
    event_id    UUID,
    request_id  VARCHAR(100),
    ip          VARCHAR(100)
);
CREATE INDEX IF NOT EXISTS idx_agent_audit_user_time ON agent_audit_log (user_id, at);
