// AUTO START / AUTO FINISH and self-service authorization against a REAL Postgres with sql/
// applied. Skipped unless AGENT_TEST_DATABASE_URL points at a database on this machine.

import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.AGENT_TEST_DATABASE_URL;
const local = url ? ["localhost", "127.0.0.1"].includes(new URL(url).hostname) : false;

describe.skipIf(!local)("ride automation and agent connection (database)", () => {
  let app: import("express").Express;
  let db: typeof import("../db/pool.js");
  let events: typeof import("./event.service.js");
  let sweep: () => Promise<number>;
  let jwt: (userId: number) => Promise<string>;
  let owner: number;
  let rider: number;

  async function makeUser(): Promise<number> {
    const { createUserWithIdentity } = await import("./user.service.js");
    const key = randomUUID();
    const user = await createUserWithIdentity({
      provider: "GOOGLE",
      providerUserId: key,
      email: `${key}@example.test`,
      phone: null,
      profile: { firstName: "Auto", lastName: "Test", avatarUrl: null },
    });
    await db.execute(
      "INSERT INTO entitlement_grants (user_id, feature, source) VALUES ($1, 'create_events', 'manual')",
      [user.id],
    );
    await db.execute(
      "UPDATE user_limits SET events_per_week = 500, concurrent_live_events = 100 WHERE user_id = $1",
      [user.id],
    );
    return user.id;
  }

  const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);
  const make = (extra: object = {}) =>
    events.createEvent(owner, {
      name: "Auto ride",
      type: "RIDE",
      requiresBib: false,
      requiresApproval: false,
      startsAt: inMinutes(60),
      displayMode: "standard",
      visibility: "public",
      status: "published",
      autoStart: true,
      ...extra,
    } as never);
  /** Moves a ride's scheduled start (and optionally real start) into the past. */
  const age = (id: string, startMin: number, startedMin?: number) =>
    db.execute(
      `UPDATE events SET starts_at = NOW() - $2 * INTERVAL '1 minute',
         started_at = CASE WHEN $3::int IS NULL THEN started_at
                           ELSE NOW() - $3 * INTERVAL '1 minute' END WHERE id = $1`,
      [id, startMin, startedMin ?? null],
    );
  const row = async (id: string) =>
    (await db.queryOne<{ status: string; auto_started_at: Date | null; auto_finish_at: Date | null }>(
      "SELECT status, auto_started_at, auto_finish_at FROM events WHERE id = $1",
      [id],
    ))!;
  const history = async (id: string) =>
    (
      await db.query<{ action: string }>(
        "SELECT action FROM event_history WHERE event_id = $1 ORDER BY id",
        [id],
      )
    ).map((r) => r.action);

  const as = async (user: number) => ({ Authorization: `Bearer ${await jwt(user)}` });

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { env } = await import("../config/env.js");
    if (env.DATABASE_URL !== url) throw new Error("refusing to run: not the test database");
    db = await import("../db/pool.js");
    events = await import("./event.service.js");
    sweep = (await import("./rideAutomation.service.js")).runAutomationSweep;
    app = (await import("../app.js")).createApp();
    const { signAccessToken } = await import("../lib/jwt.js");
    jwt = (userId) => signAccessToken({ sub: String(userId), role: "RIDER", sid: "1" });
    owner = await makeUser();
    rider = await makeUser();
  }, 60_000);
  afterAll(async () => {
    await db.closePool();
  });

  it("is off unless asked for", async () => {
    const ride = await make({ autoStart: undefined });
    await age(ride.id, 1);
    await sweep();
    expect((await row(ride.id)).status).toBe("published");
  });

  it("starts a due ride once, marking no rider as having started", async () => {
    const ride = await make();
    await events.joinEvent(rider, ride.code, undefined);
    await sweep();
    expect((await row(ride.id)).status).toBe("published"); // not due yet
    await age(ride.id, 1);
    await Promise.all([sweep(), sweep()]);
    expect((await row(ride.id)).status).toBe("live");
    expect(await history(ride.id)).toEqual(["AUTO_START"]);
    const marked = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM event_participants WHERE event_id = $1 AND attendance_status IN ('present', 'started')",
      [ride.id],
    );
    expect(marked?.n).toBe(0);
  });

  it("never starts a cancelled or draft ride, and only records a missed one", async () => {
    const cancelled = await make();
    await events.cancelEvent(cancelled.id, owner);
    const draft = await make({ status: "draft" });
    const late = await make();
    for (const r of [cancelled, draft]) await age(r.id, 1);
    await age(late.id, 90); // past the 60 minute grace
    await sweep();
    await sweep();
    expect((await row(cancelled.id)).status).toBe("cancelled");
    expect((await row(draft.id)).status).toBe("draft");
    expect((await row(late.id)).status).toBe("published");
    expect(await history(late.id)).toEqual(["AUTO_START_MISSED"]);
  });

  it("finishes after the configured length, counted from the real start", async () => {
    const ride = await make({ autoStart: false, autoFinishAfterMin: 120 });
    await events.changeEventStatus(ride.id, owner, "live"); // manual start
    await age(ride.id, 200, 60);
    await sweep();
    expect((await row(ride.id)).status).toBe("live");
    await age(ride.id, 200, 121);
    await sweep();
    expect((await row(ride.id)).status).toBe("finished");
    expect(await history(ride.id)).toEqual(["AUTO_FINISH"]);
  });

  it("leaves a manual finish alone", async () => {
    const ride = await make({ autoStart: false, autoFinishAfterMin: 1 });
    await events.changeEventStatus(ride.id, owner, "live");
    await events.changeEventStatus(ride.id, owner, "finished");
    await sweep();
    expect(await history(ride.id)).toEqual([]);
  });

  it("moves a fixed finish with the start and re-arms auto start", async () => {
    const start = inMinutes(60);
    const ride = await make({ startsAt: start, autoFinishAt: inMinutes(180) });
    await db.execute("UPDATE events SET auto_started_at = NOW() WHERE id = $1", [ride.id]);
    const before = (await row(ride.id)).auto_finish_at!.getTime();
    await events.updateEventDetails(ride.id, owner, {
      startsAt: new Date(start.getTime() + 30 * 60_000),
    } as never);
    const after = await row(ride.id);
    expect(after.auto_finish_at!.getTime() - before).toBe(30 * 60_000);
    expect(after.auto_started_at).toBeNull();
    await expect(
      events.updateEventDetails(ride.id, owner, { autoFinishAt: inMinutes(1) } as never),
    ).rejects.toThrow(/after the start/);
    await expect(make({ autoFinishAt: inMinutes(200), autoFinishAfterMin: 60 })).rejects.toThrow(
      /not both/,
    );
  });

  it("shows history to the organizer only", async () => {
    const ride = await make();
    await age(ride.id, 1);
    await sweep();
    const get = async (user: number) =>
      request(app).get(`/api/v1/events/${ride.id}/history`).set(await as(user));
    expect((await get(owner)).body.data[0].action).toBe("AUTO_START");
    expect((await get(rider)).status).toBe(403);
  });

  it("connects an assistant without the operator, once, and lets the person disconnect it", async () => {
    const started = (
      await request(app).post("/api/v1/agent/device").send({ agentName: "My Assistant" }).expect(201)
    ).body.data;
    expect(started.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(started.verificationUrl).not.toContain(started.userCode);
    const collect = () =>
      request(app).post("/api/v1/agent/device/token").send({ deviceCode: started.deviceCode });
    expect((await collect()).body.code).toBe("authorization_pending");

    const decide = async (step: string, userCode: string) =>
      request(app)
        .post(`/api/v1/agent/authorizations/${step}`)
        .set(await as(owner))
        .send({ userCode });
    await request(app)
      .post("/api/v1/agent/authorizations/approve")
      .send({ userCode: started.userCode })
      .expect(401);
    expect((await decide("lookup", "BBBB-BBBB")).status).toBe(404);
    const seen = await decide("lookup", started.userCode.toLowerCase().replace("-", " "));
    expect(seen.body.data).toMatchObject({ agentName: "My Assistant", tokenLifetimeDays: 30 });
    expect((await decide("approve", started.userCode)).status).toBe(200);
    expect((await decide("approve", started.userCode)).status).toBe(404);

    const { token } = (await collect().expect(200)).body.data;
    expect((await collect()).body.code).toBe("expired_token");
    const me = () => request(app).get("/api/v1/agent/me").set("Authorization", `Bearer ${token}`);
    expect((await me().expect(200)).body.data.userId).toBe(owner);

    const list = await request(app).get("/api/v1/agent/authorizations/tokens").set(await as(owner));
    const [connection] = list.body.data;
    await request(app)
      .delete(`/api/v1/agent/authorizations/tokens/${connection.id}`)
      .set(await as(rider))
      .expect(404);
    await request(app)
      .delete(`/api/v1/agent/authorizations/tokens/${connection.id}`)
      .set(await as(owner))
      .expect(200);
    await me().expect(401);
  });

  it("reports a refusal to the assistant", async () => {
    const started = (
      await request(app).post("/api/v1/agent/device").send({ agentName: "Other" }).expect(201)
    ).body.data;
    await request(app)
      .post("/api/v1/agent/authorizations/deny")
      .set(await as(owner))
      .send({ userCode: started.userCode })
      .expect(200);
    const res = await request(app)
      .post("/api/v1/agent/device/token")
      .send({ deviceCode: started.deviceCode });
    expect([res.status, res.body.code]).toEqual([403, "access_denied"]);
  });
});
