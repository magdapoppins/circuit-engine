// Hardware-free check: a fake Arduino/Wire and an I2C device model generated FROM THE SPEC.
// The model answers only at the spec address and registers/commands, holds data back until the conversion
// time has passed (and the required start writes were made), adds the CRC, and serves the raw words of the
// datasheet's worked examples. The driver under test is the same source PlatformIO compiles.
import type { MeasurementSpec, Spec, WorkedExample } from "./spec";

export interface TimingBound { typical_ms: number | null; maximum_ms: number | null }
interface Configuration {
  register: number;
  mode_mask: number;
  shutdown_values: number[];
  one_shot_mask?: number;
  one_shot_value?: number;
  averages?: number[];
  average_shift?: number;
  resolution_shift?: number;
  protected_registers?: number[];
}
interface DeviceTiming {
  power_up: TimingBound;
  conversion: TimingBound;
  commands?: Record<number, TimingBound>;
  /** Reset-to-ADC-start is not a specified I2C power-up guarantee. */
  reset_to_adc?: TimingBound;
  configuration?: Configuration;
  precursors?: number[];
  crc_example?: { raw: number; crc: number };
  /** Explicit response layout for devices that expose one unaddressed data word after a mode opcode. */
  direct_word?: { bytes: number; opcode: Record<number, { repeatable: boolean; explicit_source?: boolean }> };
}
const time = (typical_ms: number | null, maximum_ms: number | null): TimingBound => ({ typical_ms, maximum_ms });

// Audited against SBOS854F §6.5/7.5.1, SNOSD82D §6.5/7.3.2/7.6.1,
// SNIS237A (TMP118) electrical characteristics, SBOS448G §7.5/8.6.1,
// Sensirion SHT4x v6.4 tables 5/8 and STCC4 v1 §2.6/3.4.
// A legacy extracted scalar does not say whether it was typical or maximum.
const AUDITED: Record<string, DeviceTiming> = {
  TMP1075: { power_up: time(null, null), reset_to_adc: time(0.3, null), conversion: time(5.5, 7),
    configuration: { register: 1, mode_mask: 0x100, shutdown_values: [0x100], one_shot_mask: 0x8000, one_shot_value: 0x8000, protected_registers: [2, 3] } },
  TMP117: { power_up: time(null, null), reset_to_adc: time(1.5, null), conversion: time(15.5, 17.5),
    configuration: { register: 1, mode_mask: 0x0c00, shutdown_values: [0x0400, 0x0c00], one_shot_mask: 0x0c00, one_shot_value: 0x0c00, average_shift: 5, averages: [1, 8, 32, 64], protected_registers: [2, 3, 5, 6, 8] } },
  TMP118: { power_up: time(null, null), reset_to_adc: time(1, null), conversion: time(11.1, null),
    configuration: { register: 1, mode_mask: 0x0c00, shutdown_values: [0x0400, 0x0c00] } },
  // Reset configuration converts shunt and bus sequentially, 586 us maximum each.
  INA219: { power_up: time(null, null), conversion: time(1.064, 1.172),
    configuration: { register: 0, mode_mask: 7, shutdown_values: [0, 4], resolution_shift: 7 } },
  SHT40: { power_up: time(0.3, 1), conversion: time(6.9, 8.3),
    commands: { 0xfd: time(6.9, 8.3), 0xf6: time(3.7, 4.5), 0xe0: time(1.3, 1.6), 0x94: time(null, 1),
      0x39: time(1000, 1100), 0x2f: time(1000, 1100), 0x1e: time(1000, 1100),
      0x32: time(100, 110), 0x24: time(100, 110), 0x15: time(100, 110) }, crc_example: { raw: 0xbeef, crc: 0x92 } },
  STCC4: { power_up: time(10, null), conversion: time(null, 500), commands: { 0x219d: time(null, 500), 0xec05: time(null, 1) }, precursors: [0x219d] },
  // ROHM BH1750FVI: instruction table, measurement sequences and electro-optical
  // characteristics at default MTreg. The mode byte starts conversion, not a register pointer.
  BH1750: { power_up: time(null, null), conversion: time(120, 180),
    commands: { 0x10: time(120, 180), 0x11: time(120, 180), 0x13: time(16, 24),
      0x20: time(120, 180), 0x21: time(120, 180), 0x23: time(16, 24) },
    direct_word: { bytes: 2, opcode: { 0x10: { repeatable: true }, 0x11: { repeatable: true, explicit_source: true }, 0x13: { repeatable: true },
      0x20: { repeatable: false }, 0x21: { repeatable: false, explicit_source: true }, 0x23: { repeatable: false } } } },
};

export function deviceTiming(spec: Spec): DeviceTiming | undefined {
  const name = spec.mpn.trim().toUpperCase();
  const key = /^SHT40(?:-[A-Z0-9]+)?$/.test(name) ? "SHT40" : name;
  return Object.prototype.hasOwnProperty.call(AUDITED, key) ? AUDITED[key] : undefined;
}

export function deviceId(spec: Spec) {
  return spec.registers.find(r => /^(?:device|chip|die)[ _-]*(?:id|identification)(?:[ _-]*register)?$/i.test(r.name.trim()) && r.reset_value !== null);
}

/** Independent of C++ source; sample the entire encoded field, not just the printed examples. */
export function oracleVectors(m: MeasurementSpec): { raw: number; expected: number; tolerance: number }[] {
  const c = m.conversion;
  if (!c.linear || !Number.isFinite(c.scale_numerator / c.scale_denominator) || c.scale_numerator === 0) return [];
  const width = m.field_msb - m.field_lsb + 1;
  const modulus = 2 ** width;
  const quantum = c.scale_numerator / c.scale_denominator;
  const fields = [0, 1, modulus / 2 - 1, modulus / 2, modulus - 2, modulus - 1];
  let state = 0x73a8512d;
  const random32 = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
  for (let i = 0; i < 256; ++i) fields.push((random32() * 65536 + (random32() >>> 16)) % modulus);
  return [...new Set(fields)].map(field => {
    const value = m.signed && field >= modulus / 2 ? field - modulus : field;
    const expected = value * quantum + c.offset;
    // Quarter of one output LSB plus an allowance for 32-bit floating-point arithmetic.
    const tolerance = Math.abs(quantum) / 4 + (Math.abs(value * quantum) + Math.abs(c.offset)) * 2 ** -21;
    return { raw: field * 2 ** m.field_lsb, expected, tolerance };
  });
}

const ARDUINO_H = String.raw`// Fake Arduino core for host tests: time only moves when the code waits or talks on the bus.
#pragma once
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <math.h>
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
#define F(x) x
#define PROGMEM
#define HIGH 1
#define LOW 0
#define INPUT 0
#define OUTPUT 1
#define HEX 16
#define DEC 10
#define BIN 2
#define constrain(v, lo, hi) ((v) < (lo) ? (lo) : ((v) > (hi) ? (hi) : (v)))
using std::isnan;
using std::isinf;
struct FakeSerial {
  template <class... A> void begin(A...) {}
  template <class... A> size_t print(A...) { return 0; }
  template <class... A> size_t println(A...) { return 0; }
  template <class... A> size_t printf(A...) { return 0; }
  operator bool() const { return true; }
};
inline FakeSerial Serial;
`;

const WIRE_H = String.raw`// Fake Wire: routes every transaction to a device model and records it.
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
  std::vector<std::string> trace;
  long transactions = 0;
  template <class... A> bool begin(A...) { return true; }
  template <class... A> void setClock(A...) {}
  template <class... A> void setTimeOut(A...) {}
  void beginTransmission(int a) { addr_ = a; tx_.clear(); }
  size_t write(uint8_t b) { tx_.push_back(b); return 1; }
  size_t write(int b) { return write((uint8_t)b); }
  size_t write(const uint8_t *d, size_t n) { for (size_t i = 0; i < n; i++) write(d[i]); return n; }
  uint8_t endTransmission(bool = true) {
    step(tx_.size());
    bool ack = devices.count(addr_) && devices[addr_]->onWrite(tx_);
    log("W", addr_, tx_, ack);
    return ack ? 0 : 2;
  }
  template <class A, class N> uint8_t requestFrom(A a, N n) { return request((int)a, (size_t)n); }
  template <class A, class N, class S> uint8_t requestFrom(A a, N n, S) { return request((int)a, (size_t)n); }
  int available() { return (int)rx_.size(); }
  int read() { if (rx_.empty()) return -1; int b = rx_.front(); rx_.pop_front(); return b; }
  int peek() { return rx_.empty() ? -1 : rx_.front(); }
  size_t readBytes(uint8_t *buf, size_t n) { size_t i = 0; for (; i < n && !rx_.empty(); i++) buf[i] = (uint8_t)read(); return i; }
  void flush() {}
  void reset() { devices.clear(); trace.clear(); rx_.clear(); tx_.clear(); transactions = 0; }
 private:
  uint8_t request(int a, size_t n) {
    step(0); // decide at the address byte, before reading any response data
    std::vector<uint8_t> out;
    const bool ack = n > 0 && n <= UINT8_MAX && devices.count(a) && devices[a]->onRead(n, out);
    if (!ack) out.clear();
    g_now_us += 100 * out.size();
    rx_.assign(out.begin(), out.end());
    log("R", a, out, ack);
    return (uint8_t)out.size();
  }
  void step(size_t bytes) {
    g_now_us += 100 * (bytes + 1);
    if (++transactions > 20000) { printf("ABORT more than 20000 bus transactions in one test\n"); exit(3); }
  }
  void log(const char *dir, int a, const std::vector<uint8_t> &d, bool ack) {
    if (trace.size() > 40) return;
    char line[400];
    int n = snprintf(line, sizeof line, "t=%.2f ms %s addr 0x%02X %s", g_now_us / 1000.0, dir, a, ack ? "ACK " : "NACK");
    for (size_t i = 0; i < d.size() && n < 380; i++) n += snprintf(line + n, sizeof line - n, " %02X", d[i]);
    trace.push_back(line);
  }
  int addr_ = 0;
  std::vector<uint8_t> tx_;
  std::deque<uint8_t> rx_;
};
inline TwoWire Wire;
`;

const MODEL_H = String.raw`// Generic I2C device model; spec_data.h fills it from the datasheet spec.
#pragma once
#include <Wire.h>
#include <algorithm>
#include <optional>
#include <utility>

struct Model : I2CDevice {
  using Byte = std::pair<int, int>;  // register address and byte offset
  struct Reg {
    int nbytes = 1;
    std::vector<uint8_t> reset, live;
    bool reset_known = false, live_known = false;
    unsigned data = 0, seeded = 0, conflict = 0;
  };
  struct Cmd {
    std::vector<uint8_t> code;
    int response = 0;
    int64_t duration_us = -1;
    bool repeatable = false, direct_word = false;
  };
  struct Meas {
    int source = 0, offset = 0, nbytes = 2;
    bool lsb_first = false;
    std::optional<uint64_t> raw;
    std::vector<Byte> span;
  };
  struct Start { int reg; uint32_t mask, value; bool seen = false; };

  bool is_command = false, missing_trigger_wait = false;
  bool reg_lsb_first = false;
  uint64_t conversion_us = 0, power_us = 0;
  uint64_t busy_until = 0;
  int config_reg = -1, id_reg = -1;
  uint32_t mode_mask = 0, one_shot_mask = 0, one_shot_value = 0;
  int average_shift = 0, resolution_shift = -1;
  std::vector<uint32_t> shutdown_values;
  std::vector<int> averages, protected_regs, precursors;
  bool id_read = false, unintended_write = false, one_shot = false;
  int measurement_reads = 0;
  int crc_example_raw = -1;
  uint8_t crc_example_reply = 0;
  bool has_crc = false, corrupt_crc = false;
  uint8_t crc_poly = 0, crc_init = 0, crc_xor = 0;
  std::map<int, Reg> regs;
  std::vector<Cmd> cmds;
  std::vector<Meas> meas;
  std::vector<Start> starts;
  std::vector<std::string> notes;

  int pointer = 0;
  int pending = -1;
  uint64_t ready_at = 0;
  uint64_t last_config_write = 0;

  void note(const std::string &text) { if (notes.size() < 12) notes.push_back(text); }
  static std::string num(double v) { char b[40]; snprintf(b, sizeof b, "%.2f", v); return b; }
  static std::string hx(unsigned v) { char b[20]; snprintf(b, sizeof b, "0x%02X", v); return b; }

  void add_register(int address, int nbytes, uint32_t reset, bool known = true) {
    Reg r; r.nbytes = nbytes; r.reset_known = r.live_known = known;
    for (int i = 0; i < nbytes; i++) r.reset.push_back(uint8_t(reg_lsb_first ? reset >> (8 * i) : reset >> (8 * (nbytes - 1 - i))));
    r.live = r.reset;
    regs[address] = r;
  }
  uint8_t crc8(const uint8_t *d, int n) const {
    uint8_t c = crc_init;
    for (int i = 0; i < n; i++) { c ^= d[i]; for (int b = 0; b < 8; b++) c = (c & 0x80) ? uint8_t((c << 1) ^ crc_poly) : uint8_t(c << 1); }
    return uint8_t(c ^ crc_xor ^ (corrupt_crc ? 0x01 : 0x00));
  }
  std::vector<uint8_t> raw_bytes(const Meas &m) const {
    std::vector<uint8_t> b;
    for (int k = 0; k < m.nbytes; k++) b.push_back(uint8_t(*m.raw >> (8 * (m.lsb_first ? k : m.nbytes - 1 - k))));
    return b;
  }
  // Rebuild byte spans from the map, independent of which worked vector is loaded.
  void load() {
    if (meas.empty()) { note("no agreed measurement layout to model"); return; }
    if (std::none_of(meas.begin(), meas.end(), [](const Meas &m) { return m.raw.has_value(); }))
      note(is_command && has_crc
        ? "no raw measurement vector is attached to the model: the command layout and CRC describe the frame, not the raw measurement words it carries"
        : "no raw measurement vector is attached to the model");
    if (is_command) return;
    for (auto &entry : regs) entry.second.data = entry.second.seeded = entry.second.conflict = 0;
    for (auto &m : meas) {
      m.span.clear();
      if (m.offset < 0 || m.offset > 1024) { note("measurement byte offset is outside the register map"); continue; }
      auto bytes = m.raw ? raw_bytes(m) : std::vector<uint8_t>{};
      int address = m.source, pos = m.offset;
      for (int i = 0; i < m.nbytes; ++i) {
        auto r = regs.find(address);
        while (r != regs.end() && pos >= r->second.nbytes) {
          pos -= r->second.nbytes;
          r = regs.find(++address);
        }
        if (r == regs.end()) { note("measurement spans an unknown register " + hx(address)); break; }
        m.span.emplace_back(address, pos);
        const unsigned bit = 1u << pos;
        r->second.data |= bit;
        if (m.raw) {
          if ((r->second.seeded & bit) && r->second.live[pos] != bytes[i]) r->second.conflict |= bit;
          r->second.live[pos] = bytes[i];
          r->second.seeded |= bit;
        }
        ++pos;
      }
    }
  }
  bool data_valid(std::string &why) const {
    for (auto &s : starts) if (!s.seen) { why = "required start write to register " + hx(s.reg) + " (mask " + hx(s.mask) + " = " + hx(s.value) + ") was never made"; return false; }
    if (missing_trigger_wait) { why = "no agreed conversion wait after the required start write"; return false; }
    const uint32_t cfg = config_reg >= 0 ? config() : 0;
    for (auto v : shutdown_values) if ((cfg & mode_mask) == v && !one_shot) {
      why = "configuration is in shutdown: stale data returned"; return false;
    }
    const uint64_t duration = averages.empty() ? conversion_us : conversion_us * averages[(cfg >> average_shift) & 3];
    if (g_now_us < last_config_write + duration) {
      why = "data register read " + num((g_now_us - last_config_write) / 1000.0) + " ms after a configuration write; a conversion takes " + num(duration / 1000.0) + " ms: stale data returned";
      return false;
    }
    return true;
  }

  uint32_t config() const {
    auto found = regs.find(config_reg);
    if (found == regs.end()) return 0;
    uint32_t value = 0;
    const auto &r = found->second;
    for (int i = 0; i < r.nbytes; ++i) value |= uint32_t(r.live[i]) << (8 * (reg_lsb_first ? i : r.nbytes - 1 - i));
    return value;
  }
  bool onWrite(const std::vector<uint8_t> &d) override {
    if (power_us && g_now_us < power_us) { note("NACK: device is still powering up"); return false; }
    if (d.empty()) return true;  // address probe, never a trigger
    if (is_command) {
      for (size_t i = 0; i < cmds.size(); i++) {
        if (cmds[i].code != d) continue;
        if (g_now_us < busy_until) { note("NACK: previous conversion is still busy"); return false; }
        pending = cmds[i].response > 0 ? int(i) : -1;
        ready_at = g_now_us + std::max<int64_t>(0, cmds[i].duration_us);
        for (auto precursor : precursors) if (int(i) == precursor) busy_until = ready_at;
        return true;
      }
      note("NACK: bytes written are not a command in the spec");
      return false;
    }
    if (!regs.count(d[0])) { note("NACK: write to register " + hx(d[0]) + " which is not in the spec"); return false; }
    size_t i = 1;
    for (int address = d[0]; i < d.size(); ++address) {
      auto found = regs.find(address);
      if (found == regs.end()) { note("NACK: write ran into register " + hx(address) + " which is not in the spec"); return false; }
      if (d.size() - i < size_t(found->second.nbytes)) { note("NACK: partial write to register " + hx(address)); return false; }
      i += found->second.nbytes;
    }
    pointer = d[0];
    i = 1;
    for (int address = pointer; i < d.size(); ++address) {
      Reg &r = regs.at(address);
      uint32_t value = 0;
      for (int k = 0; k < r.nbytes; k++) {
        if (!(r.data & (1u << k))) r.live[k] = d[i + k];
        value |= uint32_t(d[i + k]) << (reg_lsb_first ? 8 * k : 8 * (r.nbytes - 1 - k));
      }
      r.live_known = true;
      bool start_register = false;
      for (auto &s : starts) if (s.reg == address) { s.seen = (value & s.mask) == s.value; start_register = true; }
      for (auto reg : protected_regs) if (reg == address && r.live != r.reset) { unintended_write = true; note("unexpected write to register " + hx(address)); }
      if (address == config_reg && one_shot_mask) one_shot = (value & one_shot_mask) == one_shot_value;
      if (start_register || address == config_reg || (config_reg < 0 && starts.empty())) last_config_write = g_now_us;
      i += r.nbytes;
    }
    return true;
  }

  bool onRead(size_t n, std::vector<uint8_t> &out) override {
    if (power_us && g_now_us < power_us) { note("NACK: device is still powering up"); return false; }
    if (is_command) {
      if (pending < 0) { note("NACK: read without a command that has a response"); return false; }
      const Cmd &c = cmds[pending];
      if (c.duration_us < 0) { note("NACK: no agreed conversion wait for this command"); return false; }
      if (g_now_us < ready_at) { note("NACK: read " + num((g_now_us + c.duration_us - ready_at) / 1000.0) + " ms after the command; it needs " + num(c.duration_us / 1000.0) + " ms"); return false; }
      if (!n || n > size_t(c.response)) { note("NACK: command response is " + std::to_string(c.response) + " bytes, requested " + std::to_string(n)); return false; }
      std::vector<std::optional<uint8_t>> frame(c.response);
      int complete = 0;
      bool conflict = false;
      const auto set_byte = [&](int pos, uint8_t byte) {
        if (size_t(pos) < n && frame[pos] && *frame[pos] != byte) conflict = true;
        frame[pos] = byte;
      };
      for (const auto &m : meas) {
        if ((m.source != pending && !(m.source == -1 && c.direct_word)) || !m.raw) continue;
        if (m.offset < 0 || m.offset >= c.response || m.nbytes > c.response - m.offset) continue;
        const int end = m.offset + m.nbytes;
        const bool crc = has_crc && end < c.response;
        if (n >= size_t(end + (crc ? 1 : 0))) ++complete;
        auto bytes = raw_bytes(m);
        for (int k = 0; k < m.nbytes; ++k) set_byte(m.offset + k, bytes[k]);
        if (crc) set_byte(end, !corrupt_crc && *m.raw == uint64_t(crc_example_raw) && m.nbytes == 2 ? crc_example_reply : crc8(bytes.data(), m.nbytes));
      }
      if (conflict) { note("NACK: conflicting raw vectors overlap in the command response"); return false; }
      for (size_t i = 0; i < n; ++i) {
        if (!frame[i]) { note("NACK: command response has bytes without an agreed layout or raw vector"); return false; }
        out.push_back(*frame[i]);
      }
      measurement_reads += complete;
      if (!c.repeatable) pending = -1;
      return true;
    }
    int address = pointer, pos = 0;
    std::string why;
    const bool valid = data_valid(why);
    for (size_t i = 0; i < n; ++i) {
      auto found = regs.find(address);
      if (found == regs.end()) { note("NACK: read ran into register " + hx(address) + " which is not in the spec"); return false; }
      const Reg &r = found->second;
      const bool data = r.data & (1u << pos);
      if (data && !valid) {
        note(why);
        if (!r.reset_known) return false;
        out.push_back(r.reset[pos]);
      } else {
        if (r.conflict & (1u << pos)) { note("NACK: conflicting raw vectors overlap in register " + hx(address)); return false; }
        if (data && !(r.seeded & (1u << pos))) { note("NACK: no raw measurement vector for register " + hx(address)); return false; }
        if (!data && !r.live_known) { note("NACK: register " + hx(address) + " value is unknown (no reset value or write)"); return false; }
        uint8_t byte = r.live[pos];
        if (address == config_reg && !averages.empty() && pos == 0) byte = valid ? byte | 0x20 : byte & ~0x20;
        if (resolution_shift >= 0 && address == 2 && pos == r.nbytes - 1) {
          const uint32_t adc = (config() >> resolution_shift) & 15;
          if (adc < 3) byte &= uint8_t(~((1u << (6 - adc)) - 1u));
        }
        out.push_back(byte);
      }
      if (++pos >= r.nbytes) { pos = 0; address++; }
    }
    if (pointer == id_reg && regs.count(id_reg) && n >= size_t(regs.at(id_reg).nbytes)) id_read = true;
    if (valid) for (const auto &m : meas) {
      if (m.raw && m.span.size() == size_t(m.nbytes) && m.span.front() >= Byte(pointer, 0) && m.span.back() < Byte(address, pos))
        ++measurement_reads;
    }
    return true;
  }
};
`;

/** How far a decoded value may be from the printed one: 0.5 % or half of the last printed digit (at least 0.05). */
export function tolerance(expected: number): number {
  const text = String(expected);
  const decimals = text.includes("e") ? 6 : (text.split(".")[1]?.length ?? 0);
  return Math.max(Math.abs(expected) * 0.005, 0.5 * 10 ** -Math.max(decimals, 1));
}

const u = (value: number) => `0x${value.toString(16).toUpperCase()}`;

export interface HostTestPlan {
  files: { path: string; content: string }[];
  /** Examples in the order the harness reports them. */
  examples: WorkedExample[];
  checks: string[];
}

/** The fake core, the model data and a test main for this spec. */
export function hostTestFiles(spec: Spec, { sketchOnly = false } = {}): HostTestPlan {
  const isCommand = spec.protocol === "command";
  const defaultBytes = spec.register_width_bits == null ? null : spec.register_width_bits / 8;
  const lines: string[] = [];
  const timing = deviceTiming(spec);
  const id = deviceId(spec);
  const config = timing?.configuration;
  const power = timing?.power_up.maximum_ms ?? 0;
  lines.push(`  m.is_command = ${isCommand};`);
  lines.push(`  m.reg_lsb_first = ${spec.lsb_first === true};`);
  const conversion = timing ? timing.conversion.maximum_ms : spec.timings.conversion_time_ms;
  lines.push(`  m.power_us = ${Math.ceil(power * 1000)}ULL; m.conversion_us = ${Math.ceil((conversion ?? 0) * 1000)}ULL;`);
  if (!isCommand && spec.start_writes?.length && conversion == null) lines.push("  m.missing_trigger_wait = true;");
  if (id) lines.push(`  m.id_reg = ${u(id.address)};`);
  if (config) lines.push(`  m.config_reg = ${config.register}; m.mode_mask = ${config.mode_mask};
  m.shutdown_values = {${config.shutdown_values.join(", ")}};
  m.one_shot_mask = ${config.one_shot_mask ?? 0}; m.one_shot_value = ${config.one_shot_value ?? 0};
  m.average_shift = ${config.average_shift ?? 0}; m.averages = {${(config.averages ?? []).join(", ")}};
  m.resolution_shift = ${config.resolution_shift ?? -1}; m.protected_regs = {${(config.protected_registers ?? []).filter(reg => !spec.start_writes?.some(w => w.register === reg)).join(", ")}};`);
  if (spec.crc) lines.push(`  m.has_crc = true; m.crc_poly = ${u(spec.crc.polynomial)}; m.crc_init = ${u(spec.crc.init)}; m.crc_xor = ${u(spec.crc.xor_out)};`);

  const commands = spec.commands;
  const direct = timing?.direct_word;
  const opcode = (c: (typeof commands)[number]) => c.code.reduce((acc, byte) => acc * 256 + byte, 0);
  const directMode = (c: (typeof commands)[number]) => c.code.length === 1 ? direct?.opcode[opcode(c)] : undefined;
  const measLines: string[] = [];
  const known = new Map(spec.registers.map((r) => [r.address, r.width_bits / 8]));
  const extraRegisters = new Map<number, number>();
  for (const m of spec.measurements) {
    let source: number;
    if (isCommand) {
      const code = m.source.command ?? [];
      const directLayout = direct && m.byte_offset === 0 && m.n_bytes === direct.bytes && !spec.crc
        && !m.lsb_first && !m.signed && m.field_lsb === 0 && m.field_msb === direct.bytes * 8 - 1;
      // A blank source is not "every command". A direct word can only use audited modes
      // with the same conversion; different gains/modes require an explicit source.
      source = code.length ? commands.findIndex(c => c.code.join() === code.join() && (!direct || (directLayout && directMode(c))))
        : directLayout ? -1 : -2;
      if (code.length && source < 0) source = -2;
    } else {
      source = m.source.register ?? -1;
      // An agreed measurement layout supplies the span, not the contents of any missing register.
      if (source >= 0) for (let address = source, left = m.byte_offset + m.n_bytes; left > 0 && address <= 255; address++) {
        const width = known.get(address) ?? defaultBytes;
        if (width === null) break;
        if (!known.has(address)) extraRegisters.set(address, width);
        left -= width;
      }
    }
    measLines.push(`  m.meas.push_back({${source}, ${m.byte_offset}, ${m.n_bytes}, ${m.lsb_first}});  // ${m.id}`);
  }
  if (!isCommand) {
    // The operation pass can agree on the start target even when the map pass omits
    // it. Model that write only if the register width is also known; do not make up a reset.
    if (defaultBytes != null) for (const w of spec.start_writes ?? []) {
      if (!known.has(w.register) && w.register <= 255 && w.mask < 2 ** (defaultBytes * 8))
        extraRegisters.set(w.register, defaultBytes);
    }
    for (const r of spec.registers) lines.push(`  m.add_register(${u(r.address)}, ${r.width_bits / 8}, ${u(r.reset_value ?? 0)}, ${r.reset_value != null});  // ${r.name.replace(/[^\w ]/g, "")}`);
    for (const [address, width] of extraRegisters) lines.push(`  m.add_register(${u(address)}, ${width}, 0, false);  // agreed measurement or start target; reset unknown`);
    for (const w of spec.start_writes ?? []) lines.push(`  m.starts.push_back({${u(w.register)}, ${u(w.mask)}, ${u(w.value)}});`);
  } else {
    for (const [i, c] of commands.entries()) {
      const key = opcode(c);
      const audited = timing?.commands?.[key];
      const mode = directMode(c);
      const response = direct && mode && (c.response_bytes === 0 || c.response_bytes === direct.bytes) ? direct.bytes : c.response_bytes;
      const bound = audited?.maximum_ms ?? c.max_duration_ms ?? spec.timings.conversion_time_ms;
      const duration = bound == null ? -1 : Math.ceil(bound * 1000);
      if (timing?.precursors?.includes(key)) lines.push(`  m.precursors.push_back(${i});`);
      lines.push(`  m.cmds.push_back({{${c.code.map(u).join(", ")}}, ${response}, ${duration}LL, ${mode?.repeatable ?? false}, ${!!mode && !mode.explicit_source}});  // ${c.name.replace(/[^\w ]/g, "")}`);
    }
  }
  lines.push(...measLines);

  const address = spec.i2c_addresses[0] ?? 0;
  const index = (id: string) => spec.measurements.findIndex((m) => m.id === id);
  const examples = spec.worked_examples.filter((e) => index(e.measurement_id) >= 0);
  const first = spec.measurements[0];
  const checks = ["no_device"];
  const body: string[] = [];
  const setup = `    Model m; build_model(m); Wire.reset(); Wire.devices[${u(address)}] = &m; g_now_us = ${timing ? 0 : 60000000}ULL; m.last_config_write = m.power_us;`;
  // Decode tests vary one field at a time. Other fields of an agreed command frame can
  // use a neutral test input; that is never used by the sketch/first-contact run.
  const companions = (tested: number) => isCommand ? spec.measurements.map((m, j) => {
    const test = spec.measurements[tested];
    const overlap = m.byte_offset < test.byte_offset + test.n_bytes && test.byte_offset < m.byte_offset + m.n_bytes;
    if (j === tested || overlap) return "";
    return `m.meas[${j}].raw = ${u(examples.find(e => e.measurement_id === m.id)?.raw ?? 0)}ULL;`;
  }).join(" ") : "";
  const check = (name: string, cxx: string) => {
    checks.push(name);
    body.push(`  { ${cxx} }`);
  };

  body.push(`  { // nothing on the bus: begin() must fail
    Wire.reset(); g_now_us = 60000000ULL;
    DeviceX dev; bool began = dev.begin();
    printf("RESULT {\\"kind\\":\\"check\\",\\"name\\":\\"no_device\\",\\"pass\\":%s,\\"detail\\":\\"begin() returned %s with no device on the bus\\"}\\n", began ? "false" : "true", began ? "true" : "false");
  }`);
  examples.forEach((e, i) => {
    const tol = tolerance(e.expected_value);
    body.push(`  { // example ${i}: ${e.measurement_id} raw ${e.raw_hex} -> ${e.expected_value}
${setup}
    ${companions(index(e.measurement_id))} m.meas[${index(e.measurement_id)}].raw = ${u(e.raw)}ULL; m.load();
    DeviceX dev; bool began = dev.begin(); float value = NAN; bool ok = began && dev.read_${e.measurement_id}(value);
    report_example(${i}, "${e.measurement_id}", "${e.raw_hex}", began, ok, value, ${e.expected_value}, ${tol}, m);
  }`);
  });
  if (spec.crc && isCommand && first) {
    checks.push("crc_corrupt");
    body.push(`  { // a corrupted CRC byte must make the read fail
${setup}
    m.corrupt_crc = true; ${companions(0)} m.meas[0].raw = 0x1234ULL; m.load();
    DeviceX dev; bool began = dev.begin(); float value = NAN; bool ok = began && dev.read_${first.id}(value);
    printf("RESULT {\\"kind\\":\\"check\\",\\"name\\":\\"crc_corrupt\\",\\"pass\\":%s,\\"detail\\":\\"read returned %s for a frame with a wrong CRC\\"}\\n", ok ? "false" : "true", ok ? "true" : "false");
  }`);
  }

  if (!sketchOnly) {
    const typicalOnly = [
      ["power-up", timing?.power_up], ["conversion", timing?.conversion],
    ] as const;
    for (const [label, bound] of typicalOnly) if (bound?.typical_ms != null && bound.maximum_ms === null)
      check(`timing_${label}`, `report_check("timing_${label}", false, "not proven: only a typical value is given for ${label} (${bound.typical_ms} ms)");`);

    if (id) check("device_id", `${setup}
      DeviceX dev; bool began = dev.begin(); bool read = m.id_read;
      ${setup.replace("Model m; build_model(m);", "m = Model{}; build_model(m);")}
      m.regs[m.id_reg].live[m.reg_lsb_first ? 0 : m.regs[m.id_reg].nbytes - 1] ^= 0x10;
      DeviceX wrong; bool accepted = wrong.begin();
      report_check("device_id", began && read && !accepted, "begin() must read the datasheet device ID and reject a different one");`);

    if (config?.protected_registers?.length) check("begin_preserves_configuration", `${setup}
      DeviceX dev; dev.begin();
      report_check("begin_preserves_configuration", !m.unintended_write, "begin() modified a limit or EEPROM register outside the agreed setup");`);

    const crcExample = isCommand && first && first.n_bytes === 2 && !first.lsb_first && spec.crc && timing?.crc_example;
    if (crcExample && first) check("crc_worked_example", `${setup}
      m.crc_example_raw = ${u(crcExample.raw)}; m.crc_example_reply = ${u(crcExample.crc)};
      ${companions(0)} m.meas[0].raw = ${u(crcExample.raw)};
      uint8_t raw[] = {${u(crcExample.raw >> 8)}, ${u(crcExample.raw & 255)}};
      DeviceX dev; float value = NAN;
      bool began = dev.begin();
      bool ok = began && dev.read_${first.id}(value) && std::isfinite(value);
      bool matches = m.crc8(raw, 2) == m.crc_example_reply;
      const char *detail = ok && matches ? "datasheet CRC(0xBEEF) = 0x92"
        : !began ? "begin() failed before the printed CRC vector could be tested"
        : !matches ? "the model CRC parameters disagree with printed CRC(0xBEEF) = 0x92"
        : !m.notes.empty() ? m.notes[0].c_str() : "driver did not decode the frame with printed CRC(0xBEEF) = 0x92";
      report_check("crc_worked_example", ok && matches, detail);`);

    spec.measurements.forEach((m, j) => {
      const vectors = oracleVectors(m);
      if (!vectors.length) return;
      const name = `oracle_${j}`;
      check(name, `
      struct Vector { uint64_t raw; double expected, tol; };
      const Vector vectors[] = {${vectors.map(v => `{${u(v.raw)}ULL, ${v.expected}, ${v.tolerance}}`).join(", ")}};
      int passed = 0; char detail[240] = "";
      for (const auto &v : vectors) {
        ${setup}
        ${companions(j)} m.meas[${j}].raw = v.raw; m.load();
        DeviceX dev; float value = NAN;
        bool ok = dev.begin() && dev.read_${m.id}(value);
        if (ok && std::isfinite(value) && std::fabs(double(value) - v.expected) <= v.tol && !m.unintended_write) { ++passed; continue; }
        if (!detail[0]) {
          snprintf(detail, sizeof detail, "${m.id} raw 0x%llX: wanted %.9g ± %.5g, got %.9g%s%s%s",
            (unsigned long long)v.raw, v.expected, v.tol, double(value), ok ? "" : " (read failed)",
            m.notes.empty() ? "" : "; ", m.notes.empty() ? "" : m.notes[0].c_str());
        }
      }
      if (passed == ${vectors.length}) snprintf(detail, sizeof detail, "%d independent raw-word vectors decoded correctly", passed);
      report_check("${name}", passed == ${vectors.length}, detail);`);
    });
  }

  const main = `// Generated from the spec: do not edit.
#include <Arduino.h>
#include <Wire.h>
#include "model.h"
#include "DeviceX.h"

static void build_model(Model &m) {
${lines.join("\n")}
}

static void report_example(int index, const char *id, const char *raw, bool began, bool ok, float value, double expected, double tol, Model &m) {
  bool pass = began && ok && std::isfinite(value) && std::fabs(double(value) - expected) <= tol;
  char got[40];
  if (std::isfinite(value)) snprintf(got, sizeof got, "%.9g", double(value)); else snprintf(got, sizeof got, "null");
  printf("RESULT {\\"kind\\":\\"example\\",\\"index\\":%d,\\"measurement\\":\\"%s\\",\\"raw\\":\\"%s\\",\\"began\\":%s,\\"read_ok\\":%s,\\"value\\":%s,\\"expected\\":%.9g,\\"tolerance\\":%.6g,\\"pass\\":%s}\\n",
         index, id, raw, began ? "true" : "false", ok ? "true" : "false", got, expected, tol, pass ? "true" : "false");
  if (!pass) {
    for (auto &n : m.notes) printf("NOTE example %d device model: %s\\n", index, n.c_str());
    for (auto &t : Wire.trace) printf("NOTE example %d bus: %s\\n", index, t.c_str());
  }
}

static void report_check(const char *name, bool pass, const char *detail) {
  printf("RESULT {\\"kind\\":\\"check\\",\\"name\\":\\"%s\\",\\"pass\\":%s,\\"detail\\":\\"%s\\"}\\n", name, pass ? "true" : "false", detail);
}

int main() {
${sketchOnly ? "" : body.join("\n")}
  printf("DONE\\n");
  return 0;
}
`;
  return {
    files: [
      { path: "Arduino.h", content: ARDUINO_H },
      { path: "Wire.h", content: WIRE_H },
      { path: "model.h", content: MODEL_H },
      { path: "test_main.cpp", content: main },
    ],
    examples,
    checks,
  };
}
