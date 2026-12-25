-- 065-ride-automation.sql — optional AUTO START / AUTO FINISH per ride, and what it did.
--
-- HOW TO RUN (NOT applied by anything automatically):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/065-ride-automation.sql
--
-- SAFE ON LIVE DATA, safe to run twice. Both options are OFF for every existing ride. The server
-- tolerates the columns and table being absent (the feature is simply inactive).

ALTER TABLE events
    ADD COLUMN IF NOT EXISTS auto_start BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS auto_finish_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auto_finish_after_min INTEGER
        CONSTRAINT events_auto_finish_after_range CHECK (auto_finish_after_min BETWEEN 1 AND 10080),
    -- Set by the scheduler when it claims a transition: the guard against doing it twice.
    ADD COLUMN IF NOT EXISTS auto_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auto_finished_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS event_history (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id      UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    action        VARCHAR(40) NOT NULL,
    scheduled_for TIMESTAMPTZ,
    details       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_event_history_event ON event_history (event_id, created_at);
-- One record per action per scheduled moment, however often the scheduler looks.
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_history_once
    ON event_history (event_id, action, scheduled_for);
