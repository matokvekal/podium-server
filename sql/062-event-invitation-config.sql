-- 062-event-invitation-config.sql — the organizer's optional customization of a ride's
-- shareable invitation image.
--
-- WHY THIS COLUMN EXISTS
--   Every ride gets an invitation image generated AUTOMATICALLY from the ride it describes
--   (date, time, distance, climb, meeting point, join link all come from the ride itself).
--   Nothing here is needed for that. This column stores ONLY what an organizer chose to
--   override, so the choice follows them across devices:
--
--     {
--       "v": 1,                                  -- shape version, written by the server
--       "template":    "italian_escape" | "golden_morning" | "grand_invitation" | "the_experience",
--       "imageId":     "<gallery image id>",     -- e.g. "jerusalem_road"; a client-side catalog key
--       "headline":    "<=80 chars>",            -- hand-edited headline
--       "description": "<=280 chars>",           -- hand-edited description
--       "textSeed":    0..9999,                  -- "generate another sentence" counter
--       "locale":      "he" | "en"               -- language of the invitation text
--     }
--
--   Every key is OPTIONAL: an absent key means "automatic". NULL (the default) means the whole
--   invitation is automatic. It deliberately holds NO ride facts (date, distance, link ...) —
--   those are always read from the ride, so an edited ride can never show a stale invitation.
--
-- HOW TO RUN (NOT applied by anything automatically):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/062-event-invitation-config.sql
--
-- SAFE ON LIVE DATA, safe to run twice. ADD COLUMN IF NOT EXISTS with no default is
-- metadata-only in PostgreSQL 11+ (no table rewrite). The server tolerates the column being
-- absent (reads as null, writes are skipped with a warning), so the code can ship first.
--
-- ROLLBACK: ALTER TABLE events DROP COLUMN IF EXISTS invitation_config;  (loses only the
-- customizations; every invitation falls back to its automatic default.)

ALTER TABLE events
    ADD COLUMN IF NOT EXISTS invitation_config JSONB;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'events_invitation_config_shape'
    ) THEN
        -- An object (never an array/scalar) and small: the server validates every key, this is
        -- the backstop against anything else writing the column.
        ALTER TABLE events
            ADD CONSTRAINT events_invitation_config_shape
            CHECK (
                invitation_config IS NULL
                OR (jsonb_typeof(invitation_config) = 'object'
                    AND pg_column_size(invitation_config) <= 2048)
            );
    END IF;
END
$$;
