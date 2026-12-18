// sql/062: the invitation write must never report success when the column is missing.
import { beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.fn();
vi.mock("../db/pool.js", () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: (...a: unknown[]) => execute(...a),
  withTransaction: vi.fn(),
}));

const { updateEventInvitationConfig } = await import("./event.queries.js");
beforeEach(() => {
  execute.mockReset().mockResolvedValue(1);
});

describe("updateEventInvitationConfig", () => {
  it("binds the JSON, and null clears the column", async () => {
    await updateEventInvitationConfig("e1", { v: 1, template: "the_experience" });
    await updateEventInvitationConfig("e1", null);
    expect(execute.mock.calls[0]?.[1]).toEqual(["e1", '{"v":1,"template":"the_experience"}']);
    expect(execute.mock.calls[1]?.[1]).toEqual(["e1", null]);
  });

  it("a missing column is an explicit 503, not a silent skip", async () => {
    execute.mockRejectedValue({ code: "42703", message: 'column "invitation_config" does not exist' });
    await expect(updateEventInvitationConfig("e1", { v: 1 })).rejects.toMatchObject({ status: 503 });
  });

  it("any other database error propagates unchanged", async () => {
    const boom = new Error("connection lost");
    execute.mockRejectedValue(boom);
    await expect(updateEventInvitationConfig("e1", null)).rejects.toBe(boom);
  });
});
