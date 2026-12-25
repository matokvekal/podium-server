// The card WhatsApp (and other chat apps) draw for a ride link. Their crawlers do not run the web
// app, so nginx sends them here instead of to index.html (docs/agent/DEPLOYMENT.md). Only a
// published PUBLIC ride is named; everything else gets the site's generic card. The title is the
// organizer's own, unchanged, and the text is what they approved for the invitation.

import { type NextFunction, type Request, type Response, Router } from "express";
import { env } from "../config/env.js";
import type { Event } from "../db/types.js";
import { selectActiveEventByCode } from "../queries/event.queries.js";

export const linkPreviewRouter = Router();

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function previewText(event: Event | null): { title: string; description: string } {
  if (event?.visibility !== "public" || event.status === "draft") {
    return { title: "You're invited to ride", description: "Join a ride on El Niño." };
  }
  const invitation = (event.invitationConfig ?? {}) as Record<string, unknown>;
  const text = [invitation.subtitle, invitation.description].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return {
    title: event.name,
    description: text.join(" — ") || event.location || "Join this ride on El Niño.",
  };
}

linkPreviewRouter.get("/:code", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const code = String(req.params.code).slice(0, 40);
    const { title, description } = previewText(await selectActiveEventByCode(code));
    const url = `${env.AGENT_WEB_BASE_URL}/join/${encodeURIComponent(code)}`;
    const meta = (property: string, content: string) =>
      `<meta property="og:${property}" content="${escapeHtml(content)}">`;
    res
      .status(200)
      .type("html")
      .set("Cache-Control", "public, max-age=300")
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
          meta("type", "website") +
          meta("site_name", "El Niño Ride") +
          meta("title", title) +
          meta("description", description) +
          meta("url", url) +
          meta("image", `${env.AGENT_WEB_BASE_URL}/og-invite.jpg`) +
          `</head><body><a href="${escapeHtml(url)}">${escapeHtml(title)}</a></body></html>`,
      );
  } catch (err) {
    next(err);
  }
});
