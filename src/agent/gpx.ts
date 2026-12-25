// GPX reader for UNTRUSTED uploads.
//
// lib/mtb-import/gpx.ts is deliberately not used here: its regular expressions are written for
// files we curated, and on a file with many unclosed tags they take quadratic time, which would
// stall the single API process. This one walks the document once, so its cost is linear in the
// file size whatever the file contains. Point selection matches the web client: every <trkpt>,
// or every <rtept> when the file has no track points.

import { GPX_MAX_BYTES, GPX_MAX_POINTS } from "./agent.config.js";
import { AgentError } from "./agent.errors.js";

export interface UploadedPoint {
  lat: number;
  lng: number;
  ele: number | null;
}

export interface UploadedGpx {
  points: UploadedPoint[];
  /** Points dropped because their coordinates were missing or out of range. */
  skippedPoints: number;
}

const MAX_TAG_CHARS = 4096;
const NUMBER = /^\s*-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?\s*$/;

function invalid(message: string): never {
  throw new AgentError(422, "invalid_gpx", message);
}

function toNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.length > 40 || !NUMBER.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function attribute(tag: string, name: "lat" | "lon"): number | null {
  const match = tag.match(
    name === "lat" ? /\slat\s*=\s*["']([^"']*)["']/ : /\slon\s*=\s*["']([^"']*)["']/,
  );
  return toNumber(match?.[1]);
}

export function parseUploadedGpx(body: Buffer): UploadedGpx {
  if (body.length === 0) invalid("The GPX file is empty");
  if (body.length > GPX_MAX_BYTES) {
    throw new AgentError(413, "file_too_large", "The GPX file is larger than 10 MB");
  }
  let text: string;
  try {
    // fatal: a binary or wrongly encoded file is refused rather than silently mangled.
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    invalid("The file is not UTF-8 text");
  }

  const track: UploadedPoint[] = [];
  const route: UploadedPoint[] = [];
  let skippedPoints = 0;
  let sawRoot = false;
  let closedRoot = false;
  /** The <trkpt>/<rtept> currently open, if any. */
  let open: { name: string; point: UploadedPoint | null } | null = null;
  /** Where the current <ele> text starts, or -1. */
  let eleStart = -1;

  const keep = (name: string, point: UploadedPoint | null) => {
    if (!point) {
      skippedPoints++;
      return;
    }
    const target = name === "trkpt" ? track : route;
    if (target.length >= GPX_MAX_POINTS) {
      invalid(`The GPX file has more than ${GPX_MAX_POINTS} points`);
    }
    target.push(point);
  };

  /** Jumps past a comment, CDATA block or declaration. Each search starts where the last ended. */
  const skipPast = (from: number, terminator: string): number => {
    const end = text.indexOf(terminator, from);
    if (end === -1) invalid("The GPX file is truncated or malformed");
    return end + terminator.length;
  };

  let position = 0;
  for (;;) {
    const start = text.indexOf("<", position);
    if (start === -1) break;
    if (text.startsWith("<!--", start)) {
      position = skipPast(start + 4, "-->");
      continue;
    }
    if (text.startsWith("<![CDATA[", start)) {
      position = skipPast(start + 9, "]]>");
      continue;
    }
    if (text.startsWith("<?", start)) {
      position = skipPast(start + 2, "?>");
      continue;
    }
    if (text.startsWith("<!", start)) invalid("DOCTYPE and entity declarations are not allowed");

    const end = text.indexOf(">", start + 1);
    if (end === -1 || end - start > MAX_TAG_CHARS)
      invalid("The GPX file is truncated or malformed");
    position = end + 1;

    const tag = text.slice(start + 1, end);
    const closing = tag.startsWith("/");
    const selfClosing = tag.endsWith("/");
    const name = tag.slice(closing ? 1 : 0).split(/[\s/]/, 1)[0];

    if (!sawRoot) {
      if (name !== "gpx" || closing) invalid("This is not a GPX file");
      sawRoot = true;
      continue;
    }

    if (name === "trkpt" || name === "rtept") {
      if (closing) {
        if (!open || open.name !== name) invalid("The GPX file is truncated or malformed");
        keep(name, open.point);
        open = null;
      } else {
        if (open) invalid("The GPX file is truncated or malformed");
        const lat = attribute(tag, "lat");
        const lng = attribute(tag, "lon");
        const point =
          lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180
            ? null
            : { lat, lng, ele: null };
        if (selfClosing) keep(name, point);
        else open = { name, point };
      }
    } else if (name === "ele" && open) {
      if (!closing) eleStart = selfClosing ? -1 : position;
      else if (eleStart !== -1) {
        if (open.point) open.point.ele = toNumber(text.slice(eleStart, start));
        eleStart = -1;
      }
    } else if (name === "gpx" && closing) {
      closedRoot = true;
    }
  }

  if (!sawRoot) invalid("This is not a GPX file");
  if (!closedRoot || open) invalid("The GPX file is truncated or malformed");

  const points = track.length > 0 ? track : route;
  if (points.length < 2) invalid("The GPX file has fewer than two usable track points");
  return { points, skippedPoints };
}
