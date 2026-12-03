/* global window, navigator, fetch, AbortController */
(() => {
  /** @typedef {{ mpn: string, mcu: 'esp32', target: 'claude-code'|'atopile', verdict: 'proven'|'not_proven', prompt: string }} PromptReply */
  function mount(box, activeKey) {
    box.innerHTML = `<summary>Prompt for your agent</summary>
      <label class="lbl" for="agent-prompt-target">Target</label>
      <select id="agent-prompt-target"><option value="claude-code">Claude Code</option><option value="atopile">atopile</option></select>
      <div class="hint" role="status"></div>
      <textarea class="mono" readonly spellcheck="false" aria-label="Sourced agent prompt" hidden></textarea>
      <button type="button" disabled>Copy prompt</button>`;
    const target = box.querySelector("select"), note = box.querySelector(".hint"), text = box.querySelector("textarea"), copy = box.querySelector("button");
    let controller, mpn;
    function reset() {
      controller?.abort();
      mpn = undefined;
      text.hidden = true;
      text.value = "";
      copy.disabled = true;
      box.hidden = true;
      box.open = false;
    }
    async function show(part, { open = false } = {}) {
      if (!/^[a-z0-9][a-z0-9._+-]{0,59}$/i.test(part)) return;
      mpn = part;
      box.hidden = false;
      if (open) box.open = true;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const selection = target.value, key = activeKey();
      text.hidden = true;
      text.value = "";
      copy.disabled = true;
      note.textContent = "Reading sourced prompt…";
      try {
        const response = await fetch(`/api/v1/parts/${encodeURIComponent(part)}/prompt?target=${encodeURIComponent(selection)}`, {
          headers: key ? { "x-api-key": key } : {}, signal, redirect: "error", cache: "no-store",
        });
        if (!response.ok) throw new Error("Prompt unavailable");
        /** @type {PromptReply} */
        const body = await response.json();
        if (body.mpn?.toUpperCase() !== part.toUpperCase() || body.mcu !== "esp32" || body.target !== selection ||
          !["proven", "not_proven"].includes(body.verdict) || typeof body.prompt !== "string" || !body.prompt.trim()) throw new Error("Invalid prompt");
        if (signal.aborted) return;
        text.value = body.prompt;
        text.hidden = false;
        copy.disabled = false;
        note.textContent = body.verdict === "proven" ? "From stored datasheet evidence and a passing simulation." : "From stored datasheet evidence; not proven.";
      } catch {
        if (!signal.aborted) note.textContent = "Sourced prompt unavailable on this server. No sample substituted.";
      }
    }
    target.addEventListener("change", () => { if (mpn) void show(mpn); });
    copy.addEventListener("click", async () => {
      const saved = text.value;
      if (!saved) return;
      const signal = controller?.signal;
      try {
        await navigator.clipboard.writeText(saved);
        if (!signal?.aborted) note.textContent = "Copied the sourced prompt.";
      } catch {
        if (!signal?.aborted) {
          text.focus(); text.select();
          note.textContent = "Clipboard unavailable. Press Ctrl/Cmd+C to copy the selected prompt.";
        }
      }
    });
    reset();
    return { show, reset };
  }
  window.WorkstationAgentPrompt = { mount };
})();
