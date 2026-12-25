# EL-NINO Agent API — onboarding for Guy's AI agent

**Send Guy this one link: https://el-nino.site/agent/connect** — the public, current version of
these instructions. This file is the repository reference.

You can create a cycling ride on Guy's EL-NINO account with four HTTPS calls. No browser, no
Google sign-in.

- Base URL: `https://el-nino.site/api/v1/agent`
- Discovery: `GET https://el-nino.site/api/v1/agent`
- OpenAPI 3.1: `GET https://el-nino.site/api/v1/agent/openapi.json`

> **The next release changes this workflow** (meeting-point suggestion, subtitle and
> invitation text, draft corrections with `PATCH /rides/{rideId}`, share links). The current
> text for assistants is the client's `public/agent/connect/instructions.txt`.

## Rules

1. **Never publish without Guy's explicit yes.** Show Guy the preview, wait for a clear approval
   of *that* ride, then publish. The server cannot check that Guy agreed: it only knows that a
   token with publish permission asked. This consent is your responsibility alone.
2. If the ride changes after Guy approved it, show it again and ask again.
3. Never invent ride facts. Ask Guy for the date, time, meeting place and visibility.
4. Keep the token secret: only in the `Authorization` header. Never in a URL, log, chat message,
   prompt transcript or source file.
5. If a call fails, report what failed. Do not fall back to browser automation.

## 1. Get connected (once)

Generate the token **on the machine the agent runs on**, so that it never travels:

```bash
python -c "import secrets,hashlib,os; t='eln_agent_'+secrets.token_urlsafe(32); f=os.open(os.path.expanduser('~/.elnino-token'), os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600); os.write(f, t.encode()); print(hashlib.sha256(t.encode()).hexdigest())"
```

The token is now in `~/.elnino-token`. What was printed is its SHA-256 hash. Send **only the
hash** to Gilad, who registers it against Guy's account. It is valid for 30 days.

Check the connection:

```bash
printf 'Authorization: Bearer %s\n' "$(cat ~/.elnino-token)" > ~/.elnino-header && chmod 600 ~/.elnino-header
curl -sS -H @"$HOME/.elnino-header" https://el-nino.site/api/v1/agent/me
```

```json
{"data":{"userId":1,"token":{"name":"guy-agent","scopes":["routes:write","rides:draft","rides:publish"],"expiresAt":"..."},
  "permissions":{"canCreateRides":true,"canCreatePrivateRides":true,"ridesPerWeek":3,"ridesCreatedLast7Days":0}}}
```

If `canCreateRides` is false, stop and tell Gilad.

## 2. Upload the GPX

The request body is the file itself. Not multipart, not base64, not JSON.

```bash
curl -sS -X POST "https://el-nino.site/api/v1/agent/routes?name=Latrun%20gravel&routeType=gravel" \
  -H @"$HOME/.elnino-header" \
  -H "Content-Type: application/gpx+xml" \
  -H "Idempotency-Key: $(uuidgen)" \
  --data-binary @route.gpx
```

```json
{"data":{"routeId":123,"distanceKm":37.2,"elevationGainM":410,"hasElevation":true,
  "pointCount":2841,"start":{"lat":31.85,"lon":34.94},"warnings":[]}}
```

Limits: UTF-8 GPX, 10 MB, 2 to 50,000 track points (`trkpt`, or `rtept` if there are none).
`routeType`: `road`, `gravel`, `mtb`, `mixed`. The route is private to Guy until a public ride on
it is published.

## 3. Create a draft ride

```bash
curl -sS -X POST https://el-nino.site/api/v1/agent/rides \
  -H @"$HOME/.elnino-header" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"routeId":123,"name":"Friday gravel","startsAt":"2027-01-08T06:30:00+02:00",
       "meetingPlace":"Latrun junction car park","visibility":"public",
       "description":"Easy pace, one coffee stop.","activityType":"gravel"}'
```

| Field | Required | Notes |
|---|---|---|
| `routeId` | yes | from step 2 |
| `name` | yes | up to 255 characters; Hebrew is fine |
| `startsAt` | yes | ISO 8601 **with offset**, in the future. Israel: `+02:00` winter, `+03:00` summer |
| `meetingPlace` | yes | text shown to riders |
| `visibility` | yes | `public` (listed for everyone), `registered` (signed-in users), `private` (invitation only) |
| `description` | no | up to 4000 characters |
| `meetingPoint` | no | `{"lat":..,"lon":..}`; default is the route start |
| `activityType` | no | `road`, `mtb`, `gravel`, `running`, `hiking` |
| `country` | no | two capital letters, default `IL` |
| `durationMin` | no | minutes |
| `requiresApproval` | no | riders wait for Guy's approval |
| `joinAsRider` | no | put Guy on the start list |

Unknown fields are rejected. The response is the preview (step 4).

## 4. Preview, then ask Guy

```bash
curl -sS -H @"$HOME/.elnino-header" https://el-nino.site/api/v1/agent/rides/RIDE_ID
```

Show Guy: name, date and time (in local time; the API returns UTC), meeting place, visibility,
distance, climb, description and any `warnings`. `previewUrl` opens the draft in the web app if
Guy is signed in. A draft is visible to Guy only. The app has no Publish button, so publishing
happens through you.

## 5. Publish (only after Guy says yes)

```bash
curl -sS -X POST https://el-nino.site/api/v1/agent/rides/RIDE_ID/publish \
  -H @"$HOME/.elnino-header" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"previewHash":"THE_HASH_FROM_THE_PREVIEW_GUY_APPROVED"}'
```

```json
{"data":{"rideId":"...","status":"published","code":"25122026L",
  "eventUrl":"https://el-nino.site/events/...","inviteUrl":"https://el-nino.site/join/25122026L"}}
```

Give Guy `eventUrl` and `inviteUrl`. For a QR code, encode `inviteUrl`. (The digits in `code` are
the date the ride was created, not the ride date.)

## Retries

Make one `Idempotency-Key` per action and **keep it** until you have an answer. After a timeout
or network error, send the identical request with the same key: you get the original result, not a
second ride. A replayed answer has the header `Idempotent-Replayed: true`. Do not generate a new
key for a retry.

## Errors

Every error is `{"code":"...","message":"..."}`.

| HTTP | code | What to do |
|---|---|---|
| 400 | `invalid_request`, `idempotency_key_required` | fix the request (`details` names the field) |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | stop; ask Guy/Gilad for a new token |
| 402 | `plan_required` | the account's plan does not allow it |
| 403 | `missing_scope`, `forbidden` | not permitted; do not work around it |
| 404 | `route_not_found`, `ride_not_found` | not Guy's, or it does not exist |
| 409 | `request_in_progress` | wait `Retry-After` seconds, retry with the same key |
| 409 | `preview_changed` | fetch the preview again and ask Guy again |
| 409 | `start_time_passed`, `no_route`, `not_publishable`, `conflict` | tell Guy |
| 413 / 415 / 422 | `file_too_large`, `unsupported_media_type`, `invalid_gpx` | check the file and `Content-Type` |
| 422 | `idempotency_key_reused` | that key belongs to a different request; use a new one |
| 429 | `rate_limited` | wait for `Retry-After` |
| 503 | `agent_access_not_configured` | server setup is incomplete; tell Gilad |

Rate limits: 120 requests per 15 minutes; per hour 20 uploads, 20 drafts, 20 publishes. Guy's
account also has a weekly ride limit, and drafts count towards it.

## Not available

Editing, cancelling, deleting, finding or joining rides, and participant lists. Ask Guy to use the
app. To disconnect: `curl -sS -X DELETE -H @"$HOME/.elnino-header" https://el-nino.site/api/v1/agent/token`.

## Complete Python client

Save as `create_ride.py`. It uploads, creates the draft, prints the preview and asks before
publishing. Running it again with the same inputs does not create a second ride. If you drive the
API yourself, the confirmation prompt is what your "ask Guy" step replaces.

```bash
export ELNINO_AGENT_TOKEN_FILE=~/.elnino-token
python create_ride.py route.gpx ride.json
```

`ride.json`:

```json
{"name":"Friday gravel","startsAt":"2027-01-08T06:30:00+02:00",
 "meetingPlace":"Latrun junction car park","visibility":"private"}
```

```python
#!/usr/bin/env python3
"""Upload a GPX, create a draft ride, ask for approval, publish. Python 3.8+, standard library only.

    python create_ride.py route.gpx ride.json

Token: ELNINO_AGENT_TOKEN, or a file named by ELNINO_AGENT_TOKEN_FILE.
Server: ELNINO_AGENT_API (default https://el-nino.site/api/v1/agent).
ride.json: every field of POST /rides except routeId.

Safe to run again after a failure: the Idempotency-Keys are derived from the inputs, so the same
files never create a second ride.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

API = os.environ.get("ELNINO_AGENT_API", "https://el-nino.site/api/v1/agent").rstrip("/")


def token():
    value = os.environ.get("ELNINO_AGENT_TOKEN")
    if not value:
        with open(os.environ["ELNINO_AGENT_TOKEN_FILE"], encoding="ascii") as handle:
            value = handle.read()
    return value.strip()


def call(method, path, body=None, content_type="application/json", key=None):
    headers = {"Authorization": "Bearer " + token(), "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = content_type
    if key:
        headers["Idempotency-Key"] = key
    request = urllib.request.Request(API + path, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.load(response)["data"]
    except urllib.error.HTTPError as error:
        sys.exit("%s %s failed: %s %s" % (method, path, error.code, error.read().decode("utf-8", "replace")))


def stable_key(*parts):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "|".join(parts)))


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    with open(sys.argv[1], "rb") as handle:
        gpx = handle.read()
    with open(sys.argv[2], encoding="utf-8") as handle:
        ride = json.load(handle)

    me = call("GET", "/me")
    if not me["permissions"]["canCreateRides"]:
        sys.exit("This account is not allowed to create rides yet.")

    digest = str(uuid.uuid5(uuid.NAMESPACE_URL, gpx.decode("utf-8", "replace")))
    name = urllib.parse.quote(ride["name"])
    route = call("POST", "/routes?name=" + name, gpx, "application/gpx+xml",
                 stable_key("route", digest, ride["name"]))
    print("Route %(routeId)s: %(distanceKm)s km, %(elevationGainM)s m climb" % route)

    ride["routeId"] = route["routeId"]
    body = json.dumps(ride, sort_keys=True).encode("utf-8")
    preview = call("POST", "/rides", body, key=stable_key("ride", body.decode("utf-8")))
    # Read it fresh: a replayed create returns the preview as it was the first time.
    preview = call("GET", "/rides/" + preview["rideId"])
    print(json.dumps(preview, indent=2, ensure_ascii=False))

    if input("Publish this ride? Type yes to publish: ").strip().lower() != "yes":
        print("Left as a draft: " + preview["previewUrl"])
        return
    result = call("POST", "/rides/%s/publish" % preview["rideId"],
                  json.dumps({"previewHash": preview["previewHash"]}).encode("utf-8"),
                  key=stable_key("publish", preview["rideId"], preview["previewHash"]))
    print("Published.\nRide:   %(eventUrl)s\nInvite: %(inviteUrl)s" % result)


if __name__ == "__main__":
    main()
```
