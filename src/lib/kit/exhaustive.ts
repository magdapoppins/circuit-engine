// The whole raw range of every agreed two-byte linear measurement, through the driver on the simulated bus, against
// an independent evaluation of the agreed conversion. Used offline (scripts/exhaustive.ts) and by the kit when a
// datasheet prints only one worked example (kit.ts: "1 datasheet example + formula check").
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryFile } from "../driver/generate";
import { hostTestFiles } from "../driver/model";
import type { Spec } from "../driver/spec";
import { runTool } from "../run-tool";

const words = 65_536;
const wordCount = words.toLocaleString("en-US");

// A two-byte raw word is not necessarily a 16-bit field (TMP1075 has 4 unused bits).
export function decoderCases(spec: Spec) {
  return spec.measurements.flatMap((m, slot) => {
    if (!m.conversion.linear || m.n_bytes !== 2) return [];
    const { field_lsb: lsb, field_msb: msb, conversion: c } = m;
    const scale = c.scale_numerator / c.scale_denominator;
    if (!/^[a-zA-Z_]\w*$/.test(m.id) || !Number.isInteger(msb) || !Number.isInteger(lsb) || lsb < 0 || msb >= 16 || lsb > msb || !Number.isFinite(scale) || !Number.isFinite(c.offset)) {
      throw new Error(`Invalid 16-bit linear facts for ${m.id}`);
    }
    return [{ id: m.id, slot, divisor: 2 ** lsb, modulus: 2 ** (msb - lsb + 1), signed: m.signed, scale, offset: c.offset }];
  });
}

function prepareExhaustive(dir: string, spec: Spec, files: LibraryFile[]) {
  const cases = decoderCases(spec);
  if (!cases.length) throw new Error("No agreed two-byte linear measurements");
  const address = spec.i2c_addresses[0];
  if (!Number.isInteger(address)) throw new Error("No modeled I2C address");
  for (const file of hostTestFiles(spec, { sketchOnly: true }).files) writeFileSync(join(dir, file.path), file.content);
  for (const path of ["DeviceX.h", "DeviceX.cpp"]) {
    const file = files.find(f => f.path === path);
    if (!file) throw new Error(`Missing ${path}`);
    writeFileSync(join(dir, path), file.content);
  }
  const loops = cases.map(({ id, slot, divisor, modulus, signed, scale, offset }) => `
  {
    bool failed = false;
    for (unsigned raw = 0; raw < ${words}; ++raw) {
      Model m;
      build_model(m);
      Wire.reset();
      Wire.devices[${address}] = &m;
      g_now_us = 60000000ULL;
      m.meas[${slot}].raw = raw;
      m.load();
      DeviceX dev;
      const bool began = dev.begin();
      // The register value represents a ready conversion, not a timing test.
      g_now_us += 60000000ULL;
      float got = NAN;
      const bool read = began && dev.read_${id}(got);
      int field = (raw / ${divisor}) % ${modulus};
      if (${signed} && field >= ${modulus / 2}) field -= ${modulus};
      const double scaled = field * ${scale};
      const double offset = ${offset};
      const double expected = scaled + offset;
      const double tolerance = (std::fabs(scaled) + std::fabs(offset)) * 0x1p-21;
      if ((!read || !std::isfinite(got) || std::fabs(got - expected) > tolerance) && !failed) {
        printf("EXHAUSTIVE ${id}: first failing word 0x%04X (expected %.12g, got %.12g%s)\\n",
          raw, expected, double(got), !began ? "; begin failed" : !read ? "; read failed" : "");
        failed = true;
      }
    }
    if (!failed) puts("EXHAUSTIVE ${id}: ${wordCount} / ${wordCount} agree");
  }`).join("\n");
  writeFileSync(join(dir, "exhaustive_main.cpp"), `#define main normal_gate_main
#include "test_main.cpp"
#undef main
int main() {${loops}
  return 0;
}
`);
  return cases;
}

const compilerArgs = () => ["-n", "10", process.env.HOST_CXX || "g++", "-std=c++17", "-O1", "-I", ".", "DeviceX.cpp", "exhaustive_main.cpp", "-o", "check"];

function decodeResults(cases: ReturnType<typeof decoderCases>, output: string, buildMs: number, runMs: number) {
  const lines = output.split("\n").filter(line => line.startsWith("EXHAUSTIVE ")).map(line => line.slice(11));
  if (lines.length !== cases.length || !lines.every((line, i) => line.startsWith(`${cases[i].id}: `))) throw new Error("Incomplete native decode results");
  return { lines, pass: lines.every(line => line.endsWith(`${wordCount} / ${wordCount} agree`)), buildMs, runMs };
}

/** Synchronous entry point for the standalone offline CLI. */
export function runExhaustive(spec: Spec, files: LibraryFile[]) {
  const dir = mkdtempSync(join(tmpdir(), "firstack-exhaustive-"));
  try {
    const cases = prepareExhaustive(dir, spec, files);
    const started = performance.now();
    execFileSync("nice", compilerArgs(), { cwd: dir, timeout: 30_000, killSignal: "SIGKILL" });
    const compiled = performance.now();
    const output = execFileSync(join(dir, "check"), [], { cwd: dir, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
    return decodeResults(cases, output, compiled - started, performance.now() - compiled);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Cancellable and CPU-bounded entry point for the live kit. */
export async function runExhaustiveAsync(spec: Spec, files: LibraryFile[]) {
  const dir = mkdtempSync(join(tmpdir(), "firstack-exhaustive-"));
  try {
    const cases = prepareExhaustive(dir, spec, files);
    const compile = await runTool("compile whole-range proof", "nice", compilerArgs(), { cwd: dir, timeoutMs: 30_000 });
    if (compile.code !== 0) throw new Error("Whole-range proof did not compile");
    const run = await runTool("run whole-range proof", join(dir, "check"), [], { cwd: dir, timeoutMs: 15_000 });
    if (run.code !== 0) throw new Error("Whole-range proof did not finish");
    return decodeResults(cases, run.output, compile.seconds * 1000, run.seconds * 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
