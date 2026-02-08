import WebSocket from "ws";
import { bufferToBase64 } from "./audio.js";

/**
 * ElevenLabs Agent WebSockets:
 *  - send { user_audio_chunk: base64PCM16k }
 *  - receive { type:"audio", audio_event:{ audio_base_64:"...", event_id:n } }
 *  - ping/pong messages
 *
 * Docs: https://elevenlabs.io/docs/agents-platform/api-reference/agents-platform/websocket
 */

export class ElevenLabsAgentBridge {
  /**
   * @param {object} opts
   * @param {string} opts.signedUrl
   * @param {function} opts.onAgentText  (text) => void
   * @param {function} opts.onAgentAudio (pcm16kBuf) => void
   * @param {function} opts.onUserTranscript (text) => void
   * @param {function} opts.onToolCall (toolCall) => void
   * @param {object} opts.dynamicVariables
   */
  constructor(opts) {
    this.signedUrl = opts.signedUrl;
    this.onAgentText = opts.onAgentText || (() => {});
    this.onAgentAudio = opts.onAgentAudio || (() => {});
    this.onUserTranscript = opts.onUserTranscript || (() => {});
    this.onToolCall = opts.onToolCall || (() => {});
    this.dynamicVariables = opts.dynamicVariables || {};
    this.ws = null;
    this.ready = false;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.signedUrl);
      this.ws = ws;

      ws.on("open", () => {
        // Optionally send initiation data (dynamic variables, overrides)
        ws.send(
          JSON.stringify({
            type: "conversation_initiation_client_data",
            dynamic_variables: this.dynamicVariables,
          })
        );
        this.ready = true;
        resolve();
      });

      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString());
          this._handleMessage(msg);
        } catch {
          // ignore non-JSON
        }
      });

      ws.on("error", (err) => reject(err));
      ws.on("close", () => {
        this.closed = true;
      });
    });
  }

  _handleMessage(msg) {
    if (!msg) return;

    if (msg.type === "ping" && msg.ping_event?.event_id != null) {
      // reply pong
      this.ws?.send(JSON.stringify({ type: "pong", event_id: msg.ping_event.event_id }));
      return;
    }

    if (msg.type === "user_transcript") {
      const t = msg.user_transcription_event?.user_transcript;
      if (t) this.onUserTranscript(t);
      return;
    }

    if (msg.type === "agent_response") {
      const t = msg.agent_response_event?.agent_response;
      if (t) this.onAgentText(t);
      return;
    }

    if (msg.type === "audio") {
      const b64 = msg.audio_event?.audio_base_64;
      if (b64) {
        const buf = Buffer.from(b64, "base64"); // pcm_16000 per initiation metadata
        this.onAgentAudio(buf);
      }
      return;
    }

    if (msg.type === "client_tool_call" && msg.client_tool_call) {
      this.onToolCall(msg.client_tool_call);
      return;
    }
  }

  /**
   * Send PCM16k mono 16-bit little-endian audio buffer
   * @param {Buffer} pcm16kBuf
   */
  sendUserAudio(pcm16kBuf) {
    if (!this.ws || this.closed || !this.ready) return;
    const b64 = bufferToBase64(pcm16kBuf);
    this.ws.send(JSON.stringify({ user_audio_chunk: b64 }));
  }

  sendContextUpdate(text) {
    if (!this.ws || this.closed || !this.ready) return;
    this.ws.send(JSON.stringify({ type: "contextual_update", text }));
  }

  /**
   * If agent asks for a client tool, respond with a result.
   */
  sendToolResult(toolCallId, result, isError = false) {
    if (!this.ws || this.closed || !this.ready) return;
    this.ws.send(JSON.stringify({ type: "client_tool_result", tool_call_id: toolCallId, result, is_error: isError }));
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}
