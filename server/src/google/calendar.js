import { google } from "googleapis";
import fs from "fs";
import path from "path";

const TOKEN_PATH = path.join(process.cwd(), "google_tokens.json");

export function getOAuthClient(env) {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI } = env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) return null;
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}

export function getAuthUrl(oauth2Client) {
  return oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/calendar.events"],
    prompt: "consent",
  });
}

export function saveTokens(tokens) {
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2), "utf-8");
}

export function loadTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8"));
  } catch {
    return null;
  }
}

export async function getCalendarClient(env) {
  const oauth2Client = getOAuthClient(env);
  if (!oauth2Client) return { ok: false, error: "Missing Google OAuth env vars" };

  const tokens = loadTokens();
  if (!tokens) return { ok: false, error: "Google not connected yet. Visit /api/google/auth-url" };

  oauth2Client.setCredentials(tokens);
  const calendar = google.calendar({ version: "v3", auth: oauth2Client });
  return { ok: true, calendar };
}

export async function createCalendarEvent(env, event) {
  const { ok, calendar, error } = await getCalendarClient(env);
  if (!ok) return { ok: false, error };

  const calendarId = env.GOOGLE_CALENDAR_ID || "primary";
  const resp = await calendar.events.insert({
    calendarId,
    requestBody: event,
  });
  return { ok: true, event: resp.data };
}
