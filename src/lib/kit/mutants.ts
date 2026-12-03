import { deviceTiming } from "../driver/model";
import type { LibraryFile } from "../driver/generate";
import { hex, type MeasurementSpec, type RegisterSpec, type Spec } from "../driver/spec";

type Edit = { offset: number; length: number; text: string };
type FunctionBody = { name: string; args: string; code: string; offset: number };
type Constants = Map<string, number>;
type Result = {
  planted: { fault: string; files: LibraryFile[] }[];
  unplanted: { fault: string; reason: string }[];
};

const id = String.raw`[A-Za-z_]\w*`;
const literal = String.raw`(?:0[xX][\da-fA-F]+[uUlL]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFuUlL]*)`;
const atom = `(?:${literal}|${id})`;
const wire = String.raw`${id}(?:\s*->\s*|\s*\.\s*)`;
const matches = (code: string, pattern: string) => [...code.matchAll(new RegExp(pattern, "g"))];
const has = (code: string, pattern: string) => new RegExp(pattern).test(code);
const edit = (offset: number, before: string, text: string): Edit => ({ offset, length: before.length, text });

// These are templates for DeviceX's generated methods, not a C++ parser. Blank comments
// and strings without moving source positions so they cannot supply a match or a brace.
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g,
    (text) => text.replace(/[^\r\n]/g, " "));
}

function functions(code: string): FunctionBody[] {
  const result: FunctionBody[] = [];
  for (const match of matches(code, String.raw`\b(?:bool|uint8_t)\s+DeviceX::(${id})\s*\(([^()]*)\)\s*\{`)) {
    const offset = match.index! + match[0].length;
    let depth = 1;
    let end = offset;
    for (; end < code.length && depth !== 0; end++) {
      if (code[end] === "{") depth++;
      if (code[end] === "}") depth--;
    }
    if (!depth) result.push({ name: match[1], args: match[2], offset, code: code.slice(offset, end - 1) });
  }
  return result;
}

function numberOf(token: string, constants: Constants): number | undefined {
  if (constants.has(token)) return constants.get(token);
  if (!has(token, `^${literal}$`)) return;
  if (/^0x/i.test(token)) return parseInt(token, 16);
  if (/^0\d+[uUlL]*$/.test(token)) return /^[0-7]+[uUlL]*$/.test(token) ? parseInt(token, 8) : undefined;
  return Number(token.replace(/[fFuUlL]+$/, ""));
}

function constantsIn(code: string): Constants {
  const declarations = matches(code, String.raw`\b(?:const|constexpr)\s+(?:unsigned\s+long|(?:u?int(?:8|16|32)_t|int|float|double|auto))\s+(${id})\s*=\s*(${literal})\s*;`);
  const counts = new Map<string, number>();
  for (const [, name] of matches(code, String.raw`\b(${id})\s*=(?!=)`)) counts.set(name, (counts.get(name) ?? 0) + 1);
  // Refuse ambiguous/shadowed assignments instead of picking an arbitrary declaration.
  return new Map(declarations.filter(([, name]) => counts.get(name) === 1)
    .map(([, name, value]) => [name, numberOf(value, new Map())!]).filter(([, value]) => Number.isFinite(value)) as [string, number][]);
}

const approx = (actual: number, expected: number) => actual === expected ||
  Math.abs(actual - expected) <= Math.abs(expected) * 1e-6;

// Only the common final affine assignment: cast the raw field, optionally multiply/divide,
// then apply a constant offset. Verify its slope and offset against the agreed conversion.
function scaleEdit(m: MeasurementSpec, fn: FunctionBody, constants: Constants, source: string, factor: string): Edit | undefined {
  const conversion = m.conversion;
  if (!conversion.linear) return;
  const expected = conversion.scale_numerator / conversion.scale_denominator;
  if (!Number.isFinite(expected) || expected === 0 || !Number.isFinite(conversion.offset)) return;
  const output = fn.args.match(/^\s*float\s*&\s*([A-Za-z_]\w*)\s*$/)?.[1];
  if (!output) return;
  const found = matches(fn.code, String.raw`\b${output}\s*=\s*((?:static_cast\s*<\s*(?:float|double)\s*>\s*\(\s*${id}\s*\)|float\s*\(\s*${id}\s*\))(?:\s*\*\s*(${atom}))?(?:\s*\/\s*(${atom}))?)(?:\s*([+-])\s*(${atom}))?\s*;\s*return\s+true\s*;\s*$`)[0];
  if (!found) return;
  const [, slope, numerator, denominator, sign, offset] = found;
  const actual = (numerator ? numberOf(numerator, constants) ?? NaN : 1) /
    (denominator ? numberOf(denominator, constants) ?? NaN : 1);
  const origin = offset ? (sign === "-" ? -1 : 1) * (numberOf(offset, constants) ?? NaN) : 0;
  if (!approx(actual, expected) || !approx(origin, conversion.offset)) return;
  const position = fn.offset + found.index! + found[0].indexOf(slope, found[0].indexOf("=") + 1);
  const expression = source.slice(position, position + slope.length);
  return edit(position, expression, `(${expression}) * ${factor}f`);
}

function signEdit(m: MeasurementSpec, fn: FunctionBody, constants: Constants): Edit | undefined {
  const width = m.field_msb - m.field_lsb + 1;
  if (width <= 0 || width > 32) return;
  // Explicit two's-complement correction: if the sign bit is set subtract the field's
  // modulus. The corrected variable must feed the float result, not be a scratch value.
  const branches = matches(fn.code, String.raw`\bif\s*\(\s*(${id})\s*&\s*(${atom})\s*\)\s*\{\s*(${id})\s*(?:-=\s*(${atom})|=\s*static_cast\s*<\s*int(?:16|32)_t\s*>\s*\(\s*\3\s*-\s*(${atom})\s*\))\s*;\s*\}`);
  for (const match of branches) {
    const [, , sign, field, subtract, castSubtract] = match;
    if (numberOf(sign, constants) !== 2 ** (width - 1) || numberOf(subtract ?? castSubtract, constants) !== 2 ** width) continue;
    if (has(fn.code.slice(match.index! + match[0].length), String.raw`=\s*(?:static_cast\s*<\s*(?:float|double)\s*>|float)\s*\(\s*${field}\s*\)`)) {
      return edit(fn.offset + match.index!, match[0], "(void)0;");
    }
  }
  // A full-width signed cast of a raw unsigned word, commonly in a local feeding the result.
  if (m.field_lsb !== 0 || width !== m.n_bytes * 8 || ![8, 16, 32].includes(width)) return;
  for (const match of matches(fn.code, String.raw`\bint${width}_t\s+(${id})\s*=\s*(static_cast\s*<\s*int${width}_t\s*>\s*\(\s*(${id})\s*\))\s*;`)) {
    const [, field, cast, raw] = match;
    if (!has(fn.code.slice(0, match.index), String.raw`\buint${width}_t\s+${raw}\b`)) continue;
    if (!has(fn.code.slice(match.index! + match[0].length), String.raw`=\s*static_cast\s*<\s*(?:float|double)\s*>\s*\(\s*${field}\s*\)`)) continue;
    return edit(fn.offset + match.index!, match[0], match[0].replace(`int${width}_t`, `uint${width}_t`).replace(cast, raw));
  }
}

function closure(roots: FunctionBody[], methods: FunctionBody[]): FunctionBody[] {
  const seen = new Set(roots);
  for (const fn of seen) for (const callee of methods) {
    if (has(fn.code, String.raw`\b${callee.name}\s*\(`)) seen.add(callee);
  }
  return [...seen];
}

function byteEdit(readers: FunctionBody[], source: string): Edit | undefined {
  // Accept a 16-bit read assembled from sequential Wire reads or adjacent frame bytes.
  // Swap the operands, not the shifts, casts, byte offsets, or CRC validation around them.
  const byte = String.raw`${id}(?:\[\s*${id}(?:\s*\+\s*1)?\s*\])?`;
  const cast = String.raw`static_cast\s*<\s*uint16_t\s*>\s*\(\s*`;
  for (const fn of readers) {
    const output = fn.args.match(/\buint16_t\s*&\s*([A-Za-z_]\w*)\s*$/)?.[1];
    if (!output) continue;
    const assembly = matches(fn.code, String.raw`(\b${output}\s*=\s*(?:${cast})?\(\s*${cast})(${byte})(\s*\)\s*<<\s*8\s*\)\s*\|\s*(?:${cast})?)(${byte})(?=\s*\)*\s*;)`)[0];
    if (!assembly) continue;
    const [, prefix, high, middle, low] = assembly;
    const start = fn.offset + assembly.index! + prefix.length;
    const pre = fn.code.slice(0, assembly.index);
    if (high === low || !has(pre, String.raw`\b${wire}requestFrom\s*\(`)) continue;
    const adjacent = (a: string, b: string) => {
      const first = a.match(/^(\w+)\[\s*(\w+)\s*\]$/);
      const next = b.match(/^(\w+)\[\s*(\w+)\s*\+\s*1\s*\]$/);
      return first && next && first[1] === next[1] && first[2] === next[2] &&
        has(pre, String.raw`\b${first[1]}\s*\[\s*${id}\s*\]\s*=\s*(?:static_cast\s*<\s*uint8_t\s*>\s*\(\s*)?${wire}read\s*\(`);
    };
    const fromRead = (name: string) => matches(pre, String.raw`\b(${id}(?:\s*->\s*|\s*\.\s*))read\s*\(\s*\)\s*;`)
      .some((m) => has(pre.slice(0, m.index), String.raw`\b${name}\s*=\s*$`));
    if (!adjacent(high, low) && !adjacent(low, high) &&
        !(has(high, `^${id}$`) && has(low, `^${id}$`) && fromRead(high) && fromRead(low))) continue;
    const endHigh = start + high.length;
    const startLow = endHigh + middle.length;
    return edit(start, high + middle + low,
      source.slice(startLow, startLow + low.length) + source.slice(endHigh, startLow) + source.slice(start, endHigh));
  }
}

function pointerEdit(readers: FunctionBody[]): Edit | undefined {
  for (const fn of readers) {
    const reg = fn.args.match(/^\s*uint8_t\s+([A-Za-z_]\w*)\s*,\s*uint(?:8|16|32)_t\s*&\s*\w+\s*$/)?.[1];
    if (!reg) continue;
    // Match the pointer phase of a read transaction (one write before requestFrom),
    // not a config-write payload or the first byte of a multi-byte command.
    const pointer = matches(fn.code, String.raw`\b(${id})\s*(->|\.)\s*write\s*\(\s*(${reg})\s*\)`);
    if (pointer.length !== 1) continue;
    const m = pointer[0];
    const bus = String.raw`\b${m[1]}\s*${m[2] === "." ? "\\." : "->"}\s*`;
    const before = fn.code.slice(0, m.index);
    const after = fn.code.slice(m.index! + m[0].length);
    if (!has(before, `${bus}beginTransmission`) || !has(after, `${bus}endTransmission[\\s\\S]*${bus}requestFrom`) ||
        matches(fn.code, `${bus}write\\s*\\(`).length !== 1) continue;
    return edit(fn.offset + m.index! + m[0].lastIndexOf(reg), reg, `static_cast<uint8_t>(${reg} + 1)`);
  }
}

function requiredWait(spec: Spec, begin: FunctionBody | undefined, readers: FunctionBody[], constants: Constants): Edit | undefined {
  const valid = (value: number | undefined, required: number | null): boolean =>
    required != null && required > 0 && value != null && value >= Math.ceil(required) && value <= Math.ceil(required) + 1;
  const duration = (arg: string, plus: string | undefined) => (numberOf(arg, constants) ?? NaN) + (plus ? 1 : 0);
  const commandCode = (bytes: number[]) => bytes.reduce((n, byte) => n * 256 + byte, 0);
  const commands = spec.commands.filter((c) => c.code.length >= 1 && c.code.length <= 2 && (c.max_duration_ms ?? 0) > 0);
  const waits = [begin, ...readers].flatMap((fn) => fn ?
    matches(fn.code, String.raw`(?:^|\n)[ \t]*(delay\s*\(\s*(${atom})(\s*\+\s*1)?\s*\)\s*;)`).map((match) => ({
      fn, call: match[1], arg: match[2], plus: match[3], at: match.index! + match[0].indexOf(match[1]),
    })) : []);
  const candidates: { rank: number; edit: Edit }[] = [];
  for (const { fn, call, arg, plus, at } of waits) {
    const drop = (rank: number, text = "(void)0;") => candidates.push({ rank, edit: edit(fn.offset + at, call, text) });
    if (spec.protocol === "command" && fn !== begin) {
      // A shared command helper waits on its second argument. Keep other command waits
      // intact by guarding the delay by the selected command code rather than deleting it.
      const params = fn.args.match(/^\s*uint(?:8|16)_t\s+(\w+)\s*,\s*uint(?:8|16|32)_t\s+(\w+)\s*$/);
      if (params && params[2] === arg && has(fn.code.slice(0, at), String.raw`${wire}write\s*\(`) &&
          has(fn.code.slice(0, at), String.raw`${wire}endTransmission\s*\(`)) {
        for (const caller of readers) for (const [, code, wait] of matches(caller.code, String.raw`\b${fn.name}\s*\(\s*(${atom})\s*,\s*(${atom})\s*\)`)) {
          const command = commands.find((c) => commandCode(c.code) === numberOf(code, constants) && valid(duration(wait, plus), c.max_duration_ms));
          if (command) drop(100 + (command.max_duration_ms ?? 0), `if (${params[1]} != ${code}) { ${call} }`);
        }
      }
      // Inline command write followed by its named or literal wait, before requestFrom.
      const previous = fn.code.slice(0, at);
      if (has(fn.code.slice(at + call.length), String.raw`${wire}requestFrom\s*\(`)) {
        const writes = matches(previous, String.raw`${wire}write\s*\(\s*(${atom})\s*\)`);
        const command = commands.find((c) => c.code.length === 1 && writes.length === 1 &&
          c.code[0] === numberOf(writes[0][1], constants) && valid(duration(arg, plus), c.max_duration_ms));
        if (command) drop(100 + (command.max_duration_ms ?? 0));
      }
    }
    if (spec.protocol === "register_pointer" && valid(duration(arg, plus), spec.timings.conversion_time_ms) &&
        (/CONV|MEAS/i.test(arg) || (fn !== begin && has(arg, `^${literal}$`)))) drop(80);
    if (fn === begin && valid(duration(arg, plus), spec.timings.power_up_ms) &&
        (/POWER.?UP|START.?UP|BOOT/i.test(arg) || (has(arg, `^${literal}$`) && !has(fn.code.slice(0, at), "beginTransmission")))) drop(20);
  }
  return candidates.sort((a, b) => b.rank - a.rank)[0]?.edit;
}

function crcEdit(spec: Spec, readers: FunctionBody[], constants: Constants, which: "polynomial" | "init"): Edit | undefined {
  if (!spec.crc || !spec.crc_known) return;
  for (const fn of readers) {
    // Only the bitwise CRC-8 loop invoked by a response check, not an unused CRC
    // definition, table, or similarly named constant used by other code.
    if (!/^crc(?:_?8)?$/i.test(fn.name) || !readers.some((caller) =>
      has(caller.code, String.raw`\b${fn.name}\s*\([^;{}]*?\)\s*!=`))) continue;
    for (const init of matches(fn.code, String.raw`\buint8_t\s+(${id})\s*=\s*(${atom})\s*;`)) {
      const crc = init[1];
      if (!has(fn.code, String.raw`\b${crc}\s*\^=`) || !has(fn.code, String.raw`\breturn\s+[^;]*\b${crc}\b`)) continue;
      const polynomial = matches(fn.code, String.raw`\b${crc}\s*=\s*(?:static_cast\s*<\s*uint8_t\s*>\s*\(\s*)?\(\s*${crc}\s*<<\s*1\s*\)\s*\^\s*(${atom})\b`)[0];
      if (!polynomial || numberOf(polynomial[1], constants) !== spec.crc.polynomial || numberOf(init[2], constants) !== spec.crc.init) continue;
      const match = which === "init" ? init : polynomial;
      const token = which === "init" ? init[2] : polynomial[1];
      return edit(fn.offset + match.index! + match[0].lastIndexOf(token), token, hex(spec.crc[which] ^ 1));
    }
  }
}

function activeBeginArgs(begin: FunctionBody | undefined): { bus: string; address: string } | undefined {
  const args = begin?.args.match(/^\s*TwoWire\s*&\s*(\w+)\s*,\s*uint8_t\s+(\w+)\s*$/);
  if (!begin || !args) return;
  const [, bus, address] = args;
  const direct = has(begin.code, String.raw`\b${bus}\s*\.\s*beginTransmission\s*\(\s*${address}\s*\)`);
  const stored = matches(begin.code, String.raw`\b(${id})\s*=\s*${address}\s*;`).some((m) =>
    has(begin.code.slice(m.index! + m[0].length), String.raw`\b${wire}beginTransmission\s*\(\s*${m[1]}\s*\)`));
  if (direct || stored) return { bus, address };
}

function addressEdit(spec: Spec, begin: FunctionBody | undefined, header: string, constants: Constants): Edit | undefined {
  if (!activeBeginArgs(begin)) return;
  const declared = matches(header, String.raw`\bbool\s+begin\s*\(\s*TwoWire\s*&\s*${id}\s*=\s*Wire\s*,\s*uint8_t\s+${id}\s*=\s*(${atom})\s*\)\s*;`);
  if (declared.length !== 1) return;
  const m = declared[0];
  const value = numberOf(m[1], constants);
  if (value === undefined || !spec.i2c_addresses.includes(value) || value >= 0x7f) return;
  return edit(m.index! + m[0].lastIndexOf(m[1]), m[1], hex(value + 1));
}

const configRegister = (reg: RegisterSpec) => /\b(?:config(?:uration)?|control)\b/i.test(reg.name.replaceAll("_", " "));
const limitRegister = (reg: RegisterSpec) => /\b(?:limit|threshold)\b/i.test(reg.name.replaceAll("_", " "));

function beginWrite(spec: Spec, begin: FunctionBody | undefined, kind: "shutdown" | "zero"): Edit | undefined {
  const args = activeBeginArgs(begin);
  if (!begin || !args || !spec.start_writes || spec.protocol !== "register_pointer") return;
  for (const reg of spec.registers) {
    if (!/^(?:R\/?W|W|RW|read[ -/]write)$/i.test(reg.access.trim()) ||
        ![8, 16].includes(reg.width_bits) || reg.address < 0 || reg.address > 0xff || !Number.isInteger(reg.address) ||
        (reg.width_bits === 16 && spec.lsb_first == null)) continue;
    if (!configRegister(reg) && !(kind === "zero" && limitRegister(reg))) continue;
    const fullMask = (1 << reg.width_bits) - 1;
    const writes = spec.start_writes.filter((w) => w.register === reg.address);
    let baseline = reg.reset_value;
    for (const w of writes) {
      if (baseline != null || (w.mask & fullMask) === fullMask) baseline = ((baseline ?? 0) & ~w.mask) | (w.value & w.mask);
    }
    if (baseline == null || !Number.isInteger(baseline) || baseline < 0 || baseline > fullMask) continue;
    let value = 0;
    if (kind === "shutdown") {
      // A shutdown bit must be documented. Guessing a part's register map could
      // write a reserved bit or leave the driver unchanged, so report it unplanted.
      const field = reg.bit_fields.find((b) => /^(?:SD|SHUTDOWN(?:[ _]MODE)?)$/i.test(b.name.trim()) &&
        b.msb === b.lsb && Number.isInteger(b.lsb) && b.lsb >= 0 && b.lsb < reg.width_bits &&
        !/active[ -]low|(?:0\s*[:=]\s*(?:shutdown|power.down))/i.test(b.description));
      const config = deviceTiming(spec)?.configuration;
      const shutdown = config?.register === reg.address ? config.shutdown_values[0] : undefined;
      if (field) value = baseline | (1 << field.lsb);
      else if (config && shutdown !== undefined) value = (baseline & ~config.mode_mask) | shutdown;
      else continue;
    }
    if (baseline === value) continue;
    const { bus, address } = args;
    const bytes = reg.width_bits === 8 ? [value] : spec.lsb_first ? [value & 0xff, value >> 8] : [value >> 8, value & 0xff];
    const bytesWritten = [reg.address, ...bytes].map((byte) => `${bus}.write(${hex(byte)}) == 1`).join(" && ");
    // Append on the success path, retaining ACK and any existing initialization.
    // If there is no recognizable successful end of begin(), do not invent one.
    const last = begin.code.match(String.raw`(?:^|\n)([ \t]*)return\s+(true|${wire}endTransmission\s*\(\s*\)\s*==\s*0)\s*;\s*$`);
    if (!last || !has(begin.code, String.raw`${wire}beginTransmission\s*\(`) ||
        !has(begin.code, String.raw`${wire}endTransmission\s*\(`) || has(begin.code, "\\bkitFaultWrote\\b")) return;
    const [, indent, success] = last;
    const prefix = success === "true" ? "" : `if (!(${success})) { return false; }\n${indent}`;
    const at = begin.offset + last.index! + last[0].indexOf("return");
    const insertion = `${prefix}${bus}.beginTransmission(${address});\n${indent}` +
      `const bool kitFaultWrote = ${bytesWritten};\n${indent}` +
      `if (${bus}.endTransmission() != 0 || !kitFaultWrote) { return false; }\n${indent}`;
    if (success === "true") return edit(at, "", insertion);
    const original = last[0].slice(last[0].indexOf("return")).trimEnd();
    return edit(at, original, insertion + "return true;");
  }
}

/** Each fault applies one edit to a fresh copy. Unmatched templates are not test cases. */
export function plantDriverFaults(spec: Spec, files: LibraryFile[]): Result {
  const result: Result = { planted: [], unplanted: [] };
  const cpp = files.findIndex(({ path }) => path === "DeviceX.cpp");
  const h = files.findIndex(({ path }) => path === "DeviceX.h");
  const source = files[cpp]?.content ?? "";
  const code = codeOnly(source);
  const header = codeOnly(files[h]?.content ?? "");
  const constants = constantsIn(`${code}\n${header}`);
  // No conditional compilation in the recognized generated methods; never count a
  // syntactically matching edit that may be inside a disabled branch.
  const methods = /^\s*#\s*(?:if\b|ifdef\b|ifndef\b)/m.test(code) ? [] : functions(code);
  const method = (name: string) => {
    const found = methods.filter((fn) => fn.name === name);
    return found.length === 1 ? found[0] : undefined;
  };
  const begin = method("begin");
  const read = spec.measurements.flatMap((measurement) => {
    const fn = method(`read_${measurement.id}`);
    return fn ? [{ measurement, fn }] : [];
  });
  const readers = closure(read.map(({ fn }) => fn), methods);
  const first = <T>(items: T[], attempt: (item: T) => Edit | undefined) => {
    for (const item of items) {
      const changed = attempt(item);
      if (changed) return changed;
    }
  };
  const add = (fault: string, changed: Edit | undefined, reason: string, at = cpp) => {
    if (changed && at >= 0) {
      const content = files[at].content;
      const { offset, length, text } = changed;
      if (content.slice(offset, offset + length) !== text) {
        result.planted.push({ fault, files: files.map((file, i) => ({ ...file,
          content: i === at ? content.slice(0, offset) + text + content.slice(offset + length) : file.content,
        })) });
        return;
      }
    }
    result.unplanted.push({ fault, reason });
  };
  for (const factor of ["1.003", "1.01", "2.0"]) {
    add(`scale-x${Number(factor)}`, first(read, ({ measurement, fn }) => scaleEdit(measurement, fn, constants, source, factor)),
      "No recognized nonzero affine measurement assignment matching the agreed slope and offset.");
  }
  const signed = read.filter(({ measurement }) => measurement.signed);
  add("remove-sign-extension", first(signed, ({ measurement, fn }) => signEdit(measurement, fn, constants)),
    spec.measurements.some((m) => m.signed) ? "No recognized sign extension feeding a signed result." : "No signed measurement.");
  const words = read.filter(({ measurement }) => measurement.n_bytes === 2);
  add("swap-byte-order", byteEdit(closure(words.map(({ fn }) => fn), methods), source),
    spec.measurements.some((m) => m.n_bytes === 2) ? "No recognized two-byte measurement assembly." : "No two-byte measurement.");
  add("register-pointer-plus-one", spec.protocol === "register_pointer" ? pointerEdit(readers) : undefined,
    spec.protocol === "register_pointer" ? "No recognized one-byte register pointer write in a measurement read." : "Not a register-pointer device.");
  add("remove-required-wait", requiredWait(spec, begin, readers, constants), "No recognized wait implementing an agreed positive timing.");
  add("begin-shutdown", beginWrite(spec, begin, "shutdown"), spec.protocol === "register_pointer" ?
    "No recognized begin write site with a known configuration value and a documented shutdown mode different from the baseline." : "No register configuration on this protocol.");
  add("begin-zero-config-or-limits", beginWrite(spec, begin, "zero"), spec.protocol === "register_pointer" ?
    "No recognized begin write site with a known nonzero writable configuration or limit." : "No register configuration or limits on this protocol.");
  add("default-address-plus-one", addressEdit(spec, begin, header, constants),
    "No recognized active begin address default matching an agreed address that can be incremented.", h);
  for (const which of ["polynomial", "init"] as const) {
    add(`wrong-crc-${which}`, crcEdit(spec, readers, constants, which), spec.crc && spec.crc_known ?
      "No recognized checked CRC-8 loop matching the agreed polynomial and initial state." : "No agreed CRC-8 parameters.");
  }
  return result;
}
