import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const env = process.env;
const apiKey = env.FIRSTACK_API_KEY?.trim() ?? "";
const scope = 'A pass means "firmware and wiring agree with the datasheet in simulation". It does not verify physical hardware or Gerbers.';
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const record = (value) => value && typeof value === "object" && !Array.isArray(value);
const redact = (value) => (apiKey ? value.replaceAll(apiKey, "[redacted]") : value)
  .replace(/\bpd_[a-f0-9]{48}\b/gi, "[redacted]");
const clean = (value) => typeof value === "string"
  ? redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 1000) : "";
const html = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const commandData = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const commandField = (text) => commandData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

function webUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || controls.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url;
  } catch { /* Invalid URL; never print it. */ }
  return null;
}

function isInside(root, target) {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function workspaceInput(root, input, isDirectory) {
  if (!input || isAbsolute(input) || controls.test(input)) throw new Error();
  const absolute = resolve(root, input);
  if (!isInside(root, absolute) || realpathSync(absolute) !== absolute) throw new Error();
  const stat = statSync(absolute);
  if (isDirectory ? !stat.isDirectory() : !stat.isFile()) throw new Error();
  return absolute;
}

function annotationLocation(evidence, workspace, firmware) {
  if (typeof evidence !== "string" || evidence.length > 1024 || controls.test(evidence) || redact(evidence) !== evidence) return null;
  const match = /^([^:\\]+):([1-9][0-9]{0,8})$/.exec(evidence);
  if (!match) return null;
  const [, file, number] = match;
  if (file.split("/").some((part) => !part || part === "." || part === "..")) return null;
  if (!/\.(?:ino|c|cc|cpp|cxx|h|hpp)$/i.test(file)) return null;
  try {
    const target = resolve(firmware, file);
    if (!isInside(firmware, target) || realpathSync(target) !== target) return null;
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > 300_000) return null;
    const lines = readFileSync(target, "utf8").match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    const line = Number(number);
    const path = relative(workspace, target).split(sep).join("/");
    if (line > lines.length || controls.test(path) || redact(path) !== path) return null;
    return { path, line };
  } catch { return null; }
}

function summary(markdown) {
  appendFileSync(env.GITHUB_STEP_SUMMARY, `## CIRCUIT ENGINE check\n\n${markdown}\n\n`);
}

function failure(markdown) {
  summary(markdown);
  process.exitCode = 1;
}

function noContact(result, workspace, firmware) {
  const fixes = [];
  const annotated = new Set();
  for (const finding of (Array.isArray(result.findings) ? result.findings.slice(0, 40) : [])) {
    const fix = clean(finding?.fix);
    if (!fix) continue;
    fixes.push(`Fix: ${fix}`);
    for (const evidence of (Array.isArray(finding.firmware_evidence) ? finding.firmware_evidence.slice(0, 10) : [])) {
      if (annotated.size >= 10) break;
      const location = annotationLocation(evidence, workspace, firmware);
      if (!location) continue;
      const signature = JSON.stringify([location.path, location.line, fix]);
      if (annotated.has(signature)) continue;
      annotated.add(signature);
      console.log(`::error file=${commandField(location.path)},line=${location.line},title=CIRCUIT ENGINE no contact::${commandData(fix)}`);
    }
  }
  const transactions = result.firmware?.transactions;
  const trace = [];
  for (const t of (Array.isArray(transactions) ? transactions.slice(0, 40) : [])) {
    if (!["W", "R"].includes(t?.direction) || !Number.isInteger(t.address) || t.address < 0 || t.address > 127 || typeof t.ack !== "boolean") continue;
    const address = `0x${t.address.toString(16).padStart(2, "0")}`;
    trace.push(`${clean(t.phase)} ${t.direction} ${address} ${t.ack ? "ACK" : "NACK"} ${clean(t.bytes)}`.trim());
  }
  failure(`**No contact in simulation. No order key was issued.**\n\n<pre>${html([clean(result.summary), ...fixes].filter(Boolean).join("\n") || "No fixes reported.")}</pre>\n\n### Bus trace (simulated)\n\n<pre>${html(trace.join("\n") || "No simulated bus transactions were recorded.")}</pre>`);
}

function orderKey(reply) {
  const { id, key, design_hash } = reply.order_key ?? {};
  if (typeof id !== "string" || !/^ok_[0-9a-f]{18}$/.test(id) ||
    typeof key !== "string" || !/^fak_ok_[0-9a-f]{18}\.[A-Za-z0-9_-]{43}$/.test(key) || !key.startsWith(`fak_${id}.`) ||
    typeof design_hash !== "string" || !/^[0-9a-f]{64}$/.test(design_hash) ||
    design_hash !== reply.design_hash ||
    [id, key, design_hash].some((value) => redact(value) !== value)) return null;
  return { key, id, design_hash };
}

function main() {
  const apiUrl = webUrl(env.FIRSTACK_URL);
  if (!apiUrl || apiUrl.search || apiUrl.hash || !apiKey || controls.test(apiKey)) {
    return failure("**Cannot judge.** Set a trusted HTTPS API URL (HTTP loopback for local tests only) and a customer API key.");
  }
  const workspace = realpathSync(env.GITHUB_WORKSPACE);
  const netlist = workspaceInput(workspace, env.FIRSTACK_NETLIST, false);
  const firmware = workspaceInput(workspace, env.FIRSTACK_FIRMWARE_DIR, true);
  const parts = (env.FIRSTACK_PART ?? "").split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  if (!parts.length || parts.length > 8 || parts.some((part) => !/^[a-z#][a-z0-9_#-]{0,15}=[^\s=]{1,60}$/i.test(part) || controls.test(part))) {
    return failure("**Cannot judge.** Supply up to eight REF=MPN mappings, one per line.");
  }
  const cli = resolve(env.GITHUB_ACTION_PATH, "../../../bin/firstack.mjs");
  const { status, stdout, error } = spawnSync(process.execPath, [cli, "check", "--order-key", "--netlist", netlist,
    "--firmware", firmware, ...parts.flatMap((part) => ["--part", part]), "--json"], {
    cwd: workspace, env: { ...env, FIRSTACK_URL: apiUrl.href, FIRSTACK_API_KEY: apiKey },
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
  });
  let reply;
  if (!error) {
    try { reply = JSON.parse(stdout); } catch { /* Do not echo arbitrary CLI output. */ }
  }
  if (record(reply) && typeof reply.verdict === "string") {
    if (status === 0 && reply.status === "contact" && reply.result?.verdict === "contact") {
      const key = orderKey(reply);
      if (key) {
        const dir = mkdtempSync(join(realpathSync(env.RUNNER_TEMP), "firstack-"));
        const path = join(dir, "firstack-key.json");
        if (controls.test(path)) throw new Error();
        writeFileSync(path, `${JSON.stringify(key, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        summary(`**Contact in simulation.**\n\nOrder key: \`${key.key}\`\n\nDesign hash: \`${key.design_hash}\`\n\n${scope}`);
        appendFileSync(env.GITHUB_OUTPUT, `key_path=${path}\n`);
        return;
      }
    }
    if (status === 1 && reply.status === "no_contact" && reply.result?.verdict === "no_contact") {
      return noContact(reply.result, workspace, firmware);
    }
    if (status === 3 && reply.status === "payment_required") {
      const url = reply.checkout_url;
      const checkout = typeof url === "string" && redact(url) === url ? webUrl(url) : null;
      const link = checkout && redact(checkout.href) === checkout.href
        ? `A human must <a href="${html(checkout.href)}">complete checkout</a> and then rerun the workflow.`
        : "No usable checkout link was returned. A human must add credits to the CIRCUIT ENGINE account and rerun the workflow.";
      return failure(`**Payment required (HTTP 402).** ${link} No order key was issued.`);
    }
    if (status === 2 && reply.status === "cannot_judge") {
      return failure(`**Cannot judge. No order key was issued.**\n\n<pre>${html(clean(reply.verdict))}</pre>`);
    }
  }
  return failure("**Cannot judge.** CIRCUIT ENGINE did not return a confirmed result. No order key was issued. Check the existing run before retrying.");
}

try {
  main();
} catch {
  // OS errors can include untrusted paths. Never forward their raw text to the runner.
  process.exitCode = 1;
  try { summary("**Cannot judge.** Check the workflow's inputs and runner setup. No order key was uploaded."); }
  catch { console.error("CIRCUIT ENGINE check failed; could not write the job summary."); }
}
