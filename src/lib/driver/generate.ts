// Spec -> library files, written by an LLM that is never told which part this is.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeneratorReceipt } from "../kit/provenance";
import { runTool } from "../run-tool";
import { apiLlm, DEFAULT_LLM_TIMEOUT_MS } from "./llm-api";
import { verdaLlm } from "./llm-verda";
import { bytesHex, hex, type Spec } from "./spec";

/** Backends can report an actual response receipt; untagged commands and test doubles still return plain text. */
export type Generate = (prompt: string, onReceipt?: (receipt: GeneratorReceipt) => void) => Promise<string>;

export const DEFAULT_LLM_CMD = "claude -p --model claude-sonnet-5-5 --max-turns 1";

export function llmBackend(env: Record<string, string | undefined> = process.env): "api" | "verda" | "command" | "default" {
  if (env.DRIVER_LLM === "verda") return "verda";
  if (env.DRIVER_LLM === "api" || (!env.DRIVER_LLM_CMD?.trim() && env.ANTHROPIC_API_KEY?.trim())) return "api";
  return env.DRIVER_LLM_CMD?.trim() ? "command" : "default";
}

export function defaultLlm(env: Record<string, string | undefined> = process.env): Generate {
  const backend = llmBackend(env);
  if (backend === "verda") return verdaLlm({ env });
  return backend === "api" ? apiLlm({ env }) : commandLlm(env.DRIVER_LLM_CMD?.trim() || DEFAULT_LLM_CMD);
}

export function commandLlm(command = process.env.DRIVER_LLM_CMD?.trim() || DEFAULT_LLM_CMD, timeoutMs = DEFAULT_LLM_TIMEOUT_MS): Generate {
  return async (prompt) => {
    // An empty directory: the model gets the prompt and nothing else to read.
    const cwd = mkdtempSync(join(tmpdir(), "driver-llm-"));
    try {
      const result = await runTool("generate driver (command)", "sh", ["-c", command], { cwd, timeoutMs, stdin: prompt, captureStderr: false });
      if (result.code === 0 && result.output.trim()) return result.output;
      if (result.code === 0) throw new Error("LLM command returned no text");
      throw new Error(result.code === null ? "LLM command was terminated" : `LLM command exited with ${result.code}`);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  };
}

export interface LibraryFile {
  path: string;
  content: string;
}

export const REQUIRED_FILES = ["DeviceX.h", "DeviceX.cpp", "examples/Basic/Basic.ino", "README.md"];

/** Removes the part number, its family spellings and the manufacturer from any text sent to the model. */
export function scrubber(spec: Pick<Spec, "mpn" | "manufacturer">): (text: string) => string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mpn = spec.mpn.trim();
  const core = mpn.match(/^[A-Za-z]+[-_ ]?\d+/)?.[0] ?? mpn; // "MMC5603" of "MMC5603NJ"
  const patterns = [escape(mpn)];
  for (const name of new Set([mpn, core])) {
    const loose = name.split("").map(escape).join("[-_ ]?");
    patterns.push(loose);
    // Family spellings: last one or two characters replaced (SHT4x, HDC302x, TMP11x).
    if (name.length >= 5) patterns.push(`${name.slice(0, -1).split("").map(escape).join("[-_ ]?")}[0-9A-Za-z]`);
    if (name.length >= 6) patterns.push(`${name.slice(0, -2).split("").map(escape).join("[-_ ]?")}[xX]{2}`);
  }
  const maker = spec.manufacturer?.trim().split(/\s+/)[0];
  if (maker && maker.length >= 2) patterns.push(`\\b${escape(maker)}\\b`);
  const pattern = new RegExp(`(${patterns.join("|")})[A-Za-z0-9-]*`, "gi");
  return (text) => text.replace(pattern, "DEVICE_X");
}

/** The spec as the model sees it: agreed facts only, hex where a datasheet uses hex, no URLs, no part name. */
export function specForPrompt(spec: Spec): string {
  const view = {
    device: "DEVICE_X",
    bus: spec.bus,
    i2c_addresses: spec.i2c_addresses.map((a) => hex(a)),
    protocol: spec.protocol,
    register_width_bits: spec.register_width_bits,
    multi_byte_lsb_first: spec.lsb_first,
    supply_v: spec.supply,
    timings: spec.timings,
    start_writes: spec.start_writes?.map((w) => ({ register: hex(w.register), mask: hex(w.mask), value: hex(w.value), purpose: w.purpose })) ?? "unknown",
    crc: spec.crc
      ? { width_bits: 8, polynomial: hex(spec.crc.polynomial), init: hex(spec.crc.init), xor_out: hex(spec.crc.xor_out), covers: "each data word of a response; one CRC byte follows the word" }
      : spec.crc_known ? "none" : "unknown",
    registers: spec.registers.map((r) => ({
      name: r.name, address: hex(r.address), width_bits: r.width_bits, access: r.access,
      reset_value: r.reset_value === null ? null : hex(r.reset_value, r.width_bits / 4),
      bit_fields: r.bit_fields,
    })),
    commands: spec.commands.map((c) => ({ name: c.name, code: `0x${bytesHex(c.code)}`, code_bytes: c.code.length, response_bytes: c.response_bytes, max_duration_ms: c.max_duration_ms })),
    measurements: spec.measurements.map((m) => ({
      id: m.id, quantity: m.quantity, unit: m.unit,
      source: m.source.command ? { command: m.source.command.length ? `0x${bytesHex(m.source.command)}` : "any command that returns a measurement frame" } : { register: hex(m.source.register!) },
      byte_offset: m.byte_offset, n_bytes: m.n_bytes, lsb_first: m.lsb_first,
      field_msb: m.field_msb, field_lsb: m.field_lsb, signed: m.signed, conversion: m.conversion,
    })),
    worked_examples: spec.worked_examples.map((e) => ({ measurement: e.measurement_id, raw_word: e.raw_hex, expected_value: e.expected_value, unit: e.unit })),
  };
  return scrubber(spec)(JSON.stringify(view, null, 1));
}

const RULES = (spec: Spec) => `You write an I2C driver library for the Arduino framework on ESP32, for a device called DEVICE_X.
Everything known about DEVICE_X is the SPEC JSON at the end: facts read from its datasheet. Do not guess which real
part it is and do not use knowledge of any real part. Where the spec is silent, do the simplest thing that
is consistent with the spec.

API contract (a test harness compiles and links against exactly this):
- Files: DeviceX.h, DeviceX.cpp, examples/Basic/Basic.ino, README.md.
- class DeviceX with a default constructor and these public methods:
    bool begin(TwoWire &wire = Wire, uint8_t address = ${spec.i2c_addresses.length ? hex(spec.i2c_addresses[0]) : "0x00"});
${spec.measurements.map((m) => `    bool read_${m.id}(float &value);   // ${m.quantity} in ${m.unit}`).join("\n") || "    (the spec lists no measurements: provide bool readRegister(uint8_t reg, uint16_t &value) only)"}
- begin() does not call wire.begin() (the sketch does). It returns false when the device does not acknowledge
  its address (beginTransmission + endTransmission != 0) or any required write fails. It performs the
  spec's start_writes (read-modify-write of only the masked bits is not needed: write the reset value with the
  masked bits changed).
- Each read_<id>() performs one complete measurement and conversion and returns true with the value in the
  stated unit. It returns false on any bus error: NACK, fewer bytes than requested, CRC mismatch.

Bus rules:
- protocol "register_pointer": to read a register, beginTransmission, write the register address byte,
  endTransmission, then requestFrom the register's bytes. To write, send the address byte followed by the data bytes.
- protocol "command": beginTransmission, write the command byte(s), endTransmission, delay for the command's
  max_duration_ms rounded up plus 1 ms, then requestFrom response_bytes.
- byte_offset/n_bytes locate a measurement's raw word; lsb_first gives its byte order; field_msb..field_lsb is
  the value inside that word (bit 0 = least significant bit of the word); sign-extend when signed is true.
- When the spec has a crc, verify the CRC byte that follows each data word and fail on mismatch.
- Respect every timing in the spec with delay(): after a command, and after any register write that
  configures or starts a measurement wait at least conversion_time_ms (rounded up plus 1 ms) before reading
  data. Never poll status or ready bits, never loop without a bound.
- Apply the conversion exactly as given (linear: value = field * scale_numerator / scale_denominator + offset),
  in float or double arithmetic.

Code rules:
- Include only <Arduino.h> and <Wire.h>. No String, no Serial inside the library, no dynamic allocation, no
  other libraries. Use only these TwoWire methods: beginTransmission, write(uint8_t), endTransmission(),
  requestFrom(uint8_t address, uint8_t count), available, read.
- The example sketch calls Wire.begin(), begin(), then prints every measurement once a second with Serial.
- README.md: what the library does, ESP32 wiring (SDA GPIO21, SCL GPIO22, supply within the spec's range, GND),
  usage, and the spec facts the code relies on (address, registers or commands, timings, conversion).
  Call the device DEVICE_X.

Output format, exactly, with nothing before, between or after the files and no markdown fences around them:
=== FILE: DeviceX.h ===
<content>
=== END FILE ===
(and so on for each of the four files)`;

export function buildPrompt(spec: Spec, repair?: { files: LibraryFile[]; feedback: string }): string {
  const scrub = scrubber(spec);
  let prompt = RULES(spec);
  if (repair) {
    prompt += `\n\nYour previous attempt failed the checks below. Return all four files again, corrected.\n\nCHECK OUTPUT:\n${scrub(repair.feedback)}\n\nPREVIOUS FILES:\n`;
    prompt += scrub(repair.files.map((f) => `=== FILE: ${f.path} ===\n${f.content}\n=== END FILE ===`).join("\n"));
  }
  prompt += `\n\nSPEC:\n${specForPrompt(spec)}\n`;
  return prompt;
}

/** True when the prompt names the part: the run is then not a test of "no memory". */
export function leaksPartName(prompt: string, mpn: string): boolean {
  const flat = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  return flat(prompt).includes(flat(mpn));
}

export function parseFiles(output: string): LibraryFile[] {
  const files: LibraryFile[] = [];
  const pattern = /=== FILE: (.+?) ===\r?\n([\s\S]*?)\r?\n=== END FILE ===/g;
  for (const match of output.matchAll(pattern)) {
    const path = match[1].trim().replace(/^\.?\//, "");
    if (path.includes("..") || path.startsWith("/")) continue;
    let content = match[2];
    const fenced = content.match(/^```[a-z+]*\r?\n([\s\S]*?)\r?\n```\s*$/);
    if (fenced) content = fenced[1];
    files.push({ path, content: `${content}\n` });
  }
  return files;
}

/** README as shipped: the real part name, plus the cited facts written from the spec, not by the model. */
export function finishReadme(readme: string, spec: Spec): string {
  const lines = [
    readme.replace(/DEVICE_X/g, spec.mpn).trimEnd(),
    "",
    "## Datasheet facts this driver was built from",
    "",
    `Source: ${spec.datasheet_url}${spec.datasheet_revision ? ` (${spec.datasheet_revision})` : ""}, read ${spec.fetched_at.slice(0, 10)}.`,
    "Each fact was extracted at least twice and kept only when two runs agreed.",
    "",
    `- I2C address: ${spec.i2c_addresses.map((a) => hex(a)).join(", ") || "not agreed"}`,
    `- Supply: ${spec.supply.min_v ?? "?"} V to ${spec.supply.max_v ?? "?"} V`,
    `- Conversion time: ${spec.timings.conversion_time_ms ?? "not agreed"} ms`,
    ...spec.measurements.map((m) =>
      `- ${m.quantity} [${m.unit}]: ${m.source.command ? `command 0x${bytesHex(m.source.command)}` : `register ${hex(m.source.register!)}`}, ${m.n_bytes} byte(s), bits ${m.field_msb}..${m.field_lsb}, ${
        m.conversion.linear ? `value = raw * ${m.conversion.scale_numerator} / ${m.conversion.scale_denominator} + ${m.conversion.offset}` : m.conversion.formula
      }`,
    ),
    ...spec.worked_examples.map((e) => `- Datasheet example: ${e.measurement_id} raw ${e.raw_hex} = ${e.expected_value} ${e.unit}`),
    `- Facts the runs did not agree on (not used): ${spec.facts.disputed}`,
    "",
  ];
  return lines.join("\n");
}
