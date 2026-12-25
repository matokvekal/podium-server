// A route's start coordinates -> a place name to SUGGEST as the meeting point. Never stored on its
// own and never trusted: the organizer confirms or replaces it. Uses OpenStreetMap's Nominatim
// (as the web client's place search does), within its usage policy: low volume, identified, cached.
// Any failure means "no suggestion", never an error.

import { env } from "../config/env.js";
import { logger } from "./logger.js";

const cache = new Map<string, string | null>();
const CACHE_LIMIT = 500;

interface NominatimReverse {
  name?: string;
  address?: Record<string, string | undefined>;
}

/** "Ben Shemen Forest, Modi'in" from Nominatim's answer; null when it holds nothing nameable. */
export function placeName(body: NominatimReverse): string | null {
  const a = body.address ?? {};
  const spot = body.name || a.amenity || a.leisure || a.road;
  const town = a.village || a.town || a.city || a.suburb || a.hamlet || a.county;
  const parts = [...new Set([spot, town].filter((p): p is string => Boolean(p)))];
  return parts.length ? parts.join(", ").slice(0, 255) : null;
}

export async function reverseGeocode(
  lat: number,
  lon: number,
  language: "en" | "he" = "en",
): Promise<string | null> {
  const url =
    env.GEOCODER_REVERSE_URL ??
    (env.NODE_ENV === "test" ? "off" : "https://nominatim.openstreetmap.org/reverse");
  if (url === "off") return null;
  // ~10 m precision: enough for a name, and nearby starts share the cached answer.
  const key = `${lat.toFixed(4)},${lon.toFixed(4)},${language}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  try {
    const query = new URLSearchParams({
      format: "jsonv2",
      lat: lat.toFixed(5),
      lon: lon.toFixed(5),
      zoom: "17",
      "accept-language": language,
    });
    const res = await fetch(`${url}?${query}`, {
      headers: { "User-Agent": "elnino-server" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const name = placeName((await res.json()) as NominatimReverse);
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(key, name);
    return name;
  } catch (err) {
    logger.warn({ err }, "reverse geocoding failed");
    return null;
  }
}

export function mapUrl(lat: number, lon: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lon.toFixed(5)}#map=17/${lat.toFixed(5)}/${lon.toFixed(5)}`;
}
