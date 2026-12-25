// End-to-end over HTTP against a REAL Postgres with sql/ applied, including sql/063.
// Skipped unless AGENT_TEST_DATABASE_URL points at a database on this machine:
//
//   AGENT_TEST_DATABASE_URL=postgresql://e2e@127.0.0.1:55441/agent_test npx vitest run src/agent
//
// It never uses DATABASE_URL from .env.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.AGENT_TEST_DATABASE_URL;
const local = !!url && ["127.0.0.1", "localhost"].includes(new URL(url).hostname);

const gpxFile = (offset = 0) => {
  const points = Array.from({ length: 200 }, (_, i) => {
    const ele = 100 + Math.min(i, 100) * 2 + (i % 2); // 200 m of climb plus 1 m jitter
    return `<trkpt lat="${31.8 + offset + i * 0.001}" lon="34.95"><ele>${ele}</ele></trkpt>`;
  }).join("");
  return Buffer.from(`<?xml version="1.0"?><gpx><trk><trkseg>${points}</trkseg></trk></gpx>`);
};
const tomorrow = () => new Date(Date.now() + 36 * 3600_000).toISOString();

describe.skipIf(!local)("agent API (real database)", () => {
  let app: import("express").Express;
  let db: typeof import("../db/pool.js");
  let userA: number;
  let userB: number;
  let noCreate: number;

  async function makeUser(canCreate: boolean): Promise<number> {
    const { createUserWithIdentity } = await import("../services/user.service.js");
    const key = randomUUID();
    const user = await createUserWithIdentity({
      provider: "GOOGLE",
      providerUserId: key,
      email: `${key}@example.test`,
      phone: null,
      profile: { firstName: "Agent", lastName: "Test", avatarUrl: null },
    });
    if (canCreate) {
      await db.execute(
        "INSERT INTO entitlement_grants (user_id, feature, source) VALUES ($1, 'create_events', 'manual')",
        [user.id],
      );
      await db.execute("UPDATE user_limits SET events_per_week = 50 WHERE user_id = $1", [user.id]);
    }
    return user.id;
  }

  async function makeToken(
    userId: number,
    options: { scopes?: string[]; expired?: boolean; revoked?: boolean } = {},
  ): Promise<string> {
    const token = `eln_agent_${randomBytes(32).toString("base64url")}`;
    await db.execute(
      `INSERT INTO agent_tokens (user_id, name, token_hash, scopes, created_at, expires_at, revoked_at)
       VALUES ($1, 'test', $2, $3, NOW() - INTERVAL '2 days', NOW() + $4::interval, $5)`,
      [
        userId,
        createHash("sha256").update(token).digest("hex"),
        options.scopes ?? ["routes:write", "rides:draft", "rides:publish"],
        options.expired ? "-1 day" : "20 days",
        options.revoked ? new Date() : null,
      ],
    );
    return token;
  }

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const upload = (token: string, key = randomUUID(), body = gpxFile(), query = "") =>
    request(app)
      .post(`/api/v1/agent/routes${query}`)
      .set(bearer(token))
      .set("Idempotency-Key", key)
      .set("Content-Type", "application/gpx+xml")
      .send(body);
  const draft = (token: string, body: object, key = randomUUID()) =>
    request(app)
      .post("/api/v1/agent/rides")
      .set(bearer(token))
      .set("Idempotency-Key", key)
      .send(body);
  const publish = (token: string, rideId: string, previewHash: string, key = randomUUID()) =>
    request(app)
      .post(`/api/v1/agent/rides/${rideId}/publish`)
      .set(bearer(token))
      .set("Idempotency-Key", key)
      .send({ previewHash });
  const ride = (routeId: number, extra: object = {}) => ({
    routeId,
    name: "Agent ride",
    startsAt: tomorrow(),
    meetingPlace: "Car park",
    visibility: "public",
    ...extra,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { env } = await import("../config/env.js");
    // Belt and braces: .env may point at production, and this suite writes.
    if (env.DATABASE_URL !== url) throw new Error("refusing to run: not the test database");
    db = await import("../db/pool.js");
    app = (await import("../app.js")).createApp();
    userA = await makeUser(true);
    userB = await makeUser(true);
    noCreate = await makeUser(false);
  }, 60_000);
  afterAll(async () => {
    await db.closePool();
  });

  it("serves discovery and OpenAPI without a token", async () => {
    const index = await request(app).get("/api/v1/agent");
    expect(index.body.openapi).toBe("/api/v1/agent/openapi.json");
    const spec = await request(app).get(index.body.openapi);
    expect(spec.body.openapi).toBe("3.1.0");
    expect(Object.keys(spec.body.paths)).toContain("/rides/{rideId}/publish");
  });

  it("rejects missing, unknown, expired and revoked tokens", async () => {
    const get = (header?: string) => {
      const r = request(app).get("/api/v1/agent/me");
      return header ? r.set("Authorization", header) : r;
    };
    expect((await get()).body.code).toBe("invalid_token");
    expect((await get(`Bearer eln_agent_${"a".repeat(43)}`)).body.code).toBe("invalid_token");
    const expired = await get(`Bearer ${await makeToken(userA, { expired: true })}`);
    expect([expired.status, expired.body.code]).toEqual([401, "token_expired"]);
    const revoked = await get(`Bearer ${await makeToken(userA, { revoked: true })}`);
    expect([revoked.status, revoked.body.code]).toEqual([401, "token_revoked"]);
  });

  it("lets a token revoke itself", async () => {
    const token = await makeToken(userA);
    await request(app).delete("/api/v1/agent/token").set(bearer(token)).expect(200);
    await request(app).get("/api/v1/agent/me").set(bearer(token)).expect(401);
  });

  it("is not accepted by the app's own endpoints", async () => {
    const token = await makeToken(userA);
    await request(app).get("/api/v1/events").set(bearer(token)).expect(401);
    await request(app).get("/api/v1/routes").set(bearer(token)).expect(401);
  });

  it("refuses to store a token for more than 30 days", async () => {
    await expect(
      db.execute(
        `INSERT INTO agent_tokens (user_id, name, token_hash, scopes, expires_at)
         VALUES ($1, 'long', $2, ARRAY['rides:draft'], NOW() + INTERVAL '31 days')`,
        [userA, "f".repeat(64)],
      ),
    ).rejects.toThrow(/agent_tokens_max_30_days/);
  });

  it("enforces scopes", async () => {
    const readOnly = await makeToken(userA, { scopes: ["rides:draft"] });
    const res = await upload(readOnly);
    expect([res.status, res.body.code]).toEqual([403, "missing_scope"]);
  });

  it("uploads, drafts, previews and publishes, with drafts hidden until then", async () => {
    const token = await makeToken(userA);
    const me = await request(app).get("/api/v1/agent/me").set(bearer(token)).expect(200);
    expect(me.body.data.permissions.canCreateRides).toBe(true);

    const uploadKey = randomUUID();
    const up = await upload(token, uploadKey).expect(201);
    expect(up.body.data).toMatchObject({
      pointCount: 200,
      elevationGainM: 199,
      hasElevation: true,
    });
    expect(up.body.data.distanceKm).toBeCloseTo(22.1, 1);
    const { routeId } = up.body.data;
    const again = await upload(token, uploadKey).expect(201);
    expect(again.body).toEqual(up.body);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    await request(app).get(`/api/v1/routes/${routeId}`).expect(404);

    const draftKey = randomUUID();
    const body = ride(routeId);
    const created = await draft(token, body, draftKey).expect(201);
    const preview = created.body.data;
    expect(preview).toMatchObject({ status: "draft", visibility: "public", elevationGainM: 199 });
    expect((await draft(token, body, draftKey).expect(201)).body.data.rideId).toBe(preview.rideId);
    const reused = await draft(token, ride(routeId, { name: "Other" }), draftKey);
    expect([reused.status, reused.body.code]).toEqual([422, "idempotency_key_reused"]);

    // Nothing of a draft is public.
    await request(app).get(`/api/v1/events/${preview.rideId}`).expect(404);
    await request(app).get(`/api/v1/events/${preview.rideId}/route`).expect(404);
    await request(app).get(`/api/v1/routes/${routeId}`).expect(404);
    const listed = async () =>
      JSON.stringify((await request(app).get("/api/v1/events/public?limit=50")).body);
    expect(await listed()).not.toContain(preview.rideId);

    const stale = await publish(token, preview.rideId, "0".repeat(64));
    expect([stale.status, stale.body.code]).toEqual([409, "preview_changed"]);

    const publishKey = randomUUID();
    const done = await publish(token, preview.rideId, preview.previewHash, publishKey).expect(200);
    expect(done.body.data.status).toBe("published");
    expect(done.body.data.inviteUrl).toBe(`https://el-nino.site/join/${done.body.data.code}`);
    expect(done.body.data.eventUrl).toBe(`https://el-nino.site/events/${preview.rideId}`);
    const replay = await publish(token, preview.rideId, preview.previewHash, publishKey);
    expect(replay.body).toEqual(done.body);

    await request(app).get(`/api/v1/events/${preview.rideId}`).expect(200);
    await request(app).get(`/api/v1/routes/${routeId}`).expect(200);
    await request(app).get(`/api/v1/events/by-code/${done.body.data.code}`).expect(200);
    expect(await listed()).toContain(preview.rideId);

    const count = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM events WHERE owner_id = $1 AND name = 'Agent ride'",
      [userA],
    );
    expect(count?.n).toBe(1);
  });

  it("keeps the track of a registered ride unlisted after publishing", async () => {
    const token = await makeToken(userA);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(0.5)).expect(201)).body.data;
    const preview = (await draft(token, ride(routeId, { visibility: "registered" })).expect(201))
      .body.data;
    await publish(token, preview.rideId, preview.previewHash).expect(200);
    await request(app).get(`/api/v1/routes/${routeId}`).expect(404);
  });

  it("keeps the title exact, stores invitation text apart, and lets a draft be corrected", async () => {
    const token = await makeToken(userA);
    const up = (await upload(token, randomUUID(), gpxFile(0.7), "?lang=he").expect(201)).body.data;
    expect(up.startMapUrl).toContain("openstreetmap.org");
    expect(up.suggestedMeetingPlace).toBeNull(); // the geocoder is off under test
    const name = "  רכיבת שבת <Ben Shemen> & friends";
    const created = (
      await draft(
        token,
        ride(up.routeId, {
          name,
          subtitle: "Saturday road ride",
          invitationText: "22 km from the car park.",
          meetingInstructions: "Behind the petrol station",
          meetingPoint: { lat: 31.9, lon: 35.01 },
        }),
      ).expect(201)
    ).body.data;
    expect(created).toMatchObject({
      name: name.trim(),
      subtitle: "Saturday road ride",
      invitationText: "22 km from the car park.",
      meetingInstructions: "Behind the petrol station",
      meetingPoint: { lat: 31.9, lon: 35.01 },
      routeStart: up.start,
      warnings: [],
    });

    const patch = (body: object, as = token) =>
      request(app).patch(`/api/v1/agent/rides/${created.rideId}`).set(bearer(as)).send(body);
    const fixed = (await patch({ subtitle: "Changed", meetingPlace: "Gate 2" }).expect(200)).body
      .data;
    expect(fixed).toMatchObject({
      name: name.trim(),
      subtitle: "Changed",
      invitationText: "22 km from the car park.",
      meetingPlace: "Gate 2",
    });
    expect(fixed.previewHash).not.toBe(created.previewHash);
    expect((await patch({ name: "x" }, await makeToken(userB))).status).toBe(404);
    expect((await patch({})).status).toBe(400);

    // An approval of the earlier preview does not cover the corrected ride.
    const stale = await publish(token, created.rideId, created.previewHash);
    expect(stale.body.code).toBe("preview_changed");
    const code = (await publish(token, created.rideId, fixed.previewHash).expect(200)).body.data;
    expect(code.shareMessage.startsWith(`${name.trim()}\nChanged`)).toBe(true);
    expect(code.whatsappUrl).toContain("https://wa.me/?text=");
    expect((await patch({ name: "Too late" })).body.code).toBe("not_editable");

    const card = await request(app).get(`/api/v1/link-preview/${code.code}`).expect(200);
    expect(card.text).toContain("רכיבת שבת &lt;Ben Shemen&gt; &amp; friends");
    expect(card.text).toContain("Changed — 22 km from the car park.");
    const seen = await request(app).get(`/api/v1/events/${created.rideId}`).expect(200);
    expect(seen.body.data.meetingInstructions).toBe("Behind the petrol station");
  });

  it("gives a private ride only the generic link card", async () => {
    const token = await makeToken(userA);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(0.9)).expect(201)).body.data;
    const preview = (
      await draft(token, ride(routeId, { visibility: "private", name: "Secret loop" })).expect(201)
    ).body.data;
    const done = (await publish(token, preview.rideId, preview.previewHash).expect(200)).body.data;
    const card = await request(app).get(`/api/v1/link-preview/${done.code}`).expect(200);
    expect(card.text).not.toContain("Secret loop");
  });

  it("does not let one user touch another's route or ride", async () => {
    const a = await makeToken(userA);
    const b = await makeToken(userB);
    const { routeId } = (await upload(a, randomUUID(), gpxFile(1)).expect(201)).body.data;
    const stolen = await draft(b, ride(routeId));
    expect([stolen.status, stolen.body.code]).toEqual([404, "route_not_found"]);
    const preview = (await draft(a, ride(routeId)).expect(201)).body.data;
    await request(app).get(`/api/v1/agent/rides/${preview.rideId}`).set(bearer(b)).expect(404);
    await publish(b, preview.rideId, preview.previewHash).expect(404);
    await request(app).get(`/api/v1/agent/rides/${preview.rideId}`).set(bearer(a)).expect(200);
  });

  it("applies the user's own permissions and the business rules", async () => {
    const token = await makeToken(noCreate);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(2)).expect(201)).body.data;
    expect((await draft(token, ride(routeId))).status).toBe(403);

    const a = await makeToken(userA);
    const own = (await upload(a, randomUUID(), gpxFile(3)).expect(201)).body.data.routeId;
    const past = await draft(a, ride(own, { startsAt: "2020-01-01T07:00:00+02:00" }));
    expect(past.status).toBe(400);
  });

  it("can reuse a key after a failure that created nothing", async () => {
    const token = await makeToken(userA);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(4)).expect(201)).body.data;
    const key = randomUUID();
    await draft(token, ride(routeId, { startsAt: "2020-01-01T07:00:00+02:00" }), key).expect(400);
    await draft(token, ride(routeId), key).expect(201);
  });

  it("creates one ride when the same request arrives twice at once", async () => {
    const token = await makeToken(userA);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(5)).expect(201)).body.data;
    const key = randomUUID();
    const body = ride(routeId, { name: "Concurrent" });
    const results = await Promise.all([draft(token, body, key), draft(token, body, key)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const count = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM events WHERE name = 'Concurrent' AND owner_id = $1",
      [userA],
    );
    expect(count?.n).toBe(1);
  });

  it("publishes a private ride without exposing it or its track", async () => {
    const token = await makeToken(userA);
    const { routeId } = (await upload(token, randomUUID(), gpxFile(6)).expect(201)).body.data;
    const preview = (await draft(token, ride(routeId, { visibility: "private" })).expect(201)).body
      .data;
    await publish(token, preview.rideId, preview.previewHash).expect(200);
    await request(app).get(`/api/v1/events/${preview.rideId}`).expect(404);
    await request(app).get(`/api/v1/routes/${routeId}`).expect(404);
  });

  it("validates input", async () => {
    const token = await makeToken(userA);
    const noKey = await request(app).post("/api/v1/agent/rides").set(bearer(token)).send(ride(1));
    expect(noKey.body.code).toBe("idempotency_key_required");
    expect((await draft(token, ride(1, { startsAt: "2027-01-08T07:00:00" }))).status).toBe(400);
    expect((await draft(token, ride(1, { visibility: undefined }))).status).toBe(400);
    expect((await draft(token, ride(1, { promoteOnly: true }))).status).toBe(400);
    expect((await upload(token, randomUUID(), Buffer.from("nope"))).body.code).toBe("invalid_gpx");
    const big = await upload(token, randomUUID(), Buffer.alloc(11 * 1024 * 1024, "a"));
    expect([big.status, big.body.code]).toEqual([413, "file_too_large"]);
    const json = await request(app)
      .post("/api/v1/agent/routes")
      .set(bearer(token))
      .set("Idempotency-Key", randomUUID())
      .send({ points: [] });
    expect(json.status).toBe(415);
  });

  it("audits actions and refusals without storing the token", async () => {
    const token = await makeToken(userB, { scopes: ["rides:draft"] });
    await upload(token).expect(403);
    await new Promise((r) => setTimeout(r, 200));
    const rows = await db.query<Record<string, unknown>>(
      "SELECT * FROM agent_audit_log WHERE user_id = $1 ORDER BY id DESC LIMIT 1",
      [userB],
    );
    expect(rows[0]).toMatchObject({ method: "POST", status: 403, error_code: "missing_scope" });
    const everything = await db.query(
      `SELECT row_to_json(t)::text FROM agent_tokens t
       UNION ALL SELECT row_to_json(a)::text FROM agent_audit_log a
       UNION ALL SELECT row_to_json(r)::text FROM agent_requests r`,
    );
    expect(JSON.stringify(everything)).not.toContain("eln_agent_");
  });

  // Last: it exhausts this IP's budget for rejected credentials.
  it("rate limits repeated bad credentials", async () => {
    let status = 0;
    for (let i = 0; i < 30 && status !== 429; i++) {
      status = (await request(app).get("/api/v1/agent/me").set(bearer("wrong"))).status;
    }
    expect(status).toBe(429);
  });
});
