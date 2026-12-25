import { z } from "zod";
import { ACTIVITY_TYPES, EVENT_VISIBILITIES, ROUTE_TYPES } from "../db/types.js";
import { DESCRIPTION_MAX_CHARS } from "../schemas/event.schemas.js";

export const uploadQuerySchema = z.strictObject({
  name: z.string().trim().min(1).max(255).optional(),
  /** Language of the suggested meeting place. */
  lang: z.enum(["en", "he"]).optional(),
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
  /** Optional automation; off unless the organizer asked for it. */
  autoStart: z.boolean().optional(),
  autoFinishAt: z.iso.datetime({ offset: true }).nullable().optional(),
  autoFinishAfterMin: z.number().int().min(1).max(10080).nullable().optional(),
  /** How to find the group at the meeting point. */
  meetingInstructions: z.string().trim().max(500).optional(),
  /** Invitation text, proposed by the agent and approved by the organizer. The title is `name`. */
  subtitle: z.string().trim().min(1).max(120).optional(),
  invitationText: z.string().trim().min(1).max(280).optional(),
  language: z.enum(["en", "he"]).optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/, "country must be two capital letters")
    .optional(),
  durationMin: z.number().int().positive().max(2880).optional(),
  requiresApproval: z.boolean().optional(),
  joinAsRider: z.boolean().optional(),
});

export type DraftRideInput = z.infer<typeof draftRideSchema>;

/** Corrections to a draft: any of the same fields, except which route it rides. */
export const draftPatchSchema = draftRideSchema
  .omit({ routeId: true, joinAsRider: true })
  .partial()
  .refine((value) => Object.keys(value).length > 0, "Send at least one field to change");

export type DraftPatchInput = z.infer<typeof draftPatchSchema>;

export const rideParamsSchema = z.object({ rideId: z.uuid() });

export const publishSchema = z.strictObject({
  previewHash: z.string().regex(/^[0-9a-f]{64}$/, "previewHash must come from the ride preview"),
});
