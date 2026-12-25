// The agent workflow, built entirely on the services the web app already uses: createRoute,
// createEvent, attachLibraryRouteToEvent, changeEventStatus. Permissions, plan limits and
// business rules are theirs; this file adds ownership checks and the draft -> publish order.

import { resolveEntitlements } from "../authz/entitlements.js";
import { env } from "../config/env.js";
import type { Event } from "../db/types.js";
import { sha256Hex } from "../lib/crypto.js";
import { sumDistanceKm } from "../lib/geo.js";
import { logger } from "../lib/logger.js";
import { mapUrl, reverseGeocode } from "../lib/reverseGeocode.js";
import {
  countEventsCreatedSince,
  selectEventById,
  updateEventInvitationConfig,
} from "../queries/event.queries.js";
import { selectEventRouteId } from "../queries/eventRoute.queries.js";
import { type RouteWithOwner, selectRouteById } from "../queries/routeLibrary.queries.js";
import { applyEventToRouteSearchText } from "../queries/routeSearch.queries.js";
import {
  changeEventStatus,
  createEvent,
  updateEventDetails,
} from "../services/event.service.js";
import { attachLibraryRouteToEvent } from "../services/eventRoute.service.js";
import { createRoute, updateRoute } from "../services/routeLibrary.service.js";
import type { AgentContext } from "./agent.auth.js";
import { AgentError } from "./agent.errors.js";
import type { Attempt } from "./agent.idempotency.js";
import { updateRouteElevation } from "./agent.queries.js";
import type { DraftPatchInput, DraftRideInput } from "./agent.schemas.js";
import { elevationGainFromSeries } from "./elevation.js";
import type { UploadedGpx } from "./gpx.js";

async function ownedRoute(routeId: number, userId: number): Promise<RouteWithOwner> {
  const route = await selectRouteById(routeId);
  // 404 for someone else's route: its existence is not the caller's business.
  if (!route || route.ownerId !== userId) {
    throw new AgentError(404, "route_not_found", "Route not found");
  }
  return route;
}

async function ownedRide(rideId: string, userId: number): Promise<Event> {
  const event = await selectEventById(rideId);
  if (!event || event.ownerId !== userId) {
    throw new AgentError(404, "ride_not_found", "Ride not found");
  }
  return event;
}

export async function describeAgent(agent: AgentContext) {
  const entitlements = await resolveEntitlements(agent.userId);
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const usedThisWeek = await countEventsCreatedSince(agent.userId, weekAgo);
  return {
    userId: agent.userId,
    token: {
      name: agent.tokenName,
      scopes: agent.scopes,
      expiresAt: agent.expiresAt.toISOString(),
    },
    permissions: {
      canCreateRides: entitlements.features.has("create_events"),
      canCreatePrivateRides:
        entitlements.features.has("create_events") && entitlements.features.has("private_events"),
      ridesPerWeek: entitlements.limits.maxEventsPerWeek,
      ridesCreatedLast7Days: usedThisWeek,
    },
  };
}

export async function uploadRoute(
  userId: number,
  gpx: UploadedGpx,
  options: { name?: string; lang?: "en" | "he"; routeType?: RouteWithOwner["routeType"] },
  attempt: Attempt,
) {
  const distanceKm = sumDistanceKm(gpx.points);
  if (distanceKm <= 0) throw new AgentError(422, "invalid_gpx", "The route has no length");

  let routeId = attempt.routeId;
  if (!routeId) {
    const created = await createRoute(userId, {
      name: options.name ?? "GPX upload",
      routeType: options.routeType ?? undefined,
      source: "gpx",
      // Unlisted until the ride is published.
      isPublic: false,
      points: gpx.points,
    });
    routeId = created.id;
    await attempt.record({ routeId });
  }
  const elevationGainM = elevationGainFromSeries(gpx.points.map((p) => p.ele));
  await updateRouteElevation(routeId, elevationGainM);

  const warnings: string[] = [];
  if (elevationGainM === null) warnings.push("The file has no elevation data");
  if (gpx.skippedPoints > 0) {
    warnings.push(`${gpx.skippedPoints} points with unreadable coordinates were skipped`);
  }
  const [first] = gpx.points;
  return {
    routeId,
    distanceKm: Math.round(distanceKm * 10) / 10,
    elevationGainM,
    hasElevation: elevationGainM !== null,
    pointCount: gpx.points.length,
    // Where the track starts. The meeting point may be elsewhere: these are only suggestions for
    // the organizer to confirm or replace.
    start: { lat: first.lat, lon: first.lng },
    startMapUrl: mapUrl(first.lat, first.lng),
    suggestedMeetingPlace: await reverseGeocode(first.lat, first.lng, options.lang),
    warnings,
  };
}

function invitationOverrides(input: DraftPatchInput): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (input.subtitle) out.subtitle = input.subtitle;
  if (input.invitationText) out.description = input.invitationText;
  if (input.language) out.locale = input.language;
  return Object.keys(out).length ? out : null;
}

export async function updateDraftRide(userId: number, rideId: string, input: DraftPatchInput) {
  const event = await ownedRide(rideId, userId);
  if (event.status !== "draft") {
    throw new AgentError(409, "not_editable", "Only a draft can be changed through the agent API");
  }
  const invitation = invitationOverrides(input);
  await updateEventDetails(rideId, userId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.startsAt !== undefined ? { startsAt: new Date(input.startsAt) } : {}),
    ...(input.meetingPlace !== undefined ? { location: input.meetingPlace } : {}),
    ...(input.meetingPoint !== undefined ? { meetingPoint: input.meetingPoint } : {}),
    ...(input.autoStart !== undefined ? { autoStart: input.autoStart } : {}),
    ...(input.autoFinishAt !== undefined
      ? { autoFinishAt: input.autoFinishAt ? new Date(input.autoFinishAt) : null }
      : {}),
    ...(input.autoFinishAfterMin !== undefined
      ? { autoFinishAfterMin: input.autoFinishAfterMin }
      : {}),
    ...(input.meetingInstructions !== undefined
      ? { meetingInstructions: input.meetingInstructions }
      : {}),
    ...(input.description !== undefined ? { description: input.description || null } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.activityType !== undefined ? { activityType: input.activityType } : {}),
    ...(input.country !== undefined ? { country: input.country } : {}),
    ...(input.durationMin !== undefined ? { durationMin: input.durationMin } : {}),
    ...(input.requiresApproval !== undefined ? { requiresApproval: input.requiresApproval } : {}),
    ...(invitation
      ? { invitationConfig: { ...(event.invitationConfig ?? {}), v: 1 as const, ...invitation } }
      : {}),
  });
  return previewRide(userId, rideId);
}

export async function createDraftRide(userId: number, input: DraftRideInput, attempt: Attempt) {
  const route = await ownedRoute(input.routeId, userId);
  let rideId = attempt.eventId;

  if (!rideId) {
    const event = await createEvent(userId, {
      name: input.name,
      type: "RIDE",
      requiresBib: false,
      startsAt: new Date(input.startsAt),
      displayMode: "standard",
      visibility: input.visibility,
      description: input.description || null,
      location: input.meetingPlace,
      meetingPoint: input.meetingPoint ?? null,
      meetingInstructions: input.meetingInstructions || null,
      autoStart: input.autoStart,
      autoFinishAt: input.autoFinishAt ? new Date(input.autoFinishAt) : null,
      autoFinishAfterMin: input.autoFinishAfterMin ?? null,
      activityType: input.activityType,
      country: input.country,
      durationMin: input.durationMin,
      requiresApproval: input.requiresApproval ?? false,
      joinAsRider: input.joinAsRider ?? false,
      elevationGainM: route.elevationM,
      status: "draft",
    });
    rideId = event.id;
    await attempt.record({ eventId: rideId });
  }

  // Outside the block above, so a resumed attempt writes it too.
  const invitation = invitationOverrides(input);
  if (invitation) await updateEventInvitationConfig(rideId, { v: 1, ...invitation });

  if ((await selectEventRouteId(rideId)) === null) {
    await attachLibraryRouteToEvent(rideId, userId, route.id);
  }
  return previewRide(userId, rideId);
}

export async function previewRide(userId: number, rideId: string) {
  const event = await ownedRide(rideId, userId);
  const routeId = await selectEventRouteId(rideId);
  const route = routeId === null ? null : await selectRouteById(routeId);



  const routeStart =
    route?.startLat != null && route.startLon != null
      ? { lat: route.startLat, lon: route.startLon }
      : null;
  const meetingPoint =
    event.meetingLat !== null && event.meetingLon !== null
      ? { lat: event.meetingLat, lon: event.meetingLon }
      : routeStart;
  const invitation = (event.invitationConfig ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof invitation[key] === "string" ? invitation[key] : null);

  // Everything the user is asked to approve. previewHash covers exactly this.
  const facts = {
    name: event.name,
    subtitle: text("subtitle") as string | null,
    invitationText: text("description") as string | null,
    description: event.description,
    startsAt: event.startsAt?.toISOString() ?? null,
    meetingPlace: event.location,
    meetingInstructions: event.meetingInstructions ?? null,
    meetingPoint,
    routeStart,
    autoStart: event.autoStart ?? false,
    autoFinishAt: event.autoFinishAt?.toISOString() ?? null,
    autoFinishAfterMin: event.autoFinishAfterMin ?? null,
    visibility: event.visibility,
    activityType: event.activityType,
    durationMin: event.durationMin,
    requiresApproval: event.requiresApproval,
    routeId: route?.id ?? null,
    distanceKm: route?.distanceKm == null ? null : Math.round(route.distanceKm * 10) / 10,
    elevationGainM: event.elevationGainM ?? route?.elevationM ?? null,
  };

  const warnings: string[] = [];
  if (!route) warnings.push("The ride has no route");
  if (facts.elevationGainM === null) warnings.push("The route has no elevation data");
  if (event.status === "draft" && event.startsAt && event.startsAt.getTime() < Date.now()) {
    warnings.push("The start time has passed; this draft can no longer be published");
  }

  if (!facts.subtitle || !facts.invitationText) {
    warnings.push("No approved invitation subtitle or text; automatic wording will be shown");
  }

  return {
    rideId: event.id,
    status: event.status,
    ...facts,
    meetingPointMapUrl: meetingPoint ? mapUrl(meetingPoint.lat, meetingPoint.lon) : null,
    routeStartMapUrl: routeStart ? mapUrl(routeStart.lat, routeStart.lon) : null,
    previewUrl: `${env.AGENT_WEB_BASE_URL}/events/${event.id}`,
    previewHash: sha256Hex(JSON.stringify(facts)),
    warnings,
  };
}

export async function publishRide(
  userId: number,
  rideId: string,
  previewHash: string,
  attempt: Attempt,
) {
  const preview = await previewRide(userId, rideId);
  await attempt.record({ eventId: rideId });

  const transition = preview.status === "draft";
  if (transition) {
    if (preview.previewHash !== previewHash) {
      throw new AgentError(
        409,
        "preview_changed",
        "The ride differs from the preview that was approved; fetch it again and re-confirm",
      );
    }
    if (preview.routeId === null) throw new AgentError(409, "no_route", "The ride has no route");
    if (preview.startsAt && Date.parse(preview.startsAt) < Date.now()) {
      throw new AgentError(409, "start_time_passed", "The start time has already passed");
    }
    await changeEventStatus(rideId, userId, "published");
  } else if (preview.status !== "published") {
    throw new AgentError(409, "not_publishable", `A ${preview.status} ride cannot be published`);
  }

  // Only now may the track be listed. `resumed` repairs an attempt that stopped half-way.
  if ((transition || attempt.resumed) && preview.visibility === "public" && preview.routeId) {
    const route = await ownedRoute(preview.routeId, userId);
    if (!route.isPublic) await updateRoute(route.id, userId, { isPublic: true });
    await applyEventToRouteSearchText(rideId).catch((err: unknown) => {
      logger.warn({ err, rideId }, "could not index the published route for search");
    });
  }

  const event = await ownedRide(rideId, userId);
  const inviteUrl = `${env.AGENT_WEB_BASE_URL}/join/${encodeURIComponent(event.code)}`;
  const shareMessage = [
    event.name,
    preview.subtitle,
    preview.invitationText && `\n${preview.invitationText}`,
    preview.meetingPlace && `\n📍 ${preview.meetingPlace}`,
    `\n👉 ${inviteUrl}`,
    `\nCreate your own ride with your AI assistant: ${new URL(env.AGENT_WEB_BASE_URL).host}/agent/connect`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    rideId: event.id,
    status: event.status,
    code: event.code,
    eventUrl: `${env.AGENT_WEB_BASE_URL}/events/${event.id}`,
    inviteUrl,
    shareMessage,
    whatsappUrl: `https://wa.me/?text=${encodeURIComponent(shareMessage)}`,
  };
}
