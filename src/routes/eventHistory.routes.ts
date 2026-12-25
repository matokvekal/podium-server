// GET /api/v1/events/:eventId/history — what the automation did to a ride. Organizer only.

import { type NextFunction, type Request, type Response, Router } from "express";
import { z } from "zod";
import { ApiError } from "../lib/api-error.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { selectHistory } from "../queries/automation.queries.js";
import { assertEventOrganizer } from "../services/event.service.js";

export const eventHistoryRouter = Router({ mergeParams: true });

eventHistoryRouter.get("/", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const eventId = z.uuid().safeParse(req.params.eventId);
    if (!eventId.success) throw new ApiError(404, "Event not found");
    await assertEventOrganizer(eventId.data, req.auth!.userId);
    res.status(200).json({ data: await selectHistory(eventId.data) });
  } catch (err) {
    next(err);
  }
});
