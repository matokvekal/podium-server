// The machine-readable contract: the discovery document (GET /api/v1/agent) and the OpenAPI
// specification (GET /api/v1/agent/openapi.json). Limits and enums come from the code that
// enforces them, and request bodies are generated from the Zod schemas.

import { z } from "zod";
import { ROUTE_TYPES } from "../db/types.js";
import { AGENT_RATE_LIMITS, AGENT_SCOPES, GPX_MAX_BYTES, GPX_MAX_POINTS } from "./agent.config.js";
import { deviceTokenSchema, startSchema } from "./device.routes.js";
import { draftPatchSchema, draftRideSchema, publishSchema } from "./agent.schemas.js";

const BASE = "/api/v1/agent";

const RULES = [
  "Send the token only in the Authorization header. Never put it in a URL, a log or a chat.",
  "Every POST needs an Idempotency-Key. Reuse the same key when retrying the same request.",
  "A new ride is a draft. Show its preview to the user and publish only after they say yes.",
  "The server cannot verify that the user agreed; obtaining that consent is the agent's duty.",
  "Use the organizer's title exactly as given. Never invent or rewrite it.",
  "The GPX start is not the meeting point until the organizer confirms it.",
  "Subtitle and invitation text may only state facts you were given or the API returned.",
  "Offer auto start and auto finish; enable either only if the organizer explicitly says yes.",
];

export function discoveryDocument() {
  return {
    name: "EL-NINO Agent API",
    version: "1.0.0",
    openapi: `${BASE}/openapi.json`,
    authentication: {
      connect: {
        start: `POST ${BASE}/device`,
        collect: `POST ${BASE}/device/token`,
        approvalPage: "/agent/authorize",
      },
      type: "bearer",
      header: "Authorization: Bearer eln_agent_...",
      scopes: AGENT_SCOPES,
      lifetimeDays: 30,
    },
    workflow: [
      { step: 1, call: `GET ${BASE}/me`, purpose: "check the token and what the user may do" },
      { step: 2, call: `POST ${BASE}/routes`, purpose: "upload a GPX: distance, climb, start" },
      { step: 3, call: "ask the user", purpose: "confirm or change the suggested meeting point" },
      { step: 4, call: "ask the user", purpose: "the ride title; propose a subtitle and text" },
      { step: 5, call: `POST ${BASE}/rides`, purpose: "create a draft ride" },
      { step: 6, call: `GET ${BASE}/rides/{rideId}`, purpose: "show the complete preview" },
      { step: 7, call: `PATCH ${BASE}/rides/{rideId}`, purpose: "apply the user's corrections" },
      { step: 8, call: "ask the user", purpose: "explicit approval to publish" },
      { step: 9, call: `POST ${BASE}/rides/{rideId}/publish`, purpose: "publish, get the links" },
    ],
    rules: RULES,
    limits: { gpxMaxBytes: GPX_MAX_BYTES, gpxMaxPoints: GPX_MAX_POINTS, rate: AGENT_RATE_LIMITS },
  };
}

const json = (schema: object) => ({ content: { "application/json": { schema } } });
const data = (properties: object) => ({
  type: "object",
  properties: { data: { type: "object", properties } },
});

const str = { type: "string" };
const int = { type: "integer" };
const num = { type: "number" };
const nullableNum = { type: ["number", "null"] };
const point = { type: ["object", "null"], properties: { lat: num, lon: num } };

const preview = {
  rideId: str,
  status: str,
  name: str,
  description: { type: ["string", "null"] },
  startsAt: { type: ["string", "null"], format: "date-time" },
  meetingPlace: { type: ["string", "null"] },
  meetingInstructions: { type: ["string", "null"] },
  meetingPoint: point,
  routeStart: point,
  autoStart: { type: "boolean" },
  autoFinishAt: { type: ["string", "null"], format: "date-time" },
  autoFinishAfterMin: { type: ["integer", "null"] },
  meetingPointMapUrl: { type: ["string", "null"] },
  routeStartMapUrl: { type: ["string", "null"] },
  subtitle: { type: ["string", "null"] },
  invitationText: { type: ["string", "null"] },
  visibility: str,
  activityType: { type: ["string", "null"] },
  durationMin: nullableNum,
  requiresApproval: { type: "boolean" },
  routeId: { type: ["integer", "null"] },
  distanceKm: nullableNum,
  elevationGainM: nullableNum,
  previewUrl: str,
  previewHash: str,
  warnings: { type: "array", items: str },
};

const idempotencyKey = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" },
};
const rideId = {
  name: "rideId",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
};

const errors = {
  "400": { $ref: "#/components/responses/Error" },
  "401": { $ref: "#/components/responses/Error" },
  "403": { $ref: "#/components/responses/Error" },
  "404": { $ref: "#/components/responses/Error" },
  "409": { $ref: "#/components/responses/Error" },
  "422": { $ref: "#/components/responses/Error" },
  "429": { $ref: "#/components/responses/Error" },
};

const body = (schema: z.ZodType) => ({
  required: true,
  ...json(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })),
});

export function openApiDocument() {
  return {
    openapi: "3.1.0",
    info: { title: "EL-NINO Agent API", version: "1.0.0", description: RULES.join(" ") },
    servers: [{ url: BASE }],
    security: [{ agentToken: [] }],
    paths: {
      "/": {
        get: {
          operationId: "discover",
          summary: "Discovery document",
          security: [],
          responses: { "200": { description: "Workflow, rules and limits" } },
        },
      },
      "/device": {
        post: {
          operationId: "startConnection",
          summary: "Ask to connect: returns a code for the person to approve",
          security: [],
          requestBody: body(startSchema),
          responses: {
            "201": {
              description: "Codes",
              ...json(
                data({
                  deviceCode: str,
                  userCode: str,
                  verificationUrl: str,
                  expiresIn: int,
                  interval: int,
                }),
              ),
            },
            "429": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/device/token": {
        post: {
          operationId: "collectToken",
          summary: "Poll until approved; returns the token once",
          security: [],
          requestBody: body(deviceTokenSchema),
          responses: {
            "200": {
              description: "Token",
              ...json(data({ token: str, scopes: { type: "array", items: str }, expiresAt: str })),
            },
            "400": {
              description: "authorization_pending (keep polling) or expired_token (start again)",
            },
            "403": { description: "access_denied" },
            "429": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/me": {
        get: {
          operationId: "whoAmI",
          summary: "The token's user, scopes, expiry and ride permissions",
          responses: { "200": { description: "OK" }, ...errors },
        },
      },
      "/token": {
        delete: {
          operationId: "revokeToken",
          summary: "Revoke the token used for this call",
          responses: { "200": { description: "Revoked" }, ...errors },
        },
      },
      "/routes": {
        post: {
          operationId: "uploadRoute",
          summary: "Upload a GPX file as an unlisted route (scope routes:write)",
          parameters: [
            idempotencyKey,
            { name: "name", in: "query", schema: { type: "string", maxLength: 255 } },
            { name: "routeType", in: "query", schema: { type: "string", enum: ROUTE_TYPES } },
            { name: "lang", in: "query", schema: { type: "string", enum: ["en", "he"] } },
          ],
          requestBody: {
            required: true,
            description: `The GPX file itself (not multipart), up to ${GPX_MAX_BYTES} bytes`,
            content: { "application/gpx+xml": { schema: { type: "string", format: "binary" } } },
          },
          responses: {
            "201": {
              description: "Route statistics",
              ...json(
                data({
                  routeId: int,
                  distanceKm: num,
                  elevationGainM: nullableNum,
                  hasElevation: { type: "boolean" },
                  pointCount: int,
                  start: point,
                  startMapUrl: str,
                  suggestedMeetingPlace: { type: ["string", "null"] },
                  warnings: { type: "array", items: str },
                }),
              ),
            },
            "413": { $ref: "#/components/responses/Error" },
            "415": { $ref: "#/components/responses/Error" },
            ...errors,
          },
        },
      },
      "/rides": {
        post: {
          operationId: "createDraftRide",
          summary: "Create a draft ride on an uploaded route (scope rides:draft)",
          parameters: [idempotencyKey],
          requestBody: body(draftRideSchema),
          responses: {
            "201": { description: "Preview of the draft", ...json(data(preview)) },
            "402": { $ref: "#/components/responses/Error" },
            ...errors,
          },
        },
      },
      "/rides/{rideId}": {
        get: {
          operationId: "previewRide",
          summary: "Preview a ride you own (scope rides:draft)",
          parameters: [rideId],
          responses: { "200": { description: "Preview", ...json(data(preview)) }, ...errors },
        },
        patch: {
          operationId: "updateDraftRide",
          summary: "Correct a draft before publishing (scope rides:draft)",
          parameters: [rideId],
          requestBody: body(draftPatchSchema),
          responses: { "200": { description: "New preview", ...json(data(preview)) }, ...errors },
        },
      },
      "/rides/{rideId}/publish": {
        post: {
          operationId: "publishRide",
          summary: "Publish after the user's explicit approval (scope rides:publish)",
          parameters: [rideId, idempotencyKey],
          requestBody: body(publishSchema),
          responses: {
            "200": {
              description: "Published",
              ...json(
                data({
                  rideId: str,
                  status: str,
                  code: str,
                  eventUrl: str,
                  inviteUrl: str,
                  shareMessage: str,
                  whatsappUrl: str,
                }),
              ),
            },
            ...errors,
          },
        },
      },
    },
    components: {
      securitySchemes: { agentToken: { type: "http", scheme: "bearer" } },
      responses: {
        Error: {
          description: "Error with a stable `code`",
          ...json({
            type: "object",
            properties: { code: str, message: str, error: str, details: { type: "array" } },
            required: ["code", "message"],
          }),
        },
      },
    },
  };
}
