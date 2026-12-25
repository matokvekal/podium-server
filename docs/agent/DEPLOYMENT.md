# Agent API — deployment and operations

**Deployed to production 2026-12-25** (server `5fe4602`, client `f0471d2`, `sql/063` applied).
Public onboarding page: https://el-nino.site/agent/connect

Not yet verified on production: an authenticated GPX upload and ride creation. The first private
test ride with a registered token is that check.

## Next release (not deployed)

Meeting points, invitation text, automatic start and finish, self-service authorization.

1. Back up (`gh workflow run ops-brouter.yml -f action=backup`) and check the backup finished.
2. Apply, in this order, all additive and safe to rerun:
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/064-event-meeting-instructions.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/065-ride-automation.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/066-agent-device-authorization.sql
   ```
3. Deploy the server, then the client (the new client expects the new endpoints).
4. Check: `POST /api/v1/agent/device` with `{"agentName":"check"}` returns a code, and
   https://el-nino.site/agent/authorize asks for sign-in.
5. Reverse geocoding uses OpenStreetMap Nominatim by default; it receives a route's start
   coordinates (from the server for agents, from the browser in the ride form). Set
   `GEOCODER_REVERSE_URL=off` in the server `.env` to disable the server side.
6. Optional, for per-ride WhatsApp cards: send chat-app crawlers to the preview endpoint. Test
   with `nginx -t` before reloading. In the `http` block:

```nginx
map $http_user_agent $link_preview_bot {
    default 0;
    ~*(WhatsApp|facebookexternalhit|Twitterbot|TelegramBot|Slackbot) 1;
}
```

and in the `server` block, using the same `proxy_pass` upstream as `location /api/`:

```nginx
location ~ ^/join/([A-Za-z0-9-]+)$ {
    if ($link_preview_bot) { rewrite ^/join/(.*)$ /api/v1/link-preview/$1 last; }
    try_files $uri /index.html;
}
```

## Connecting assistants

After the next release, users approve their own assistant at `/agent/authorize` and disconnect it
there. `sql/gilad/agent-tokens.sql` remains for listing, revoking and emergencies. Until then,
register a token with its ISSUE statement (the user sends the SHA-256 hash only).

## Revoke

The LIST, REVOKE ONE and REVOKE EVERYTHING statements in the same file. Effective on the next
request. A token holder can also call `DELETE /api/v1/agent/token`.

## Backup taken before the migration

`E:\DEV2026\ElNino-backups\prod-2026-12-25-pre063.dump` (pg_dump 18 custom format; contains
personal data). Restore-tested. `events.invitation_config` carries a column option `pg_attver` that
a stock server rejects, so restore through a filter:

```bash
pg_restore --no-owner --no-acl -f - prod-2026-12-25-pre063.dump \
  | sed '/invitation_config SET (pg_attver=/d' | psql -d TARGET_DB
```

## What changes

- New: `/api/v1/agent/*` (`src/agent/`), `sql/063-agent-access.sql` (three new tables).
- Changed: a **draft** ride is now visible to its organizers only (`src/authz/policy.ts`), and a
  draft is left out of `/share` links. The web app never creates drafts.
- New optional env var `AGENT_WEB_BASE_URL` (default `https://el-nino.site`).
- No client changes, no new dependencies.

## Before deploying

Check production has no drafts that riders currently rely on seeing (expected: none):

```sql
SELECT id, name, visibility, created_at FROM events WHERE status = 'draft';
```

## Steps (in this order)

1. **Backup**: `gh workflow run ops-brouter.yml -f action=backup`
2. **Migration** (safe before the code is deployed; safe to repeat). The deploy ships only
   `dist/`, so copy the file to the host or paste it into `psql`:
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/063-agent-access.sql
   ```
3. **Deploy** (triggers the GitHub Actions production deploy):
   ```bash
   git fetch origin && git log --oneline HEAD..origin/prod   # must print nothing
   git push origin feature/agent-api:prod
   ```
   Afterwards merge the branch into `main` too.
4. **Guy's permission to create rides**: `sql/gilad/README.md` §1, by Guy's email. Skip if the
   account already has it or ride creation is open to everyone.
5. **Register the token**: Guy's agent generates it (`ONBOARDING.md` §1) and sends the hash. Run
   the ISSUE statement in `sql/gilad/agent-tokens.sql`. It must return one row.

## Verify

```bash
curl -sS https://el-nino.site/api/v1/agent                      # discovery JSON
curl -sS https://el-nino.site/api/v1/agent/me                   # 401 invalid_token
```

**nginx upload size** (not verifiable from the repository). With a valid token, send 9 MB of junk:

```bash
head -c 9000000 /dev/zero | tr '\0' a | curl -sS -X POST https://el-nino.site/api/v1/agent/routes \
  -H @"$HOME/.elnino-header" -H "Content-Type: application/gpx+xml" \
  -H "Idempotency-Key: nginx-size-check" --data-binary @-
```

`invalid_gpx` is correct (nothing is stored). An HTML `413` page means nginx needs
`client_max_body_size 11m;` in the `/api/` location.

Then `GET /me` with Guy's token, and one `private` ride end to end before the real one.

## Rollback and kill switch

- Stop all agent access at once, without deploying:
  `UPDATE agent_tokens SET revoked_at = NOW() WHERE revoked_at IS NULL;`
- Code: revert the commit on `prod` and push. Leave the tables; the old code ignores them.
  Published rides stay. Unpublished agent drafts become visible by id again under the old rule if
  `public`, so cancel them first:
  `UPDATE events SET status='cancelled', is_active=false WHERE status='draft' AND id IN (SELECT event_id FROM agent_requests WHERE event_id IS NOT NULL);`

## Known limits

- Publishing consent is the agent's responsibility; the server does not verify it.
- Rate-limit counters are in memory: per process, reset on restart.
- A server crash in the instant between creating a draft or route and recording it can leave one
  extra unpublished, unlisted copy after a retry.
- `agent_requests` and `agent_audit_log` grow without cleanup (small at pilot volume).
- The original GPX bytes are not stored; a GPX download is rebuilt from the track.

## Tests

```bash
npm test                      # unit tests; the database suite is skipped
AGENT_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/DB npx vitest run src/agent
```

The second needs a throwaway local database with all of `sql/` applied.
