#!/usr/bin/env bash
# Upload a GPX, create a draft ride, ask for approval, publish. Needs bash and curl.
#
#   ELNINO_AGENT_TOKEN_FILE=~/.elnino-token ./create_ride.sh route.gpx "2027-01-08T06:30:00+02:00"
#
# ELNINO_AGENT_API overrides the server (default https://el-nino.site/api/v1/agent).
set -euo pipefail
API="${ELNINO_AGENT_API:-https://el-nino.site/api/v1/agent}"
GPX="$1"
STARTS_AT="$2"

# The token is passed to curl through a private header file, so it never appears in `ps`.
umask 077
HDR="$(mktemp)"
trap 'rm -f "$HDR"' EXIT
printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$ELNINO_AGENT_TOKEN_FILE")" > "$HDR"
call() { curl -sS --fail-with-body -H @"$HDR" "$@"; }
# Same input -> same key, so running the script again does not create a second ride.
key() { printf '%s' "$*" | sha256sum | cut -c1-64; }
field() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" <<<"$2"; }

call "$API/me"; echo

ROUTE=$(call -X POST "$API/routes?name=Morning%20ride" \
  -H "Idempotency-Key: $(key route "$(sha256sum < "$GPX")")" \
  -H "Content-Type: application/gpx+xml" \
  --data-binary @"$GPX")
echo "$ROUTE"
ROUTE_ID=$(field routeId "$ROUTE")

BODY="{\"routeId\":$ROUTE_ID,\"name\":\"Morning ride\",\"startsAt\":\"$STARTS_AT\",\"meetingPlace\":\"Main car park\",\"visibility\":\"private\"}"
DRAFT=$(call -X POST "$API/rides" \
  -H "Idempotency-Key: $(key ride "$BODY")" -H "Content-Type: application/json" -d "$BODY")
RIDE_ID=$(field rideId "$DRAFT")

PREVIEW=$(call "$API/rides/$RIDE_ID")
echo "$PREVIEW"
read -r -p "Publish this ride? Type yes to publish: " ANSWER
[ "$ANSWER" = "yes" ] || { echo "Left as a draft."; exit 0; }

HASH=$(field previewHash "$PREVIEW")
call -X POST "$API/rides/$RIDE_ID/publish" \
  -H "Idempotency-Key: $(key publish "$RIDE_ID" "$HASH")" -H "Content-Type: application/json" \
  -d "{\"previewHash\":\"$HASH\"}"
echo
