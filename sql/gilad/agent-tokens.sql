-- Agent token operations (sql/063). Run the statement you need, not the whole file.
-- Only HASHES go in here. Never ask the holder for the token itself.

-- ISSUE (30 days). Replace the hash and the email. Check that exactly one row is returned.
INSERT INTO agent_tokens (user_id, name, token_hash, scopes, expires_at)
SELECT DISTINCT u.id, 'guy-agent', '<SHA-256 HASH>',
       ARRAY['routes:write', 'rides:draft', 'rides:publish'],
       NOW() + INTERVAL '30 days'
  FROM users u
  JOIN auth_identities a ON a.user_id = u.id
 WHERE lower(a.email) = lower('<GUY EMAIL>')
RETURNING id, user_id, name, expires_at;

-- LIST
SELECT id, user_id, name, scopes, expires_at, revoked_at, last_used_at
  FROM agent_tokens ORDER BY id;

-- REVOKE ONE (takes effect on the next request)
UPDATE agent_tokens SET revoked_at = NOW() WHERE id = <TOKEN ID> AND revoked_at IS NULL;

-- REVOKE EVERYTHING (kill switch)
UPDATE agent_tokens SET revoked_at = NOW() WHERE revoked_at IS NULL;

-- AUDIT: what an agent did
SELECT at, token_id, method, path, status, error_code, route_id, event_id
  FROM agent_audit_log WHERE user_id = <USER ID> ORDER BY at DESC LIMIT 100;
