import { z } from "zod";
import { ACTIVITY_TYPES, EVENT_VISIBILITIES, ROUTE_TYPES } from "../db/types.js";
import { DESCRIPTION_MAX_CHARS } from "../schemas/event.schemas.js";

export const uploadQuerySchema = z.strictObject({
  name: z.string().trim().min(1).max(255).optional(),
  routeType: z.enum(ROUTE_TYPES).optional(),
});

// Strict: an unknown or misspelled field is an error, never silently dropped.
export const draftRideSchema = z.strictObject({
  routeId: z.number().int().positive(),
  name: z.string().trim().min(1).max(255),
  /** An offset is mandatory: a bare "07:00" would be read in the server's time zone. */
  startsAt: z.iso.datetime({
    offset: true,
    error: 'startsAt must be ISO 8601 with a UTC offset, e.g. "2027-01-08T06:30:00+02:00"',
  }),
  meetingPlace: z.string().trim().min(1).max(255),
  visibility: z.enum(EVENT_VISIBILITIES),
  description: z.string().trim().max(DESCRIPTION_MAX_CHARS).optional(),
  meetingPoint: z
    .strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
    .optional(),
  activityType: z.enum(ACTIVITY_TYPES).optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/, "country must be two capital letters")
    .optional(),
  durationMin: z.number().int().positive().max(2880).optional(),
  requiresApproval: z.boolean().optional(),
  joinAsRider: z.boolean().optional(),
});

export type DraftRideInput = z.infer<typeof draftRideSchema>;

export const rideParamsSchema = z.object({ rideId: z.uuid() });

export const publishSchema = z.strictObject({
  previewHash: z.string().regex(/^[0-9a-f]{64}$/, "previewHash must come from the ride preview"),
});
