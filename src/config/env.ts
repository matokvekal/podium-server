import path from "node:path";
import { z } from "zod";

try {
  process.loadEnvFile();
} catch {
  // No .env file present — fine in production/CI, where real env vars are set directly.
}

const csv = () =>
  z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    );

/** An on/off env var. Unset means `defaultValue`; "true"/"1"/"yes" (any case) mean on. */
const boolFlag = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value.trim() === "") return defaultValue;
      return ["true", "1", "yes"].includes(value.trim().toLowerCase());
    });

export const AUTH_PROVIDER_VALUES = ["GOOGLE", "SMS", "EMAIL"] as const;
export type AuthProvider = (typeof AUTH_PROVIDER_VALUES)[number];

const authProviders = () =>
  z
    .string()
    .optional()
    .default("GOOGLE")
    .transform((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(AUTH_PROVIDER_VALUES)));

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().optional(),

  GOOGLE_CLIENT_IDS: csv(),
  CORS_ORIGINS: csv(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  JWT_ACCESS_SECRET: z.string().optional(),
  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  // Refresh tokens are opaque random values (see lib/crypto.ts), not JWTs, so this only
  // controls session lifetime — there is no JWT_REFRESH_SECRET to sign/verify.
  JWT_REFRESH_EXPIRES_IN: z.string().default("30d"),

  SMS_PROVIDER: z.enum(["MOCK", "TWILIO"]).default("MOCK"),
  AUTH_PROVIDERS: authProviders(),
  DEV_LOGIN_ENABLED: boolFlag(false),

  // Raw GPS retention. Only location_points are ever deleted, and never for an event whose
  // participant_tracks have not been written — losing a track is the one thing the design
  // exists to prevent.
  LOCATION_RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  // ── Default limits for a NEW user ────────────────────────────────────────────────────────
  //
  // These are a TEMPLATE, not a runtime fallback. They are read exactly once per user, when
  // their user_limits row is created (at signup, or by the sql/019 backfill). After that the
  // row is the only thing authorization reads, so changing a number here does NOT move any
  // existing user — that is a deliberate UPDATE against user_limits.
  DEFAULT_EVENTS_PER_WEEK: z.coerce.number().int().nonnegative().default(3),
  DEFAULT_PARTICIPANTS_PER_EVENT: z.coerce.number().int().nonnegative().default(50),
  DEFAULT_GROUPS_PER_EVENT: z.coerce.number().int().nonnegative().default(2),
  DEFAULT_TEAMS_OWNED: z.coerce.number().int().nonnegative().default(2),
  // Formerly MAX_CONCURRENT_LIVE_EVENTS_FREE, formerly unenforced (see sql/033's header for
  // the bug this closes) — changeEventStatus always hard-refused a 2nd live event regardless
  // of this number. Now a real per-user template like the four above, default 1 to match the
  // behaviour every existing account already had; raise a specific user via user_limits.
  DEFAULT_CONCURRENT_LIVE_EVENTS: z.coerce.number().int().nonnegative().default(1),

  // ── Auto check-in (sql/040) ──────────────────────────────────────────────────────────────
  //
  // A rider is marked "arrived" automatically when their own GPS fix is within RADIUS_M of the
  // ride's start point, inside WINDOW_MIN minutes either side of its start time. Read through
  // src/config/auto-check-in.ts, and the ONLY place these numbers live on the server.
  // MAX_ACCURACY_M refuses a fix whose own error circle is wider than that: a phone that can only
  // say "somewhere within 800 m" must not be able to prove it is within 100 m of anything.
  AUTO_CHECK_IN_RADIUS_M: z.coerce.number().positive().default(100),
  AUTO_CHECK_IN_WINDOW_MIN: z.coerce.number().positive().default(60),
  AUTO_CHECK_IN_MAX_ACCURACY_M: z.coerce.number().positive().default(100),

  // Toggleable console.log call-tracing through controllers/middleware — see lib/trace-log.ts.
  // On by default so it's visible without any setup; set to "false" to go quiet.
  CONSOLE_TRACE: boolFlag(true),

  // The ONE account allowed to read GET /api/v1/admin/analytics (the /admin2026 page). Checked
  // server-side against every email on the caller's auth_identities — see
  // src/adminAnalytics/adminAnalytics.auth.ts. Comma-separated to allow a second admin later.
  ADMIN_ANALYTICS_EMAILS: z
    .string()
    .default("mictavim@gmail.com")
    .transform((s) =>
      s
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),

  // Where a rider's uploaded avatar/cover bytes live. This MUST be outside the directory a
  // deployment replaces: git checkout, npm build, pm2 restart and the GitHub Actions deploy
  // all rewrite /var/www/podium, and an upload root underneath it would be erased by a
  // routine release. Production is /var/lib/podium/uploads and is required there — see
  // resolveUploadsDir() below, which refuses to start rather than fall back to a path a
  // deploy can reach. The dev default is repo-local and gitignored.
  UPLOADS_DIR: z.string().optional(),

  // Absolute origin this API is reachable at, used to build image URLs. It has to be
  // absolute: the web client is served from a different host (app.domain.com) than the API
  // (api.domain.com), so a relative "/uploads/..." would resolve against the wrong origin.
  PUBLIC_BASE_URL: z.string().optional(),

  // Origin of the WEB app, for the ride and invitation links the agent API returns.
  AGENT_WEB_BASE_URL: z.url().default("https://el-nino.site"),

  // Reverse geocoder for meeting-point suggestions (lib/reverseGeocode.ts). Unset = OpenStreetMap
  // Nominatim; "off" disables it.
  GEOCODER_REVERSE_URL: z.string().optional(),

  // Preset art (assets/presets/), which ships WITH the code and is read-only at runtime.
  // Unlike UPLOADS_DIR this is meant to be replaced by every deploy.
  ASSETS_DIR: z.string().optional(),

  // Where the manually-curated profile-image gallery lives (GET /api/v1/profile-images,
  // users.avatar_type = 'gallery'). Same reasoning as UPLOADS_DIR: an operator drops/removes
  // files here directly, so it MUST sit outside the directory a deployment replaces — required
  // in production, see resolveProfileImagesDir() below. The dev default points at the
  // repo-adjacent images/PUBLIC-APP-IMAGES folder this project already keeps out of git.
  PROFILE_IMAGES_DIR: z.string().optional(),

  // Where a System-Admin-uploaded ride-cover image (processed to WebP) lives on disk — see
  // sql/052-ride-images-registry.sql and lib/ride-image-storage.ts. Same rule as UPLOADS_DIR
  // (this IS real persistent data, unlike the optional PROFILE_IMAGES_DIR gallery): must sit
  // outside the directory a deployment replaces, and is required in production — see
  // resolveRideImagesDir() below. The dev default is repo-local and gitignored.
  RIDE_IMAGES_DIR: z.string().optional(),

  // Where a track owner's "flyover" video lives on disk, as "{routeId}.{ext}" — see
  // sql/058-route-videos.sql and lib/route-video-storage.ts. Optional exactly like
  // RIDE_IMAGES_DIR (resolveRouteVideosDir below): unset in production disables the feature,
  // nothing else. Must sit outside the deployment directory; the dev default is gitignored.
  ROUTE_VIDEOS_DIR: z.string().optional(),

  // Route Builder auto-routing (lib/routing/): the base URL of a BRouter server. Production runs
  // its own on the API host (scripts/brouter/install-brouter.sh → http://127.0.0.1:17777): the
  // public brouter.de publishes no terms allowing other apps to use it, so it is for development
  // only. Unset = routing unavailable: GET /route-builder/config says so and the builder shows
  // it as an error — it never quietly switches to straight lines.
  ROUTING_URL: z.string().optional(),
  // BRouter profile names for the builder's two modes. Profiles live on the BRouter server, so
  // these are config, not code: a self-hosted instance may name them differently.
  // A comma list is tried in order, the next only when the one before finds no route. Road is
  // "moped" — the roads a car uses, minus motorways — because "fastbike" wanders onto cycle
  // paths, dirt tracks and footpaths beside the road; "fastbike" stays as the fallback for a
  // point only a bike path reaches (e.g. inside a moshav whose gate road is closed to traffic).
  ROUTING_PROFILE_ROAD: z.string().default("moped,fastbike"),
  ROUTING_PROFILE_MTB: z.string().default("mtb"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

const data = parsed.data;
const MIN_SECRET_LENGTH = 32;

function resolveSecret(
  value: string | undefined,
  envVarName: string,
  devFallback: string,
  nodeEnv: (typeof data)["NODE_ENV"],
): string {
  if (value && value.length >= MIN_SECRET_LENGTH) return value;

  if (nodeEnv === "production") {
    console.error(`${envVarName} is required in production and must be at least 32 characters`);
    process.exit(1);
  }

  if (value) {
    console.warn(
      `${envVarName} is shorter than 32 characters — using it anyway in ${nodeEnv}, ` +
        "but this would be rejected in production.",
    );
    return value;
  }

  console.warn(`${envVarName} is not set — using an insecure development-only default.`);
  return devFallback;
}

/**
 * The upload root. Unset is fine in development — a repo-local, gitignored directory. In
 * production it is required and must be absolute: the whole point of the setting is that a
 * deployment cannot reach it, and a relative default would sit inside the code tree that
 * every release replaces.
 */
function resolveUploadsDir(value: string | undefined, nodeEnv: (typeof data)["NODE_ENV"]): string {
  if (value && value.trim() !== "") return path.resolve(value.trim());

  if (nodeEnv === "production") {
    console.error(
      "UPLOADS_DIR is required in production and must point OUTSIDE the deployment " +
        "directory (e.g. /var/lib/podium/uploads). Uploads written inside the app directory " +
        "are destroyed by the next deploy.",
    );
    process.exit(1);
  }

  return path.resolve(process.cwd(), "var/uploads");
}

/**
 * The profile-image gallery root. Unset is fine in development — it resolves to the
 * repo-adjacent images/PUBLIC-APP-IMAGES folder this monorepo already keeps outside every
 * package's own git history.
 *
 * In production, unlike UPLOADS_DIR, an unset value is NOT fatal: this is an optional,
 * operator-curated extra (an avatar gallery), not core data, and config/profile-images.ts
 * already degrades a missing/unreadable folder to "empty catalog" at read time. Exiting here
 * on top of that was strictly worse — it took auth, rides, events and every other endpoint down
 * with it over one optional feature's env var, which is exactly the outage this replaced.
 * `null` means "gallery disabled"; every consumer (app.ts, config/profile-images.ts) already
 * has to handle a folder that isn't there, so handling "no folder configured" the same way
 * costs nothing extra and needed no other code to change.
 */
/** Exported for env.test.ts — a plain function of its two inputs, so the fatal-vs-not behavior
 *  for every combination of NODE_ENV and PROFILE_IMAGES_DIR is directly testable without
 *  reloading this module under different process.env values. */
export function resolveProfileImagesDir(
  value: string | undefined,
  nodeEnv: (typeof data)["NODE_ENV"],
): string | null {
  if (value && value.trim() !== "") return path.resolve(value.trim());

  if (nodeEnv === "production") {
    console.warn(
      "PROFILE_IMAGES_DIR is not set — the profile-image gallery is disabled (everything else " +
        "starts normally). Set it to an absolute path OUTSIDE the deployment directory (e.g. " +
        "/var/lib/podium/profile-images) to enable it: a deploy replaces the app directory on " +
        "every release and would take a path inside it with it.",
    );
    return null;
  }

  return path.resolve(process.cwd(), "../images/PUBLIC-APP-IMAGES");
}

/**
 * The ride-image upload root. NOT fatal when unset in production — see
 * resolveProfileImagesDir's comment just above for why an env var gating one optional feature
 * must never be able to take the whole API down. (2026-09-29 incident: this function originally
 * called process.exit(1) here, exactly like resolveProfileImagesDir used to; RIDE_IMAGES_DIR was
 * not provisioned on the prod host, and every endpoint — auth included — went down with it.)
 * `null` means "admin uploads disabled"; services/rideImages.service.ts's uploadRideImage()
 * refuses cleanly with a 500 naming the missing env var, and app.ts only mounts the static
 * route when this is non-null. Everything else — static ride images, PROMOTE, auth, rides —
 * is completely unaffected by this being unset.
 */
export function resolveRideImagesDir(
  value: string | undefined,
  nodeEnv: (typeof data)["NODE_ENV"],
): string | null {
  if (value && value.trim() !== "") return path.resolve(value.trim());

  if (nodeEnv === "production") {
    console.warn(
      "RIDE_IMAGES_DIR is not set — System Admin ride-image uploads are disabled (everything " +
        "else starts normally). Set it to an absolute path OUTSIDE the deployment directory " +
        "(e.g. /var/lib/podium/ride-images) to enable them.",
    );
    return null;
  }

  return path.resolve(process.cwd(), "var/ride-images");
}

/** The track-video root. Same non-fatal rule as resolveRideImagesDir: `null` in production when
 *  unset means "track videos disabled" — uploads 503, reads report no video, nothing else moves. */
export function resolveRouteVideosDir(
  value: string | undefined,
  nodeEnv: (typeof data)["NODE_ENV"],
): string | null {
  if (value && value.trim() !== "") return path.resolve(value.trim());

  if (nodeEnv === "production") {
    console.warn(
      "ROUTE_VIDEOS_DIR is not set — track video uploads are disabled (everything else starts " +
        "normally). Set it to an absolute path OUTSIDE the deployment directory (e.g. " +
        "/var/lib/podium/route-videos) to enable them.",
    );
    return null;
  }

  return path.resolve(process.cwd(), "var/route-videos");
}

export const env = {
  ...data,
  JWT_ACCESS_SECRET: resolveSecret(
    data.JWT_ACCESS_SECRET,
    "JWT_ACCESS_SECRET",
    "dev-only-access-secret-do-not-use-in-production-0001",
    data.NODE_ENV,
  ),
  UPLOADS_DIR: resolveUploadsDir(data.UPLOADS_DIR, data.NODE_ENV),
  PROFILE_IMAGES_DIR: resolveProfileImagesDir(data.PROFILE_IMAGES_DIR, data.NODE_ENV),
  RIDE_IMAGES_DIR: resolveRideImagesDir(data.RIDE_IMAGES_DIR, data.NODE_ENV),
  ROUTE_VIDEOS_DIR: resolveRouteVideosDir(data.ROUTE_VIDEOS_DIR, data.NODE_ENV),
  /** No trailing slash; null when unset — routing off, straight lines only. */
  ROUTING_URL: data.ROUTING_URL?.trim() ? data.ROUTING_URL.trim().replace(/\/+$/, "") : null,
  ASSETS_DIR: path.resolve(
    data.ASSETS_DIR && data.ASSETS_DIR.trim() !== ""
      ? data.ASSETS_DIR.trim()
      : path.join(process.cwd(), "assets"),
  ),
  /** No trailing slash, so callers can always concatenate a leading-slash path. */
  PUBLIC_BASE_URL: (data.PUBLIC_BASE_URL?.trim() || `http://localhost:${data.PORT}`).replace(
    /\/+$/,
    "",
  ),
};

if (!env.ROUTING_URL) {
  console.warn(
    "ROUTING_URL is not set — the Route Builder cannot route (riders see an error, not a route). " +
      "Production: run scripts/brouter/install-brouter.sh and set ROUTING_URL=http://127.0.0.1:17777.",
  );
}

if (env.GOOGLE_CLIENT_IDS.length === 0) {
  console.warn("GOOGLE_CLIENT_IDS is not set — Google sign-in will reject every request.");
}
