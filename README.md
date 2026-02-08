# CallPilot — PSTN + Realtime Voice + Google Calendar + Context “Memory Capsule”

This repo is a **hackathon-ready** full-stack demo that shows:
- **Real phone calling (PSTN)** via **Twilio**
- **Realtime audio streaming** via **Twilio Media Streams**
- **Realtime agent conversation** via **ElevenLabs Agents WebSockets**
- **Booking to Google Calendar** via OAuth
- **A clean, judge-friendly UI** that makes the “magic” obvious:
  - Live status + transcript in realtime
  - A **Context Memory Capsule** panel (portable context packets)
  - Booking confirmation that opens the created Calendar event

---

## 0) Prereqs
- Node 18+ (Node 20 recommended)
- Twilio account + a phone number capable of Voice
- ElevenLabs Agents (AGENT_ID + XI_API_KEY)
- Google Cloud OAuth credentials for Calendar
- **ngrok** (or any HTTPS tunnel) so Twilio can reach your local server

---

## 1) Install
From repo root:

```bash
npm install
```

---

## 2) Configure server env
## 2.1) Provider discovery (Google Places)
To fetch *real* businesses around a ZIP, set:

- `GOOGLE_API_KEY` (Google Maps Platform key with **Places API** + **Geocoding API** enabled)

If `GOOGLE_API_KEY` is missing, the UI will fall back to the demo directory in `server/providers.json`.

## 2.2) Safe demo mode (recommended)
By default the repo supports a **TEST_MODE** that prevents accidental real-world dialing:

- `TEST_MODE=true`
- `TEST_TO_NUMBER=+1...` (your own phone or a test line)
- Optional: `ALLOWED_TO_NUMBERS=+1..., +1...` (whitelist)

When `TEST_MODE=true`, all “provider calls” will dial `TEST_TO_NUMBER` instead of real businesses.

Copy env file:

```bash
cp server/.env.example server/.env
```

Fill in:
- `XI_API_KEY`, `AGENT_ID`
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
- `PUBLIC_BASE_URL` (your **HTTPS** ngrok URL)
- Google OAuth:
  - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`

> Important: Twilio webhooks require **public HTTPS**, and the media stream requires **WSS**.

---

## 3) Start ngrok
In a new terminal:
```bash
ngrok http 8787
```

Set `PUBLIC_BASE_URL` to the HTTPS URL (example):
```
PUBLIC_BASE_URL=https://abcd-1234.ngrok-free.app
```

Also set:
```
GOOGLE_REDIRECT_URI=https://abcd-1234.ngrok-free.app/api/google/callback
```

Restart the server after changing env vars.

---

## 4) Run dev (server + web)
```bash
npm run dev
```

- Web UI: http://localhost:5173
- Server: http://localhost:8787

---

## 5) Connect Google Calendar
In the UI, click **“Connect Google Calendar”**.
Complete OAuth in the new tab.
When it says connected, return to the UI.

Tokens are stored locally (dev): `server/google_tokens.json`

---

## 6) Make a real call
1. Update phone numbers in `server/providers.json` with real provider phone numbers.
2. In UI:
   - Click **New run**
   - Click **Start PSTN call**

You should see:
- Call status updates
- Realtime transcript
- “Realtime audio frames” increasing (proof of live streaming)
- Context packets appearing (intent/session/booking)

---

## How it works (high-level)
- UI creates a `runId`
- Server starts a Twilio outbound call:
  - Twilio requests `/twilio/voice` (TwiML)
  - TwiML uses `<Connect><Stream>` to open a WebSocket to `/twilio/media?runId=...`
- The server WebSocket:
  - Converts Twilio μ-law 8k audio → PCM16k
  - Sends to ElevenLabs over Agent WebSocket as `user_audio_chunk`
  - Receives agent audio (PCM16k), converts back to μ-law 8k, and streams back to Twilio
- UI listens via SSE `/api/runs/:id/stream` and renders everything clearly.

---

## Notes / Hackathon safety
- This is an MVP scaffold (not a HIPAA/SOC2 compliant production system).
- Add compliance layers later: encryption, audit logs, policy engine, retention controls, and per-tenant isolation.

---

## If you don’t hear audio
Common causes:
- Not using HTTPS/WSS (`PUBLIC_BASE_URL` wrong)
- Twilio Voice not enabled on the number
- Firewall blocking WebSocket
- Provider doesn’t answer / hits voicemail (you can add voicemail detection later)
# callpilot_updated_googleplaces_multicall_testmode
