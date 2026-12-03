/* global window, document, URL, URLSearchParams, AbortController, AbortSignal, TextDecoder, fetch, location */
(() => {
  const sources = new Set(["live agent", "scripted agent"]);
  const pause = (ms, signal) => new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

  // Fetch rather than putting the API key in an EventSource URL (browser history/server logs).
  async function subscribe(key, lastId, signal, onOpen, onEvent) {
    const res = await fetch("/api/v1/events", {
      headers: { "x-api-key": key, ...(lastId ? { "Last-Event-ID": lastId } : {}) },
      cache: "no-store", redirect: "error", signal,
    });
    if ([401, 403, 404].includes(res.status)) return res.status;
    if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) return 0;
    onOpen();
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let pending = "";
    try {
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop();
        if (pending.length > 65_536) break;
        for (const frame of frames) {
          if (signal.aborted) break;
          const fields = frame.split(/\r?\n/);
          if (!fields.includes("event: api") && !fields.includes("event:api")) continue;
          const data = fields.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          const id = fields.find(line => line.startsWith("id:"))?.slice(3).trim();
          if (data.length > 65_536) continue;
          let event;
          try { event = JSON.parse(data); } catch { continue; }
          if (event && typeof event === "object") onEvent(event, id);
        }
      }
    } finally { await reader.cancel().catch(() => {}); }
    return 0;
  }

  function mount(panel, toggle, { assetBase, activeKey, onOpen, onReset, onEvent, onSource }) {
    panel.setAttribute("aria-label", "Agent activity");
    const q = new URLSearchParams(location.search), manual = q.get("steps") === "1";
    panel.innerHTML = `<div class="al-head"><b class="al-title">Agent</b><span class="al-source">waiting</span>
      <button type="button" data-agent-step hidden>Next beat</button><button type="button" data-agent-watch>Watch live</button><button type="button" data-agent-replay>Replay recorded</button></div>
      <div class="al-note" role="status">Waiting for activity</div><ol class="al-log" role="log" aria-label="Circuit Engine API calls"></ol>`;
    const badge = panel.querySelector(".al-source"), note = panel.querySelector(".al-note"), list = panel.querySelector(".al-log");
    const watch = panel.querySelector("[data-agent-watch]"), replay = panel.querySelector("[data-agent-replay]"), step = panel.querySelector("[data-agent-step]");
    const waitForStep = signal => new Promise(resolve => {
      if (signal.aborted) { resolve(); return; }
      function next() {
        step.disabled = true;
        step.removeEventListener("click", next);
        signal.removeEventListener("abort", next);
        resolve();
      }
      step.disabled = false;
      step.addEventListener("click", next, { once: true });
      signal.addEventListener("abort", next, { once: true });
    });
    let controller, mode, lastId, connectedKey;
    const seen = new Set();
    const source = text => { badge.textContent = text; panel.dataset.source = text; onSource(); };
    const info = text => { note.textContent = text; };

    function setOpen(open) {
      panel.hidden = !open; toggle.setAttribute("aria-expanded", String(open)); onOpen(open);
    }
    function begin(next) {
      controller?.abort();
      controller = new AbortController();
      mode = next;
      step.hidden = true;
      lastId = undefined;
      seen.clear(); list.replaceChildren(); onReset();
      setOpen(true);
      return controller.signal;
    }
    function add(event, recorded, id) {
      const token = id ?? event.id;
      if (token) {
        if (seen.has(token)) return;
        seen.add(token);
        if (seen.size > 200) seen.delete(seen.values().next().value);
      }
      if (!recorded && sources.has(event.display?.source)) {
        source(event.display.source);
        if (event.route === "POST /api/v1/events") { list.replaceChildren(); onReset(); }
      }
      if (typeof event.route !== "string" || !Number.isInteger(event.status)) return;
      const row = document.createElement("li"); row.className = "al-row";
      row.dataset.route = event.route; row.dataset.status = String(event.status);
      if (event.display?.checkVerdict) row.dataset.verdict = event.display.checkVerdict;
      if (event.status >= 400) row.dataset.error = "";
      const put = (parent, tag, klass, text) => {
        const el = document.createElement(tag); el.className = klass; el.textContent = text; parent.append(el); return el;
      };
      const time = new Date(event.time);
      put(row, "time", "al-time", Number.isNaN(+time) ? "—" : time.toISOString().slice(11, 19));
      put(row, "code", "al-route", event.route);
      put(row, "span", "al-status", String(event.status));
      const charged = event.creditsCharged, reversed = event.creditsReversed;
      const summary = put(row, "div", "al-summary", typeof event.summary === "string" ? event.summary : "");
      if (charged > 0) put(summary, "span", "al-money", ` · ${charged} cr debited`);
      if (reversed > 0) put(summary, "span", "al-money al-reversed", ` · ${reversed} cr reversed`);
      list.append(row);
      while (list.childElementCount > 80) list.firstElementChild.remove();
      list.scrollTop = list.scrollHeight;
      onEvent(event, recorded);
    }
    async function runLive() {
      const signal = begin("live");
      const key = activeKey(); connectedKey = key;
      source("waiting");
      if (!key) { info("Enter a customer key in Options to watch live, or replay a recorded run."); return; }
      info("Connecting to this customer's API activity…");
      let retry = 1000;
      while (!signal.aborted) {
        let status = 0;
        try {
          status = await subscribe(key, lastId, signal, () => {
            retry = 1000;
            info("Connected · API calls for this customer · check 20 credits, only when it passes");
          }, (event, id) => { if (id) lastId = id; add(event, false, id); });
        } catch { /* No automatic switch to recorded; retry until the operator changes mode. */ }
        if (signal.aborted) break;
        if (status) { info(status === 404 ? "Live feed unavailable here. You can replay a recorded run." : "Customer key not accepted."); break; }
        info("Disconnected · reconnecting… or replay a recorded run.");
        await pause(retry, signal);
        retry = Math.min(8000, retry * 2);
      }
    }
    async function runReplay() {
      const signal = begin("recorded");
      source("recorded");
      info("Loading recorded run…");
      try {
        const res = await fetch(new URL("agent-live-recorded.json", assetBase), {
          signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        });
        if (!res.ok) throw new Error("Recording not found");
        const { events, source: driver } = await res.json();
        if (!Array.isArray(events) || !events.length || events.length > 200) throw new Error("Invalid recording");
        if (signal.aborted) return;
        info(`Recorded${sources.has(driver) ? ` · ${driver}` : ""} · playback, no requests submitted`);
        let previous;
        step.hidden = !manual;
        for (const event of events) {
          const ts = +new Date(event.time);
          if (manual) await waitForStep(signal);
          else await pause(previous == null ? 450 : Math.max(700, Math.min(2600, ts - previous || 0)), signal);
          if (signal.aborted) return;
          add(event, true);
          previous = ts;
        }
        step.hidden = true;
        info(`Replay complete${sources.has(driver) ? ` · ${driver}` : ""} · no requests submitted`);
      } catch {
        if (!signal.aborted) info("Recording unavailable. Open the Workstation from a local copy with its assets.");
      }
    }
    watch.addEventListener("click", runLive);
    replay.addEventListener("click", runReplay);
    toggle.addEventListener("click", () => {
      if (panel.hidden) void runLive();
      else { controller?.abort(); setOpen(false); }
    });
    const initial = q.get("agent");
    if (initial === "recorded") void runReplay();
    else if (initial === "live") void runLive();
    return { customerChanged() {
      if (!panel.hidden && mode === "live" && activeKey() !== connectedKey) void runLive();
    } };
  }
  window.WorkstationAgentLive = { mount };
})();
