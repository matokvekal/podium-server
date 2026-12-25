-- 066-agent-device-authorization.sql — self-service connection of an AI assistant (the RFC 8628
-- device pattern). Holds pending requests only; an approved one becomes a row in agent_tokens
-- (sql/063) when the assistant collects it. Only HASHES of both codes are stored.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/066-agent-device-authorization.sql
--
-- Additive, safe to run twice. Without it the two anonymous endpoints answer 503.

CREATE TABLE IF NOT EXISTS agent_device_requests (
    id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_code_hash CHAR(64) NOT NULL UNIQUE,
    user_code_hash   CHAR(64) NOT NULL UNIQUE,
    agent_name       VARCHAR(60) NOT NULL,
    scopes           TEXT[] NOT NULL,
    status           VARCHAR(10) NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
    user_id          BIGINT REFERENCES users(id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at       TIMESTAMPTZ NOT NULL
);
