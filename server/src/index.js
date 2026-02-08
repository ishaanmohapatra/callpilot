import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { nanoid } from "nanoid";
import crypto from "crypto";
import Twilio from "twilio";
import { WebSocketServer } from "ws";
import http from "http";
import fs from "fs";
import { google } from "googleapis";
import { createElevenBridge } from "./eleven.js";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false })); // Twilio posts form-encoded

// -------------------- ENV --------------------
const PORT = Number(process.env.PORT || 8787);

// ElevenLabs
const XI_API_KEY = process.env.XI_API_KEY;
const AGENT_ID = process.env.AGENT_ID;

// Twilio
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";
 // https://xxxx.ngrok-free.dev

// Google Calendar OAuth
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;
const GOOGLE_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID || "primary";

// Google Places
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

// App behavior
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || "America/New_York";
const DEFAULT_ZIP = process.env.DEFAULT_ZIP || "07030";
const TEST_MODE = String(process.env.TEST_MODE || "").toLowerCase() === "true";
const TEST_TO_NUMBER = process.env.TEST_TO_NUMBER || "";
const ALLOWED_TO_NUMBERS = (process.env.ALLOWED_TO_NUMBERS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_PROVIDERS_CALL = Number(process.env.MAX_PROVIDERS_CALL || 5);

// Context signing
const Context_HMAC_SECRET =
  process.env.Context_HMAC_SECRET || crypto.randomBytes(32).toString("hex");

// -------------------- STATE --------------------
const runs = new Map(); // runId -> runState
const callSidIndex = new Map(); // callSid -> { runId, providerId }

// fallback providers
const localProviders = JSON.parse(
  fs.readFileSync(new URL("../providers.json", import.meta.url))
);

// -------------------- HELPERS --------------------
function now() {
  return Date.now();
}

function requireEnv(res, keys) {
  const missing = keys.filter((k) => !process.env[k]);
  if (missing.length) {
    res.status(400).json({ ok: false, error: `Missing env vars: ${missing.join(", ")}` });
    return false;
  }
  return true;
}

function toWss(baseUrl) {
  return baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
}

function hmacHex(payload) {
  return crypto.createHmac("sha256", Context_HMAC_SECRET).update(payload).digest("hex");
}

function pushEvent(runId, evt) {
  const s = runs.get(runId);
  if (!s) return;
  s.events.push({ t: now(), ...evt });
}

function addContextPacket(runId, packet) {
  const s = runs.get(runId);
  if (!s) return;

  const base = { id: "pkt_" + nanoid(10), t: now(), ...packet };
  const payload = JSON.stringify(base);
  const hash = crypto.createHash("sha256").update(payload).digest("hex");
  const sig = hmacHex(hash);
  const signed = { ...base, hash, sig };

  s.ContextPackets.push(signed);
  pushEvent(runId, { type: "Context_packet", packet: signed });
  return signed;
}

// miles distance
function haversineMiles(a, b) {
  const toRad = (x) => (x * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function googleGeocodeZip(zip) {
  if (!GOOGLE_API_KEY) return null;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(zip)}&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
  const r = await fetch(url);
  const j = await r.json();
  if (j.status !== "OK" || !j.results?.[0]?.geometry?.location) return null;
  return j.results[0].geometry.location;
}

async function googlePlacesForZip({ zip, service, limit = 10 }) {
  if (!GOOGLE_API_KEY) return null;

  const query = `${service} in ${zip}`;
  const textUrl = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(query)}&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
  const r = await fetch(textUrl);
  const j = await r.json();

  if (j.status !== "OK") {
    return { providers: [], meta: { source: "google_places", status: j.status, error: j.error_message || "" } };
  }

  const center = await googleGeocodeZip(zip);
  const candidates = (j.results || []).slice(0, Math.min(20, limit * 2));
  const providers = [];

  for (const place of candidates) {
    const placeId = place.place_id;
    const loc = place.geometry?.location;
    if (!placeId || !loc) continue;

    // details for phone
    const detailsUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}&fields=${encodeURIComponent("formatted_phone_number,international_phone_number,website")}&key=${encodeURIComponent(GOOGLE_API_KEY)}`;

    let phone = "";
    let website = "";
    try {
      const dr = await fetch(detailsUrl);
      const dj = await dr.json();
      const result = dj.result || {};
      phone =
        result.formatted_phone_number ||
        result.international_phone_number ||
        "";
      website = result.website || "";
    } catch {}

    const distanceMiles =
      center && loc ? Number(haversineMiles(center, loc).toFixed(1)) : null;

    providers.push({
      id: "pl_" + placeId.slice(0, 10),
      source: "google_places",
      placeId,
      name: place.name,
      address: place.formatted_address || place.vicinity || "",
      rating: place.rating || null,
      userRatingsTotal: place.user_ratings_total || null,
      location: loc,
      distanceMiles,
      phone,
      website,
    });

    if (providers.length >= limit) break;
  }

  const callable = providers.filter((p) => p.phone);
  const finalProviders = (callable.length ? callable : providers).slice(0, limit);

  return { providers: finalProviders, meta: { source: "google_places", query, returned: finalProviders.length } };
}

// -------------------- API --------------------

// health
app.get("/api/health", (req, res) => res.json({ ok: true, testMode: TEST_MODE }));

// ElevenLabs signed URL (optional)
app.get("/api/signed-url", async (req, res) => {
  if (!requireEnv(res, ["XI_API_KEY", "AGENT_ID"])) return;
  try {
    const url = `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(AGENT_ID)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: { "xi-api-key": XI_API_KEY },
    });
    if (!response.ok) {
      const txt = await response.text();
      return res.status(500).json({ ok: false, error: "Failed to get signed URL", details: txt });
    }
    const body = await response.json();
    res.json({ ok: true, signedUrl: body.signed_url ?? body.signedUrl ?? body });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// providers
app.get("/api/providers", async (req, res) => {
  const zip = String(req.query.zip || DEFAULT_ZIP);
  const service = String(req.query.service || "Dentist");
  const limit = Math.max(1, Math.min(20, Number(req.query.limit || 8)));

  try {
    if (GOOGLE_API_KEY) {
      const result = await googlePlacesForZip({ zip, service, limit });
      if (result?.providers?.length) return res.json(result);
    }
  } catch {}

  const providers = (localProviders.providers || []).slice(0, limit).map((p) => ({ ...p, source: "local" }));
  res.json({ providers, meta: { source: "local_fallback", returned: providers.length } });
});

// create run
app.post("/api/runs", async (req, res) => {
  const runId = nanoid(10);

  const {
    service = "Dentist",
    zip = DEFAULT_ZIP,
    timePreference = "Morning",
    window = "This week",
    providerIds = [],
    limit = MAX_PROVIDERS_CALL,
  } = req.body || {};

  let directory = [];
  try {
    if (GOOGLE_API_KEY) {
      const result = await googlePlacesForZip({ zip, service, limit: Math.max(8, limit) });
      directory = result?.providers || [];
    }
  } catch {}

  if (!directory.length) directory = (localProviders.providers || []).map((p) => ({ ...p, source: "local" }));

  const byId = new Map(directory.map((p) => [p.id, p]));
  let selected = [];

  if (Array.isArray(providerIds) && providerIds.length) {
    selected = providerIds.map((id) => byId.get(id)).filter(Boolean);
  } else {
    selected = directory
      .slice()
      .sort(
        (a, b) =>
          (b.rating || 0) - (a.rating || 0) ||
          (a.distanceMiles || 999) - (b.distanceMiles || 999)
      )
      .slice(0, limit);
  }

  if (!selected.length) selected = directory.slice(0, Math.min(limit, directory.length));

  const state = {
    id: runId,
    createdAt: now(),
    service,
    zip,
    timePreference,
    window,
    directory,
    providers: selected.map((p) => ({
      ...p,
      status: "selected",
      callSid: null,
      streamSid: null,
      audioTicks: 0,
      transcript: [],
    })),
    events: [],
    ContextPackets: [],
    booked: null,
  };

  runs.set(runId, state);

  pushEvent(runId, { type: "status", status: "run_created", msg: "Run created. Ready to call." });
  addContextPacket(runId, {
    kind: "intent",
    summary: `Intent: schedule a ${service} appointment near ${zip} (${timePreference}, ${window}).`,
    data: { service, zip, timePreference, window, providerCount: state.providers.length },
  });

  res.json({ runId });
});

// SSE stream
app.get("/api/runs/:id/stream", (req, res) => {
  const runId = req.params.id;
  const s = runs.get(runId);
  if (!s) return res.status(404).end();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let idx = 0;
  const tick = () => {
    const state = runs.get(runId);
    if (!state) {
      res.write(`event: end\ndata: {}\n\n`);
      return res.end();
    }
    while (idx < state.events.length) {
      const evt = state.events[idx++];
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    }
  };

  const interval = setInterval(tick, 250);
  tick();
  req.on("close", () => clearInterval(interval));
});

// Context export + verify (matches your React UI)
app.get("/api/runs/:id/Context", (req, res) => {
  const s = runs.get(req.params.id);
  if (!s) return res.status(404).json({ ok: false, error: "Run not found" });
  res.json({ ok: true, runId: s.id, createdAt: s.createdAt, packets: s.ContextPackets });
});

app.post("/api/Context/verify", (req, res) => {
  const { packet } = req.body || {};
  if (!packet?.hash || !packet?.sig) return res.status(400).json({ ok: false, error: "Missing hash/sig" });
  const expected = hmacHex(packet.hash);
  res.json({ ok: expected === packet.sig });
});

// -------------------- TWILIO CALL LAUNCH --------------------
app.post("/api/runs/:id/call", async (req, res) => {
  if (!requireEnv(res, ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER", "PUBLIC_BASE_URL"]))
    return;

  const runId = req.params.id;
  const s = runs.get(runId);
  if (!s) return res.status(404).json({ ok: false, error: "Run not found" });

  const client = Twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

  const base = String(PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const voiceUrl = `${base}/api/twilio/voice`;
  const statusUrl = `${base}/api/twilio/status`;

  // build targets
  const targets = [];
  if (TEST_MODE) {
    if (!TEST_TO_NUMBER) {
      return res.status(400).json({ ok: false, error: "TEST_MODE=true but TEST_TO_NUMBER missing" });
    }
    const p0 = s.providers?.[0] || { id: "test", name: "Test Target" };
    targets.push({ providerId: p0.id, providerName: p0.name, to: TEST_TO_NUMBER, mode: "test" });
  } else {
    for (const p of (s.providers || []).slice(0, MAX_PROVIDERS_CALL)) {
      const to = p.phone || p.phoneNumber || p.to || "";
      if (!to) {
        pushEvent(runId, { type: "provider_status", providerId: p.id, status: "skipped", msg: "Skipped (missing phone)" });
        continue;
      }
      if (ALLOWED_TO_NUMBERS.length && !ALLOWED_TO_NUMBERS.includes(to)) {
        pushEvent(runId, { type: "provider_status", providerId: p.id, status: "skipped", msg: "Skipped (not whitelisted)" });
        continue;
      }
      targets.push({ providerId: p.id, providerName: p.name, to, mode: "live" });
    }
  }

  if (!targets.length) {
    return res.status(400).json({ ok: false, error: "No callable targets (missing phones or allowlist blocked)." });
  }

  pushEvent(runId, { type: "status", status: "calling", msg: `Starting PSTN calls (${targets.length})…` });
  addContextPacket(runId, { kind: "call_launch", summary: `Launching ${targets.length} call(s).`, data: { count: targets.length, testMode: TEST_MODE } });

  const results = [];
  const failures = [];

  const settled = await Promise.allSettled(
    targets.map(async (t) => {
      pushEvent(runId, { type: "provider_status", providerId: t.providerId, status: "dialing", msg: `Dialing ${t.providerName}…` });

      const call = await client.calls.create({
        from: TWILIO_FROM_NUMBER,
        to: t.to,
        url: `${voiceUrl}?runId=${encodeURIComponent(runId)}&providerId=${encodeURIComponent(t.providerId)}`,
        statusCallback: `${statusUrl}?runId=${encodeURIComponent(runId)}&providerId=${encodeURIComponent(t.providerId)}`,
        statusCallbackMethod: "POST",
        statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      });

      const p = s.providers?.find((x) => x.id === t.providerId);
      if (p) p.callSid = call.sid;

      callSidIndex.set(call.sid, { runId, providerId: t.providerId });

      pushEvent(runId, { type: "twilio_call_created", providerId: t.providerId, callSid: call.sid, to: t.to });
      addContextPacket(runId, { kind: "call_created", summary: `Call created for ${t.providerName}.`, data: { providerId: t.providerId, callSid: call.sid } });

      results.push({ providerId: t.providerId, callSid: call.sid, to: t.to });
    })
  );

  for (const r of settled) {
    if (r.status === "rejected") {
      failures.push({ message: r.reason?.message || String(r.reason), code: r.reason?.code });
    }
  }

  res.json({ ok: true, calls: results, failures, testMode: TEST_MODE });
});

app.post("/api/twilio/voice", (req, res) => {
  const runId = String(req.query.runId || "");
  const providerId = String(req.query.providerId || "");
  const callSid = req.body.CallSid || "";

  if (!runId || !providerId) return res.status(400).send("Missing runId/providerId");

  const base = PUBLIC_BASE_URL.replace(/\/$/, "");
  const wsUrl = `${toWss(base)}/api/twilio/stream?runId=${encodeURIComponent(runId)}&providerId=${encodeURIComponent(providerId)}&callSid=${encodeURIComponent(callSid)}`;

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>CallPilot connected. Please hold.</Say>
  <Connect>
    <Stream url="${wsUrl}" track="both_tracks" />
  </Connect>
  <Pause length="600"/>
</Response>`;

  res.type("text/xml").send(twiml);
});


// Status callback
app.post("/api/twilio/status", (req, res) => {
  const runId = String(req.query.runId || "");
  const providerId = String(req.query.providerId || "");
  const callStatus = req.body.CallStatus;
  const callSid = req.body.CallSid;

  if (runId) {
    pushEvent(runId, { type: "twilio_status", providerId, callStatus, callSid, msg: `Twilio: ${callStatus}` });
    const s = runs.get(runId);
    const p = s?.providers?.find((x) => x.id === providerId);
    if (p) p.status = callStatus;

    if (callStatus === "answered") {
      addContextPacket(runId, { kind: "call_answered", summary: `Call answered (${providerId}).`, data: { providerId, callSid } });
    }
    if (callStatus === "completed") {
      addContextPacket(runId, { kind: "call_completed", summary: `Call completed (${providerId}).`, data: { providerId, callSid } });
    }
  }

  res.json({ ok: true });
});

// -------------------- GOOGLE CALENDAR --------------------
function googleClient() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}

let googleTokens = null;

app.get("/api/google/auth-url", (req, res) => {
  if (!requireEnv(res, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"])) return;

  const client = googleClient();
  const url = client.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/calendar.events"],
    prompt: "consent",
  });
  res.json({ url });
});

app.get("/api/google/callback", async (req, res) => {
  if (!requireEnv(res, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"])) return;

  const code = req.query.code;
  const client = googleClient();
  const { tokens } = await client.getToken(code);
  googleTokens = tokens;

  res.send("Google Calendar connected ✅ You can close this tab and return to CallPilot.");
});

app.post("/api/runs/:id/book", async (req, res) => {
  const runId = req.params.id;
  const s = runs.get(runId);
  if (!s) return res.status(404).json({ ok: false, error: "Run not found" });
  if (!googleTokens) return res.status(400).json({ ok: false, error: "Google Calendar not connected yet" });

  const { startISO, endISO, title, notes, providerId } = req.body || {};
  if (!startISO || !endISO) return res.status(400).json({ ok: false, error: "Missing startISO/endISO" });

  const client = googleClient();
  client.setCredentials(googleTokens);
  const calendar = google.calendar({ version: "v3", auth: client });

  const event = {
    summary: title || `Appointment: ${s.service}`,
    description: notes || "Booked via CallPilot.",
    start: { dateTime: startISO, timeZone: DEFAULT_TIMEZONE },
    end: { dateTime: endISO, timeZone: DEFAULT_TIMEZONE },
  };

  try {
    const created = await calendar.events.insert({
      calendarId: GOOGLE_CALENDAR_ID,
      requestBody: event,
    });

    s.booked = created.data;
    pushEvent(runId, { type: "calendar_booked", providerId: providerId || null, event: created.data });
    addContextPacket(runId, { kind: "calendar_booking", summary: "Booked to Google Calendar.", data: { eventId: created.data?.id, htmlLink: created.data?.htmlLink } });

    res.json({ ok: true, event: created.data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// -------------------- HTTP SERVER + WS UPGRADE --------------------
// --------------------
// HTTP + WebSocket
// --------------------
const server = http.createServer(app);

// IMPORTANT: Use ws "path" mode (simpler + avoids ngrok 502 upgrade issues)
const wss = new WebSocketServer({ server, path: "/api/twilio/stream" });

wss.on("connection", (socket, req) => {
  try {
    console.log("[WS] connected:", req.url);
    socket.on("error", (e) => console.log("[WS] error:", e?.message || e));
    socket.on("close", (code, reason) => console.log("[WS] closed:", code, reason?.toString?.() || ""));

    const url = new URL(req.url, `http://localhost:${PORT}`);
    const runId = url.searchParams.get("runId") || "";
    const providerId = url.searchParams.get("providerId") || "";
    const callSid = url.searchParams.get("callSid") || "";

    if (!runId || !providerId) {
      console.log("[WS] missing runId/providerId");
      socket.close();
      return;
    }

    const state = runs.get(runId);
    const provider = state?.providers?.find((p) => p.id === providerId);
    if (!state || !provider) {
      console.log("[WS] unknown run/provider", { runId, providerId });
      socket.close();
      return;
    }

    provider.status = "connected";
    pushEvent(runId, { type: "provider_status", providerId, status: "connected", msg: "WS connected" });

    // Create ElevenLabs bridge
    const bridge = createElevenBridge({
      xiApiKey: XI_API_KEY,
      agentId: AGENT_ID,
      timezone: DEFAULT_TIMEZONE,
      meta: {
        runId,
        providerId,
        providerName: provider.name,
        zip: state.zip,
        service: state.service,
        timePreference: state.timePreference,
        window: state.window,
      },
      onTranscript: ({ who, text }) => {
        pushEvent(runId, { type: "transcript", providerId, who, text });
      },
      onAudio: (mulawBase64) => {
        // Send assistant audio back to Twilio
        try {
          socket.send(JSON.stringify({
            event: "media",
            streamSid: provider.streamSid || "",
            media: { payload: mulawBase64 },
          }));
        } catch {}
      },
    });

    socket.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }

      if (msg.event === "start") {
        provider.streamSid = msg.start?.streamSid || provider.streamSid;
        provider.callSid = msg.start?.callSid || provider.callSid || callSid;
        pushEvent(runId, { type: "provider_status", providerId, status: "started", msg: "Twilio stream start" });
        addContextPacket(runId, {
          kind: "call_started",
          summary: `Call started with ${provider.name}.`,
          data: { providerId, callSid: provider.callSid, streamSid: provider.streamSid },
        });
        return;
      }

      if (msg.event === "media") {
        // provider -> agent audio
        provider.audioTicks = (provider.audioTicks || 0) + 1;
        pushEvent(runId, { type: "call_audio", providerId });
        bridge.ingestTwilioMulaw8kBase64(msg.media?.payload || "");
        return;
      }

      if (msg.event === "stop") {
        pushEvent(runId, { type: "provider_status", providerId, status: "stopped", msg: "Twilio stream stop" });
        addContextPacket(runId, { kind: "session_end", summary: `Session ended for ${provider.name}.`, data: { providerId } });
        return;
      }
    });

    socket.on("close", () => {
      try { bridge.close(); } catch {}
    });
  } catch (e) {
    console.log("[WS] fatal:", e?.message || e);
    try { socket.close(); } catch {}
  }
});


wss.on("connection", async (ws, req) => {
  console.log("[WS] connected", req.url);

  ws.on("error", (e) => console.log("[WS] error", e?.message || e));
  ws.on("close", (code, reason) =>
    console.log("[WS] closed", code, reason?.toString?.() || "")
  );

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const runId = url.searchParams.get("runId") || "";
  const providerId = url.searchParams.get("providerId") || "";
  const callSidFromQuery = url.searchParams.get("callSid") || "";

  console.log("[WS] params", { runId, providerId, callSidFromQuery });

  // Ensure run exists (so SSE works even for test)
  if (!runs.has(runId)) {
    runs.set(runId, {
      id: runId,
      createdAt: now(),
      service: "Unknown",
      zip: DEFAULT_ZIP,
      timePreference: "Any",
      window: "Flexible",
      directory: [],
      providers: [],
      events: [],
      ContextPackets: [],
      booked: null,
    });
  }
  const state = runs.get(runId);

  // Ensure provider exists
  let provider = state.providers?.find((p) => p.id === providerId);
  if (!provider) {
    provider = { id: providerId, name: providerId, status: "connected", streamSid: null, callSid: null, audioTicks: 0, transcript: [] };
    state.providers = state.providers || [];
    state.providers.push(provider);
  }

  pushEvent(runId, { type: "provider_status", providerId, status: "ws_connected", msg: "WS connected" });

  // Create Eleven bridge
  let bridge;
  try {
    bridge = createElevenBridge({
      xiApiKey: XI_API_KEY,
      agentId: AGENT_ID,
      timezone: DEFAULT_TIMEZONE,
      meta: {
        runId,
        providerId,
        providerName: provider.name,
        zip: state.zip,
        service: state.service,
        timePreference: state.timePreference,
        window: state.window,
      },
      onTranscript: (line) => {
        pushEvent(runId, { type: "transcript", providerId, who: line.who, text: line.text });
      },
      onAudio: (mulawBase64) => {
        // IMPORTANT: Twilio expects streamSid
        if (!provider.streamSid) return;
        ws.send(JSON.stringify({
          event: "media",
          streamSid: provider.streamSid,
          media: { payload: mulawBase64 }
        }));
      },
    });

    await bridge.ready();
    pushEvent(runId, { type: "provider_status", providerId, status: "eleven_ready", msg: "Eleven connected" });
  } catch (e) {
    console.log("[WS] bridge init error", e?.message || e);
    pushEvent(runId, { type: "provider_status", providerId, status: "error", msg: "Eleven bridge error: " + String(e) });
    ws.close();
    return;
  }

  let frames = 0;

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (msg.event === "start") {
      provider.streamSid = msg.start?.streamSid || provider.streamSid;
      provider.callSid = msg.start?.callSid || provider.callSid || callSidFromQuery;
      console.log("[WS] start", { streamSid: provider.streamSid, callSid: provider.callSid });
      pushEvent(runId, { type: "provider_status", providerId, status: "stream_started", msg: "Twilio stream started" });
      return;
    }

    if (msg.event === "media") {
      frames++;
      if (frames % 20 === 0) console.log("[WS] media frames", frames);

      provider.audioTicks++;
      pushEvent(runId, { type: "call_audio", providerId });

      // send user audio to Eleven
      bridge.ingestTwilioMulaw8kBase64(msg.media?.payload || "");
      return;
    }

    if (msg.event === "stop") {
      console.log("[WS] stop");
      pushEvent(runId, { type: "provider_status", providerId, status: "stream_stopped", msg: "Twilio stream stopped" });
      try { bridge.close(); } catch {}
      return;
    }
  });
});
  
// -----------------------------
// Twilio Media Stream <-> ElevenLabs bridge (SINGLE handler)
// -----------------------------

wss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const runId = u.searchParams.get("runId") || "";
  const providerId = u.searchParams.get("providerId") || "";
  const callSidFromQuery = u.searchParams.get("callSid") || "";

  console.log("[WS] CONNECT", req.url);

  if (!runId || !providerId) {
    ws.close();
    return;
  }

  const state = runs.get(runId);
  const provider = state?.providers?.find((p) => p.id === providerId);
  if (!state || !provider) {
    ws.close();
    return;
  }

  provider.status = "ws_connected";
  pushEvent(runId, { type: "provider_status", providerId, status: "ws_connected", msg: "WebSocket connected" });

  // Create Eleven bridge
  let bridge;
  try {
    bridge = createElevenBridge({
      xiApiKey: XI_API_KEY,
      agentId: AGENT_ID,
      timezone: DEFAULT_TIMEZONE,
      meta: {
        runId,
        providerId,
        providerName: provider.name,
        zip: state.zip,
        service: state.service,
        timePreference: state.timePreference,
        window: state.window,
      },
      onTranscript: (line) => {
        provider.transcript.push({ t: now(), who: line.who, text: line.text });
        pushEvent(runId, { type: "transcript", providerId, who: line.who, text: line.text });
      },
      onAudio: (mulawBase64) => {
        // only send audio back after Twilio start provides streamSid
        if (!provider.streamSid) return;
        ws.send(JSON.stringify({
          event: "media",
          streamSid: provider.streamSid,
          media: { payload: mulawBase64 },
        }));
      },
    });
  } catch (e) {
    console.log("[WS] Eleven init error:", e?.message || e);
    pushEvent(runId, { type: "provider_status", providerId, status: "error", msg: `Eleven init failed: ${String(e)}` });
    ws.close();
    return;
  }

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }

    if (msg.event === "start") {
      provider.streamSid = msg.start?.streamSid || provider.streamSid;
      provider.callSid = msg.start?.callSid || provider.callSid || callSidFromQuery;

      console.log("[WS] START", provider.streamSid, provider.callSid);
      pushEvent(runId, { type: "provider_status", providerId, status: "stream_started", msg: "Media stream started" });
      addContextPacket(runId, {
        kind: "stream_start",
        summary: `Stream start (${provider.name}).`,
        data: { providerId, callSid: provider.callSid, streamSid: provider.streamSid },
      });
      return;
    }

    if (msg.event === "media") {
      // Twilio sends base64 mu-law 8k frames
      provider.audioTicks += 1;
      if ((provider.audioTicks % 50) === 0) console.log("[WS] MEDIA ticks", provider.audioTicks);

      pushEvent(runId, { type: "call_audio", providerId });

      const payload = msg.media?.payload || "";
      try { bridge.ingestTwilioMulaw8kBase64(payload); } catch {}
      return;
    }

    if (msg.event === "stop") {
      console.log("[WS] STOP");
      pushEvent(runId, { type: "provider_status", providerId, status: "stream_stopped", msg: "Media stream stopped" });
      addContextPacket(runId, { kind: "stream_stop", summary: `Stream stop (${provider.name}).`, data: { providerId } });
      try { bridge.close(); } catch {}
      return;
    }
  });

  ws.on("close", (code, reason) => {
    console.log("[WS] CLOSE", code, reason?.toString?.() || "");
    try { bridge?.close?.(); } catch {}
  });

  ws.on("error", (e) => {
    console.log("[WS] ERROR", e?.message || e);
  });
});

// -----------------------------
// Upgrade HTTP -> WS for Twilio
// -----------------------------
server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/api/twilio/stream")) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  } else {
    socket.destroy();
  }
});

// -----------------------------
// Listen ONCE
// -----------------------------
server.listen(PORT, () => {
  console.log(`✅ CallPilot server running on http://localhost:${PORT}`);
});
