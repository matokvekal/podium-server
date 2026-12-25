import { randomUUID } from "node:crypto";
import path from "node:path";
import cors from "cors";
import express, { type Express } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { agentRouter } from "./agent/agent.routes.js";
import { eventHistoryRouter } from "./routes/eventHistory.routes.js";
import { linkPreviewRouter } from "./routes/linkPreview.routes.js";
import { env } from "./config/env.js";
import { PROFILE_IMAGES_URL_PREFIX } from "./config/profile-images.js";
import { RIDE_IMAGE_UPLOAD_MAX_BYTES, RIDE_IMAGE_UPLOAD_MIME_TYPES } from "./config/ride-image-uploads.js";
import { ROUTE_VIDEO_MAX_BYTES, ROUTE_VIDEO_MIME_TYPES } from "./config/route-videos.js";
import { UPLOAD_MIME_TYPES, USER_IMAGE_RULES } from "./config/user-images.js";
import { logger } from "./lib/logger.js";
import { RIDE_IMAGE_UPLOADS_URL_PREFIX } from "./lib/ride-image-storage.js";
import { UPLOADS_URL_PREFIX } from "./lib/user-image-storage.js";
import { PRESET_URL_PREFIX } from "./lib/user-images.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { adminAnalyticsRouter } from "./routes/adminAnalytics.routes.js";
import { adminRideImagesRouter } from "./routes/adminRideImages.routes.js";
import { adminRidesRouter } from "./routes/adminRides.routes.js";
import { analyticsRouter } from "./routes/analytics.routes.js";
import { authRouter } from "./routes/auth.routes.js";
import { eventRouter } from "./routes/event.routes.js";
import { profileImagesRouter } from "./routes/profileImages.routes.js";
import { rideImagesRouter } from "./routes/rideImages.routes.js";
import { routeBuilderRouter } from "./routes/routeBuilder.routes.js";
import { routeLibraryRouter } from "./routes/routeLibrary.routes.js";
import { teamRouter } from "./routes/team.routes.js";
import { userRouter } from "./routes/user.routes.js";
import { medalsRouter } from "./medals/medals.routes.js";
import { statisticsRouter } from "./statistics/statistics.routes.js";

export function createApp(): Express {
  const app = express();

  // Trust exactly one hop (the nginx reverse proxy in front of the app) so
  // express-rate-limit can trust X-Forwarded-For without allowing clients to spoof it.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(helmet());

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.headers["x-request-id"]?.toString() ?? randomUUID(),
    }),
  );

  app.use((req, res, next) => {
    res.setHeader("x-request-id", String(req.id));
    next();
  });

  app.use(
    cors({
      origin: env.CORS_ORIGINS.length > 0 ? env.CORS_ORIGINS : false,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      // X-Client-Action-Id is not optional here. The client attaches it to EVERY mutation
      // (apiMutate in podium-client/src/lib/api-client.ts), and a header the preflight does
      // not allow makes the browser block the request before it is sent — so reads worked
      // while every write failed as "Could not reach the server", which reads like the API
      // is down rather than like a CORS rejection. See middleware/clientActions.ts.
      allowedHeaders: ["Content-Type", "Authorization", "X-Client-Action-Id"],
      // The request id is on every response; exposing it lets the browser console show the
      // same id the server logged, which is what makes a report traceable.
      exposedHeaders: ["x-request-id"],
    }),
  );

  /**
   * Route geometry is the one genuinely large body this API takes: a GPX of a 100 km ride is
   * tens of thousands of points, which is megabytes as JSON — 100 kb would 413 every real
   * upload. Mounted BEFORE the global parser and scoped to route-upload paths; body-parser
   * no-ops on an already-parsed request, so everything else still gets the tight limit.
   */

  app.use("/api/v1/routes", express.json({ limit: "15mb" }));
  app.use("/api/v1/events/:eventId/route", express.json({ limit: "15mb" }));

  /**
   * Avatar/cover uploads arrive as raw image bytes, not multipart and not base64 — so there
   * is no filename anywhere in the request to sanitise, and the body IS the file.
   *
   * Scoped and mounted before the global JSON parser for the same reason the route-geometry
   * limits above are. `type` restricts buffering to the four image content types, so the
   * OTHER shape these same paths accept — JSON { presetId } — falls straight through to
   * express.json below and arrives as an object. The controller tells them apart by asking
   * whether req.body is a Buffer.
   *
   * `limit` is the transport guard: an oversized upload is refused here without being read
   * into memory. It is not the only guard — inspectImage() checks the same ceiling against
   * the buffer, because the limit belongs to the rule, not to the HTTP layer.
   */
  app.use(
    "/api/v1/users/me/avatar",
    express.raw({ type: UPLOAD_MIME_TYPES, limit: USER_IMAGE_RULES.avatar.maxBytes }),
  );
  app.use(
    "/api/v1/users/me/cover",
    express.raw({ type: UPLOAD_MIME_TYPES, limit: USER_IMAGE_RULES.cover.maxBytes }),
  );
  /**
   * A System-Admin ride-cover upload (POST /api/v1/admin/ride-images) arrives the same way —
   * raw image bytes, no filename in the request. GET/PATCH/DELETE on the same router send no
   * body or a JSON body, so `type` here only ever intercepts the POST; everything else falls
   * through to express.json below exactly like the avatar/cover routes above.
   */
  app.use(
    "/api/v1/admin/ride-images",
    express.raw({ type: [...RIDE_IMAGE_UPLOAD_MIME_TYPES], limit: RIDE_IMAGE_UPLOAD_MAX_BYTES }),
  );
  /**
   * A track owner's flyover video (PUT /api/v1/routes/:routeId/video, sql/058) — raw bytes like
   * the uploads above. Mounted on the whole /routes prefix, but `type` only matches video
   * Content-Types, so every JSON request on the route library falls through to express.json.
   */
  app.use(
    "/api/v1/routes",
    express.raw({ type: [...ROUTE_VIDEO_MIME_TYPES], limit: ROUTE_VIDEO_MAX_BYTES }),
  );

  // Admin-uploaded ride covers (sql/052). RIDE_IMAGES_DIR is optional in production
  // (config/env.ts, 2026-09-29 incident) — null means uploads are disabled and there is nothing
  // to mount. Mounted here, before the rate limiter below: these are static image loads (a list
  // of cards fetches many) and must not eat the per-IP API budget. Every file name is a random
  // token and a replace always writes a NEW file, so the long immutable cache is safe.
  if (env.RIDE_IMAGES_DIR) {
    app.use(
      RIDE_IMAGE_UPLOADS_URL_PREFIX,
      express.static(env.RIDE_IMAGES_DIR, {
        index: false,
        redirect: false,
        dotfiles: "deny",
        immutable: true,
        maxAge: "1y",
        setHeaders: (res) => {
          res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
          res.setHeader("X-Content-Type-Options", "nosniff");
        },
      }),
    );
  }

  app.use(express.json({ limit: "100kb" }));

  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 300,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  /**
   * User images: the shipped preset art, riders' uploads, and the operator-managed
   * profile-image gallery (config/profile-images.ts).
   *
   * In production nginx serves all three directly from disk (see gilad/deployment.md) and
   * these mounts are never reached — they are what makes the feature work in development
   * and what keeps the app self-contained if nginx is not configured for it yet.
   *
   * helmet() sets Cross-Origin-Resource-Policy: same-origin by default, which would block
   * the web client (app.domain.com) from loading any image from the API (api.domain.com).
   * Relaxing it HERE and only here keeps that default in force for every JSON route: these
   * paths serve nothing but public, immutable picture files.
   *
   * The 1-year immutable cache is why a replaced gallery file must get a NEW filename
   * (config/profile-images.ts's key) rather than reusing an old one — see gilad/deployment.md.
   */
  const imageStatic: Parameters<typeof express.static>[1] = {
    index: false,
    dotfiles: "deny",
    redirect: false,
    // Every uploaded file carries a random token in its name, preset ids are stable, and a
    // gallery file is expected to be replaced under a new name rather than in place — so a
    // URL's contents never change and a replacement is always a different URL.
    immutable: true,
    maxAge: "1y",
    setHeaders: (res) => {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
    },
  };

  app.use(PRESET_URL_PREFIX, express.static(path.join(env.ASSETS_DIR, "presets"), imageStatic));
  app.use(UPLOADS_URL_PREFIX, express.static(env.UPLOADS_DIR, imageStatic));
  // The operator-managed profile-image gallery (config/profile-images.ts). Same dev-only
  // fallback as the two mounts above — nginx serves this directly from disk in production.
  // PROFILE_IMAGES_DIR is optional (config/env.ts) — null means the gallery is disabled, and
  // there is then nothing to mount: the /api/v1/profile-images route still answers (an empty
  // catalog), it just has nothing to point a URL at.
  if (env.PROFILE_IMAGES_DIR) {
    app.use(PROFILE_IMAGES_URL_PREFIX, express.static(env.PROFILE_IMAGES_DIR, imageStatic));
  }

  app.use("/api/v1/agent", agentRouter);
  app.use("/api/v1/link-preview", linkPreviewRouter);
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/users", userRouter);
  app.use("/api/v1/profile-images", profileImagesRouter);
  app.use("/api/v1/ride-images", rideImagesRouter);
  app.use("/api/v1/events/:eventId/history", eventHistoryRouter);
  app.use("/api/v1/events", eventRouter);
  app.use("/api/v1/routes", routeLibraryRouter);
  app.use("/api/v1/route-builder", routeBuilderRouter);
  app.use("/api/v1/teams", teamRouter);
  app.use("/api/v1/admin", adminAnalyticsRouter);
  app.use("/api/v1/admin/ride-images", adminRideImagesRouter);
  app.use("/api/v1/admin/rides", adminRidesRouter);
  app.use("/api/v1/analytics", analyticsRouter);
  app.use("/api/v1/statistics", statisticsRouter);
  app.use("/api/v1/medals", medalsRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
