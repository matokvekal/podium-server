# Agent API — deployment and operations

**Deployed to production 2026-12-25** (server `5fe4602`, client `f0471d2`, `sql/063` applied).
Public onboarding page: https://el-nino.site/agent/connect

Not yet verified on production: an authenticated GPX upload and ride creation. The first private
test ride with a registered token is that check.

## Release 2026-12-25 (deployed)

Meeting points, invitation text, automatic start and finish, self-service authorization.
Server `31155a1`, client `6d4ab54`. `sql/064`, `065`, `066` applied (1,384 rides unchanged).

Backups: database `E:\DEV2026\ElNino-backups\prod-2026-12-25-pre064.dump` (restore-rehearsed;
strip every `SET (pg_attver=...)` line first), app files by the `ops-brouter` backup action,
nginx site in `/root/nginx-backups/` on the server.

nginx: applied. The crawler `map` is in `/etc/nginx/conf.d/elnino-link-preview.conf`, and the
`server` block of the `elnino` site has:

```nginx
location ~ ^/join/[A-Za-z0-9-]+$ {
    if ($elnino_link_preview_bot) { rewrite ^/join/(.*)$ /api/v1/link-preview/$1 last; }
    try_files $uri /index.html;
}
```

### Known limitations

- A ride-specific link preview needs a public, active ride; finished and private rides show the
  generic card. The picture in the preview is the site's default, not the invitation image.
- Times are absolute instants; rides have no time-zone field of their own.
- Meeting-place suggestions send the route's start coordinates to OpenStreetMap Nominatim
  (`GEOCODER_REVERSE_URL=off` disables the server side).
- Auto finish acts only on live rides. An auto-finished ride counts in statistics only for riders
  with a check-in or a recorded track.
- Publishing consent is asked by the assistant; the server cannot verify it.

### Known browser-test failures (elnino-e2e-test)

- `invitation-designer.spec.ts`: the first organizer test fails and the rest of that serial file
  does not run. It looks for element ids the app no longer has; it failed before this release.
- `original-flow.spec.ts` "after leaving, the ride page offers to join again": marked as a known
  defect.
- The whole suite exceeds the API limit of 300 requests per 15 minutes and then reports false
  failures. Run one spec file at a time.

## Connecting assistants

Users approve their own assistant at `/agent/authorize` and disconnect it
there. `sql/gilad/agent-tokens.sql` remains for listing, revoking and emergencies.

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
