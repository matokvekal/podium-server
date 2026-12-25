-- 064-event-meeting-instructions.sql — the organizer's own words on how to find the group
-- ("park behind the petrol station"). Separate from events.location (the meeting place's name),
-- events.meeting_lat/lon (where it is, sql/050) and the route's own start point.
--
-- HOW TO RUN (NOT applied by anything automatically):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/064-event-meeting-instructions.sql
--
-- SAFE ON LIVE DATA, safe to run twice. A nullable column with no default is metadata-only.
-- The server tolerates its absence (reads as null, writes are skipped with a warning).

ALTER TABLE events
    ADD COLUMN IF NOT EXISTS meeting_instructions TEXT
        CONSTRAINT events_meeting_instructions_length CHECK (char_length(meeting_instructions) <= 500);
