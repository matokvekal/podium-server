import {
  type AutomationSettings,
  resetAutoStartClaim,
  updateEventAutomation,
} from "../queries/automation.queries.js";
import { randomUUID } from "node:crypto";
import { buildActor, buildEventContext, denyFeature, denyForbidden } from "../authz/actor.js";
import { consumeFeatureCredit } from "../authz/entitlements.js";
import { assertWithinConcurrentLiveEvents, assertWithinEventsPerWeek } from "../authz/limits.js";
import { effectiveMaxParticipants } from "../authz/participant-capacity.js";
import type { Actor, EventContext } from "../authz/policy.js";
import { canAccount, canEvent } from "../authz/policy.js";
import { trackAuditEvent } from "../db/audit/audit.service.js";
import type {
  ActivityType,
  DisplayMode,
  Event,
  EventParticipant,
  EventStatus,
  EventType,
  EventVisibility,
  RegistrationStatus,
  RiderLevel,
  RouteDifficulty,
  TrailSeason,
  TrailShade,
} from "../db/types.js";
import { ApiError } from "../lib/api-error.js";
import { datePrefix, letterSuffix } from "../lib/event-code.js";
import { haversineDistanceKm } from "../lib/geo.js";
import { logger } from "../lib/logger.js";
import {
  applyEventLinkGroup,
  countEventsCreatedSince,
  countLiveEventsForOwner,
  deleteHalfCreatedEvent,
  eventHasRecordedRiding,
  type EventListItem,
  insertEvent,
  insertEventMember,
  insertLocationPoints,
  insertParticipantIfRoom,
  type LocationPointInput,
  markEventStarted,
  markParticipantLeft,
  type PublicEventFilters,
  selectActiveEventByCode,
  selectEventById,
  selectEventCodesWithPrefix,
  selectEventsByCodes,
  selectEventsByLinkGroup,
  selectEventsForUser,
  selectLastLocation,
  selectLastLocationsForEvent,
  selectParticipantByEventAndUser,
  selectParticipantForUser,
  selectPublicEventAreas,
  selectPublicEvents,
  selectUpcomingEventsForFollowed,
  type UpdateEventInput,
  updateEvent,
  updateEventCountryRegion,
  updateEventElevationGain,
  updateEventInvitationConfig,
  updateEventMeetingInstructions,
  updateEventMeetingPoint,
  updateEventChatEnabled,
  updateEventMedalConfig,
  updateEventPromoteMessage,
  updateEventPromoteOnly,
  updateEventPaused,
  updateEventRideImage,
  updateEventRidePlan,
  updateEventStatus,
  upsertParticipant,
  upsertParticipantLastLocation,
} from "../queries/event.queries.js";
import { selectEventMemberRole } from "../queries/eventManagers.queries.js";
import { publishEventRouteIfOwned } from "../queries/eventRoute.queries.js";
import {
  approveAllWaitingParticipants,
  selectParticipantsForEvent,
} from "../queries/participant.queries.js";
import { refreshStatsForFinishedEvent } from "../statistics/statistics.service.js";
import { assertRegistrationOpen, canManagePromote } from "../authz/promote.js";
import { awardMedalsForFinishedEvent, selectMyMedalEventIds } from "./eventMedals.service.js";
import { assertRideImageAssignable } from "./rideImages.service.js";
import { writeParticipantTracks } from "./track-writer.js";
import { prepareTrackSearch } from "./trackSearch.service.js";

export async function findActiveEventByCode(code: string): Promise<Event | null> {
  return selectActiveEventByCode(code);
}

/**
 * Next event code for `now`: today's date (DDMMYYYY) plus the first unused letter suffix
 * (A, B, ... Z, AA, AB, ...) among events already created today.
 */
export async function generateEventCode(now = new Date()): Promise<string> {
  const prefix = datePrefix(now);
  const todaysCodes = await selectEventCodesWithPrefix(prefix);
  const usedSuffixes = new Set(todaysCodes.map((code) => code.slice(prefix.length).toUpperCase()));

  let index = 0;
  while (usedSuffixes.has(letterSuffix(index))) {
    index++;
  }
  return `${prefix}${letterSuffix(index)}`;
}

export function toEventConfig(event: Event) {
  return {
    eventId: event.id,
    name: event.name,
    type: event.type,
    requiresBib: event.requiresBib,
  };
}

/**
 * Idempotent: re-joining the same event returns the rider's existing participant row
 * (e.g. bib updated) rather than erroring, since the app may retry after a network drop.
 */
export async function joinEvent(
  userId: number,
  eventCode: string,
  bib: string | undefined,
): Promise<{ event: Event; participant: EventParticipant }> {
  const event = await findActiveEventByCode(eventCode);
  if (!event) {
    logger.warn({ eventCode, userId }, "joinEvent: event not found");
    throw new ApiError(404, "Event not found");
  }
  assertRegistrationOpen(event);

  if (event.requiresBib && !bib) {
    logger.warn({ eventId: event.id, userId }, "joinEvent: missing required bib");
    throw new ApiError(400, "This event requires a bib number");
  }

  const initialStatus: RegistrationStatus = event.requiresApproval
    ? "waiting_approval"
    : "registered";

  // The start-list cap is the EVENT OWNER's entitlement, not the joining rider's — a rider on
  // the free plan joining a Pro organizer's 300-person ride must not be turned away. Capacity
  // counts approved + still-pending riders (authz/participant-capacity.ts); an existing
  // participant re-joining always keeps their slot. insertParticipantIfRoom does the check and
  // the write under one per-event advisory lock so a burst of joins cannot overfill the list.
  if (event.ownerId !== null) {
    const organizer = await buildActor(event.ownerId);
    const result = await insertParticipantIfRoom({
      eventId: event.id,
      userId,
      bib,
      initialStatus,
      // The admin's per-ride override (sql/060) wins over the owner's account cap when set.
      maxParticipants: effectiveMaxParticipants(
        event,
        organizer.entitlements.limits.maxParticipantsPerEvent,
      ),
    });
    if (!result.ok) {
      logger.warn(
        { eventId: event.id, userId, ...result },
        "joinEvent: rejected — ride at rider limit",
      );
      throw new ApiError(
        409,
        `This ride is full — ${result.approved + result.pending} of ${result.limit} riders (EVENT_FULL)`,
      );
    }
    logger.info(
      { eventId: event.id, userId, participantId: result.participant.id },
      "user joined event",
    );
    recordJoinAnalytics(event, userId);
    return { event, participant: result.participant };
  }

  // Ownerless legacy event — no entitlement to resolve, fall back to the plain idempotent join.
  const participant = await upsertParticipant({ eventId: event.id, userId, bib, initialStatus });
  logger.info({ eventId: event.id, userId, participantId: participant.id }, "user joined event");
  recordJoinAnalytics(event, userId);

  return { event, participant };
}

/** Analytics for a successful join — non-fatal (audit.service.ts), one small INSERT. */
function recordJoinAnalytics(event: Event, userId: number): void {
  void trackAuditEvent({
    type: "RIDE_JOINED",
    userId,
    rideId: event.id,
    countryCode: event.country,
    rideVisibility: event.visibility,
  });
}

export async function findParticipantForUser(
  participantId: number,
  userId: number,
): Promise<EventParticipant | null> {
  return selectParticipantForUser(participantId, userId);
}

/**
 * Ingest always writes the raw points; here we also keep participant_last_location current so
 * GET /:eventId/live has something to read (see sql/005-tracking.sql — that table is the only
 * one the live map queries). Only the batch's newest point moves the marker; distance travelled
 * is a running total against whatever position was there before.
 */
export async function saveLocationBatch(
  eventId: string,
  participantId: number,
  points: LocationPointInput[],
): Promise<number> {
  const saved = await insertLocationPoints(participantId, points);

  const lastPoint = points.reduce((latest, point) =>
    point.recordedAt.getTime() > latest.recordedAt.getTime() ? point : latest,
  );
  const prior = await selectLastLocation(eventId, participantId);
  const priorDistance = prior?.distanceTravelledKm ?? 0;
  const delta =
    prior?.lat != null && prior?.lng != null
      ? haversineDistanceKm(
          { lat: prior.lat, lng: prior.lng },
          { lat: lastPoint.lat, lng: lastPoint.lng },
        )
      : 0;
  await upsertParticipantLastLocation(eventId, participantId, lastPoint, priorDistance + delta);

  logger.info({ participantId, saved }, "location batch saved");
  return saved;
}

// ---------------------------------------------------------------------------------------
// Ownership, CRUD and the status workflow — milestone 2.
// ---------------------------------------------------------------------------------------

/**
 * The ride's organizers: its creator (events.owner_id) or a manager the creator appointed
 * (event_members role 'operator', eventManagers.service.ts). Both may do every owner action;
 * the creator check runs first so the common case costs no query.
 */
export async function assertOrganizer(event: Event, userId: number): Promise<void> {
  if (event.ownerId !== null && event.ownerId === userId) return;
  const role = await selectEventMemberRole(event.id, userId);
  if (role === "owner" || role === "operator") return;
  throw new ApiError(403, "Only the ride's organizers may do this");
}

/** draft -> published -> registration_open -> ready -> live -> finished. Any non-terminal
 * state may move to cancelled. finished and cancelled are terminal.
 *
 * published -> live is the START button. POST /events now creates a published event, and the
 * product flow is create-then-start: registration_open and ready are optional stops an
 * organizer may use, not a queue every ride has to be walked through. Without this edge the
 * only way to start a ride was two extra PATCHes the client never makes. */
const ALLOWED_STATUS_TRANSITIONS: Record<EventStatus, EventStatus[]> = {
  draft: ["published", "cancelled"],
  published: ["registration_open", "live", "cancelled"],
  registration_open: ["ready", "cancelled"],
  ready: ["live", "cancelled"],
  live: ["finished", "cancelled"],
  finished: [],
  cancelled: [],
};

function isActiveForStatus(status: EventStatus): boolean {
  return status !== "draft" && status !== "cancelled" && status !== "finished";
}

/** A new start time may not be in the past. The 5 minutes only absorb clock skew between the
 *  organizer's device and this server - the form itself refuses any past time. */
const PAST_START_GRACE_MS = 5 * 60 * 1000;

function isPastStart(startsAt: Date, now = Date.now()): boolean {
  return startsAt.getTime() < now - PAST_START_GRACE_MS;
}

/**
 * A ride the auto-finish sweep closed (autoFinish.service.ts) that nobody ever rode: it never
 * went live (no started_at), its finished_at is the sweep's stamp — the ride's own scheduled
 * end, never the moment an organizer pressed Finish — and no rider sent a single GPS point.
 * Its organizer may reopen it with a new date; finished stays terminal for every other ride.
 */
export async function isUnriddenAutoFinished(event: Event): Promise<boolean> {
  if (event.status !== "finished" || event.startedAt) return false;
  const scheduledEnd = event.endsAt ?? event.startsAt;
  if (!scheduledEnd || !event.finishedAt) return false;
  if (event.finishedAt.getTime() !== scheduledEnd.getTime()) return false;
  return !(await eventHasRecordedRiding(event.id));
}

/** A medal switched ON must say something: every rider's medal prints the dedication. */
function assertMedalHasText(medalEnabled: boolean | undefined, medalText: string | null | undefined) {
  if (medalEnabled === true && !medalText?.trim()) {
    throw new ApiError(400, "Write a medal dedication, or turn the completion medal off");
  }
}

/**
 * PROMOTE is the System Admin's switch. ANY value from anyone else is refused — `false` too —
 * so a client can neither turn it on nor probe or flip it. undefined = the field was not sent.
 */
async function assertMayChangePromote(
  userId: number,
  promoteOnly: boolean | undefined,
  promoteRegistrationMessage?: string | null,
) {
  if (promoteOnly === undefined && promoteRegistrationMessage === undefined) return;
  if (!(await canManagePromote(userId))) {
    throw new ApiError(403, "Only the System Admin can change PROMOTE");
  }
}

export async function createEvent(
  ownerId: number,
  input: {
    name: string;
    type: EventType;
    requiresBib: boolean;
    startsAt?: Date;
    endsAt?: Date;
    displayMode: DisplayMode;
    visibility: EventVisibility;
    /** null and "" both arrive as null from the schema — a ride created with no description. */
    description?: string | null;
    location?: string;
    area?: string;
    /** The ride's country (2-letter). Falls back to 'IL' when the client sends nothing. */
    country?: string;
    /** Coarse region key (src/lib/regions.ts), suggested from the route start on the form. */
    region?: string;
    requiresApproval: boolean;
    /** "I'm riding too": also put the organizer on the start list, as themselves. */
    joinAsRider?: boolean;
    /** Defaults to "published" in createEventSchema — this product has no draft workflow. */
    status: EventStatus;
    showEventInfo?: boolean;
    showParticipants?: boolean;
    showRoute?: boolean;
    showLiveLocations?: boolean;
    showHistoryLocations?: boolean;
    showResults?: boolean;
    activityType?: ActivityType;
    level?: RiderLevel;
    organizerGroup?: string | null;
    /** Organizer's elevation-gain value (metres), imported from a GPX or typed. undefined =
     *  none set; null is treated the same on create. Stored in events.elevation_gain_m. */
    elevationGainM?: number | null;
    /** Organizer's meeting-point override — stored in events.meeting_lat/meeting_lon
     *  (sql/050). undefined = none set; null is treated the same on create. Never touches the
     *  route/GPX. */
    meetingPoint?: { lat: number; lon: number } | null;
    meetingInstructions?: string | null;
    autoStart?: boolean;
    autoFinishAt?: Date | null;
    autoFinishAfterMin?: number | null;
    /** Organizer-set ride plan — stored in events.duration_min / rest_stops / is_accessible /
     *  has_support_vehicle / expected_participants / terrain_grade via updateEventRidePlan.
     *  undefined = not set. */
    durationMin?: number | null;
    restStops?: number | null;
    isAccessible?: boolean;
    hasSupportVehicle?: boolean;
    /** Auto check-in at the start (sql/040). undefined = the column default, which is on. */
    autoCheckIn?: boolean;
    expectedParticipants?: number | null;
    /** How technical the ground is, 1-5 (sql/038). Orthogonal to `level`. */
    terrainGrade?: number | null;
    /** Track descriptors for mtb / gravel (sql/041). undefined = not set. */
    routeDifficulty?: RouteDifficulty | null;
    season?: TrailSeason | null;
    shade?: TrailShade | null;
    /** The organizer's choice of a built-in ride cover photo (sql/051), validated against
     *  RIDE_IMAGE_KEYS by the schema. undefined = none chosen; null is treated the same on
     *  create. Stored in events.ride_image_key via updateEventRideImage. */
    rideImageKey?: string | null;
    /** PROMOTE (sql/053) — System Admin only; anyone else who sends it gets a 403. */
    promoteOnly?: boolean;
    /** PROMOTE registration text (sql/055) — System Admin only, same gate as promoteOnly. */
    promoteRegistrationMessage?: string | null;
    /** Chat on/off (sql/056). Omitted = enabled. */
    chatEnabled?: boolean;
    /** Completion medal (sql/061). Omitted = off. */
    medalEnabled?: boolean;
    medalText?: string | null;
    medalColorId?: string | null;
    medalStyleId?: string | null;
  },
): Promise<Event> {
  await assertMayChangePromote(ownerId, input.promoteOnly, input.promoteRegistrationMessage);
  assertAutomation(input, input.startsAt ?? null);
  assertMedalHasText(input.medalEnabled, input.medalText);
  // The sweeper closes a ride a day after its start, so a past date would make the ride vanish
  // into Past within minutes of being created.
  if (input.startsAt && isPastStart(input.startsAt)) {
    throw new ApiError(400, "The start date has already passed - check the day and month");
  }
  const actor = await buildActor(ownerId);

  // "May this account create rides at all" — opened deliberately per account (a paid organizer
  // plan, or a manual `create_events` grant). Checked before the weekly limit: a gated account
  // has no ceiling to be under, it simply cannot create.
  if (!canAccount(actor, "event:create")) {
    denyForbidden("Ride creation isn't enabled for this account yet");
  }

  // Rolling 7 days rather than a calendar week — "3 this week" must not reset to zero every
  // Monday morning for someone who created 3 on Sunday.
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  assertWithinEventsPerWeek(actor, await countEventsCreatedSince(ownerId, weekAgo));

  // A non-public ride is the first sellable capability. The policy answers; this code never
  // asks whether anyone is "premium", and a one-time purchase satisfies it exactly as a
  // subscription does. `registered` counts as private for this purpose only if you decide it
  // should — today it does not, since limiting a ride to signed-in riders is not organizer
  // tooling, it is a visibility preference.
  if (input.visibility === "private" && !canAccount(actor, "event:create_private")) {
    // Consumable first: someone who bought a single private ride spends it here.
    const spent = await consumeFeatureCredit(ownerId, "private_events");
    if (spent === null) {
      denyFeature("private_events", "Creating a private ride is not part of your plan");
    }
  }

  const code = await generateEventCode();
  const event = await insertEvent({
    id: randomUUID(),
    code,
    name: input.name,
    type: input.type,
    requiresBib: input.requiresBib,
    startsAt: input.startsAt ?? null,
    endsAt: input.endsAt ?? null,
    ownerId,
    displayMode: input.displayMode,
    visibility: input.visibility,
    description: input.description ?? null,
    location: input.location ?? null,
    area: input.area ?? null,
    requiresApproval: input.requiresApproval,
    status: input.status,
    isActive: isActiveForStatus(input.status),
    showEventInfo: input.showEventInfo ?? null,
    showParticipants: input.showParticipants ?? null,
    showRoute: input.showRoute ?? null,
    showLiveLocations: input.showLiveLocations ?? null,
    showHistoryLocations: input.showHistoryLocations ?? null,
    showResults: input.showResults ?? null,
    activityType: input.activityType ?? null,
    level: input.level ?? null,
    organizerGroup: input.organizerGroup ?? null,
  });
  // Everything below writes more rows/columns for the ride just inserted. If any of it throws, the
  // half-made ride is removed again (deleteHalfCreatedEvent) before the error goes back: a failed
  // POST /events must not leave a ride behind. A compensating delete rather than one transaction,
  // because these writers each use the shared pool; the row was never returned to anyone yet.
  try {
    // Layer 3: the creator becomes admin OF THIS EVENT ONLY. events.owner_id stays the source
    // of truth; this row is the extensible form of it, and the only way to express an operator.
    await insertEventMember(event.id, ownerId, "owner");

    // Elevation gain is written on its own (own column, own guarded statement — see
    // updateEventElevationGain). The reply is re-read by the controller, so the returned `event`
    // not carrying it yet is fine.
    if (input.elevationGainM !== undefined && input.elevationGainM !== null) {
      await updateEventElevationGain(event.id, input.elevationGainM);
    }

    // Same story for the meeting-point override — own guarded pair of columns, own statement.
    if (input.meetingPoint !== undefined && input.meetingPoint !== null) {
      await updateEventMeetingPoint(event.id, input.meetingPoint);
    }
    if (input.autoStart || input.autoFinishAt || input.autoFinishAfterMin) {
      await updateEventAutomation(event.id, input);
    }
    if (input.meetingInstructions) {
      await updateEventMeetingInstructions(event.id, input.meetingInstructions);
    }

    // PROMOTE (sql/053) — own guarded statement. Only ever written when switched ON: the column
    // defaults to false, so a create that says false has nothing to do.
    if (input.promoteOnly === true) {
      await updateEventPromoteOnly(event.id, true);
    }
    // Chat is written only when switched OFF: the column defaults to true (sql/056).
    if (input.chatEnabled === false) {
      await updateEventChatEnabled(event.id, false);
    }
    // Completion medal (sql/061): written only when switched ON — the column defaults to off.
    if (input.medalEnabled === true) {
      await updateEventMedalConfig(event.id, {
        medalEnabled: true,
        medalText: input.medalText,
        medalColorId: input.medalColorId,
        medalStyleId: input.medalStyleId,
      });
    }
    // The message is kept whatever promoteOnly says (it survives PROMOTE being switched off).
    if (input.promoteRegistrationMessage) {
      await updateEventPromoteMessage(event.id, input.promoteRegistrationMessage);
    }

    // Same story for the ride-plan columns (duration / rest stops / accessibility) — own
    // guarded statement, only touched for keys the create request actually carried.
    if (
      input.durationMin !== undefined ||
      input.restStops !== undefined ||
      input.isAccessible !== undefined ||
      input.hasSupportVehicle !== undefined ||
      input.autoCheckIn !== undefined ||
      input.expectedParticipants !== undefined ||
      input.terrainGrade !== undefined ||
      input.routeDifficulty !== undefined ||
      input.season !== undefined ||
      input.shade !== undefined
    ) {
      await updateEventRidePlan(event.id, {
        durationMin: input.durationMin,
        restStops: input.restStops,
        isAccessible: input.isAccessible,
        hasSupportVehicle: input.hasSupportVehicle,
        autoCheckIn: input.autoCheckIn,
        expectedParticipants: input.expectedParticipants,
        terrainGrade: input.terrainGrade,
        routeDifficulty: input.routeDifficulty,
        season: input.season,
        shade: input.shade,
      });
    }

    // country / region — own guarded statement (see updateEventCountryRegion). country always
    // gets a value on create: the organizer's, else 'IL'. region only when the form sent one.
    await updateEventCountryRegion(event.id, {
      country: input.country ?? "IL",
      ...(input.region !== undefined ? { region: input.region } : {}),
    });

    // Ride image — own column, own guarded statement (see updateEventRideImage). Nothing to
    // clear on create, so only written when the organizer actually picked one. The schema only
    // checked the CHARSET (schemas/event.schemas.ts) — whether this key is one the server
    // currently publishes (static or admin-uploaded, ride_images table) is an async check that
    // has to happen here, same split as setPreset/setGalleryImage in user-image.service.ts.
    if (input.rideImageKey !== undefined && input.rideImageKey !== null) {
      await assertRideImageAssignable(input.rideImageKey, null);
      await updateEventRideImage(event.id, input.rideImageKey);
    }

    // Owning a ride and riding it are different things — event_members says who runs it,
    // event_participants says who is on the start list. An organizer who ticked "I'm riding
    // too" belongs in both, linked to their real user_id so the client can tell it is them.
    // Never "waiting_approval": nobody approves the owner onto their own ride.
    if (input.joinAsRider) {
      await upsertParticipant({
        eventId: event.id,
        userId: ownerId,
        bib: undefined,
        initialStatus: input.requiresApproval ? "approved" : "registered",
      });
    }
  } catch (err) {
    await deleteHalfCreatedEvent(event.id).catch((cleanupErr: unknown) => {
      logger.error({ err: cleanupErr, eventId: event.id }, "could not remove a half-created ride");
    });
    throw err;
  }

  logger.info({ eventId: event.id, ownerId, joinAsRider: !!input.joinAsRider }, "event created");
  // Analytics — one row per created ride. `event.country` is not populated on the row returned
  // by insertEvent (it is written just above by updateEventCountryRegion), so read the value we
  // actually stored. Non-fatal (audit.service.ts). No routeId: a track is attached by a
  // separate request and records its own ROUTE_CREATED.
  void trackAuditEvent({
    type: "RIDE_CREATED",
    userId: ownerId,
    rideId: event.id,
    countryCode: input.country ?? "IL",
    rideVisibility: event.visibility,
  });
  return event;
}

function isMyOrganizedRide(event: EventListItem, userId: number): boolean {
  return event.ownerId === userId || event.myRole === "owner" || event.myRole === "operator";
}

export type EventsFilter = "mine" | "joined" | "upcoming" | "live" | "past" | "following";

const UPCOMING_STATUSES: EventStatus[] = ["published", "registration_open", "ready"];

export async function listMyEvents(
  userId: number,
  filter: EventsFilter,
  options: { includePreview?: boolean } = {},
): Promise<EventListItem[]> {
  // Asks a different question from "events I own or joined", so it gets its own query rather
  // than filtering that list down to nothing. Covers both people I follow and teams I am in —
  // a team's rides are meant to appear wherever a rider's rides normally do, so they do not
  // need a separate filter (and the client's team page deliberately shows no schedule).
  if (filter === "following") return selectUpcomingEventsForFollowed(userId);

  const events = await selectEventsForUser(userId, options);
  return withMyMedals(userId, filterMyEvents(events, filter, userId));
}

/** Marks the finished rides the caller holds a completion medal for (sql/061) — ONE batched
 *  lookup for the whole list. Never throws: on any failure every ride simply has no medal. */
async function withMyMedals(userId: number, events: EventListItem[]): Promise<EventListItem[]> {
  const finishedIds = events.filter((e) => e.status === "finished").map((e) => e.id);
  if (finishedIds.length === 0) return events;
  const mine = await selectMyMedalEventIds(userId, finishedIds);
  if (mine.size === 0) return events;
  return events.map((e) => (mine.has(e.id) ? { ...e, myMedal: true } : e));
}

function filterMyEvents(
  events: EventListItem[],
  filter: EventsFilter,
  userId: number,
): EventListItem[] {
  switch (filter) {
    // "mine" = rides I organize: the ones I created and the ones I was made a manager of.
    case "mine":
      return events.filter((event) => isMyOrganizedRide(event, userId));
    case "joined":
      return events.filter((event) => !isMyOrganizedRide(event, userId));
    case "upcoming":
      return events.filter((event) => UPCOMING_STATUSES.includes(event.status));
    case "live":
      return events.filter((event) => event.status === "live");
    case "past":
      return events.filter((event) => event.status === "finished");
    default:
      return events;
  }
}

/**
 * Sort default follows the bucket, because "first" means opposite things either side of today:
 * for upcoming rides the interesting end is the soonest, for finished ones the most recent.
 * The old unconditional `starts_at ASC` put the oldest ride in the database at the top of a
 * discovery list.
 */
export async function listPublicEvents(
  filters: Omit<PublicEventFilters, "sort" | "search"> & { sort?: PublicEventFilters["sort"] },
): Promise<{ events: EventListItem[]; total: number }> {
  const sort = filters.sort ?? (filters.bucket === "finished" ? "latest" : "soonest");
  // The free-text part, prepared once: lexical always, plus any optional ranking layer
  // (trackSearch.service.ts). Never changes what is returned — only the order of a search.
  const search = await prepareTrackSearch(filters.q);
  return selectPublicEvents({ ...filters, sort, search });
}

/** The distinct areas that appear on public rides — feeds the "Browse tracks" Area filter. */
export function listPublicEventAreas(): Promise<string[]> {
  return selectPublicEventAreas();
}

/**
 * @deprecated Superseded by the capability model in src/authz/. Kept only as the shape the
 * event controller still threads through; every actual decision now goes through
 * `canEvent()`. See gilad/agents/server-source-of-truth.md.
 */
export type ViewerTier = "owner" | "approved" | "pending" | "public" | "stranger";

export interface EventView {
  event: Event;
  tier: ViewerTier;
  /** Layers 1-4 of the caller, resolved once. */
  actor: Actor;
  /** Layer 3 for this event: role and participation, kept separate. */
  context: EventContext;
}

/**
 * The one place "may this person look at this event, and how much of it" is decided.
 *
 * A private event is NOT owner-only: the whole closed-ride story is that the organizer
 * shares a link or QR, riders ask to join, and an approved rider then sees the event —
 * which cannot work if anyone but the owner is turned away. So a participant row is the
 * second key, and which registration_status it carries is what separates "approved, show
 * them everything" from "still waiting, show them almost nothing".
 *
 * A stranger hitting a private event gets 404, not 403: a 403 confirms the id is real, and
 * the id is the secret being shared. A public event is readable by anyone, signed in or not
 * — guest browsing is a first-class case here, not an afterthought.
 */
export async function getEventForViewer(
  eventId: string,
  viewerId: number | null,
): Promise<EventView> {
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");

  const [actor, context] = await Promise.all([
    buildActor(viewerId),
    buildEventContext(event, viewerId),
  ]);

  // One question, one place. 404 rather than 403 when the answer is no: a private ride's id
  // is shared as a link or QR and IS the secret, so confirming it exists leaks it.
  if (!canEvent(actor, "event:view", context)) throw new ApiError(404, "Event not found");

  return { event, tier: toLegacyTier(context, viewerId), actor, context };
}

/** Bridge for the handful of call sites still written against the old tier vocabulary. */
function toLegacyTier(context: EventContext, viewerId: number | null): ViewerTier {
  if (context.role === "owner" || context.role === "operator") return "owner";
  if (context.participation === "approved") return "approved";
  if (context.participation === "pending") return "pending";
  return viewerId !== null ? "public" : "stranger";
}

// These two remain as named shortcuts for the controller, but the rules themselves now live
// in src/authz/policy.ts — there is exactly one implementation of each decision.
export function canViewEventInfo(view: EventView): boolean {
  return canEvent(view.actor, "event:view_details", view.context);
}

export function canViewRoute(view: EventView): boolean {
  return canEvent(view.actor, "event:view_route", view.context);
}

/** What may still be changed once a ride is live or finished — see updateEventDetails. */
const VISIBILITY_FIELDS = new Set<keyof UpdateEventInput>([
  "showEventInfo",
  "showParticipants",
  "showRoute",
  "showLiveLocations",
  "showHistoryLocations",
  "showResults",
  // Styling of the shareable picture, not a ride detail: it moves nobody.
  "invitationConfig",
]);

function assertAutomation(settings: AutomationSettings, startsAt: Date | null): void {
  if (settings.autoFinishAt && settings.autoFinishAfterMin) {
    throw new ApiError(400, "Choose an auto finish time or a duration, not both");
  }
  if (settings.autoStart && !startsAt) throw new ApiError(400, "Auto start needs a start time");
  if (settings.autoFinishAt && startsAt && settings.autoFinishAt <= startsAt) {
    throw new ApiError(400, "Auto finish must be after the start time");
  }
}

/** The settings to write on an edit: choosing one kind of finish clears the other, and a fixed
 *  finish time moves with a moved start unless the edit sets it. */
function rescheduledAutomation(
  event: Event,
  input: AutomationSettings,
  startMoved: boolean,
): AutomationSettings {
  const out: AutomationSettings = {
    autoStart: input.autoStart,
    autoFinishAt: input.autoFinishAt,
    autoFinishAfterMin: input.autoFinishAfterMin,
  };
  if (out.autoFinishAt) out.autoFinishAfterMin = null;
  else if (out.autoFinishAfterMin) out.autoFinishAt = null;
  else if (startMoved && out.autoFinishAt === undefined && event.autoFinishAt && event.startsAt) {
    const next = (input as { startsAt?: Date | null }).startsAt;
    if (next) {
      const moved = next.getTime() - event.startsAt.getTime();
      out.autoFinishAt = new Date(event.autoFinishAt.getTime() + moved);
    }
  }
  return out;
}

export async function assertEventOrganizer(eventId: string, userId: number): Promise<void> {
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");
  await assertOrganizer(event, userId);
}

export async function updateEventDetails(
  eventId: string,
  userId: number,
  requested: UpdateEventInput,
): Promise<Event> {
  // `let`: reopening a ride may add a shifted end time to what was asked for.
  let input = requested;
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");
  await assertOrganizer(event, userId);
  await assertMayChangePromote(userId, input.promoteOnly, input.promoteRegistrationMessage);
  assertMedalHasText(
    input.medalEnabled,
    input.medalText !== undefined ? input.medalText : event.medalText,
  );
  // Once live, the ride's DETAILS are locked — name, date, place, description. Moving those
  // out from under riders who are already on the road is the thing this guard exists to stop.
  //
  // The six show_* flags are not details, they are sharing switches, and the natural moment
  // to touch them is exactly the moment this used to forbid: after the ride, deciding to open
  // the tracks or the results. Locking them meant show_history_locations could only ever be
  // set before anyone had ridden anything, so history could never be shared retroactively.
  //
  // The one exception is a ride the sweeper closed that nobody rode (isUnriddenAutoFinished):
  // its organizer may fix the date, and a future date reopens it as published.
  const reopening = await isUnriddenAutoFinished(event);
  if (reopening) {
    if (!input.startsAt || isPastStart(input.startsAt)) {
      throw new ApiError(400, "Pick a future start date to reopen this ride");
    }
    // An end time left as it was would still be in the past, and the sweeper would close the
    // ride again: move it by the same amount as the start, keeping the ride's length.
    if (input.endsAt === undefined && event.endsAt && event.startsAt) {
      const shiftMs = input.startsAt.getTime() - event.startsAt.getTime();
      input = { ...input, endsAt: new Date(event.endsAt.getTime() + shiftMs) };
    }
  } else if (event.status === "live" || event.status === "finished") {
    const detailFields = Object.keys(input).filter(
      (key) => !VISIBILITY_FIELDS.has(key as keyof UpdateEventInput),
    );
    if (detailFields.length > 0) {
      throw new ApiError(
        400,
        `Cannot edit event details while status is ${event.status} (${detailFields.join(", ")})`,
      );
    }
  }

  // A CHANGED start may not be in the past. An unchanged one may: the edit form always sends
  // the start, and fixing the description of a ride that began an hour ago must still save.
  if (
    input.startsAt &&
    input.startsAt.getTime() !== event.startsAt?.getTime() &&
    isPastStart(input.startsAt)
  ) {
    throw new ApiError(400, "The start date has already passed - check the day and month");
  }

  const startMoved =
    input.startsAt !== undefined && input.startsAt?.getTime() !== event.startsAt?.getTime();
  const automation = rescheduledAutomation(event, input, startMoved);
  assertAutomation(automation, input.startsAt ?? event.startsAt);

  // Invitation design first: when its column is missing this throws 503 BEFORE anything else is
  // written, so a refused save never leaves a half-applied edit behind.
  if (input.invitationConfig !== undefined) {
    await updateEventInvitationConfig(eventId, input.invitationConfig);
  }

  const updated = await updateEvent(eventId, input);
  if (!updated) throw new Error(`updateEventDetails: event ${eventId} not found after update`);
  if (reopening) {
    await updateEventStatus(eventId, "published", isActiveForStatus("published"), null);
    logger.info({ eventId, userId }, "unridden auto-finished ride reopened with a new date");
  }

  // Elevation gain has its own column and its own guarded statement — updateEvent above never
  // touches it. `undefined` means the caller left it out; `null` means "clear it, fall back to
  // the route".
  const wroteElevation = input.elevationGainM !== undefined;
  if (input.elevationGainM !== undefined) {
    await updateEventElevationGain(eventId, input.elevationGainM);
  }

  // Meeting-point override — same pattern. `null` clears it back to the route's start point;
  // never touches the route/GPX itself.
  const wroteInvitation = input.invitationConfig !== undefined;
  await updateEventAutomation(eventId, automation);
  if (startMoved) await resetAutoStartClaim(eventId);

  const wroteAutomation = startMoved || Object.values(automation).some((v) => v !== undefined);
  const wroteMeetingPoint =
    input.meetingPoint !== undefined || input.meetingInstructions !== undefined;
  if (input.meetingInstructions !== undefined) {
    await updateEventMeetingInstructions(eventId, input.meetingInstructions);
  }
  if (input.meetingPoint !== undefined) {
    await updateEventMeetingPoint(eventId, input.meetingPoint);
  }

  // PROMOTE (sql/053) — already authorised above (System Admin only).
  const wrotePromote =
    input.promoteOnly !== undefined || input.promoteRegistrationMessage !== undefined;
  if (input.promoteOnly !== undefined) {
    await updateEventPromoteOnly(eventId, input.promoteOnly);
  }
  if (input.promoteRegistrationMessage !== undefined) {
    await updateEventPromoteMessage(eventId, input.promoteRegistrationMessage);
  }
  // Chat on/off (sql/056) - the organizers' setting (assertOrganizer above). Messages are never touched.
  const wroteChat = input.chatEnabled !== undefined;
  if (input.chatEnabled !== undefined) {
    await updateEventChatEnabled(eventId, input.chatEnabled);
  }
  // Completion medal (sql/061) - the organizers' setting, like chat. A finished ride is locked
  // above (detail fields), so a medal already awarded is never re-worded from here.
  const wroteMedal =
    input.medalEnabled !== undefined ||
    input.medalText !== undefined ||
    input.medalColorId !== undefined ||
    input.medalStyleId !== undefined;
  if (wroteMedal) {
    await updateEventMedalConfig(eventId, {
      medalEnabled: input.medalEnabled,
      medalText: input.medalText,
      medalColorId: input.medalColorId,
      medalStyleId: input.medalStyleId,
    });
  }

  // Ride-plan columns — same pattern. updateEventRidePlan itself skips keys left undefined.
  const wroteRidePlan =
    input.durationMin !== undefined ||
    input.restStops !== undefined ||
    input.isAccessible !== undefined ||
    input.hasSupportVehicle !== undefined ||
    input.autoCheckIn !== undefined ||
    input.expectedParticipants !== undefined ||
    input.terrainGrade !== undefined ||
    input.routeDifficulty !== undefined ||
    input.season !== undefined ||
    input.shade !== undefined;
  if (wroteRidePlan) {
    await updateEventRidePlan(eventId, {
      durationMin: input.durationMin,
      restStops: input.restStops,
      isAccessible: input.isAccessible,
      hasSupportVehicle: input.hasSupportVehicle,
      autoCheckIn: input.autoCheckIn,
      expectedParticipants: input.expectedParticipants,
      terrainGrade: input.terrainGrade,
      routeDifficulty: input.routeDifficulty,
      season: input.season,
      shade: input.shade,
    });
  }

  // country / region — same separate-guarded-statement pattern. updateEventCountryRegion skips
  // keys left undefined, so an edit that only touched the name never wipes them.
  const wroteCountryRegion = input.country !== undefined || input.region !== undefined;
  if (wroteCountryRegion) {
    await updateEventCountryRegion(eventId, {
      ...(input.country !== undefined ? { country: input.country } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
    });
  }

  // Ride image — same pattern. `undefined` means the caller left it out; `null` clears the
  // chosen image (falls back to the cover chain). See createEvent's rideImageKey branch for why
  // this existence check is async and lives here rather than in the schema.
  if (input.rideImageKey !== undefined && input.rideImageKey !== null) {
    // Keeping the key the ride already has is always fine, even if it has since been disabled or
    // archived; only a NEW choice must be one the picker still offers.
    await assertRideImageAssignable(input.rideImageKey, event.rideImageKey);
  }
  if (input.rideImageKey !== undefined) {
    await updateEventRideImage(eventId, input.rideImageKey);
  }

  // A ride that has just BECOME public publishes its own track, so it is reusable in Find Tracks
  // immediately — a track is as rideable the week before the ride as the week after, and there is
  // no reason to make an organizer wait for the date to pass.
  //
  // A TRANSITION, NOT A STATE: `event` is the row as it was BEFORE updateEvent ran, and this only
  // fires when visibility actually crossed into 'public'. Testing `input.visibility === "public"`
  // alone would re-publish on every later PATCH of an already-public ride — including one whose
  // owner had deliberately unlisted the track with PATCH /routes/:routeId { isPublic: false }.
  //
  // The reverse direction needs nothing here: GET /routes/public derives discoverability from the
  // backing ride (selectPublicRoutes), so PUBLIC -> PRIVATE drops out of Find Tracks on its own,
  // with no write to undo.
  //
  // Non-fatal, like recordRouteCopy: the event update has already committed, and failing the
  // PATCH now would report a write that did happen as an error. Worst case the track stays
  // unlisted and the organizer can flip visibility again.
  if (input.visibility === "public" && event.visibility !== "public") {
    try {
      const published = await publishEventRouteIfOwned(eventId, userId);
      logger.info(
        { eventId, userId, published },
        "ride went public; track published to the library",
      );
    } catch (err) {
      logger.warn({ err, eventId }, "could not publish the ride's track to the library");
    }
  }

  // Turning "requires approval" OFF is the organizer saying everyone queued under the old rule
  // is in, not just riders who join from now on — so every rider still `waiting_approval` on
  // THIS event becomes `approved` in the same PATCH, instead of sitting there until the
  // organizer approves each one by hand (or forever, if they never notice).
  //
  // A TRANSITION, NOT A STATE — same reasoning as the visibility block above: only fires when
  // requiresApproval actually crossed true -> false, so a later PATCH of an already-open event
  // never re-touches participants a rejection or a fresh join since moved elsewhere.
  //
  // The reverse direction (OFF -> ON) needs nothing here: existing riders keep whatever status
  // they already have (approved stays approved, registered stays registered) — only a NEW join
  // from this point on lands in waiting_approval (joinEvent's initialStatus, above). Turning
  // approval on is not the organizer retroactively un-approving anyone.
  if (input.requiresApproval === false && event.requiresApproval === true) {
    const approvedCount = await approveAllWaitingParticipants(eventId);
    if (approvedCount > 0) {
      logger.info(
        { eventId, userId, approvedCount },
        "requiresApproval turned off; auto-approved riders still waiting",
      );
    }
  }

  logger.info({ eventId, userId }, "event updated");

  // `updated` came from updateEvent's RETURNING *, which ran BEFORE the two statements above —
  // so it still carries the pre-edit elevation gain and ride plan. The PATCH reply is what the
  // client merges into its ride list, so returning that row showed the OLD duration / rest
  // stops / accessibility / support-vehicle flag on the card until the next refetch. Re-read
  // once, and only when one of those separate statements actually ran.
  if (
    reopening ||
    wroteElevation ||
    wroteAutomation ||
    wroteMeetingPoint ||
    wroteInvitation ||
    wrotePromote ||
    wroteChat ||
    wroteMedal ||
    wroteRidePlan ||
    wroteCountryRegion
  ) {
    const fresh = await selectEventById(eventId);
    if (fresh) return fresh;
  }
  return updated;
}

/**
 * Validates the transition graph and keeps is_active in sync. Callers that need to react to
 * a specific transition (e.g. writing participant_tracks when an event finishes) do so by
 * checking the returned event's status — see the tracking module.
 */
export async function changeEventStatus(
  eventId: string,
  userId: number,
  nextStatus: EventStatus,
): Promise<Event> {
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");
  await assertOrganizer(event, userId);

  // Asking for the state it is already in is a no-op, not an error. Now that POST /events
  // creates a published event, the client's old create-then-publish pair would otherwise 400
  // on the second call, and a retried publish (the "Event saved, but not published" banner)
  // must not fail just because the first attempt actually landed. Returning early also keeps
  // the finish hook from re-running on a finished -> finished replay.
  if (nextStatus === event.status) {
    return event;
  }

  const allowed = ALLOWED_STATUS_TRANSITIONS[event.status];
  if (!allowed.includes(nextStatus)) {
    throw new ApiError(400, `Cannot move an event from ${event.status} to ${nextStatus}`);
  }

  if (nextStatus === "live") {
    // The creator's ceiling, also when one of the ride's managers presses START.
    const ownerId = event.ownerId ?? userId;
    const actor = await buildActor(ownerId);
    assertWithinConcurrentLiveEvents(actor, await countLiveEventsForOwner(ownerId, eventId));
  }

  const finishedAt = nextStatus === "finished" ? new Date() : event.finishedAt;
  const updated = await updateEventStatus(
    eventId,
    nextStatus,
    isActiveForStatus(nextStatus),
    finishedAt,
  );
  if (!updated) throw new Error(`changeEventStatus: event ${eventId} not found after update`);

  // The moment it actually went live (sql/048) — what the live Elapsed clock counts from. Set
  // once; non-fatal like the other follow-ups here: the status change has already committed.
  if (nextStatus === "live") {
    try {
      updated.startedAt = (await markEventStarted(eventId)) ?? updated.startedAt ?? null;
    } catch (err) {
      logger.warn({ err, eventId }, "could not record when the ride went live");
    }
  }
  logger.info({ eventId, userId, from: event.status, to: nextStatus }, "event status changed");

  // THE FINISH HOOK. location_points is purge-eligible and participant_tracks is never
  // purged (sql/005-tracking.sql) — this is the one moment the ride lines can still be
  // built. It runs after the status write and never throws, so a failure here cannot undo
  // the organizer finishing their ride; see writeParticipantTracks.
  if (event.status === "live" && nextStatus === "finished") {
    await writeParticipantTracks(eventId);
    // Rider Statistics: eagerly refresh every finisher's cache so they see new totals
    // immediately. Isolated, read-only, and never throws — see refreshStatsForFinishedEvent's
    // own header for why this one call is the entire integration surface with that subsystem.
    await refreshStatsForFinishedEvent(eventId);
    // Completion medals (sql/061) for every rider who rode it, when the organizer turned the
    // medal on. Never throws and idempotent — see eventMedals.service.ts.
    await awardMedalsForFinishedEvent(eventId).catch((err: unknown) => {
      logger.warn({ err, eventId }, "completion medals: award failed after finish");
    });
  }

  return updated;
}

/** Soft delete: events are kept forever (plan/02-database-schema.md retention table). */
export function cancelEvent(eventId: string, userId: number): Promise<Event> {
  return changeEventStatus(eventId, userId, "cancelled");
}

/** Pause/resume only ever changes is_paused — it never touches status, and never rejects or
 * drops incoming location batches; it only freezes what GET /:eventId/live reports. */
export async function pauseEvent(eventId: string, userId: number, paused: boolean): Promise<Event> {
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");
  await assertOrganizer(event, userId);
  if (event.status !== "live") {
    throw new ApiError(400, "Only a live event can be paused or resumed");
  }
  const updated = await updateEventPaused(eventId, paused);
  if (!updated) throw new Error(`pauseEvent: event ${eventId} not found after update`);
  logger.info({ eventId, userId, paused }, "event pause toggled");
  return updated;
}

// ---------------------------------------------------------------------------------------
// Link groups — one /share link over 2-3 rides on the same day (sql/037)
// ---------------------------------------------------------------------------------------

/** The rides stay separate rides; only the LINK is unified. Three is the ceiling because the
 *  chooser has to stay a glance, not a list — the organizer picks at most two others. */
const MAX_LINK_GROUP_RIDES = 3;

/**
 * How far apart two rides in one group may start.
 *
 * ⚠ THIS IS A SANITY BOUND, NOT A CALENDAR CHECK, AND IT MUST NOT BE "TIGHTENED".
 *   The feature is "my rides on the same day", and the precise same-local-day rule belongs to
 *   the client's picker (lib/time.ts isSameLocalDay) because only the browser knows the
 *   organizer's timezone. The server has no zone for them — `users` stores `country`, not a
 *   zone — so comparing UTC calendar dates here would be wrong by construction: a Saturday
 *   evening ride in UTC-5 is already Sunday in UTC, and refusing it would break a legitimate
 *   pair the client had correctly offered.
 *
 *   So the server's job is only to stop a grouping that could not possibly be one day (a March
 *   ride linked to a December one), which would make the chooser's "created 2 rides" line a
 *   lie. Client validation is UX; the server is the final authority on the rules it can
 *   actually know.
 */
const MAX_LINK_GROUP_SPAN_MS = 24 * 60 * 60 * 1000;

/**
 * Every refusal here is 400, never 409 — deliberately, and against the instinct that a limit
 * is a conflict.
 *
 * The client's apiMutate() treats ANY 409 as "already applied, this is success", so that an
 * offline action replayed twice is not shown to a rider as an error. A 409 from here would
 * therefore be swallowed: the organizer would be told their rides were connected when the
 * server had just refused. Nothing calls apiMutate today, which is exactly why this is worth
 * writing down now rather than discovering it later.
 */
function refuseLinkGroup(message: string): never {
  throw new ApiError(400, message);
}

async function assertMayManageLinkGroup(eventId: string, userId: number): Promise<Event> {
  const view = await getEventForViewer(eventId, userId);
  if (!canEvent(view.actor, "event:manage_link_group", view.context)) {
    denyForbidden("You cannot change how this ride is shared");
  }
  return view.event;
}

/**
 * Replace the link group anchored on `eventId` with exactly `otherEventIds` alongside it.
 *
 * WHY A FULL REPLACE AND NOT "ADD ONE"
 *   The sheet submits the membership it is showing, so this is the whole truth each time:
 *   rides not in the list leave the group, rides in it join. That makes the endpoint
 *   idempotent (saving twice changes nothing the second time) and race-tolerant — two
 *   concurrent saves cannot cooperate into a group of five, because the ceiling is checked
 *   against the SUBMITTED list, not against a count read a moment earlier.
 *
 * An empty `otherEventIds` dissolves the group: sharing this ride on its own is the same thing
 * as it being in no group at all.
 */
export async function setEventLinkGroup(
  eventId: string,
  userId: number,
  otherEventIds: string[],
): Promise<Event[]> {
  const anchor = await assertMayManageLinkGroup(eventId, userId);

  // The anchor can be named again in the body by a client that sends the whole membership
  // rather than "the others". Same intent either way, so accept it instead of refusing.
  const memberIds = [...new Set([anchor.id, ...otherEventIds])];
  if (memberIds.length > MAX_LINK_GROUP_RIDES) {
    refuseLinkGroup(`One link can cover at most ${MAX_LINK_GROUP_RIDES} rides`);
  }
  if (memberIds.length === 1) return clearEventLinkGroup(eventId, userId);

  const members: Event[] = [anchor];
  for (const id of memberIds.filter((candidate) => candidate !== anchor.id)) {
    // Every ride in the group is an owner action on THAT ride, not just on the anchor — so
    // each one goes through the same capability check rather than being trusted because the
    // caller happens to own the ride they opened. getEventForViewer answers 404 for a ride
    // that is not theirs to see, which is the right answer for a guessed id.
    members.push(await assertMayManageLinkGroup(id, userId));
  }

  // One owner per group. The chooser says "<Owner> created 2 rides" and resolves that owner
  // once, which is only honest if it cannot differ per ride.
  if (members.some((member) => member.ownerId !== anchor.ownerId)) {
    refuseLinkGroup("Only rides you created can share one link");
  }

  const startTimes: number[] = [];
  for (const member of members) {
    if (!member.startsAt) {
      refuseLinkGroup(`"${member.name}" needs a start time before it can share a link`);
    }
    startTimes.push(member.startsAt.getTime());
  }
  // Span across the whole set, NOT pairwise. Pairwise is not transitive: 08:00, +20h and +40h
  // each sit within a day of their neighbour while the group spans nearly two days.
  if (Math.max(...startTimes) - Math.min(...startTimes) > MAX_LINK_GROUP_SPAN_MS) {
    refuseLinkGroup("Rides sharing one link have to be on the same day");
  }

  const previousGroupIds = new Set(
    members.map((member) => member.linkGroupId).filter((id): id is string => id !== null),
  );
  // Rides released from a group this save is rebuilding. Collected before the write so a ride
  // dropped from the group actually goes back to sharing on its own, instead of being left
  // pointing at a group it is no longer part of.
  const releasedIds: string[] = [];
  for (const groupId of previousGroupIds) {
    for (const ride of await selectEventsByLinkGroup(groupId)) {
      if (memberIds.includes(ride.id)) continue;
      if (ride.ownerId !== anchor.ownerId) {
        // Cannot happen while one-owner-per-group holds. If it ever did, silently un-sharing
        // someone else's ride is the one outcome that must not happen.
        refuseLinkGroup("Those rides are already shared under a link that is not yours");
      }
      releasedIds.push(ride.id);
    }
  }

  const linkGroupId = randomUUID();
  const written = await applyEventLinkGroup({
    clearIds: releasedIds,
    assignIds: memberIds,
    linkGroupId,
  });
  if (!written) {
    // sql/037 has not been run. Answering 200 here would hand the organizer a group link that
    // resolves to nothing.
    throw new ApiError(503, "Connecting rides is not available yet");
  }
  logger.info({ eventId, userId, memberIds, releasedIds, linkGroupId }, "ride link group set");

  // A group of one left behind by the release — dissolve it rather than leave a ride pointing
  // at a group only it belongs to, whose share link would be a chooser with one card on it.
  for (const groupId of previousGroupIds) {
    const remaining = await selectEventsByLinkGroup(groupId);
    if (remaining.length === 1) {
      await applyEventLinkGroup({ clearIds: [remaining[0].id], assignIds: [], linkGroupId });
    }
  }

  return selectEventsByLinkGroup(linkGroupId);
}

/**
 * Take one ride out of its link group — "Share this ride on its own" in the sheet.
 *
 * A group of one is not a group, so when this would leave a single ride behind, that ride is
 * cleared too. Otherwise a lone ride would keep a group id and its link would still open a
 * chooser with exactly one card on it.
 */
export async function clearEventLinkGroup(eventId: string, userId: number): Promise<Event[]> {
  const event = await assertMayManageLinkGroup(eventId, userId);
  if (!event.linkGroupId) return [event];

  const siblings = (await selectEventsByLinkGroup(event.linkGroupId)).filter(
    (ride) => ride.id !== event.id,
  );
  const clearIds =
    siblings.length <= 1 ? [event.id, ...siblings.map((ride) => ride.id)] : [event.id];

  const written = await applyEventLinkGroup({
    clearIds,
    assignIds: [],
    linkGroupId: event.linkGroupId,
  });
  if (!written) throw new ApiError(503, "Connecting rides is not available yet");

  logger.info({ eventId, userId, clearIds }, "ride link group cleared");
  const updated = await selectEventById(eventId);
  return updated ? [updated] : [];
}

/** One ride in a shared link, as the chooser needs it: the ride itself, plus what this
 *  particular viewer is allowed to know about it. */
export interface SharedRideMember {
  event: Event;
  /** False for a private ride a stranger has no relationship with. The chooser then shows a
   *  name-and-type card with no time, place or map — exactly as much as the ride's own code
   *  already discloses through toEventConfig, and no more. */
  canSeeInfo: boolean;
}

export interface SharedRideGroup {
  linkGroupId: string | null;
  members: SharedRideMember[];
}

/**
 * Resolve a /share/<codeA>-<codeB> link for one viewer.
 *
 * WHY THIS RETURNS THE GROUP'S CURRENT MEMBERS AND NOT "THE CODES IN THE URL"
 *   The link is already sitting in a group chat by the time anyone opens it. If the organizer
 *   adds a third ride, the link should show three; if they remove one, it should stop offering
 *   it. Treating the codes as a LOOKUP KEY rather than as the answer is what lets a link
 *   survive the organizer changing their mind — and it is why a stale code is ignored instead
 *   of failing the whole link.
 *
 * Cancelled and finished rides are dropped: a chooser must never offer a ride nobody can join.
 * That one rule is also what keeps the live page's share button honest when one of two rides
 * has already ended.
 *
 * Every surviving member IS listed, including a private one — see the note in the loop. What
 * the reader may know about each (`canSeeInfo`) is the only thing still decided per viewer,
 * and the controller redacts the card accordingly.
 */
export async function getSharedRideGroup(
  codes: string[],
  viewerId: number | null,
): Promise<SharedRideGroup> {
  const found = await selectEventsByCodes(codes);
  if (found.length === 0) throw new ApiError(404, "No rides found for that link");

  const linkGroupId = found.find((event) => event.linkGroupId)?.linkGroupId ?? null;

  // No group at all — every code in the link is shared on its own now. Fall back to the rides
  // the codes actually name, so an old group link still opens the ride it was sent about.
  const candidates = linkGroupId ? await selectEventsByLinkGroup(linkGroupId) : found;

  const actor = await buildActor(viewerId);
  const members: SharedRideMember[] = [];
  for (const candidate of candidates) {
    if (["cancelled", "finished", "draft"].includes(candidate.status)) continue;

    // ⚠ VISIBILITY DOES NOT DECIDE MEMBERSHIP HERE, AND MUST NOT.
    //   This used to run getEventForViewer and skip a member it answered 404 for, i.e. any
    //   PRIVATE ride the reader had no relationship with. Rides are private BY DEFAULT
    //   (event.schemas.ts), so the ordinary case — an organizer connects two of their own
    //   rides and sends the link to people who are not on either of them yet — resolved to
    //   nothing and the link answered "No rides found". It worked only for the organizer.
    //
    //   A ride's own /join/<code> link has never worked that way: the CODE is the key, and
    //   holding it is what entitles a stranger to the ride (by-code is unauthenticated and
    //   frozen). A /share link is the same kind of key, deliberately minted by the organizer
    //   over 2-3 of their rides. So the group is listed in full, and what a reader may KNOW
    //   about each ride is the only thing the policy still decides.
    const context = await buildEventContext(candidate, viewerId);
    members.push({
      event: candidate,
      // Membership of a real link group is the organizer's own act of publishing these rides
      // together, so the card is filled in for whoever holds the link. Outside a group
      // (`linkGroupId` null — an old link whose group was dissolved) nothing was published
      // together any more, and the ordinary rule applies.
      canSeeInfo:
        (linkGroupId !== null && candidate.linkGroupId === linkGroupId) ||
        canEvent(actor, "event:view_details", context),
    });
  }
  if (members.length === 0) throw new ApiError(404, "No rides found for that link");

  return { linkGroupId, members };
}

/**
 * The sibling rides of one ride, for the "1 of 2 rides that day · Switch ride" chip.
 *
 * Returns [] for an ungrouped ride. Every other sibling in the group IS returned, for the same
 * reason getSharedRideGroup lists a private member: the organizer connected these rides into
 * one link on purpose. Dropping a sibling this viewer has no relationship with used to hide
 * the chip from the people it is for — a rider on the short ride was never told the long one
 * exists, while the chooser their link opens now offers both. The chip and the chooser must
 * count the same rides.
 *
 * Only what the chooser also drops is dropped: a cancelled or finished sibling, which nobody
 * can join.
 */
export async function getLinkedRidesForViewer(
  event: Event,
  viewerId: number | null,
): Promise<Event[]> {
  if (!event.linkGroupId) return [];

  // Same exclusions as getSharedRideGroup, deliberately: the chip counts what the chooser will
  // actually offer. Counting a finished sibling made the chip say "1 of 2" and the chooser then
  // show one ride — a discrepancy a rider reads as a bug in the link.
  return (await selectEventsByLinkGroup(event.linkGroupId)).filter(
    (ride) => ride.id !== event.id && ride.status !== "cancelled" && ride.status !== "finished",
  );
}

/**
 * Leave a ride you are on — the rider's own action, nobody else's.
 *
 * ⚠ THIS ENDPOINT DID NOT EXIST UNTIL THE LINK-GROUP WORK NEEDED IT.
 *   EventDetailPage.tsx has been calling POST /events/:eventId/leave for a long time, with a
 *   comment describing it as "the frozen POST /events/:eventId/leave endpoint". Nothing ever
 *   registered it — db/audit/audit.constants.ts says so outright — so that button 404'd. The
 *   chooser's "switch ride" has to move a rider off the ride they were on, which is
 *   impossible without this, so it is built here, and the old button starts working with it.
 *
 * Deliberately narrow: it sets left_at on the CALLER'S OWN participant row and nothing else.
 * It does not reject, un-approve, touch results, or let anyone act on another rider — those
 * are the organizer's actions and live in the participant service.
 *
 * Idempotent. Leaving a ride you already left is success, not an error: a rider who taps twice
 * or retries after a dropped connection has got exactly what they asked for.
 */
export async function leaveEvent(eventId: string, userId: number): Promise<void> {
  const event = await selectEventById(eventId);
  if (!event) throw new ApiError(404, "Event not found");

  /**
   * A FINISHED RIDE IS CLOSED. Up to that point a rider may come and go freely — including
   * while the ride is live, which is deliberate: someone who turns up late, or swaps to the
   * short group at the first junction, is doing something normal and the start list should
   * follow them.
   *
   * Once it is over, their place on that list is history: it is what the results and their
   * saved track hang off, and letting them quietly remove themselves would rewrite a ride that
   * already happened. The chooser enforces the other direction — getSharedRideGroup drops
   * finished members, so nobody can switch ONTO a ride that is over either.
   *
   * computeEffectiveStatus, not `event.status`, because a ride whose end time has passed reads
   * as finished everywhere else in the app without anything having written the column. Gating
   * on the raw status would leave a ride that is visibly over still leavable.
   *
   * 400, not 409 — see refuseLinkGroup above for why 409 is unsafe here.
   */
  if (computeEffectiveStatus(event) === "finished") {
    throw new ApiError(400, "This ride has finished — you can no longer leave it");
  }

  const participant = await selectParticipantByEventAndUser(eventId, userId);
  if (!participant || participant.leftAt) return;

  await markParticipantLeft(participant.id, userId);
  logger.info({ eventId, userId, participantId: participant.id }, "rider left event");
  void trackAuditEvent({
    type: "RIDE_LEFT",
    userId,
    rideId: eventId,
    countryCode: event.country,
    rideVisibility: event.visibility,
  });
}

/**
 * "Effectively over" without a cron job ever touching the real status — mirrors the
 * display-only isPastDue calc EventDetailPage.tsx already does client-side, so every client
 * agrees on the same answer instead of each recomputing it slightly differently.
 */
const ONGOING_STATUSES: EventStatus[] = ["published", "registration_open", "ready", "live"];

export function computeEffectiveStatus(event: Event, now = new Date()): EventStatus {
  if (
    ONGOING_STATUSES.includes(event.status) &&
    event.endsAt &&
    event.endsAt.getTime() < now.getTime()
  ) {
    return "finished";
  }
  return event.status;
}

export const MAX_LIVE_RIDERS_FOR_VIEWER = 5;

export interface LiveRider {
  participantId: number;
  name: string;
  avatarUrl: string | null;
  bib: string | null;
  lat: number | null;
  lng: number | null;
  recordedAt: Date | null;
  emergency: boolean;
  distanceKm: number | null;
}

/**
 * The owner sees every rider, unrestricted. Anyone else must pick specific riders (at most 5
 * at a time — confirmed directly, firm) and sees nothing until they do; the server clamps
 * rather than rejecting an over-long selection so the read never fails outright.
 *
 * A viewer who is riding the event themselves does not spend one of those 5 on their own dot:
 * the cap is about how many OTHER people one screen may follow, and making a rider choose
 * between watching a friend and seeing where they are is not what it was for.
 */
export async function getLiveRiders(
  eventId: string,
  viewerId: number | null,
  requestedRiderIds: number[] | null,
): Promise<{ riders: LiveRider[]; paused: boolean }> {
  const { event, tier } = await getEventForViewer(eventId, viewerId); // 404s a private event for a stranger
  const isOwner = tier === "owner";

  // A rider's own position is theirs to see. show_live_locations governs whether they may see
  // EVERYONE ELSE ("see other riders if creator allows that") — it was never meant to hide a
  // rider from themselves, and doing so left a participant on an unshared ride with a blank map.
  const me =
    !isOwner && viewerId !== null ? await selectParticipantByEventAndUser(eventId, viewerId) : null;

  if (!isOwner && !event.showLiveLocations && me === null) {
    throw new ApiError(403, "Live locations are not shared for this event");
  }

  let riderIds: number[] | null = requestedRiderIds;
  if (!isOwner) {
    const others = event.showLiveLocations
      ? (requestedRiderIds ?? []).filter((id) => id !== me?.id).slice(0, MAX_LIVE_RIDERS_FOR_VIEWER)
      : [];
    riderIds = me ? [me.id, ...others] : others;
    if (riderIds.length === 0) {
      return { riders: [], paused: event.isPaused };
    }
  }

  const [locations, participants] = await Promise.all([
    selectLastLocationsForEvent(eventId, riderIds),
    selectParticipantsForEvent(eventId),
  ]);
  const participantById = new Map(participants.map((p) => [p.id, p]));

  const riders: LiveRider[] = locations.map((loc) => {
    const participant = participantById.get(loc.participantId);
    return {
      participantId: loc.participantId,
      // selectParticipantsForEvent resolves this from `users` for anyone who joined through
      // the app; "Rider" is now only reachable for a location row whose participant is gone.
      name: participant?.name ?? "Rider",
      avatarUrl: participant?.avatarUrl ?? null,
      bib: participant?.bib ?? null,
      lat: loc.lat,
      lng: loc.lng,
      recordedAt: loc.recordedAt,
      emergency: loc.emergency,
      distanceKm: loc.distanceTravelledKm,
    };
  });

  return { riders, paused: event.isPaused };
}
