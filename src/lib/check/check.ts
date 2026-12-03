// FirstAck check: the customer's own netlist and own firmware, run together.
// board.ts reads the netlist against the stored datasheet facts; firmware.ts runs the sketch on the bus that
// netlist configures; this file joins the two into a verdict and findings.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { hex } from "../driver/spec";
import { analyseBoard, type BoardView, type Finding, type Mapping, type PartBoard } from "./board";
import { loadFacts, storedParts, type PartFacts } from "./facts";
import { pioBuild, runOnHost, LOOP_PASSES, type ExampleResult, type HostRun, type ModelPlan, type TargetBuild, type Transaction } from "./firmware";
import { SUPPORTED_MODULES } from "./mcu";
import { parseNetlist, shortNet, type Netlist } from "./netlist";
import { isSource, scanFirmware, whereAddress, type FirmwareScan, type FwFile } from "./scan";

export type Verdict = "contact" | "no_contact" | "cannot_judge";

export const LIMITS = { netlist_bytes: 2_000_000, firmware_files: 60, firmware_file_bytes: 300_000, firmware_total_bytes: 1_500_000, parts: 8 };

export const PROVES =
  "The firmware was compiled for the host and run natively against a sensor model built from our reading of the datasheet, on an I2C bus configured from this netlist: address from the strap pins, dead without pull-ups or power, SDA and SCL on the GPIOs the netlist wires.";
export const DOES_NOT_PROVE =
  "Nothing about real silicon, the layout, footprints, analog behaviour, timing beyond the modelled conversion time, or the ESP32 binary itself (it is built, not executed). The sensor model and the checks share one datasheet reading.";

export interface CheckInput {
  netlist: string;
  firmware: FwFile[];
  parts: Mapping[];
  mcu?: string;
  /** Where the stored kits are (default out/kit). */
  kitRoot?: string;
  /** The job's own work directory: everything is compiled and run under it. */
  workDir: string;
  /** Also build for the ESP32 with PlatformIO when the toolchain is here (default true). */
  pio?: boolean;
}

export interface CheckResult {
  verdict: Verdict;
  /** One sentence. */
  summary: string;
  findings: Finding[];
  /** What is missing to judge; non-empty only with verdict cannot_judge. */
  cannot_judge: string[];
  board: {
    mcu: { ref: string; module: string; supply: { pin: string; net: string; volts: number | null; from: string }[] } | null;
    parts: {
      ref: string; mpn: string; facts_from: string; datasheet_url: string; address: string | null; straps: string;
      sda: { net: string; gpio: number | null }; scl: { net: string; gpio: number | null };
      pullups: { sda: string[]; scl: string[] }; decoupling: string[]; supply: { pin: string; net: string; volts: number | null; from: string }[];
    }[];
  };
  firmware: {
    files: string[];
    /** "run": compiled for the host and executed. "read": only read as text. */
    host: "run" | "read";
    host_detail: string;
    sandbox: string;
    target_build: TargetBuild;
    wire_begin: { sda: number | null; scl: number | null; explicit: boolean; from: string; where: string | null } | null;
    addresses: { address: string; ack: boolean; where: string | null }[];
    transactions: Transaction[];
    serial: string[];
  };
  examples: { decoded: number; total: number; text: string; results: ExampleResult[] };
  proves: string;
  does_not_prove: string;
  supported: { mcu_modules: string[]; parts: string[] };
  seconds: number;
}

/** Source files of a firmware directory (Arduino sketch or PlatformIO project), within the upload limits. */
export function readFirmwareDir(dir: string): FwFile[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const out: FwFile[] = [];
  const walk = (current: string, depth: number) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "build") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory() && depth < 5) walk(path, depth + 1);
      else if (entry.isFile() && isSource(entry.name)) out.push({ path: relative(dir, path).split("\\").join("/"), content: readFileSync(path, "utf8") });
    }
  };
  walk(dir, 0);
  return out;
}

/** Why an upload is refused, or null. */
export function overLimit(input: Pick<CheckInput, "netlist" | "firmware" | "parts">): string | null {
  if (Buffer.byteLength(input.netlist) > LIMITS.netlist_bytes) return `the netlist is larger than ${LIMITS.netlist_bytes / 1e6} MB`;
  if (input.firmware.length > LIMITS.firmware_files) return `more than ${LIMITS.firmware_files} firmware files`;
  if (input.firmware.some((file) => Buffer.byteLength(file.content) > LIMITS.firmware_file_bytes)) return `a firmware file is larger than ${LIMITS.firmware_file_bytes / 1000} kB`;
  if (input.firmware.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0) > LIMITS.firmware_total_bytes) return `the firmware is larger than ${LIMITS.firmware_total_bytes / 1e6} MB in total`;
  if (input.parts.length > LIMITS.parts) return `more than ${LIMITS.parts} mapped parts`;
  return null;
}

const gp = (n: number | null) => (n === null ? "an unknown pin" : `GPIO${n}`);

function firmwareFindings(view: BoardView, scan: FirmwareScan, host: HostRun, files: FwFile[]): { findings: Finding[]; begin: CheckResult["firmware"]["wire_begin"]; tried: { address: number; ack: boolean; where: string | null }[] } {
  const findings: Finding[] = [];
  const mcu = view.mcu!;
  const first = view.parts[0];
  const ran = host.trace?.begin ?? null;
  const begin: CheckResult["firmware"]["wire_begin"] = ran
    ? { sda: ran.sda, scl: ran.scl, explicit: ran.explicit, from: "recorded when the firmware ran", where: scan.begin?.where ?? null }
    : scan.begin
      ? { sda: scan.begin.sda, scl: scan.begin.scl, explicit: !scan.begin.default_pins, from: "read from the source", where: scan.begin.where }
      : null;
  const where = begin?.where ? [begin.where] : [];
  const busEvidence = (part: PartBoard) => ({
    refs: [mcu.ref, part.ref],
    pins: [`${part.ref}.${part.sda!.pin} (${part.sda!.name})`, `${part.ref}.${part.scl!.pin} (${part.scl!.name})`],
    nets: [shortNet(part.sda!.net), shortNet(part.scl!.net)],
  });
  const wired = first.sda_gpio !== null && first.scl_gpio !== null;

  if (!begin && (host.ran || scan.uses_wire)) {
    findings.push({ id: "wire_not_begun", severity: "error", what: `The firmware never calls Wire.begin()${host.ran ? ` in setup() or ${LOOP_PASSES} loop() passes` : ""}: the bus is never opened.`, netlist_evidence: busEvidence(first), firmware_evidence: [], datasheet: null, fix: `Call Wire.begin(${first.sda_gpio ?? "SDA"}, ${first.scl_gpio ?? "SCL"}) in setup().` });
  } else if (begin && (begin.sda === null || begin.scl === null)) {
    // only possible when read, not run
  } else if (begin && wired && (begin.sda !== first.sda_gpio || begin.scl !== first.scl_gpio)) {
    const call = begin.explicit ? `opens I2C with SDA on ${gp(begin.sda)} and SCL on ${gp(begin.scl)}` : `calls Wire.begin() without pins, which on ${mcu.module.label} opens SDA on ${gp(begin.sda)} and SCL on ${gp(begin.scl)} (the Arduino default)`;
    const crossed = begin.sda === first.scl_gpio && begin.scl === first.sda_gpio;
    findings.push({
      id: crossed ? "bus_lines_swapped" : "bus_pins_mismatch", severity: "error",
      what: crossed
        ? `Firmware ${call}. On this board ${gp(begin.sda)} goes to ${first.ref}'s SCL pin and ${gp(begin.scl)} to its SDA pin: the two lines are exchanged.`
        : `Firmware ${call}. On this board ${first.ref}'s SDA is on ${gp(first.sda_gpio)} and SCL on ${gp(first.scl_gpio)}.`,
      netlist_evidence: busEvidence(first), firmware_evidence: where, datasheet: begin.explicit ? null : { url: mcu.module.arduino.source },
      fix: crossed ? `Exchange the two nets at ${first.ref} (or, if the board is made, call Wire.begin(${first.sda_gpio}, ${first.scl_gpio})).` : `Call Wire.begin(${first.sda_gpio}, ${first.scl_gpio}), or move the nets to the GPIOs the firmware opens.`,
    });
  }

  // Addresses: what the firmware put on the bus (run), or names in its source (read).
  const seen = new Map<number, boolean>();
  for (const t of host.trace?.transactions ?? []) seen.set(t.address, (seen.get(t.address) ?? false) || t.ack);
  const tried = host.ran
    ? [...seen].map(([address, ack]) => ({ address, ack, where: scan.addresses.find((a) => a.address === address)?.where ?? whereAddress(files, address) }))
    : scan.addresses.map((a) => ({ address: a.address, ack: false, where: a.where }));
  const boardAddresses = view.parts.map((p) => p.address).filter((a): a is number => a !== null);
  const stray = tried.filter((t) => !boardAddresses.includes(t.address));
  for (const part of view.parts) {
    if (part.address === null) continue;
    if (tried.some((t) => t.address === part.address)) continue;
    if (!tried.length) continue;
    const others = (stray.length ? stray : tried);
    findings.push({
      id: "address_mismatch", severity: "error",
      what: `Firmware calls ${others.map((t) => hex(t.address)).join(", ")}. On this board ${part.strap_text}, which selects ${hex(part.address)}.`,
      netlist_evidence: { refs: [part.ref], pins: part.straps.map((s) => `${part.ref} ${s.pin}`), nets: part.straps.map((s) => shortNet(s.net)) },
      firmware_evidence: others.flatMap((t) => (t.where ? [t.where] : [])), datasheet: { url: part.datasheet_url },
      fix: `Use ${hex(part.address)} in the firmware, or strap ${part.straps.map((s) => s.pin).join(", ") || "the address pins"} for ${others.map((t) => hex(t.address)).join(" / ")}.`,
    });
  }
  if (host.ran && !tried.length && begin) {
    findings.push({ id: "no_bus_traffic", severity: "error", what: `The firmware put no address on the I2C bus in setup() and ${LOOP_PASSES} loop() passes.`, netlist_evidence: busEvidence(first), firmware_evidence: where, datasheet: null, fix: "Check that the code that talks to the sensor is reached." });
  }
  return { findings, begin, tried };
}

const order: Record<Finding["severity"], number> = { error: 0, warning: 1, info: 2 };

export async function runCheck(input: CheckInput): Promise<CheckResult> {
  const started = Date.now();
  const supported = { mcu_modules: SUPPORTED_MODULES, parts: storedParts(input.kitRoot) };
  const skipped: TargetBuild = { ok: null, board: "", detail: "not run", seconds: 0 };
  const base = (verdict: Verdict, summary: string, cannot: string[], extra: Partial<CheckResult> = {}): CheckResult => ({
    verdict, summary, findings: [], cannot_judge: cannot, board: { mcu: null, parts: [] },
    firmware: { files: input.firmware.map((f) => f.path), host: "read", host_detail: "not run", sandbox: "not used", target_build: skipped, wire_begin: null, addresses: [], transactions: [], serial: [] },
    examples: { decoded: 0, total: 0, text: "could not observe a decoded value", results: [] },
    proves: PROVES, does_not_prove: DOES_NOT_PROVE, supported, seconds: (Date.now() - started) / 1000, ...extra,
  });
  const cannot = (reasons: string[], extra: Partial<CheckResult> = {}) => base("cannot_judge", `Cannot judge: ${reasons[0]}.`, reasons, extra);

  const limit = overLimit(input);
  if (limit) return cannot([limit]);
  let netlist: Netlist;
  try {
    netlist = parseNetlist(input.netlist);
  } catch (error) {
    return cannot([`the netlist could not be read (${error instanceof Error ? error.message : String(error)})`]);
  }
  const factsByMpn = new Map<string, PartFacts>();
  const view = analyseBoard(netlist, input.parts, input.mcu, (mpn) => {
    const found = loadFacts(mpn, input.kitRoot);
    if (found.ok) factsByMpn.set(mpn, found.facts);
    return found.ok ? found : { ok: false, missing: `${found.missing}. Parts we hold facts for: ${supported.parts.join(", ") || "none on this machine"}` };
  });
  const board: CheckResult["board"] = {
    mcu: view.mcu ? { ref: view.mcu.ref, module: view.mcu.module.label, supply: view.mcu.supply } : null,
    parts: view.parts.map((p) => ({
      ref: p.ref, mpn: p.mpn, facts_from: `stored kit ${p.facts_mpn}`, datasheet_url: p.datasheet_url, address: p.address === null ? null : hex(p.address), straps: p.strap_text,
      sda: { net: shortNet(p.sda!.net), gpio: p.sda_gpio }, scl: { net: shortNet(p.scl!.net), gpio: p.scl_gpio },
      pullups: { sda: p.pullups.sda.map((r) => `${r.ref} ${r.text} to ${shortNet(r.rail)}`), scl: p.pullups.scl.map((r) => `${r.ref} ${r.text} to ${shortNet(r.rail)}`) },
      decoupling: p.decoupling.map((c) => `${c.ref} ${c.text}`), supply: p.supply,
    })),
  };
  if (view.cannot_judge.length || !view.mcu || !view.parts.length) return cannot(view.cannot_judge.length ? view.cannot_judge : ["no part could be analysed"], { board });
  const sources = input.firmware.filter((file) => isSource(file.path));
  if (!sources.length) return cannot(["no firmware source files were given (.ino, .cpp, .h)"], { board });

  const mcu = view.mcu.module;
  const scan = scanFirmware(sources, mcu.arduino);
  const plans: ModelPlan[] = view.parts.map((part) => {
    const facts = factsByMpn.get(part.mpn)!;
    const ids = new Set(facts.spec.measurements.map((m) => m.id));
    return { part, facts, examples: facts.spec.worked_examples.filter((e) => ids.has(e.measurement_id)) };
  });
  const [host, target] = await Promise.all([runOnHost(input.workDir, sources, plans, mcu), input.pio === false ? Promise.resolve({ ...skipped, board: mcu.pio_board, detail: "not run (switched off for this run)" }) : pioBuild(input.workDir, sources, mcu)]);

  const fw = firmwareFindings(view, scan, host, sources);
  const findings = [...view.findings, ...fw.findings];
  if (target.ok === false) findings.push({ id: "target_build_failed", severity: "error", what: `The firmware does not build for ${target.board} (${mcu.label}) with PlatformIO.`, netlist_evidence: { refs: [view.mcu.ref], pins: [], nets: [] }, firmware_evidence: [], datasheet: null, fix: target.detail });

  // Worked examples, as decoded by their firmware.
  const total = host.examples.length;
  const decoded = host.examples.filter((e) => e.decoded).length;
  const contactMade = host.ran && view.parts.every((part) => part.address !== null && (host.trace?.transactions ?? []).some((t) => t.address === part.address && t.ack && t.direction === "R" && t.bytes));
  const examplesText = !host.ran ? "not run" : !contactMade ? "could not observe a decoded value" : !total ? "the stored facts hold no worked example for this part" : decoded > 0 || host.observed_value ? `decoded ${decoded} of ${total} worked examples` : "could not observe a decoded value";
  if (host.ran && contactMade && total > 0 && decoded < total && host.observed_value) {
    const miss = host.examples.filter((e) => !e.decoded).slice(0, 3);
    findings.push({
      id: "decode_mismatch", severity: "warning",
      what: `The firmware reached the part but its printed values match ${decoded} of ${total} datasheet examples; not found: ${miss.map((e) => `${e.raw_hex} = ${e.expected}`).join(", ")}${total - decoded > miss.length ? ", ..." : ""}.`,
      netlist_evidence: { refs: view.parts.map((p) => p.ref), pins: [], nets: [] }, firmware_evidence: [], datasheet: { url: view.parts[0].datasheet_url },
      fix: "Compare the conversion in the firmware with the datasheet's worked examples (byte order, sign, scale).",
    });
  }
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  const errors = findings.filter((f) => f.severity === "error");
  const firmware: CheckResult["firmware"] = {
    files: sources.map((f) => f.path), host: host.ran ? "run" : "read",
    host_detail: host.ran ? `compiled for the host and run: ${host.trace?.ended ?? "ended"} (${1 + total} run${total ? "s" : ""})` : `read, not run: ${host.reason}`,
    sandbox: host.sandbox, target_build: target, wire_begin: fw.begin,
    addresses: fw.tried.map((t) => ({ address: hex(t.address), ack: t.ack, where: t.where })),
    transactions: (host.trace?.transactions ?? []).slice(0, 40), serial: (host.trace?.serial ?? []).slice(0, 30).map((l) => l.text),
  };
  const result = (verdict: Verdict, summary: string, reasons: string[] = []): CheckResult =>
    base(verdict, summary, reasons, { findings, board, firmware, examples: { decoded, total, text: examplesText, results: host.examples }, seconds: Math.round((Date.now() - started) / 100) / 10 });

  if (errors.length) return result("no_contact", `No contact: ${errors[0].what}`);
  if (!host.ran) {
    const readable = scan.begin && scan.begin.sda !== null && scan.begin.scl !== null && scan.addresses.length > 0;
    return result("cannot_judge", `Cannot judge: the firmware could not be run (${host.reason})${readable ? "; reading it found no disagreement with the netlist, which is not a run" : ""}.`, [`the firmware could not be run: ${host.reason}`]);
  }
  if (!contactMade) {
    const part = view.parts.find((p) => !(host.trace?.transactions ?? []).some((t) => t.address === p.address && t.ack && t.direction === "R" && t.bytes))!;
    findings.unshift({ id: "no_data_read", severity: "error", what: `The firmware addressed ${part.ref} at ${hex(part.address!)} but never read data back from it${host.trace?.finished ? "" : " (the run did not finish)"}.`, netlist_evidence: { refs: [part.ref], pins: [], nets: [] }, firmware_evidence: [], datasheet: { url: part.datasheet_url }, fix: "Check the register or command sequence against the datasheet." });
    return result("no_contact", `No contact: ${findings[0].what}`);
  }
  const p = view.parts[0];
  const warnings = findings.filter((f) => f.severity === "warning").length;
  return result("contact", `Contact: the firmware reached ${view.parts.map((x) => `${x.ref} at ${hex(x.address!)}`).join(" and ")} on ${gp(p.sda_gpio)}/${gp(p.scl_gpio)} in simulation; ${examplesText}${warnings ? `; ${warnings} warning${warnings > 1 ? "s" : ""}` : ""}.`);
}

export const exitCode = (verdict: Verdict) => (verdict === "contact" ? 0 : verdict === "no_contact" ? 1 : 2);

/** The readable form. */
export function renderText(r: CheckResult): string {
  const lines: string[] = [`CIRCUIT ENGINE check: ${r.verdict.toUpperCase().replace("_", " ")}`, r.summary, ""];
  if (r.board.mcu) lines.push(`MCU   ${r.board.mcu.ref} ${r.board.mcu.module}${r.board.mcu.supply.map((s) => `, ${s.pin} on ${shortNet(s.net)}${s.volts !== null ? ` (${s.volts} V, from ${s.from})` : ""}`).join("")}`);
  for (const p of r.board.parts) {
    lines.push(`Part  ${p.ref} ${p.mpn} (facts: ${p.facts_from}, ${p.datasheet_url})`);
    lines.push(`      address ${p.address ?? "undefined"} (${p.straps}); SDA net ${p.sda.net} -> ${gp(p.sda.gpio)}, SCL net ${p.scl.net} -> ${gp(p.scl.gpio)}`);
    lines.push(`      pull-ups SDA: ${p.pullups.sda.join(", ") || "none"}; SCL: ${p.pullups.scl.join(", ") || "none"}; decoupling: ${p.decoupling.join(", ") || "none"}`);
    for (const s of p.supply) lines.push(`      ${s.pin} on ${shortNet(s.net)}${s.volts !== null ? `: ${s.volts} V, inferred from ${s.from}` : `: ${s.from}`}`);
  }
  if (r.firmware.files.length) {
    lines.push(`Firmware  ${r.firmware.host_detail}`);
    lines.push(`      ESP32 build: ${r.firmware.target_build.detail}`);
    if (r.firmware.wire_begin) lines.push(`      Wire.begin: SDA ${gp(r.firmware.wire_begin.sda)}, SCL ${gp(r.firmware.wire_begin.scl)} (${r.firmware.wire_begin.explicit ? "explicit" : "the variant's default"}; ${r.firmware.wire_begin.from}${r.firmware.wire_begin.where ? `, ${r.firmware.wire_begin.where}` : ""})`);
    if (r.firmware.addresses.length) lines.push(`      addresses on the bus: ${r.firmware.addresses.map((a) => `${a.address} ${r.firmware.host === "run" ? (a.ack ? "ACK" : "NACK") : "(read)"}${a.where ? ` [${a.where}]` : ""}`).join(", ")}`);
    if (r.firmware.host === "run") lines.push(`      worked examples: ${r.examples.text}`);
    for (const text of r.firmware.serial.slice(0, 4)) lines.push(`      serial> ${text}`);
  }
  if (r.findings.length) lines.push("", "Findings");
  r.findings.forEach((f, i) => {
    lines.push(`${i + 1}. [${f.severity}] ${f.id}: ${f.what}`);
    const ev = [f.netlist_evidence.pins.join(", ") || f.netlist_evidence.refs.join(", "), f.netlist_evidence.nets.length ? `nets ${f.netlist_evidence.nets.join(", ")}` : ""].filter(Boolean).join("; ");
    if (ev) lines.push(`   netlist: ${ev}`);
    if (f.firmware_evidence.length) lines.push(`   firmware: ${f.firmware_evidence.join(", ")}`);
    if (f.datasheet) lines.push(`   source: ${f.datasheet.url}${f.datasheet.page ? ` p. ${f.datasheet.page}` : ""}`);
    lines.push(`   fix: ${f.fix}`);
  });
  if (r.cannot_judge.length) lines.push("", "Missing to judge:", ...r.cannot_judge.map((c) => `- ${c}`), `Supported MCU modules: ${r.supported.mcu_modules.join(", ")}. Parts with stored facts: ${r.supported.parts.join(", ") || "none"}.`);
  lines.push("", `Shows: ${r.proves}`, `Does not show: ${r.does_not_prove}`);
  return lines.join("\n");
}
