import React, { useEffect, useMemo, useRef, useState } from "react";

const api = {
  async getProviders({ zip, service, limit = 10 }) {
    const qs = new URLSearchParams({ zip, service, limit: String(limit) }).toString();
    const r = await fetch(`/api/providers?${qs}`);
    return r.json();
  },
  async createRun(payload) {
    const r = await fetch("/api/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return r.json();
  },
  async startCall(runId) {
    const r = await fetch(`/api/runs/${runId}/call`, { method: "POST" });
    return r.json();
  },
  async googleAuthUrl() {
    const r = await fetch("/api/google/auth-url");
    return r.json();
  },
  async bookCalendar(runId, payload) {
    const r = await fetch(`/api/runs/${runId}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return r.json();
  },
  async getContext(runId) {
    const r = await fetch(`/api/runs/${runId}/Context`);
    return r.json();
  },
  async verifyPacket(packet) {
    const r = await fetch(`/api/Context/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packet }),
    });
    return r.json();
  },
};

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function Pill({ children, tone = "neutral" }) {
  return <span className={`pill pill--${tone}`}>{children}</span>;
}

function Card({ title, subtitle, right, children }) {
  return (
    <div className="card">
      <div className="card__hdr">
        <div>
          <div className="card__title">{title}</div>
          {subtitle ? <div className="card__sub">{subtitle}</div> : null}
        </div>
        {right ? <div className="card__right">{right}</div> : null}
      </div>
      <div className="card__body">{children}</div>
    </div>
  );
}

export default function App() {
  const [providers, setProviders] = useState([]);
  const [providersMeta, setProvidersMeta] = useState(null);

  const [service, setService] = useState("Dentist");
  const [zip, setZip] = useState("07030");
  const [timePreference, setTimePreference] = useState("Morning");
  const [windowPref, setWindowPref] = useState("This week");

  // selection modes (this is your “both options”)
  const [autoPick, setAutoPick] = useState(true);
  const [autoPickCount, setAutoPickCount] = useState(5);
  const [selectedIds, setSelectedIds] = useState([]);

  const [runId, setRunId] = useState(null);
  const [status, setStatus] = useState("Not started");

  const [events, setEvents] = useState([]);
  const [transcriptsByProvider, setTranscriptsByProvider] = useState({});
  const [audioByProvider, setAudioByProvider] = useState({});
  const [providerStatus, setProviderStatus] = useState({});
  const [Context, setContext] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState("");

  const esRef = useRef(null);

  async function refreshProviders() {
    try {
      const d = await api.getProviders({ zip, service, limit: 12 });
      setProviders(d.providers || []);
      setProvidersMeta(d.meta || null);

      // default selection
      if (!activeProviderId && d.providers?.[0]?.id) setActiveProviderId(d.providers[0].id);
      if (!autoPick) setSelectedIds((prev) => (prev.length ? prev : (d.providers || []).slice(0, 3).map((p) => p.id)));
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    refreshProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedProviders = useMemo(() => {
    const map = new Map(providers.map((p) => [p.id, p]));
    if (autoPick) {
      return providers.slice(0, autoPickCount);
    }
    return selectedIds.map((id) => map.get(id)).filter(Boolean);
  }, [providers, autoPick, autoPickCount, selectedIds]);

  async function createRun() {
    setEvents([]);
    setTranscriptsByProvider({});
    setAudioByProvider({});
    setProviderStatus({});
    setContext([]);
    setStatus("Creating run…");
    setRunId(null);

    const payload = {
      service,
      zip,
      timePreference,
      window: windowPref,
      providerIds: autoPick ? [] : selectedIds,
      limit: autoPick ? autoPickCount : Math.max(1, selectedIds.length),
    };

    const r = await api.createRun(payload);
    if (!r.runId) {
      setStatus("Failed: " + (r.error || "unknown"));
      return;
    }
    setRunId(r.runId);
    setStatus("Run created. Ready to call.");

    // start SSE
    if (esRef.current) esRef.current.close();
    const es = new EventSource(`/api/runs/${r.runId}/stream`);
    es.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      setEvents((prev) => [...prev, evt]);

      if (evt.type === "provider_status") console.log("provider_status", evt);
      if (evt.type === "transcript") console.log("TRANSCRIPT", evt);
      if (evt.type === "status") setStatus(evt.msg || evt.status || "Status updated");
      if (evt.type === "twilio_status" && evt.providerId) {
        setProviderStatus((prev) => ({ ...prev, [evt.providerId]: evt.callStatus }));
      }
      if (evt.type === "provider_status" && evt.providerId) {
        setProviderStatus((prev) => ({ ...prev, [evt.providerId]: evt.status }));
      }
      if (evt.type === "transcript" && evt.providerId) {
        setTranscriptsByProvider((prev) => {
          const lines = prev[evt.providerId] ? [...prev[evt.providerId]] : [];
          lines.push({ t: evt.t, who: evt.who, text: evt.text });
          return { ...prev, [evt.providerId]: lines };
        });
      }
      if (evt.type === "call_audio" && evt.providerId) {
        setAudioByProvider((prev) => ({ ...prev, [evt.providerId]: (prev[evt.providerId] || 0) + 1 }));
      }
      if (evt.type === "Context_packet") {
        setContext((prev) => [...prev, evt.packet]);
      }
      if (evt.type === "calendar_booked") {
        setStatus("Booked to Google Calendar ✅");
      }
    };
    es.onerror = () => {};
    esRef.current = es;
  }

  async function startCall() {
    if (!runId) return;
    setStatus("Starting Twilio PSTN calls…");
    const r = await api.startCall(runId);
    if (!r.ok) setStatus("Call failed: " + (r.error || "unknown"));
    else if (r.testMode) setStatus("TEST_MODE: dialing your test number ✅ (no real businesses called)");
  }

  async function connectGoogle() {
    const r = await api.googleAuthUrl();
    if (r.url) window.open(r.url, "_blank");
    else alert(r.error || "Missing Google OAuth env vars");
  }

  async function bookToCalendar() {
    if (!runId) return;

    // demo booking: 30 mins from now, 30-minute slot
    const start = new Date(Date.now() + 30 * 60 * 1000);
    const end = new Date(start.getTime() + 30 * 60 * 1000);

    const active = providers.find((p) => p.id === activeProviderId);

    const r = await api.bookCalendar(runId, {
      startISO: start.toISOString(),
      endISO: end.toISOString(),
      providerId: activeProviderId || null,
      title: `Appointment: ${active?.name || "Provider"}`,
      notes: "Booked via CallPilot (demo).",
    });

    if (!r.ok) alert(r.error || "Booking failed");
    else if (r.event?.htmlLink) window.open(r.event.htmlLink, "_blank");
  }

  async function downloadContext() {
    if (!runId) return;
    const data = await api.getContext(runId);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Context_${runId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function verifyLatestPacket() {
    const pkt = Context[Context.length - 1];
    if (!pkt) return alert("No packet to verify yet");
    const r = await api.verifyPacket(pkt);
    alert(r.ok ? "✅ Packet signature valid" : "❌ Packet signature invalid");
  }

  const activeTranscript = transcriptsByProvider[activeProviderId] || [];
  const activeAudioTicks = audioByProvider[activeProviderId] || 0;

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <div className="logo">✦</div>
          <div>
            <div className="brand__name">CallPilot</div>
            <div className="brand__tag">Real provider discovery • realtime PSTN • Context Capsule</div>
          </div>
        </div>

        <div className="topbar__actions">
          <button className="btn btn--ghost" onClick={connectGoogle}>Connect Google Calendar</button>
          <button className="btn" onClick={createRun}>New run</button>
          <button className="btn btn--primary" disabled={!runId} onClick={startCall}>Start PSTN call</button>
        </div>
      </header>

      <main className="grid">
        <Card
          title="1) Request"
          subtitle="Find real providers by ZIP + service, then call in parallel."
          right={<Pill tone={runId ? "good" : "neutral"}>{runId ? `Run ${runId}` : "No run"}</Pill>}
        >
          <div className="form">
            <label>
              <span>Service</span>
              <input value={service} onChange={(e) => setService(e.target.value)} placeholder="Dentist, salon, etc." />
            </label>

            <label>
              <span>ZIP</span>
              <input value={zip} onChange={(e) => setZip(e.target.value)} />
            </label>

            <label>
              <span>Time preference</span>
              <select value={timePreference} onChange={(e) => setTimePreference(e.target.value)}>
                <option>Morning</option>
                <option>Afternoon</option>
                <option>Evening</option>
                <option>Any</option>
              </select>
            </label>

            <label>
              <span>Window</span>
              <select value={windowPref} onChange={(e) => setWindowPref(e.target.value)}>
                <option>This week</option>
                <option>Next 7 days</option>
                <option>Next 14 days</option>
                <option>Next 30 days</option>
                <option>Flexible</option>
              </select>
            </label>

            <div className="row span2" style={{ gap: 12, alignItems: "center" }}>
              <button className="btn" type="button" onClick={refreshProviders}>Find providers</button>
              <div className="muted">
                {providersMeta?.source ? (
                  <span>Source: <strong>{providersMeta.source}</strong> • {providers.length} results</span>
                ) : (
                  <span>{providers.length} results</span>
                )}
              </div>
            </div>

            <div className="span2" style={{ display: "flex", gap: 14, alignItems: "center" }}>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={autoPick} onChange={(e) => setAutoPick(e.target.checked)} />
                <span>Auto-pick top</span>
              </label>
              <input
                style={{ width: 60 }}
                value={autoPickCount}
                onChange={(e) => setAutoPickCount(Math.max(1, Math.min(10, Number(e.target.value || 1))))}
                disabled={!autoPick}
              />
              <span className="muted">providers (hands-free)</span>
            </div>

            <div className="span2">
              <div className="muted" style={{ marginBottom: 8 }}>
                {autoPick ? "Manual pick disabled (auto mode)." : "Manual pick: select any number of providers (we'll call all selected)."}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                {(providers || []).slice(0, 12).map((p) => {
                  const checked = selectedIds.includes(p.id);
                  const s = providerStatus[p.id];
                  return (
                    <div key={p.id} className="pill" style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
                      <label style={{ display: "flex", gap: 8, alignItems: "center", cursor: autoPick ? "not-allowed" : "pointer" }}>
                        <input
                          type="checkbox"
                          disabled={autoPick}
                          checked={checked}
                          onChange={() => {
                            setSelectedIds((prev) => {
                              if (prev.includes(p.id)) return prev.filter((x) => x !== p.id);
                              return [...prev, p.id];
                            });
                          }}
                        />
                        <span>
                          {p.name}
                          <span className="muted"> • {p.rating || "—"}★ • {p.distanceMiles ?? "—"}mi</span>
                        </span>
                      </label>
                      <span className="muted">{s || ""}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="hint">
            <div><strong>Status:</strong> {status}</div>
            <div className="muted" style={{ marginTop: 6 }}>
              Tip: set <code>TEST_MODE=true</code> to avoid dialing real businesses during demos.
            </div>
          </div>
        </Card>

        <Card
          title="2) Live call"
          subtitle="Parallel PSTN calls streaming via Twilio Media Streams ↔ ElevenLabs agent."
          right={<Pill tone={activeAudioTicks > 0 ? "live" : "neutral"}>{activeAudioTicks > 0 ? "LIVE" : "Idle"}</Pill>}
        >
          <div className="live">
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              {selectedProviders.map((p) => (
                <button
                  key={p.id}
                  className={`btn ${activeProviderId === p.id ? "btn--primary" : ""}`}
                  onClick={() => setActiveProviderId(p.id)}
                  type="button"
                >
                  {p.name}
                </button>
              ))}
            </div>

            <div className="live__meter" style={{ marginTop: 14 }}>
              <div className="meter__label">Realtime audio frames (selected provider)</div>
              <div className="meter__value">{activeAudioTicks}</div>
              <div className="meter__bar">
                <div className="meter__fill" style={{ width: `${Math.min(100, activeAudioTicks % 100)}%` }} />
              </div>
            </div>

            <div className="live__transcript">
              <div className="sectionTitle">Transcript</div>
              <div className="chat">
                {activeTranscript.length === 0 ? (
                  <div className="muted">When the call starts, you’ll see the conversation here in realtime.</div>
                ) : (
                  activeTranscript.slice(-14).map((t, i) => (
                    <div key={i} className={`chat__line ${t.who === "agent" ? "chat__line--agent" : "chat__line--user"}`}>
                      <div className="chat__meta">
                        <span className="chat__who">{t.who === "agent" ? "CallPilot" : "Provider"}</span>
                        <span className="chat__time">{formatTime(t.t)}</span>
                      </div>
                      <div className="chat__text">{t.text}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </Card>

        <Card
          title="3) Signed Context Capsule"
          subtitle="Packets are signed (HMAC) so you can verify integrity, replay decisions, or hand off safely."
          right={<Pill tone={Context.length ? "good" : "neutral"}>{Context.length ? `${Context.length} packets` : "No packets"}</Pill>}
        >
          <div className="Context">
            {Context.length === 0 ? (
              <div className="muted">Create a run and start calls — packets will appear here (intent, call start/end, booking, etc.).</div>
            ) : (
              <div className="Context__list">
                {Context.slice(-8).map((p) => (
                  <div key={p.id} className="Context__item">
                    <div className="Context__meta">
                      <span className="Context__kind">{p.kind}</span>
                      <span className="Context__time">{formatTime(p.t)}</span>
                      <span className="muted" style={{ marginLeft: 8 }}>sig: {String(p.sig).slice(0, 10)}…</span>
                    </div>
                    <div className="Context__summary">{p.summary}</div>
                    <details className="Context__details">
                      <summary>View packet</summary>
                      <pre>{JSON.stringify(p, null, 2)}</pre>
                    </details>
                  </div>
                ))}
              </div>
            )}

            <div className="row">
              <button className="btn btn--primary" disabled={!runId} onClick={bookToCalendar}>Book to Google Calendar</button>
              <button className="btn" disabled={!runId} onClick={downloadContext}>Download capsule</button>
              <button className="btn" disabled={!runId || !Context.length} onClick={verifyLatestPacket}>Verify latest</button>
            </div>
          </div>
        </Card>

        <Card
          title="Events"
          subtitle="Low-level stream events (for debugging / judging clarity)"
          right={<Pill tone="neutral">{events.length} events</Pill>}
        >
          <div className="events">
            {events.slice(-18).map((e, i) => (
              <div key={i} className="events__row">
                <div className="events__time">{formatTime(e.t)}</div>
                <div className="events__type">{e.type}</div>
                <div className="events__msg">
                  {e.providerId ? <span className="muted">[{e.providerId}] </span> : null}
                  {e.msg || e.status || e.callStatus || ""}
                </div>
              </div>
            ))}
          </div>
        </Card>
      </main>

      <footer className="footer">
        <div className="muted">
          Tip: use <code>ngrok http 8787</code> and set <code>PUBLIC_BASE_URL</code> to your HTTPS URL so Twilio can reach your webhooks.
        </div>
      </footer>
    </div>

    
  );
}
