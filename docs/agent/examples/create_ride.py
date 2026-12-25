#!/usr/bin/env python3
"""Upload a GPX, create a draft ride, ask for approval, publish. Python 3.8+, standard library only.

    python create_ride.py route.gpx ride.json

Token: ELNINO_AGENT_TOKEN, or a file named by ELNINO_AGENT_TOKEN_FILE (default ~/.elnino-token).
With no token it shows a code to approve at el-nino.site/agent/authorize and saves the new token there.
Optional in ride.json: "autoStart", "autoFinishAfterMin" or "autoFinishAt" (all off by default).
Server: ELNINO_AGENT_API (default https://el-nino.site/api/v1/agent).
ride.json: every field of POST /rides except routeId. "name" is the organizer's title, used as
written. Leave "meetingPlace" out to be offered a suggestion from the GPX start to confirm.

Safe to run again after a failure: the Idempotency-Keys are derived from the inputs, so the same
files never create a second ride.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

API = os.environ.get("ELNINO_AGENT_API", "https://el-nino.site/api/v1/agent").rstrip("/")


TOKEN_FILE = os.environ.get("ELNINO_AGENT_TOKEN_FILE") or os.path.expanduser("~/.elnino-token")


def token():
    value = os.environ.get("ELNINO_AGENT_TOKEN")
    if not value:
        with open(TOKEN_FILE, encoding="ascii") as handle:
            value = handle.read()
    return value.strip()


def anonymous(path, body):
    request = urllib.request.Request(API + path, data=json.dumps(body).encode("utf-8"),
                                     headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)["data"], None
    except urllib.error.HTTPError as error:
        return None, json.load(error).get("code", str(error.code))


def connect():
    """Device authorization: the person approves the code in their own signed-in browser."""
    start, problem = anonymous("/device", {"agentName": "create_ride.py"})
    if problem:
        sys.exit("Could not start the connection: " + problem)
    print("Open %(verificationUrl)s and enter the code %(userCode)s" % start)
    deadline = time.time() + start["expiresIn"]
    while time.time() < deadline:
        time.sleep(start["interval"])
        issued, problem = anonymous("/device/token", {"deviceCode": start["deviceCode"]})
        if issued:
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
            with os.fdopen(os.open(TOKEN_FILE, flags, 0o600), "w", encoding="ascii") as handle:
                handle.write(issued["token"])
            print("Connected.")
            return
        if problem != "authorization_pending":
            sys.exit("Not connected: " + problem)
    sys.exit("The code expired; run again.")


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

    if not os.environ.get("ELNINO_AGENT_TOKEN") and not os.path.exists(TOKEN_FILE):
        connect()
    me = call("GET", "/me")
    if not me["permissions"]["canCreateRides"]:
        sys.exit("This account is not allowed to create rides yet.")

    digest = str(uuid.uuid5(uuid.NAMESPACE_URL, gpx.decode("utf-8", "replace")))
    name = urllib.parse.quote(ride["name"])
    route = call("POST", "/routes?name=" + name, gpx, "application/gpx+xml",
                 stable_key("route", digest, ride["name"]))
    print("Route %(routeId)s: %(distanceKm)s km, %(elevationGainM)s m climb" % route)

    if not ride.get("meetingPlace"):
        suggestion = route.get("suggestedMeetingPlace")
        print("The track starts here: " + route["startMapUrl"])
        hint = " [Enter = %s]" % suggestion if suggestion else ""
        answer = input("Where does the group meet?%s " % hint).strip()
        ride["meetingPlace"] = answer or suggestion or sys.exit("A meeting place is required.")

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
    print("Published.\nRide:     %(eventUrl)s\nInvite:   %(inviteUrl)s\nWhatsApp: %(whatsappUrl)s" % result)


if __name__ == "__main__":
    main()
