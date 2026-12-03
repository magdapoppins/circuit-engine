// The native examples verdict is shared by the kit run and offline replay.
import { decide, MIN_EXAMPLES, type ExampleResult, type HostResult } from "../driver/gate";
import type { LibraryFile } from "../driver/generate";
import type { Spec } from "../driver/spec";
import { StageTimeout } from "../run-stage";
import { specOnBus, type BusConfig } from "./bus";
import { decoderCases, runExhaustiveAsync } from "./exhaustive";

export interface ExamplesGate {
  pass: boolean;
  reason: string;
  passed: number; total: number; results: ExampleResult[];
  /** What the pass rests on. Absent on kits made before this field and when the gate did not pass. */
  basis?: ExamplesBasis;
  /** Only with the one-example basis: the whole-raw-range check, per measurement. */
  formula_check?: { lines: string[]; measurement: string };
  /** A printed example that the agreed conversion itself contradicts: no driver can satisfy both. */
  contradiction?: string;
}

export const ONE_EXAMPLE_BASIS = "1 datasheet example + formula check";
export type ExamplesBasis = "datasheet examples" | "datasheet CRC example + formula checks" | typeof ONE_EXAMPLE_BASIS;

/**
 * The agreed conversion applied to a printed example's raw word. When the result is not the printed value, the
 * datasheet's example and the agreed decode disagree with each other, whatever the driver does.
 */
export function exampleContradiction(spec: Spec, failed: ExampleResult[]): string | undefined {
  for (const result of failed) {
    const m = spec.measurements.find((x) => x.id === result.measurement);
    const raw = parseInt(String(result.raw), 16);
    if (!m || !m.conversion.linear || !Number.isFinite(raw) || result.value === null) continue;
    const width = m.field_msb - m.field_lsb + 1;
    let field = Math.floor(raw / 2 ** m.field_lsb) % 2 ** width;
    if (m.signed && field >= 2 ** (width - 1)) field -= 2 ** width;
    const byFormula = (field * m.conversion.scale_numerator) / m.conversion.scale_denominator + m.conversion.offset;
    if (Math.abs(byFormula - result.expected) > result.tolerance && Math.abs(byFormula - result.value) <= result.tolerance) {
      return `the datasheet's printed example (${m.id} raw ${result.raw} = ${result.expected}) contradicts the conversion agreed from the same datasheet, which gives ${Number(byFormula.toPrecision(8))}; the driver follows the conversion. No driver can satisfy both`;
    }
  }
  return undefined;
}

export async function judgeExamples(
  spec: Spec, files: LibraryFile[], bus: BusConfig, host: HostResult, contactPass: boolean, date: string,
  log: (line: string) => void = () => {},
): Promise<ExamplesGate> {
  const decision = decide({ spec, filesOk: true, build: { ok: true, log: "", seconds: 0 }, host, date });
  const passed = host.examples.filter((e) => e.pass).length;
  const silent = host.built && host.completed && host.examples.length > 0 && host.examples.every((e) => !e.began);
  const distinctExamples = new Set(host.examples.map((e) => `${e.measurement}|${e.raw}`)).size;
  let pass = decision.proven;
  let reason = decision.proven ? (distinctExamples >= MIN_EXAMPLES ? `${passed} of ${host.examples.length} datasheet examples decoded correctly through the circuit's bus` : `datasheet CRC example + formula checks: ${decision.reason}`) : silent ? "no datasheet example could be read: begin() failed, the part did not answer on this circuit" : decision.reason;
  let basis: ExamplesBasis | undefined = decision.proven ? (distinctExamples >= MIN_EXAMPLES ? "datasheet examples" : "datasheet CRC example + formula checks") : undefined;
  let formula_check: ExamplesGate["formula_check"];
  // The bar is not lowered silently. With ONE agreed worked numeric example (never zero), this route passes only when
  // that example decodes, it is not the value 0, every other check passed, and the driver agrees with an
  // independent evaluation of the agreed conversion over the WHOLE raw range of that measurement. The verdict
  // then says so in these words.
  if (!decision.proven && decision.failed_step === "examples" && distinctExamples === 1 && passed === host.examples.length && host.examples[0].expected !== 0 && contactPass) {
    const onBus = specOnBus(spec, bus);
    const id = host.examples[0].measurement;
    const covered = (() => { try { return decoderCases(onBus).some((c) => c.id === id); } catch { return false; } })();
    if (!covered) reason = `only 1 worked example agreed from the datasheet and the whole-range formula check does not apply to ${id} (not a two-byte linear measurement); ${MIN_EXAMPLES} examples are needed`;
    else {
      try {
        const whole = await runExhaustiveAsync(onBus, files);
        formula_check = { lines: whole.lines, measurement: id };
        if (whole.pass) {
          pass = true;
          basis = ONE_EXAMPLE_BASIS;
          reason = `${ONE_EXAMPLE_BASIS}: one worked example was agreed from the datasheet (${id} raw ${host.examples[0].raw} = ${host.examples[0].expected}), decoded correctly through the circuit's bus; the driver also agrees with an independent evaluation of the agreed conversion on all 65,536 raw words (${whole.lines.join("; ")})`;
        } else reason = `only 1 worked example agreed from the datasheet, and the whole-range formula check failed (${whole.lines.find((l) => !l.endsWith("agree")) ?? "no result"})`;
      } catch (error) {
        if (error instanceof StageTimeout) throw error;
        reason = `only 1 worked example agreed from the datasheet, and the whole-range formula check did not run (${String(error instanceof Error ? error.message : error).slice(0, 120)})`;
      }
    }
    log(`examples: ${reason}`);
  }
  const contradiction = !pass ? exampleContradiction(spec, host.examples.filter((e) => !e.pass)) : undefined;
  if (contradiction) reason = `${reason}. ${contradiction[0].toUpperCase()}${contradiction.slice(1)}`;
  return { pass, reason, passed, total: host.examples.length, results: host.examples, ...(basis ? { basis } : {}), ...(formula_check ? { formula_check } : {}), ...(contradiction ? { contradiction } : {}) };
}
