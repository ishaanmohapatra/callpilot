import WebSocket from "ws";
import EventEmitter from "events";
import { mulawToPcm16, pcm16ToMulaw, bufferToBase64, base64ToBuffer } from "./bridge/audio.js";

export function createElevenBridge({ xiApiKey, agentId, timezone, meta, onTranscript, onAudio }) {
  if (!xiApiKey || !agentId) throw new Error("Missing XI_API_KEY or AGENT_ID");

  const emitter = new EventEmitter();
  let ws, isOpen = false;

  async function getSignedUrl() {
    const url = `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`;
    const r = await fetch(url, { headers: { "xi-api-key": xiApiKey } });
    if (!r.ok) throw new Error(`ElevenLabs signed-url failed: ${await r.text()}`);
    const j = await r.json();
    return j.signed_url || j.signedUrl || j.url;
  }

  function send(obj) { if (ws && isOpen) ws.send(JSON.stringify(obj)); }

  (async () => {
    const signedUrl = await getSignedUrl();
    ws = new WebSocket(signedUrl);

    ws.on("open", () => {
      isOpen = true;

      send({
        type: "conversation_initiation_client_data",
        conversation_config_override: {
          agent: {
            prompt: {
              prompt:
`You are CallPilot. You are on a phone call with a receptionist.
Goal: schedule a ${meta?.service || "service"} appointment near ${meta?.zip || ""}.
Time preference: ${meta?.timePreference || "Any"}; Window: ${meta?.window || "Flexible"}.
Ask for available times, confirm one slot, then summarize clearly.`,
            },
            first_message: "Hi—I'd like to schedule an appointment. Do you have availability?",
          },
        },
        dynamic_variables: { timezone: timezone || "America/New_York", ...(meta || {}) },
      });
    });

    ws.on("message", (raw) => {
      let msg; try { msg = JSON.parse(String(raw)); } catch { return; }

      // keepalive
      if (msg.type === "ping") {
        send({ type: "pong", event_id: msg.ping_event?.event_id });
        return;
      }

      // transcripts
      if (msg.type === "user_transcript") {
        const text = msg.user_transcription_event?.user_transcript || "";
        if (text) onTranscript?.({ who: "provider", text });
        return;
      }
      if (msg.type === "agent_response") {
        const text = msg.agent_response_event?.agent_response || "";
        if (text) onTranscript?.({ who: "agent", text });
        return;
      }

      // audio output (pcm_16000 base64)
      if (msg.type === "audio") {
        const b64 = msg.audio_event?.audio_base_64;
        if (!b64) return;
        const pcm16 = base64ToBuffer(b64);
        const mulaw = pcm16ToMulaw(pcm16);
        onAudio?.(bufferToBase64(mulaw));
        return;
      }
    });

    ws.on("close", () => { isOpen = false; });
    ws.on("error", () => { isOpen = false; });
  })();

  return {
    ingestTwilioMulaw8kBase64(payloadB64) {
      if (!payloadB64 || !ws || !isOpen) return;
      const mulaw = base64ToBuffer(payloadB64);
      const pcm16 = mulawToPcm16(mulaw);
      // IMPORTANT: Eleven expects this WITHOUT a "type" field :contentReference[oaicite:5]{index=5}
      send({ user_audio_chunk: bufferToBase64(pcm16) });
    },
    close() { try { ws?.close(); } catch {} },
    on(event, fn) { emitter.on(event, fn); },
  };
}
