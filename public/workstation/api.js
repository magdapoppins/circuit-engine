// Classic script: the snapshot helpers also work when index.html is opened as a file.
(function () {
  "use strict";

  const API = "/api/v1";
  const KIT = `${API}/kit`;
  const GATES = ["compile", "checks", "firstContact", "examples"];
  const KIT_TIMEOUT = 10 * 60_000;
  const obj = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
  const list = (value) => Array.isArray(value) ? value : [];
  const text = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
  const num = (value) => Number.isFinite(value) ? value : null;
  const hex = (value) => `0x${value.toString(16).toUpperCase().padStart(2, "0")}`;
  const display = (value) => typeof value === "string" ? value : value == null ? "unknown" : JSON.stringify(value);

  function safeURL(value) {
    if (!text(value)) return null;
    try {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  // All display values are text, not markup. HTML callers must use textContent or escape them.
  function factRows(rows) {
    return list(rows).flatMap((raw) => {
      const f = obj(raw);
      const name = text(f?.name) ?? text(f?.label) ?? text(f?.key);
      if (!name) return [];
      const unit = text(f.unit);
      return [{
        name,
        value: unit && f.value != null ? `${display(f.value)} ${unit}` : display(f.value),
        source_url: safeURL(f.source_url ?? f.source?.url ?? f.url),
        page: num(f.page ?? f.source?.page),
        state: f.state === "disputed" || f.agreed === "disputed" || f.agreed === false ? "disputed" : "agreed",
      }];
    });
  }

  function partFacts(input) {
    const part = obj(input?.part) ?? input;
    return factRows(part?.facts);
  }

  function kitFacts(facts) {
    if (Array.isArray(facts)) return factRows(facts);
    const driver = obj(facts?.driver);
    const circuit = obj(facts?.circuit);
    const driverUrl = driver?.datasheet_url ?? driver?.source_url ?? circuit?.source_url;
    const circuitUrl = circuit?.source_url ?? driverUrl;
    const rows = [];
    const add = (name, value, source_url, unit, state, page) => {
      if (value != null && value !== "") rows.push({ name, value, source_url, unit, state, page });
    };
    add("Datasheet", [driver?.manufacturer, driver?.datasheet_revision].filter(Boolean).join(" · "), driverUrl);
    add("Bus", driver?.bus, driverUrl);
    add("I2C addresses", list(driver?.i2c_addresses).filter(Number.isInteger).map(hex).join(", "), driverUrl);
    for (const [label, value] of Object.entries(obj(driver?.timings) ?? {})) {
      add(label.replace(/_ms$/, "").replace(/_/g, " "), num(value), driverUrl, "ms");
    }
    for (const register of list(driver?.registers)) {
      if (text(register?.name) && Number.isInteger(register.address)) add(register.name, hex(register.address), driverUrl);
    }
    for (const example of list(driver?.worked_examples)) {
      const raw = example?.raw_hex ?? example?.raw;
      if (raw != null && example?.expected_value != null) {
        add(`Worked example · ${example.measurement_id || "decode"}`, `${raw} → ${example.expected_value}`, driverUrl, example.unit, null, example.page);
      }
    }
    add("Supply minimum", num(driver?.supply?.min_v), driverUrl, "V");
    add("Supply maximum", num(driver?.supply?.max_v), driverUrl, "V");
    add("Package", circuit?.package, circuitUrl);
    if (typeof circuit?.pullups_required === "boolean") {
      add("Pull-ups", circuit.pullups_required ? "required" : "not required", circuitUrl);
    }
    add("Pull-up value", num(circuit?.pullup_ohm), circuitUrl, "Ω");
    for (const row of list(circuit?.address_table)) {
      const address = num(row?.address);
      if (address === null) continue;
      const straps = Object.entries(obj(row.straps) ?? {}).map(([pin, level]) => `${pin} = ${display(level)}`).join(", ");
      add(straps ? `Address when ${straps}` : text(row.variant) ? `Address for ${row.variant}` : "Circuit address", hex(address), circuitUrl);
    }
    for (const measurement of list(driver?.measurements)) {
      const name = text(measurement?.id) ?? text(measurement?.quantity);
      const conversion = obj(measurement?.conversion);
      if (!name || !conversion) continue;
      const numerator = num(conversion.scale_numerator);
      const denominator = num(conversion.scale_denominator);
      if (conversion.linear && numerator !== null && denominator) {
        add(`${name} scale per count`, numerator / denominator, driverUrl, measurement.unit);
        add(`${name} offset`, num(conversion.offset), driverUrl, measurement.unit);
      } else {
        add(`${name} formula`, text(conversion.formula), driverUrl);
      }
    }
    for (const [source, url] of [[driver, driverUrl], [circuit, circuitUrl]]) {
      for (const dispute of list(source?.disputed)) {
        const name = text(dispute?.key) ?? text(dispute?.name) ?? "Disputed fact";
        const seen = list(dispute?.seen).map(display).join(" | ");
        add(name, seen || text(dispute) || "the readings differ", url, null, "disputed");
      }
    }
    return factRows(rows);
  }

  function traceOf(transactions) {
    return list(transactions).flatMap((t) => {
      const raw = text(t?.direction ?? t?.dir)?.toUpperCase();
      const direction = raw === "R" || raw === "READ" ? "R" : raw === "W" || raw === "WRITE" ? "W" : null;
      const address = num(t?.address);
      if (!direction || address === null) return [];
      const bytes = typeof t.bytes === "string" ? t.bytes : list(t.bytes)
        .filter((b) => Number.isInteger(b) && b >= 0 && b <= 255).map((b) => hex(b).slice(2)).join(" ");
      const phase = text(t.phase);
      return [{ direction, address, ack: t.ack === true, bytes, ...(phase ? { phase } : {}) }];
    });
  }

  function filesOf(result, released) {
    const files = [];
    const add = (path, content, excerpt) => {
      if (!text(path) || typeof content !== "string") return;
      files.push({ path, content, excerpt, downloadable: released && !excerpt });
    };
    for (const file of list(result.driver?.files ?? result.files)) {
      if (file?.withheld === true) continue;
      add(file?.path, file?.content, !released || file?.excerpt === true);
    }
    add("circuit.ato", result.ato, !released);
    if (released) add("circuit.svg", result.svg, false);
    return files;
  }

  // Image source only (<img src>); never insert a provider-influenced SVG into the document.
  function svgImage(value) {
    const svg = text(value);
    if (!svg || !/^<svg[\s>]/.test(svg)) return null;
    try {
      return `data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, "%27")}`;
    } catch {
      return null;
    }
  }

  // Mirror the kit API's exclusion even when normalizing saved responses.
  function publicEvidence(value) {
    if (Array.isArray(value)) return value.map(publicEvidence);
    if (!obj(value)) return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key, child]) => key !== "keenable_usd" && !(key === "keenable" && obj(child) && "usd" in child))
      .map(([key, child]) => [key, publicEvidence(child)]));
  }

  function snapshot(input, defaults = {}) {
    const body = obj(input) ?? {};
    const job = obj(body.job) ?? body;
    const result = obj(job.result) ?? job;
    const evidence = obj(result.evidence);
    const status = job.status === "error" || job.status === "failed" ? "error" : job.status === "done" ? "done" : "running";
    const gate = {};
    for (const key of GATES) {
      const partial = obj(job.gate?.[key]);
      const final = obj(result.gate?.[key]);
      if (partial || final) gate[key] = publicEvidence({ ...partial, ...final });
    }
    const failed = GATES.map((key) => gate[key]).find((step) => step?.pass === false);
    const reason = text(job.error) ?? text(result.reason) ?? text(evidence?.stopped_early?.reason)
      ?? text(evidence?.cannot_judge) ?? text(failed?.reason) ?? text(job.verdict) ?? text(evidence?.verdict);
    const mpn = text(job.mpn) ?? text(result.mpn) ?? text(defaults.mpn) ?? "";
    const mutate = Object.hasOwn(job, "mutate") ? text(job.mutate) : text(evidence?.mutate ?? defaults.mutate);
    const jobId = text(job.id) ?? text(body.id) ?? text(defaults.jobId);
    const proven = status === "done" && (job.proven ?? result.proven) === true;
    const rawLedger = obj(body.ledger) ?? obj(job.ledger);
    const ledger = rawLedger ? {
      credits: num(rawLedger.credits),
      debit_tx: text(rawLedger.debit_tx),
      reverse_tx: text(rawLedger.reverse_tx),
      reversed: rawLedger.reversed === true,
      cause: text(rawLedger.cause) ?? (rawLedger.reversed === true ? reason : null),
    } : null;
    const stage = status === "error" ? "error" : status === "done" ? (proven ? "proven" : "not proven")
      : text(job.stage) ?? list(job.progress).map(text).filter(Boolean).at(-1) ?? "accepted, starting";
    const released = (body.files_released ?? job.files_released ?? result.files_released) === true;
    return {
      mpn, mutate, jobId, status, stage, gate, facts: kitFacts(result.facts),
      files: filesOf(result, released), ledger, proven, reason,
      trace: traceOf(gate.firstContact?.transactions),
      svg: svgImage(result.svg ?? job.svg),
      ...(obj(result.provenance) ? { provenance: publicEvidence(result.provenance) } : {}),
    };
  }

  function errorMessage(body, status) {
    const error = body?.error;
    if (error?.code === "internal") return `Request failed (HTTP ${status}).`;
    const message = text(error?.message) ?? text(body?.message) ?? text(body?.next)
      ?? text(body?.reason) ?? text(error);
    // Never use an HTML error page or stringify an arbitrary error object into UI copy.
    return message?.replace(/[\u0000-\u001F\u007F]/gu, " ").slice(0, 1000) || `Request failed (HTTP ${status}).`;
  }

  function segment(value) {
    const part = text(value);
    if (!part || part === "." || part === "..") throw new Error("Missing or invalid identifier.");
    return encodeURIComponent(part);
  }

  function query(path, params) {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (text(value)) qs.set(key, value);
    return qs.size ? `${path}?${qs}` : path;
  }

  function pollPath(value, origin, jobId) {
    if (text(value)) {
      try {
        const url = new URL(value, `${origin}/`);
        if (url.origin === origin && !url.username && !url.password && /^\/api\/v1\/kit\/[\w-]+$/.test(url.pathname)) {
          return url.pathname + url.search;
        }
      } catch {
        // Missing or malformed poll links fall back to the canonical job route.
      }
    }
    if (!jobId || !/^[\w-]+$/.test(jobId)) throw new Error("The server answered without a valid kit job ID or poll path.");
    return `${KIT}/${jobId}`;
  }

  function createClient(apiKey) {
    const key = text(apiKey);
    const location = window.location;
    const origin = location && (location.protocol === "https:" || location.protocol === "http:") ? location.origin : null;

    async function request(path, { method = "GET", payload, orderKey, requestId, timeout = 20_000, signal = AbortSignal.timeout(timeout) } = {}) {
      if (!origin) throw new Error("Live requests need the app server; open /workstation there.");
      const headers = { Accept: "application/json" };
      if (key) headers["x-api-key"] = key;
      if (orderKey) headers["x-order-key"] = orderKey;
      if (requestId) headers["Idempotency-Key"] = requestId;
      if (payload !== undefined) headers["Content-Type"] = "application/json";
      // Do not follow redirects with either key, including redirects to other API paths.
      const response = await fetch(new URL(path, origin).href, {
        method, headers, body: payload === undefined ? undefined : JSON.stringify(payload),
        cache: "no-store", mode: "same-origin", redirect: "error", signal,
      });
      let body;
      try {
        body = await response.json();
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!response.ok) body = null;
        else throw Object.assign(new Error("The server did not return JSON."), { status: response.status, body: null });
      }
      if (!response.ok) throw Object.assign(new Error(errorMessage(body, response.status)), { status: response.status, body });
      return body;
    }

    async function runKit({ mpn, mutate }, { onUpdate, requestId } = {}) {
      const controller = new AbortController();
      const deadline = Date.now() + KIT_TIMEOUT;
      const timer = setTimeout(() => controller.abort(), KIT_TIMEOUT);
      const signal = controller.signal;
      let current;
      try {
        const start = await request(KIT, { method: "POST", payload: { mpn, ...(mutate ? { mutate } : {}) }, signal, requestId });
        current = snapshot(start, { mpn, mutate });
        onUpdate?.(current);
        // A reused job can be terminal on POST, but the start envelope omits its result.
        if (current.status !== "running" && (obj(start.job?.result) || text(start.job?.error))) return current;
        let path = pollPath(start?.poll, origin, current.jobId);
        let delay = 1000;
        do {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("Kit polling deadline reached.");
          await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
          if (signal.aborted) throw new Error("Kit polling deadline reached.");
          const body = await request(path, { signal });
          current = snapshot(body, { mpn: current.mpn, mutate: current.mutate, jobId: current.jobId });
          onUpdate?.(current);
          if (current.status !== "running") return current;
          if (text(body?.poll)) path = pollPath(body.poll, origin, current.jobId);
          delay = Math.min(3000, Math.ceil(delay * 1.4));
        } while (true);
      } catch (error) {
        if (!signal.aborted && Date.now() < deadline) throw error;
        throw Object.assign(new Error("The kit request timed out. Check the job later; it may still be running."), { jobId: current?.jobId ?? null });
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      balance: async () => request(`${API}/balance`),
      ledger: async () => request(`${API}/ledger`),
      // CREEM checkout for a credit pack (test mode); credits arrive after payment
      topup: async (pack, successUrl) => request(`${API}/topup`, { method: "POST", payload: { pack, success_url: successUrl } }),
      parts: async () => request(`${API}/parts`),
      part: async (mpn) => request(`${API}/parts/${segment(mpn)}`),
      // This is the check endpoint that also issues an Order key on contact.
      check: async (payload) => request(`${API}/orderkey`, { method: "POST", payload, timeout: 310_000 }),
      order: async (payload, orderKey) => request(`${API}/order`, { method: "POST", payload: orderKey == null ? payload : { ...payload, key: orderKey }, timeout: 130_000 }),
      verify: async (id, orderKey, hashes = {}) => request(query(`${API}/orderkey/${segment(id)}/verify`, {
        netlist_hash: hashes.netlist_hash ?? hashes.netlist,
        firmware_hash: hashes.firmware_hash ?? hashes.firmware,
        mapping_hash: hashes.mapping_hash ?? hashes.mapping,
      }), { orderKey, timeout: 130_000 }),
      badgeUrl: (id, designHash) => origin && query(`${API}/orderkey/${segment(id)}/badge.svg`, { design_hash: designHash }),
      runKit,
    };
  }

  window.WorkstationAPI = { createClient, snapshot, partFacts, safeURL };
})();
