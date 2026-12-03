// Running the customer's firmware: their sketch is compiled for the host against a fake Arduino core and run
// on a simulated I2C bus configured FROM THEIR NETLIST. The sensor model (src/lib/driver/model.ts, built from
// the stored datasheet facts) answers only at the address their strap selects, only when the netlist gives it
// power and pull-ups, and only when the firmware opens the bus on the GPIOs their netlist wires SDA and SCL to.
// Recorded: the Wire.begin pins, every address put on the bus with ACK or NACK, and what the sketch prints.
// Everything the customer wrote is compiled and run inside one work directory, in a bubblewrap sandbox
// (no network, read-only system, no home directory) with a time limit.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { hostTestFiles, tolerance } from "../driver/model";
import type { Spec, WorkedExample } from "../driver/spec";
import type { PartBoard } from "./board";
import type { PartFacts } from "./facts";
import type { McuModule } from "./mcu";
import { isSource, type FwFile } from "./scan";

const ARDUINO_H = String.raw`// Fake Arduino core for the check: time moves only when the code waits or talks on the bus; Serial is recorded.
#pragma once
#include <cmath>
#include <cstdarg>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <math.h>
#include <string>
typedef uint8_t byte;
typedef bool boolean;
inline uint64_t g_now_us = 0;
inline void delay(unsigned long ms) { g_now_us += (uint64_t)ms * 1000; }
inline void delayMicroseconds(unsigned int us) { g_now_us += us; }
inline unsigned long millis() { g_now_us += 50; return (unsigned long)(g_now_us / 1000); }
inline unsigned long micros() { g_now_us += 50; return (unsigned long)g_now_us; }
inline void yield() {}
inline void pinMode(int, int) {}
inline void digitalWrite(int, int) {}
inline int digitalRead(int) { return 0; }
inline int analogRead(int) { return 0; }
#define F(x) x
#define PROGMEM
#define HIGH 1
#define LOW 0
#define INPUT 0
#define OUTPUT 1
#define INPUT_PULLUP 2
#define INPUT_PULLDOWN 3
#define HEX 16
#define DEC 10
#define OCT 8
#define BIN 2
#define PI 3.14159265358979323846
#ifndef LED_BUILTIN
#define LED_BUILTIN 2
#endif
#define constrain(v, lo, hi) ((v) < (lo) ? (lo) : ((v) > (hi) ? (hi) : (v)))
#define bitRead(v, b) (((v) >> (b)) & 1)
#define lowByte(w) ((uint8_t)((w) & 0xff))
#define highByte(w) ((uint8_t)((w) >> 8))
static const uint8_t SDA = CHECK_DEFAULT_SDA;
static const uint8_t SCL = CHECK_DEFAULT_SCL;
using std::isnan;
using std::isinf;
inline const char *g_phase = "setup";
struct FakeSerial {
  std::string line;
  long total = 0;
  void put(const char *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
      if (++total > 60000) return;
      if (s[i] == '\n') { ::printf("CHECK serial %s %s\n", g_phase, line.c_str()); line.clear(); }
      else if (s[i] != '\r') line.push_back(s[i]);
    }
  }
  void finish() { if (!line.empty()) { ::printf("CHECK serial %s %s\n", g_phase, line.c_str()); line.clear(); } }
  template <class... A> void begin(A...) {}
  void end() {}
  void flush() {}
  int available() { return 0; }
  int read() { return -1; }
  size_t write(uint8_t c) { char ch = (char)c; put(&ch, 1); return 1; }
  size_t write(const char *s) { put(s, strlen(s)); return strlen(s); }
  size_t write(const uint8_t *d, size_t n) { put((const char *)d, n); return n; }
  size_t print(const char *s) { if (!s) return 0; put(s, strlen(s)); return strlen(s); }
  size_t print(const std::string &s) { put(s.data(), s.size()); return s.size(); }
  size_t print(char c) { put(&c, 1); return 1; }
  size_t print(bool v) { return print(v ? "1" : "0"); }
  size_t printInt(long long v, int base, bool negative) {
    char buf[70];
    if (base == 16) snprintf(buf, sizeof buf, "%llX", (unsigned long long)v);
    else if (base == 8) snprintf(buf, sizeof buf, "%llo", (unsigned long long)v);
    else if (base == 2) { std::string b; unsigned long long u = (unsigned long long)v; do { b.insert(b.begin(), char('0' + (u & 1))); u >>= 1; } while (u); snprintf(buf, sizeof buf, "%s", b.c_str()); }
    else if (negative) snprintf(buf, sizeof buf, "%lld", v);
    else snprintf(buf, sizeof buf, "%llu", (unsigned long long)v);
    return print(buf);
  }
  size_t print(unsigned char v, int base = 10) { return printInt(v, base, false); }
  size_t print(short v, int base = 10) { return printInt(base == 10 ? v : (unsigned short)v, base, base == 10); }
  size_t print(unsigned short v, int base = 10) { return printInt(v, base, false); }
  size_t print(int v, int base = 10) { return printInt(base == 10 ? v : (unsigned int)v, base, base == 10); }
  size_t print(unsigned int v, int base = 10) { return printInt(v, base, false); }
  size_t print(long v, int base = 10) { return printInt(base == 10 ? v : (unsigned long)v, base, base == 10); }
  size_t print(unsigned long v, int base = 10) { return printInt((long long)v, base, false); }
  size_t print(long long v, int base = 10) { return printInt(v, base, base == 10); }
  size_t print(unsigned long long v, int base = 10) { return printInt((long long)v, base, false); }
  size_t print(double v, int digits = 2) { char buf[80]; snprintf(buf, sizeof buf, "%.*f", digits, v); return print(buf); }
  size_t println() { return print("\n"); }
  template <class T> size_t println(T v) { size_t n = print(v); return n + println(); }
  template <class T> size_t println(T v, int arg) { size_t n = print(v, arg); return n + println(); }
  size_t printf(const char *format, ...) __attribute__((format(printf, 2, 3))) {
    char buf[1024];
    va_list ap; va_start(ap, format); int n = vsnprintf(buf, sizeof buf, format, ap); va_end(ap);
    if (n < 0) return 0;
    put(buf, (size_t)n < sizeof buf ? (size_t)n : sizeof buf - 1);
    return (size_t)n;
  }
  operator bool() const { return true; }
};
inline FakeSerial Serial;
`;

const WIRE_H = String.raw`// Fake Wire for the check: the bus exists only where the board's netlist puts it.
#pragma once
#include <Arduino.h>
#include <deque>
#include <map>
#include <string>
#include <vector>

struct I2CDevice {
  virtual bool onWrite(const std::vector<uint8_t> &data) = 0;    // false = NACK
  virtual bool onRead(size_t n, std::vector<uint8_t> &out) = 0;  // false = NACK
  virtual ~I2CDevice() = default;
};

class TwoWire {
 public:
  std::map<int, I2CDevice *> devices;
  // The GPIOs the board's netlist wires the part's SDA and SCL pins to.
  int board_sda = -1, board_scl = -1;
  bool begun = false;
  int sda = -1, scl = -1;
  long transactions = 0;
  bool begin() { return opened(CHECK_DEFAULT_SDA, CHECK_DEFAULT_SCL, false); }
  bool begin(int s, int c, uint32_t = 0) { return (s < 0 || c < 0) ? opened(s < 0 ? CHECK_DEFAULT_SDA : s, c < 0 ? CHECK_DEFAULT_SCL : c, false) : opened(s, c, true); }
  bool setPins(int s, int c) { sda = s; scl = c; pins_set = true; return true; }
  void end() { begun = false; }
  template <class... A> void setClock(A...) {}
  template <class... A> void setTimeOut(A...) {}
  template <class... A> void setTimeout(A...) {}
  void beginTransmission(int a) { addr_ = a; tx_.clear(); }
  size_t write(uint8_t b) { tx_.push_back(b); return 1; }
  size_t write(int b) { return write((uint8_t)b); }
  size_t write(const uint8_t *d, size_t n) { for (size_t i = 0; i < n; i++) write(d[i]); return n; }
  uint8_t endTransmission(bool = true) {
    step(tx_.size());
    I2CDevice *device = at(addr_);
    bool ack = device && device->onWrite(tx_);
    log("W", addr_, tx_, ack);
    return ack ? 0 : 2;
  }
  template <class A, class N> uint8_t requestFrom(A a, N n) { return request((int)a, (size_t)n); }
  template <class A, class N, class S> uint8_t requestFrom(A a, N n, S) { return request((int)a, (size_t)n); }
  int available() { return (int)rx_.size(); }
  int read() { if (rx_.empty()) return -1; int b = rx_.front(); rx_.pop_front(); return b; }
  int peek() { return rx_.empty() ? -1 : rx_.front(); }
  size_t readBytes(uint8_t *buf, size_t n) { size_t i = 0; for (; i < n && !rx_.empty(); i++) buf[i] = (uint8_t)read(); return i; }
  size_t readBytes(char *buf, size_t n) { return readBytes((uint8_t *)buf, n); }
  void flush() {}
 private:
  bool pins_set = false;
  bool opened(int s, int c, bool explicit_pins) {
    if (pins_set && !explicit_pins) { explicit_pins = true; } else { sda = s; scl = c; }
    if (!begun) ::printf("CHECK begin %d %d %d\n", sda, scl, explicit_pins ? 1 : 0);
    begun = true;
    return true;
  }
  // A device is reachable only through a bus opened on the GPIOs its SDA and SCL are wired to.
  I2CDevice *at(int a) { return begun && sda == board_sda && scl == board_scl && devices.count(a) ? devices[a] : nullptr; }
  uint8_t request(int a, size_t n) {
    step(n);
    std::vector<uint8_t> out;
    I2CDevice *device = at(a);
    bool ack = device && device->onRead(n, out);
    if (!ack) out.clear();
    rx_.assign(out.begin(), out.end());
    log("R", a, out, ack);
    return (uint8_t)out.size();
  }
  void step(size_t bytes) {
    g_now_us += 100 * (bytes + 1);
    if (++transactions > 20000) { ::printf("CHECK end stopped after 20000 bus transactions\n"); Serial.finish(); ::printf("CHECK done\n"); fflush(stdout); _Exit(0); }
  }
  void log(const char *dir, int a, const std::vector<uint8_t> &d, bool ack) {
    if (transactions > 200) return;
    std::string bytes;
    char one[8];
    for (size_t i = 0; i < d.size() && i < 32; i++) { snprintf(one, sizeof one, " %02X", d[i]); bytes += one; }
    ::printf("CHECK bus %s %s 0x%02X %s%s\n", g_phase, dir, a, ack ? "ACK" : "NACK", bytes.c_str());
  }
  int addr_ = 0;
  std::vector<uint8_t> tx_;
  std::deque<uint8_t> rx_;
};
inline TwoWire Wire;
`;

/** How many loop() passes the sketch gets after setup(). */
export const LOOP_PASSES = 3;

export interface ModelPlan {
  part: PartBoard;
  facts: PartFacts;
  /** Examples in the order they are run. */
  examples: WorkedExample[];
}

export interface Transaction {
  phase: string;
  direction: "W" | "R";
  address: number;
  ack: boolean;
  bytes: string;
}

export interface RunTrace {
  begin: { sda: number; scl: number; explicit: boolean } | null;
  transactions: Transaction[];
  serial: { phase: string; text: string }[];
  ended: string;
  finished: boolean;
}

export interface ExampleResult {
  ref: string;
  measurement: string;
  raw_hex: string;
  expected: number;
  tolerance: number;
  /** The printed number that matched, as printed; null when none did. */
  printed: string | null;
  decoded: boolean;
}

export interface HostRun {
  ran: boolean;
  /** Why it did not run, when it did not. */
  reason: string | null;
  sandbox: string;
  seconds: number;
  /** The run with a mid-range worked example loaded: the trace the findings quote. */
  trace: RunTrace | null;
  examples: ExampleResult[];
  /** True when the sketch printed at least one number that changes with the measured value. */
  observed_value: boolean;
  log: string;
}

interface Ran {
  code: number | null;
  output: string;
  seconds: number;
  missing: boolean;
}

function run(command: string, argv: string[], options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<Ran> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(command, argv, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"], env: options.env ?? process.env });
    let output = "";
    let missing = false;
    const timer = setTimeout(() => {
      output += `\n[killed after ${options.timeoutMs / 1000} s]`;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    const take = (chunk: Buffer) => {
      if (output.length < 400_000) output += chunk;
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => {
      missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      clearTimeout(timer);
      done({ code: -1, output: `${output}\n${error.message}`, seconds: (Date.now() - started) / 1000, missing });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output, seconds: (Date.now() - started) / 1000, missing });
    });
  });
}

// ---------- the sandbox ----------

let bwrapWorks: boolean | null = null;
function haveBwrap(): boolean {
  bwrapWorks ??= spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "/bin/true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  return bwrapWorks;
}

export const SANDBOX = "bubblewrap: no network, read-only system, empty home and /tmp, only the job's work directory writable";

/**
 * A command line that runs inside the sandbox with only `work` (and `extra`) writable. null when bubblewrap is not
 * usable here: customer code is then not compiled or run at all, unless CHECK_UNSANDBOXED=1 (the operator's choice
 * for a trusted local run; never set on the server).
 */
function sandboxed(work: string, command: string, argv: string[], extra: string[] = []): { command: string; argv: string[]; label: string } | null {
  if (!haveBwrap()) return process.env.CHECK_UNSANDBOXED === "1" ? { command, argv, label: "none (CHECK_UNSANDBOXED=1)" } : null;
  const binds = [work, ...extra].flatMap((path) => ["--bind", path, path]);
  return {
    command: "bwrap",
    argv: ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/home", "--tmpfs", "/root", "--tmpfs", "/run", ...binds, "--unshare-all", "--die-with-parent", "--new-session", "--chdir", work, command, ...argv],
    label: SANDBOX,
  };
}

function writeAll(dir: string, files: { path: string; content: string }[]) {
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

// ---------- laying the firmware out ----------

export interface Layout {
  kind: "arduino" | "platformio";
  /** Translation units, relative to the firmware root. The sketch (all .ino joined) is "__sketch.cpp". */
  units: string[];
  includeDirs: string[];
  files: FwFile[];
  /** The file that holds setup(), for messages. */
  main: string | null;
}

const SAFE = /^[A-Za-z0-9_.+-]+(\/[A-Za-z0-9_.+-]+)*$/;

/** Arduino sketch (one or more .ino in the root) or PlatformIO project (src/, include/, lib/). */
export function layoutFirmware(input: FwFile[]): Layout {
  const files = input.filter((file) => SAFE.test(file.path) && !file.path.split("/").some((part) => part === ".." || part.startsWith(".")) && isSource(file.path));
  const inos = files.filter((file) => file.path.endsWith(".ino"));
  const isUnit = (path: string) => /\.(cpp|cc|cxx|c)$/i.test(path);
  const dirs = [...new Set(files.map((file) => (file.path.includes("/") ? dirname(file.path) : ".")))];
  const pio = files.some((file) => file.path.startsWith("src/")) && !inos.some((file) => !file.path.includes("/"));
  const out = [...files];
  const units = files.filter((file) => isUnit(file.path) && !/(^|\/)(test|tests|examples?|extras)\//i.test(file.path)).map((file) => file.path);
  let main = files.find((file) => isUnit(file.path) && /\bvoid\s+setup\s*\(/.test(file.content))?.path ?? null;
  if (inos.length) {
    // The Arduino build joins the .ino files (the one with setup() first here) into one translation unit.
    const ordered = [...inos].sort((a, b) => Number(/\bvoid\s+setup\s*\(/.test(b.content)) - Number(/\bvoid\s+setup\s*\(/.test(a.content)) || a.path.localeCompare(b.path));
    main = ordered[0].path;
    out.push({ path: "__sketch.cpp", content: `#include <Arduino.h>\n${ordered.map((file) => `#line 1 "${file.path}"\n${file.content}`).join("\n")}\n` });
    units.push("__sketch.cpp");
  }
  return { kind: pio ? "platformio" : "arduino", units, includeDirs: dirs, files: out, main };
}

// ---------- the harness ----------

function buildModelBody(spec: Spec): string {
  const main = hostTestFiles(spec).files.find((file) => file.path === "test_main.cpp")?.content ?? "";
  const match = /static void build_model\(Model &m\) \{\n([\s\S]*?)\n\}\n/.exec(main);
  if (!match) throw new Error("the sensor model's build_model() was not found in the generated host test");
  return match[1];
}

/** Status bits the datasheet names as "data ready": [register, bit]. They read as set once a conversion has finished. */
function readyBits(spec: Spec): [number, number][] {
  const out: [number, number][] = [];
  for (const register of spec.registers) {
    for (const field of register.bit_fields ?? []) {
      if (field.msb === field.lsb && /^(data[_ ]?ready|drdy|rdy|data[_ ]?rdy)$/i.test(field.name.trim())) out.push([register.address, field.lsb]);
    }
  }
  return out;
}

function harness(plans: ModelPlan[], mcu: McuModule): string {
  const builders = plans.map((plan, i) => `static void build_model_${i}(Model &m) {\n${buildModelBody(plan.facts.spec)}\n}`);
  const attach = plans.map((plan, i) => {
    const part = plan.part;
    const answers = part.silent.length === 0 && part.address !== null;
    const ready = readyBits(plan.facts.spec).map(([register, bit]) => `  models[${i}].ready.push_back({${register}, ${bit}});`);
    return [
      `  build_model_${i}(models[${i}]);`,
      ...ready,
      answers ? `  Wire.devices[0x${part.address!.toString(16)}] = &models[${i}];  // ${part.ref}: ${part.strap_text}` : `  // ${part.ref} cannot answer on this board: ${part.silent.join("; ") || "no address"}`,
    ].join("\n");
  });
  const first = plans[0].part;
  return `// Generated by FirstAck check: the customer's firmware on the bus their netlist configures.
#include <Arduino.h>
#include <Wire.h>
#include "model.h"
#include <csignal>
#include <unistd.h>

void setup();
void loop();

// The stored sensor model, plus status bits the datasheet names "data ready": set once a conversion has finished.
struct CheckModel : Model {
  struct Ready { int reg; int bit; };
  std::vector<Ready> ready;
  bool onRead(size_t n, std::vector<uint8_t> &out) override {
    std::string why;
    bool valid = data_valid(why);
    for (auto &r : ready) {
      if (!regs.count(r.reg)) continue;
      Reg &reg = regs[r.reg];
      int index = reg_lsb_first ? r.bit / 8 : reg.nbytes - 1 - r.bit / 8;
      if (index < 0 || index >= reg.nbytes) continue;
      if (valid) reg.live[index] |= uint8_t(1u << (r.bit % 8)); else reg.live[index] &= uint8_t(~(1u << (r.bit % 8)));
    }
    return Model::onRead(n, out);
  }
};

${builders.join("\n")}

static CheckModel models[${plans.length}];
static void check_end(const char *how) {
  Serial.finish();
  printf("CHECK end %s\\n", how);
  for (int i = 0; i < ${plans.length}; i++) for (auto &n : models[i].notes) printf("CHECK note %d %s\\n", i, n.c_str());
  printf("CHECK done\\n");
  fflush(stdout);
}
static void check_alarm(int) { check_end("stopped after 2 s: the sketch waits forever"); _exit(0); }

// argv: pairs "<model index> <measurement index> <raw>" as one argument each, e.g. 0:0:0xC80
int main(int argc, char **argv) {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  Wire.board_sda = ${first.sda_gpio ?? -1};  // ${mcu.label}: where the netlist puts SDA
  Wire.board_scl = ${first.scl_gpio ?? -2};
${attach.join("\n")}
  g_now_us = 60000000ULL;
  for (int i = 1; i < argc; i++) {
    unsigned model = 0, meas = 0; unsigned long long raw = 0;
    if (sscanf(argv[i], "%u:%u:%llx", &model, &meas, &raw) == 3 && model < ${plans.length} && meas < models[model].meas.size()) models[model].meas[meas].raw = raw;
  }
  for (auto &m : models) m.load();
  signal(SIGALRM, check_alarm);
  alarm(2);
  g_phase = "setup";
  setup();
  Serial.finish();
  g_phase = "loop";
  for (int pass = 0; pass < ${LOOP_PASSES}; pass++) loop();
  check_end("setup() and ${LOOP_PASSES} loop() passes ran");
  return 0;
}
`;
}

function parseTrace(output: string): RunTrace {
  const trace: RunTrace = { begin: null, transactions: [], serial: [], ended: "crashed or was killed", finished: false };
  for (const line of output.split("\n")) {
    let match: RegExpExecArray | null;
    if ((match = /^CHECK begin (-?\d+) (-?\d+) ([01])$/.exec(line))) trace.begin ??= { sda: Number(match[1]), scl: Number(match[2]), explicit: match[3] === "1" };
    else if ((match = /^CHECK bus (\w+) (W|R) 0x([0-9A-Fa-f]+) (ACK|NACK)\s*(.*)$/.exec(line)))
      trace.transactions.push({ phase: match[1], direction: match[2] as "W" | "R", address: parseInt(match[3], 16), ack: match[4] === "ACK", bytes: match[5].trim() });
    else if ((match = /^CHECK serial (\w+) (.*)$/.exec(line))) trace.serial.push({ phase: match[1], text: match[2].slice(0, 300) });
    else if ((match = /^CHECK end (.*)$/.exec(line))) trace.ended = match[1];
    else if (line === "CHECK done") trace.finished = true;
  }
  return trace;
}

/** Decimal numbers a sketch printed (hex words like 0x0117 are not values). */
function numbers(serial: { text: string }[]): string[] {
  return serial.flatMap((line) => [...line.text.replace(/0[xX][0-9a-fA-F]+/g, " ").matchAll(/(?<![\w.])[-+\u2212]?\d+(?:\.\d+)?(?!\w)/g)].map((m) => m[0].replace("\u2212", "-")));
}

/** Half a device step (the datasheet's resolution) plus half of the last digit the sketch printed. */
function allowed(spec: Spec, example: WorkedExample, printed: string): number {
  const measurement = spec.measurements.find((m) => m.id === example.measurement_id);
  const conversion = measurement?.conversion;
  const step = conversion && conversion.linear ? Math.abs(conversion.scale_numerator / (conversion.scale_denominator || 1)) : null;
  const decimals = printed.split(".")[1]?.length ?? 0;
  const halfDigit = 0.5 * 10 ** -decimals;
  return (step !== null && step > 0 ? step / 2 : tolerance(example.expected_value)) + halfDigit;
}

const midExample = (examples: WorkedExample[]) => {
  const nonZero = [...examples].sort((a, b) => a.expected_value - b.expected_value).filter((e) => e.expected_value !== 0);
  return nonZero[Math.floor(nonZero.length / 2)] ?? examples[0];
};

export const MAX_EXAMPLES = 16;

/** Compile the firmware for the host and run it once per worked example on the bus the netlist configures. */
export async function runOnHost(workDir: string, files: FwFile[], plans: ModelPlan[], mcu: McuModule): Promise<HostRun> {
  const started = Date.now();
  const none = (reason: string, log = ""): HostRun => ({ ran: false, reason, sandbox: "not used", seconds: (Date.now() - started) / 1000, trace: null, examples: [], observed_value: false, log });
  const layout = layoutFirmware(files);
  if (!layout.units.length) return none("the firmware has no .ino or .cpp file");
  if (!layout.files.some((file) => /\bvoid\s+setup\s*\(/.test(file.content)) || !layout.files.some((file) => /\bvoid\s+loop\s*\(/.test(file.content)))
    return none("the firmware has no setup() and loop() (Arduino framework): other frameworks are read, not run");

  const dir = resolve(workDir, "host");
  rmSync(dir, { recursive: true, force: true });
  const model = hostTestFiles(plans[0].facts.spec).files.find((file) => file.path === "model.h");
  if (!model) return none("the sensor model header is missing");
  let harnessText: string;
  try {
    harnessText = harness(plans, mcu);
  } catch (error) {
    return none(error instanceof Error ? error.message : String(error));
  }
  writeAll(dir, [
    ...layout.files.map((file) => ({ path: join("fw", file.path), content: file.content })),
    { path: "core/Arduino.h", content: ARDUINO_H },
    { path: "core/Wire.h", content: WIRE_H },
    { path: "core/model.h", content: model.content },
    { path: "core/check_main.cpp", content: harnessText },
  ]);
  const cxx = process.env.HOST_CXX || "/usr/bin/g++";
  const compileArgs = [
    "-std=gnu++17", "-O0", "-w", "-fmax-errors=10", "-fpermissive",
    `-DCHECK_DEFAULT_SDA=${mcu.arduino.sda}`, `-DCHECK_DEFAULT_SCL=${mcu.arduino.scl}`, "-DARDUINO=10819", "-DESP32=1", "-DARDUINO_ARCH_ESP32=1",
    "-I", "core", ...layout.includeDirs.flatMap((d) => ["-I", join("fw", d)]),
    ...layout.units.map((unit) => join("fw", unit)), "core/check_main.cpp", "-o", "check_fw",
  ];
  const build = sandboxed(dir, cxx, compileArgs);
  if (!build) return none("no sandbox on this machine (bubblewrap is not usable): the firmware was not compiled or run");
  const compiled = await run(build.command, build.argv, { cwd: dir, timeoutMs: 60_000 });
  if (compiled.missing) return none("no host C++ compiler on this machine");
  if (compiled.code !== 0) {
    const errors = compiled.output.split("\n").filter((line) => /error|fatal/i.test(line)).slice(0, 6).join("\n").replaceAll(`${dir}/`, "");
    return { ...none(`the firmware does not build against the host Arduino core (only Arduino.h and Wire.h are provided): ${errors.split("\n")[0]?.slice(0, 240) ?? "compile failed"}`, compiled.output.slice(0, 4000).replaceAll(`${dir}/`, "")), sandbox: build.label };
  }

  // One run per worked example; every other measurement holds its mid-range example.
  const defaults = plans.flatMap((plan, modelIndex) =>
    plan.facts.spec.measurements.flatMap((m, measIndex) => {
      const mid = midExample(plan.examples.filter((e) => e.measurement_id === m.id));
      return mid ? [{ modelIndex, measIndex, raw: mid.raw }] : [];
    }),
  );
  const argsFor = (override?: { modelIndex: number; measIndex: number; raw: number }) =>
    defaults.map((d) => (override && d.modelIndex === override.modelIndex && d.measIndex === override.measIndex ? override : d)).map((d) => `${d.modelIndex}:${d.measIndex}:0x${d.raw.toString(16)}`);
  const exec = async (argv: string[]) => {
    const command = sandboxed(dir, join(dir, "check_fw"), argv)!;
    return run(command.command, command.argv, { cwd: dir, timeoutMs: 10_000 });
  };
  const main = await exec(argsFor());
  const trace = parseTrace(main.output);
  let log = main.output.slice(0, 6000);

  const cases = plans.flatMap((plan, modelIndex) =>
    plan.examples.slice(0, MAX_EXAMPLES).map((example) => ({ plan, modelIndex, measIndex: plan.facts.spec.measurements.findIndex((m) => m.id === example.measurement_id), example })),
  ).filter((c) => c.measIndex >= 0);
  const outputs: string[][] = [];
  // The examples are only worth running when the sketch got data from a part and came back from setup() and loop().
  const reached = trace.finished && /^setup\(\)/.test(trace.ended) && trace.transactions.some((t) => t.ack && t.direction === "R" && t.bytes);
  for (const c of reached ? cases : []) {
    const ran = await exec(argsFor({ modelIndex: c.modelIndex, measIndex: c.measIndex, raw: c.example.raw }));
    outputs.push(numbers(parseTrace(ran.output).serial));
  }
  // A number printed in every run although the measured value changed is not the value (a sensor index, a version).
  const distinct = new Set(cases.map((c) => c.example.expected_value)).size;
  const constant = new Set(distinct > 1 && outputs.length > 1 ? outputs[0].filter((token) => outputs.every((list) => list.includes(token))) : []);
  const examples = (reached ? cases : []).map((c, i): ExampleResult => {
    const candidates = outputs[i].filter((token) => !constant.has(token));
    const printed = candidates.find((token) => Math.abs(Number(token) - c.example.expected_value) <= allowed(c.plan.facts.spec, c.example, token)) ?? null;
    return { ref: c.plan.part.ref, measurement: c.example.measurement_id, raw_hex: c.example.raw_hex, expected: c.example.expected_value, tolerance: allowed(c.plan.facts.spec, c.example, printed ?? "0.0"), printed, decoded: printed !== null };
  });
  const observed = outputs.some((list) => list.some((token) => !constant.has(token)));
  if (!trace.finished) log += "\n[the run did not finish]";
  return { ran: true, reason: null, sandbox: build.label, seconds: (Date.now() - started) / 1000, trace, examples, observed_value: observed, log };
}

// ---------- PlatformIO, for the real target ----------

export interface TargetBuild {
  /** null = not attempted. */
  ok: boolean | null;
  board: string;
  detail: string;
  seconds: number;
}

/**
 * Build the firmware for the board that matches the MCU, with OUR platformio.ini (the customer's is never used: it
 * can name scripts to execute). Sources only. Skipped unless the toolchain is installed and CHECK_PIO is not "0".
 */
export async function pioBuild(workDir: string, files: FwFile[], mcu: McuModule): Promise<TargetBuild> {
  const board = mcu.pio_board;
  const skip = (detail: string): TargetBuild => ({ ok: null, board, detail, seconds: 0 });
  if (process.env.CHECK_PIO === "0") return skip("not run (PlatformIO build switched off for this run)");
  const pioHome = process.env.PLATFORMIO_CORE_DIR || join(homedir(), ".platformio");
  if (!existsSync(join(pioHome, "packages", "framework-arduinoespressif32"))) return skip("not run (the PlatformIO ESP32 toolchain is not installed on this machine)");
  const layout = layoutFirmware(files);
  if (!layout.units.length) return skip("not run (no source files)");
  const dir = resolve(workDir, "pio");
  rmSync(dir, { recursive: true, force: true });
  const sources = layout.files.filter((file) => file.path !== "__sketch.cpp");
  const placed = sources.map((file) => {
    if (layout.kind === "platformio") return { path: file.path, content: file.content };
    return { path: join("src", file.path.endsWith(".ino") ? file.path.replace(/\.ino$/, ".ino.cpp") : file.path), content: file.path.endsWith(".ino") ? `#include <Arduino.h>\n${file.content}` : file.content };
  });
  writeAll(dir, [{ path: "platformio.ini", content: `[env:check]\nplatform = espressif32\nboard = ${board}\nframework = arduino\n` }, ...placed]);
  const command = sandboxed(dir, process.env.PIO_CMD || "pio", ["run", "-d", dir, "-e", "check"], [pioHome]);
  if (!command) return skip("not run (no sandbox on this machine)");
  const ran = await run(command.command, command.argv, { cwd: dir, timeoutMs: 600_000, env: { ...process.env, PLATFORMIO_CORE_DIR: pioHome, HOME: pioHome } });
  if (ran.missing) return skip("not run (pio is not installed on this machine)");
  const error = ran.output.split("\n").find((line) => /error:|Error:/.test(line))?.trim().slice(0, 200) ?? "";
  return { ok: ran.code === 0, board, detail: ran.code === 0 ? `built for ${board} with PlatformIO` : `PlatformIO build for ${board} failed${error ? `: ${error}` : ""}`, seconds: Math.round(ran.seconds * 10) / 10 };
}
