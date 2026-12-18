// Invitation designs (sql/062) at the service layer: authorization is enforced on the SERVER (a
// non-organizer calling the API directly is refused and nothing is written), a live ride's
// design can still be edited, and a database without the column is an explicit 503 that happens
// BEFORE any other write.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api-error.js";

const selectEventById = vi.fn();
const updateEvent = vi.fn();
const updateEventInvitationConfig = vi.fn();

vi.mock("../db/audit/audit.service.js", () => ({ trackAuditEvent: vi.fn() }));
vi.mock("../queries/eventManagers.queries.js", () => ({ selectEventMemberRole: async () => null }));
vi.mock("../queries/user.queries.js", () => ({ selectUserEmails: async () => [] }));
vi.mock("../queries/event.queries.js", async () => {
  const actual = await vi.importActual<typeof import("../queries/event.queries.js")>(
    "../queries/event.queries.js",
  );
  return {
    ...actual,
    selectEventById: (...a: unknown[]) => selectEventById(...a),
    updateEvent: (...a: unknown[]) => updateEvent(...a),
    updateEventInvitationConfig: (...a: unknown[]) => updateEventInvitationConfig(...a),
  };
});

const { updateEventDetails } = await import("./event.service.js");

const OWNER = 7;
const RIDE = { id: "e1", ownerId: OWNER, status: "published", visibility: "public" };
const CONFIG = { v: 1 as const, template: "golden_morning" as const };

beforeEach(() => {
  for (const m of [selectEventById, updateEvent, updateEventInvitationConfig]) m.mockReset();
  selectEventById.mockResolvedValue(RIDE);
  updateEvent.mockResolvedValue(RIDE);
});

describe("updateEventDetails — invitationConfig", () => {
  it("refuses a stranger with 403 and writes nothing", async () => {
    await expect(updateEventDetails("e1", 999, { invitationConfig: CONFIG })).rejects.toMatchObject({ status: 403 });
    expect(updateEventInvitationConfig).not.toHaveBeenCalled();
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it("lets the owner save and reset", async () => {
    await updateEventDetails("e1", OWNER, { invitationConfig: CONFIG });
    await updateEventDetails("e1", OWNER, { invitationConfig: null });
    expect(updateEventInvitationConfig.mock.calls).toEqual([["e1", CONFIG], ["e1", null]]);
  });

  it("is still editable once the ride is live (styling, not a ride detail)", async () => {
    selectEventById.mockResolvedValue({ ...RIDE, status: "live" });
    await expect(updateEventDetails("e1", OWNER, { invitationConfig: CONFIG })).resolves.toBeDefined();
    expect(updateEventInvitationConfig).toHaveBeenCalledOnce();
  });

  it("a refused (missing-column) save surfaces the error and changes nothing else", async () => {
    updateEventInvitationConfig.mockRejectedValue(new ApiError(503, "unavailable"));
    await expect(
      updateEventDetails("e1", OWNER, { name: "New name", invitationConfig: CONFIG }),
    ).rejects.toMatchObject({ status: 503 });
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it("an edit without invitationConfig never touches it", async () => {
    await updateEventDetails("e1", OWNER, { name: "Renamed" });
    expect(updateEventInvitationConfig).not.toHaveBeenCalled();
  });
});
