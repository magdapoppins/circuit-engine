// Reading the customer's firmware without running it: where it opens the I2C bus and which addresses it names.
// The run (firmware.ts) records what really happens; this gives the file:line for each finding, and is the
// fallback ("read, not run") when the firmware cannot be run on this machine.

export interface FwFile {
  /** Relative path inside the firmware directory, forward slashes. */
  path: string;
  content: string;
}

export interface Resolved {
  value: number;
  /** "file:line" of the literal the value comes from. */
  where: string;
}

export interface FirmwareScan {
  uses_wire: boolean;
  /** The first Wire.begin(...) call; null when there is none. */
  begin: { sda: number | null; scl: number | null; default_pins: boolean; text: string; where: string } | null;
  /** Addresses handed to beginTransmission / requestFrom, in order of first use. */
  addresses: { address: number; where: string; call: string }[];
  /** Calls whose address could not be read as a constant. */
  unresolved: string[];
}

const SOURCE = /\.(ino|cpp|cc|cxx|c|h|hpp)$/i;
export const isSource = (path: string) => SOURCE.test(path);

/** Comments blanked out, line numbers kept. */
export function uncomment(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => comment.replace(/[^\n]/g, " "));
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

function literal(text: string): number | null {
  const t = text.trim().replace(/[uUlL]+$/, "");
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) return parseInt(t, 16);
  if (/^0[bB][01]+$/.test(t)) return parseInt(t.slice(2), 2);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return null;
}

/** A literal, or a name some file defines with #define / const / constexpr / enum "NAME = n". */
function resolve(expr: string, files: FwFile[], here: string, builtins: Record<string, number>): Resolved | null {
  let text = expr.trim();
  let where = here;
  for (let depth = 0; depth < 5; depth++) {
    text = text.replace(/^\(\s*(?:uint8_t|int|byte|unsigned|gpio_num_t)\s*\)\s*/, "").replace(/^\((.*)\)$/, "$1").trim();
    const value = literal(text);
    if (value !== null) return { value, where };
    const name = /^(?:\w+::)?([A-Za-z_]\w*)$/.exec(text)?.[1];
    if (!name) return null;
    let next: { text: string; where: string } | null = null;
    for (const file of files) {
      const define = new RegExp(`^[ \\t]*#[ \\t]*define[ \\t]+${name}[ \\t]+\\(?[ \\t]*([\\w:]+)`, "m").exec(file.content);
      const constant = new RegExp(`\\b${name}\\s*(?:=|\\{)\\s*\\(?\\s*([\\w:]+)\\s*\\)?\\s*[;,})]`).exec(file.content);
      const hit = define ?? constant;
      if (hit) {
        next = { text: hit[1], where: `${file.path}:${lineAt(file.content, hit.index + hit[0].indexOf(hit[1]))}` };
        break;
      }
    }
    if (!next) return name in builtins ? { value: builtins[name], where } : null;
    ({ text, where } = next);
  }
  return null;
}

/** Top-level comma split (no nested parentheses expected in the arguments we read). */
function args(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const c of text) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += c;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** `defaults` are the pins a bare Wire.begin() opens on this MCU (and what the names SDA and SCL mean). */
export function scanFirmware(input: FwFile[], defaults: { sda: number; scl: number }): FirmwareScan {
  const files = input.filter((file) => isSource(file.path)).map((file) => ({ path: file.path, content: uncomment(file.content) }));
  const builtins = { SDA: defaults.sda, SCL: defaults.scl };
  const scan: FirmwareScan = { uses_wire: files.some((file) => /\bWire\b/.test(file.content)), begin: null, addresses: [], unresolved: [] };
  for (const file of files) {
    const call = /\bWire\s*\.\s*begin\s*\(([^;]*?)\)\s*;/.exec(file.content);
    if (call && !scan.begin) {
      const where = `${file.path}:${lineAt(file.content, call.index)}`;
      const list = args(call[1]);
      const text = `Wire.begin(${list.join(", ")})`;
      if (list.length < 2) scan.begin = { sda: defaults.sda, scl: defaults.scl, default_pins: true, text, where };
      else scan.begin = { sda: resolve(list[0], files, where, builtins)?.value ?? null, scl: resolve(list[1], files, where, builtins)?.value ?? null, default_pins: false, text, where };
    }
    for (const match of file.content.matchAll(/\b(beginTransmission|requestFrom)\s*\(\s*([^,()]+(?:\([^()]*\))?[^,()]*)[,)]/g)) {
      const where = `${file.path}:${lineAt(file.content, match.index)}`;
      const resolved = resolve(match[2], files, where, {});
      if (!resolved) {
        if (!/^(?:const\s+)?(?:uint8_t|int|byte)\b/.test(match[2].trim()) && !scan.unresolved.includes(match[2].trim())) scan.unresolved.push(match[2].trim());
        continue;
      }
      if (resolved.value > 0x7f || scan.addresses.some((a) => a.address === resolved.value)) continue;
      scan.addresses.push({ address: resolved.value, where: resolved.where, call: where });
    }
  }
  return scan;
}

/** Where a 7-bit address is written in the firmware as a literal (0x48, 72): for evidence when the run found it. */
export function whereAddress(input: FwFile[], address: number): string | null {
  const hexText = address.toString(16);
  const pattern = new RegExp(`\\b(?:0[xX]0*${hexText}|${address})\\b`, "i");
  for (const file of input.filter((f) => isSource(f.path))) {
    const text = uncomment(file.content);
    const lines = text.split("\n");
    const preferred = lines.findIndex((line) => pattern.test(line) && /addr|i2c|wire|0x/i.test(line));
    if (preferred >= 0) return `${file.path}:${preferred + 1}`;
  }
  return null;
}
