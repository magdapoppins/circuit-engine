#!/usr/bin/env node
import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fingerprint } from "../src/lib/orderkey/hash-core.mjs";

const usage = `firstack kit TMP117 [--break flip-strap] [--json]
firstack check --netlist board.net --firmware fw/ --part U3=TMP117 [--order-key] [--json]
firstack verify --key K --netlist board.net --firmware fw/ --part U3=TMP117 [--mcu U2] [--json]
firstack balance [--json]
firstack buy [--json]`;
const args = process.argv.slice(2);
const json = args.includes("--json");
const key = process.env.FIRSTACK_API_KEY?.trim();
const api = "/api/v1";
const statuses = ["proven", "not_proven", "cannot_judge", "payment_required"];
const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const text = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const credits = (value) => Number.isSafeInteger(value) ? value : null;
const pick = (value, fields) => Object.fromEntries(fields.filter((name) => Object.hasOwn(value, name)).map((name) => [name, value[name]]));
const customerKey = /\bpd_[a-f0-9]{48}\b/gi;
const redact = (value) => (key ? value.split(key).join("[redacted]") : value).replace(customerKey, "[redacted]");
const clean = (value) => redact(value).replace(/[\p{Cc}\p{Cf}]/gu, " ");
const safeLink = (value) => {
  if (!text(value) || /[\p{Cc}\p{Cf}]/u.test(value) || redact(value) !== value) return null;
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Not a web link. */ }
  return null;
};

class CliError extends Error {}

function output(code, verdict, data = {}, lines = []) {
  process.exitCode = code;
  if (json) {
    // Never echo credentials, even when a server accidentally reflects them in nested fields.
    const safe = (value) => typeof value === "string" ? redact(value) : Array.isArray(value) ? value.map(safe)
      : record(value) ? Object.fromEntries(Object.entries(value).filter(([name]) => !/^(?:x[-_])?api[-_]?key$|^authorization$/i.test(name))
        .map(([name, entry]) => [redact(name), safe(entry)])) : value;
    console.log(JSON.stringify(safe({ status: statuses[code], exit_code: code, verdict, ...data })));
  } else console.log([verdict, ...lines.filter(Boolean)].map(clean).join("\n"));
}

function parse() {
  const string = { type: "string" };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      json: { type: "boolean" }, help: { type: "boolean", short: "h" }, break: string, netlist: string, firmware: string,
      part: { type: "string", multiple: true }, key: string, mcu: string, "order-key": { type: "boolean" },
    } });
  } catch { throw new CliError("Invalid arguments. Run firstack --help for usage."); }
  const { values, positionals: [command, mpn, ...rest] } = parsed;
  if (values.help) return { command: "help" };
  const designOptions = ["netlist", "firmware", "part", "mcu"];
  const options = { kit: ["break"], check: [...designOptions, "order-key"], verify: [...designOptions, "key"], balance: [], buy: [] };
  if (!Object.hasOwn(options, command) || rest.length || (command === "kit" ? !text(mpn) : mpn !== undefined)
    || Object.keys(values).some((name) => name !== "json" && !options[command].includes(name))) {
    throw new CliError("Invalid arguments. Run firstack --help for usage.");
  }
  if (command === "kit" && values.break !== undefined && !text(values.break)) throw new CliError("--break requires a mutation name.");
  return { command, mpn, values };
}

function apiClient() {
  if (!key) throw new CliError("Set FIRSTACK_API_KEY to a CIRCUIT ENGINE customer key.");
  let url;
  try { url = new URL(process.env.FIRSTACK_URL || "http://localhost:3100"); } catch { /* Report without echoing the URL. */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CliError("FIRSTACK_URL must be an HTTP(S) base URL without credentials, query or fragment.");
  }
  const endpoint = (path) => url.href.replace(/\/+$/, "") + api + path;
  const call = async (path, body, timeout = 30_000, orderKey) => {
    const post = body !== undefined;
    let response;
    try {
      response = await fetch(endpoint(path), {
        method: post ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(timeout),
        headers: { "x-api-key": key, ...(post && { "content-type": "application/json" }), ...(orderKey && { "x-order-key": orderKey }) },
        body: post ? JSON.stringify(body) : undefined,
      });
    } catch { throw new CliError(post ? "Submission not confirmed; do not resubmit automatically." : "CIRCUIT ENGINE API unavailable."); }
    let data;
    try { data = record(await response.json()); } catch { /* A missing route may return HTML. */ }
    return { status: response.status, data };
  };
  return Object.assign(call, { endpoint });
}

function apiError({ status, data }) {
  const error = data?.error;
  const error_code = text(error?.code ?? error);
  const reason = text(data?.reason ?? error?.message);
  const hint = text(data?.what_would_make_it_eligible);
  output(2, `Cannot judge: CIRCUIT ENGINE API HTTP ${status}${reason ? ` — ${reason}` : "."}`,
    { http_status: status, error_code, reason, what_would_make_it_eligible: hint }, [hint]);
}

function payment(data, checkout = false) {
  const checkout_url = safeLink(data?.checkout_url) ?? safeLink(data?.topup?.checkout_url);
  const required = credits(data?.credits_needed) ?? credits(data?.required) ?? credits(data?.price);
  const balance = credits(data?.balance);
  const pack = credits(data?.credits);
  const price = typeof data?.price_eur === "number" && Number.isFinite(data.price_eur) ? data.price_eur : null;
  if (checkout && !checkout_url) throw new CliError("Checkout response did not contain a valid link.");
  output(3, checkout ? "Checkout requested; a human must complete payment." : "Payment required; nothing was debited.",
    checkout ? { checkout_url, credits: pack, price_eur: price, paid: false }
      : { http_status: 402, checkout_url, required, balance, debited: false }, [
      checkout ? `Pack: ${pack ?? "unknown"} credits; price: ${price === null ? "unknown" : `EUR ${price.toFixed(2)}`}.`
        : `Required: ${required ?? "unknown"} credits; balance: ${balance ?? "unknown"}.`,
      checkout_url && `Checkout: ${checkout_url}`,
    ]);
}

function billing(ledger) {
  const amount = credits(ledger?.credits) ?? "unknown";
  if (ledger?.reversed === true) return `Debit reversed (${amount} credits returned).`;
  if (ledger?.debit_tx && ledger.reversed === false) return `Ledger shows a debit of ${amount} credits and no reversal.`;
  if (ledger?.debit_tx === null && amount === 0) return "Not charged.";
  return "Billing unconfirmed: no transaction reported.";
}

async function runKit(call, mpn, mutate) {
  const accepted = await call("/kit", { mpn, mutate });
  if (accepted.status === 402) return payment(accepted.data);
  if (accepted.status !== 202) return apiError(accepted);
  const id = accepted.data?.job?.id;
  if (typeof id !== "string" || !/^kit_[a-f0-9]{16}$/.test(id)) throw new CliError("Kit accepted without a valid job ID; do not resubmit automatically.");
  // Derive the poll path instead of trusting an arbitrary URL in the response.
  const path = `/kit/${id}`;
  const poll = api + path;
  const jobLink = `Job: ${call.endpoint(path)}`;
  const pending = (reason) => output(2, `Cannot judge: ${reason} Check the existing job; do not resubmit automatically.`, { job_id: id, poll }, [jobLink]);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    let reply;
    try { reply = await call(path, undefined, Math.max(1, Math.min(30_000, deadline - Date.now()))); }
    catch { return pending("Kit poll interrupted or unavailable."); }
    const { job, ledger, files_released } = reply.data ?? {};
    if (reply.status !== 200 || job?.id !== id) return pending(`Invalid kit poll response (HTTP ${reply.status}).`);
    if (job.status === "running") {
      await sleep(Math.min(1_000, Math.max(0, deadline - Date.now())));
      continue;
    }
    const data = { job_id: id, poll, ledger, files_released };
    if (job.status === "error") return output(2, "Cannot judge: the kit job ended in error.", data, [billing(ledger), jobLink]);
    const result = record(job.result);
    if (job.status !== "done" || typeof job.proven !== "boolean" || !result) return pending("Kit poll did not contain a completed gate result.");
    const verdict = text(job.verdict) ?? text(result.evidence?.verdict);
    if (!verdict) return pending("Kit poll did not contain a verdict.");
    const datasheet_url = safeLink(result.evidence?.datasheet_url) ?? safeLink(result.facts?.driver?.datasheet_url);
    return output(job.proven ? 0 : 1, verdict, {
      ...data, mpn: job.mpn ?? mpn, mutate: job.mutate ?? mutate ?? null, proven: job.proven, datasheet_url,
      result: { ...pick(result, ["facts", "circuit", "ato", "svg", "gate"]), driver: { files: result.driver?.files },
        evidence: result.evidence && pick(result.evidence, ["verdict", "failed", "datasheet_url", "date", "simulated", "strength", "mutation_applied", "address"]) },
    }, [billing(ledger), datasheet_url && `Datasheet: ${datasheet_url}`, jobLink]);
  }
  return pending("Kit still running at the poll deadline.");
}

const sourceName = /\.(?:ino|c|cc|cpp|cxx|h|hpp)$/i;
const netlistName = /\.(?:net|netlist|kicad_net)$/i;
const skippedName = /^(?:\.|node_modules$|build$|dist$|out$|vendor$)|secret|credential|password|private[_-]?key|secrets?[_-]?config/i;
const obviousSecret = /-----BEGIN [^-\n]*PRIVATE KEY-----|\bpd_[a-f0-9]{48}\b|\b(?:api[_-]?key|access[_-]?token|password|secret|wifi[_-]?pass(?:word)?)\b\s*(?:=|:|\s)\s*["'][^"'\n]+["']/i;
const NETLIST_BYTES = 2_000_000;
const SOURCE_BYTES = 300_000;
const FIRMWARE_BYTES = 1_500_000;

const refPattern = "[a-z#][a-z0-9_#-]{0,15}";
const mappingPattern = new RegExp(`^(${refPattern})=([^\\s=]{1,60})$`, "i");
const orderKeyPattern = /^fak_(ok_[a-f0-9]{18})\.[A-Za-z0-9_-]{43}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

function checkInput({ netlist, firmware, part = [], mcu }) {
  const parts = part.map((mapping) => mappingPattern.exec(mapping)).map((match) => match && { ref: match[1], mpn: match[2] });
  if (!netlist || !firmware || !parts.length || parts.length > 8 || parts.some((entry) => !entry)) {
    throw new CliError("Supply --netlist, --firmware and one to eight --part REF=MPN mappings.");
  }
  if (new Set(parts.map((entry) => entry.ref)).size !== parts.length) throw new CliError("Map each part reference only once.");
  if (mcu !== undefined && !new RegExp(`^${refPattern}$`, "i").test(mcu)) throw new CliError("--mcu must be a netlist reference, such as U2.");
  let remaining = FIRMWARE_BYTES;
  let entries = 0;
  const files = [];
  const canonical = (path) => {
    const absolute = resolve(path);
    if (realpathSync(absolute) !== absolute) throw new CliError("Check inputs must not pass through symlinks.");
    return absolute;
  };
  const read = (file, limit) => {
    canonical(file);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new CliError("Check inputs must be regular files without links.");
      if (stat.size > limit) throw new CliError("Check inputs exceed the source size limit.");
      const bytes = Buffer.alloc(limit + 1);
      let size = 0;
      for (let count; size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null));) size += count;
      if (size > limit) throw new CliError("Check inputs exceed the source size limit.");
      let content;
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)); } catch { /* Not text. */ }
      if (content === undefined || /[^\t\r\n\P{Cc}]/u.test(content)) throw new CliError("Check inputs must be UTF-8 text files.");
      if ((key && content.includes(key)) || obviousSecret.test(content)) throw new CliError("Check inputs appear to contain credentials; nothing was uploaded.");
      return content;
    } finally { closeSync(fd); }
  };
  const walk = (directory, prefix = "", depth = 0) => {
    if (depth > 16) throw new CliError("Firmware nesting exceeds the check input limit.");
    const dir = opendirSync(canonical(directory));
    try {
      for (let entry; (entry = dir.readSync());) {
        if (++entries > 2_000) throw new CliError("Too many firmware directory entries; select a smaller source folder.");
        if (entry.isSymbolicLink() || skippedName.test(entry.name) || !/^[\w. -]+$/.test(entry.name)) continue;
        const absolute = join(directory, entry.name);
        const path = prefix + entry.name;
        if (entry.isDirectory()) walk(absolute, `${path}/`, depth + 1);
        else if (entry.isFile() && sourceName.test(entry.name)) {
          if (files.length >= 60 || path.length > 200 || !/^[\w.+/-]+$/.test(path)) {
            throw new CliError("Check requires at most 60 firmware files with simple relative source paths.");
          }
          const content = read(absolute, Math.min(remaining, SOURCE_BYTES));
          remaining -= Buffer.byteLength(content);
          files.push({ path, content });
        }
      }
    } finally { dir.closeSync(); }
  };
  try {
    const file = canonical(netlist);
    const name = basename(file);
    if (!netlistName.test(extname(name)) || skippedName.test(name) || !/^[\w. -]+$/.test(name) || !lstatSync(file).isFile()) {
      throw new CliError("Select a regular .net, .netlist or .kicad_net text export.");
    }
    const content = read(file, NETLIST_BYTES);
    walk(canonical(firmware));
    if (!files.length) throw new CliError("No C/C++/Arduino source files found in the firmware folder.");
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { netlist: content, firmware: files, parts, mcu_ref: mcu };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the selected netlist or firmware folder.");
  }
}

async function verify(call, values) {
  const id = orderKeyPattern.exec(values.key ?? "")?.[1];
  if (!id) throw new CliError("Verify requires the signed Order key in --key.");
  const { netlist, firmware, parts, mcu_ref: mcu } = checkInput(values);
  let fp;
  try { fp = fingerprint({ netlist, firmware, parts, mcu }); }
  catch { throw new CliError("Could not read the KiCad netlist; verify needs a KiCad S-expression netlist export."); }

  const query = new URLSearchParams({ netlist_hash: fp.netlist, firmware_hash: fp.firmware, mapping_hash: fp.mapping });
  const reply = await call(`/orderkey/${id}/verify?${query}`, undefined, 120_000, values.key);
  const data = reply.data;
  const publicText = (value) => text(value)?.replaceAll(values.key, "[redacted]") ?? null;
  const local = { key_id: id, design_hash: fp.design_hash };
  const scope = "Firmware and wiring agree with the datasheet in simulation. This does not verify Gerbers or physical hardware.";
  if (data?.id === id && data.design_hash === fp.design_hash) {
    if (reply.status === 200 && data.status === "valid") {
      return output(0, "Valid Order key for the checked design inputs.", { ...local, status: "valid", pass_means: scope }, [scope, `Design hash: ${fp.design_hash}`]);
    }
    if (reply.status === 409 && data.status === "changed" && Array.isArray(data.changed) && data.changed.every((item) => typeof item === "string")) {
      const changed = data.changed.map(publicText).filter(Boolean);
      return output(1, "Design changed since it passed; re-run the check.", { ...local, status: "changed", changed }, [`Changed: ${changed.join("; ")}`]);
    }
  }
  if (reply.status === 410 && data?.id === id && data.status === "revoked") {
    const reason = publicText(data.reason);
    return output(1, "Order key revoked; re-run the check.", { ...local, status: "revoked", reason }, [reason]);
  }
  // Do not echo an unexpected response or reflect the submitted key in output.
  return output(2, `Cannot verify: unexpected or refused API response (HTTP ${reply.status}).`, { http_status: reply.status });
}

async function runCheck(call, values) {
  const withKey = values["order-key"] === true;
  const reply = await call(withKey ? "/orderkey" : "/check", checkInput(values), 280_000);
  if (reply.status === 404) return output(2, "Cannot judge: requested check is not on this server yet.", { http_status: 404 });
  if (reply.status === 402) return payment(reply.data);
  if (reply.status !== 200) return apiError(reply);
  const { id, check, ledger, order_key, design_hash } = reply.data ?? {};
  const summary = text(check?.summary);
  const code = ["contact", "no_contact", "cannot_judge"].indexOf(check?.verdict);
  if (code < 0 || !summary) throw new CliError("Invalid board check verdict.");
  const details = { status: check.verdict, check_id: id, result: check, ledger };
  const links = Array.isArray(check.board?.parts) ? new Set(check.board.parts.map((part) => safeLink(part?.datasheet_url)).filter(Boolean)) : [];
  const lines = [billing(ledger), ...[...links].map((link) => `Datasheet: ${link}`)];
  if (withKey && code === 0) {
    const signed = typeof order_key?.key === "string" && orderKeyPattern.exec(order_key.key);
    if (!signed || signed[1] !== order_key.id || typeof design_hash !== "string" || !sha256Pattern.test(design_hash) || order_key.design_hash !== design_hash) {
      return output(2, "Cannot gate: check reported contact but did not return a matching Order key.", { ...details, status: "cannot_judge" }, lines);
    }
    const passed = { id: order_key.id, key: order_key.key, design_hash };
    return output(0, summary, { ...details, design_hash, order_key: passed }, [...lines, `Order key: ${passed.key}`, `Design hash: ${design_hash}`]);
  }
  return output(code, summary, details, lines);
}

async function main() {
  const { command, mpn, values } = parse();
  if (command === "help") {
    if (json) console.log(JSON.stringify({ usage }));
    else console.log(usage);
    return;
  }
  const call = apiClient();
  if (command === "kit") return runKit(call, mpn, values.break);
  if (command === "verify") return verify(call, values);
  if (command === "check") return runCheck(call, values);
  const reply = command === "buy" ? await call("/topup", {}) : await call("/balance");
  if (reply.status === 402) return payment(reply.data);
  if (reply.status !== 200) return apiError(reply);
  if (command === "buy") return payment(reply.data, true);
  const balance = credits(reply.data?.balance);
  if (balance === null) throw new CliError("CIRCUIT ENGINE returned no numeric balance.");
  output(0, `Balance: ${balance} credits.`, { status: "ok", balance, unit: "credits" });
}

try { await main(); }
catch (error) { output(2, `Cannot judge: ${error instanceof CliError ? error.message : "CIRCUIT ENGINE CLI failed."}`); }
