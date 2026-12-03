import { describe, expect, it } from "vitest";
import { encodeSigrok } from "../src/lib/kit/sigrok";

function checksum(data: Buffer): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (~crc) >>> 0;
}

// Read by directory offsets (as a ZIP reader does), checking the local records too.
function unzip(archive: Buffer): Map<string, Buffer> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThanOrEqual(0);
  expect(end + 22 + archive.readUInt16LE(end + 20)).toBe(archive.length);
  const count = archive.readUInt16LE(end + 10);
  expect(archive.readUInt16LE(end + 8)).toBe(count);
  let cursor = archive.readUInt32LE(end + 16);
  expect(cursor + archive.readUInt32LE(end + 12)).toBe(end);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(archive.readUInt32LE(cursor)).toBe(0x02014b50);
    expect(archive.readUInt16LE(cursor + 10)).toBe(0); // Stored, not deflated.
    const size = archive.readUInt32LE(cursor + 24);
    expect(archive.readUInt32LE(cursor + 20)).toBe(size);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const name = archive.toString("ascii", cursor + 46, cursor + 46 + nameLength);
    const local = archive.readUInt32LE(cursor + 42);
    expect(archive.readUInt32LE(local)).toBe(0x04034b50);
    expect(archive.readUInt16LE(local + 8)).toBe(0);
    expect(archive.readUInt32LE(local + 18)).toBe(size);
    expect(archive.readUInt32LE(local + 22)).toBe(size);
    expect(archive.readUInt16LE(local + 26)).toBe(nameLength);
    expect(archive.toString("ascii", local + 30, local + 30 + nameLength)).toBe(name);
    const start = local + 30 + nameLength + archive.readUInt16LE(local + 28);
    const content = archive.subarray(start, start + size);
    const crc = checksum(content);
    expect(archive.readUInt32LE(local + 14)).toBe(crc);
    expect(archive.readUInt32LE(cursor + 16)).toBe(crc);
    expect(files.has(name)).toBe(false);
    files.set(name, content);
    cursor += 46 + nameLength + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32);
  }
  expect(cursor).toBe(end);
  return files;
}

type Byte = { value: number; ack: boolean };

// Decode only sampled transitions. No knowledge of the encoder's segment boundaries.
function decodeI2c(samples: Buffer): Byte[][] {
  expect(samples[0]).toBe(3);
  const decoded: Byte[][] = [];
  let frame: { bits: number[]; rises: number[] } | undefined;
  for (let i = 1; i < samples.length; i++) {
    const before = samples[i - 1];
    const after = samples[i];
    expect(after).toBeLessThan(4);
    expect(before ^ after).not.toBe(3); // Never move SDA at the same time as SCL.
    if (before === 3 && after === 2) { // START
      expect(frame).toBeUndefined();
      frame = { bits: [], rises: [] };
    } else if (before === 2 && after === 3) { // STOP
      if (!frame) throw new Error("STOP without START");
      const setupClock = frame.rises.pop()!;
      expect(frame.bits.pop()).toBe(0); // Raising SCL with SDA held low sets up STOP.
      expect(i).toBeGreaterThan(setupClock);
      expect(frame.bits.length).toBeGreaterThanOrEqual(9);
      expect(frame.bits.length % 9).toBe(0);
      const bytes: Byte[] = [];
      for (let n = 0; n < frame.bits.length; n += 9) {
        bytes.push({ value: Number.parseInt(frame.bits.slice(n, n + 8).join(""), 2), ack: frame.bits[n + 8] === 0 });
      }
      decoded.push(bytes);
      frame = undefined;
    } else if (!(before & 2) && (after & 2)) { // Clock the next bit on SCL rising.
      if (!frame) throw new Error("SCL rose outside a frame");
      const last = frame.rises.at(-1);
      if (last !== undefined) expect(i - last).toBe(40); // 4 MHz / 100 kHz.
      frame.rises.push(i);
      frame.bits.push(after & 1);
    }
  }
  expect(frame).toBeUndefined();
  expect(samples.at(-1)).toBe(3);
  return decoded;
}

const ack = (value: number): Byte => ({ value, ack: true });
const nack = (value: number): Byte => ({ value, ack: false });

describe("sigrok v2 I2C export", () => {
  it("stores metadata and decodes each logged row into START, bytes/acks and STOP", () => {
    const files = unzip(encodeSigrok([
      { address: 0x48, direction: "W", ack: true, bytes: "01 a5 00" },
      { address: 0x48, direction: "R", ack: true, bytes: "0C 80" },
      { address: 0x48, direction: "W", ack: false, bytes: "01 A5" }, // Flipped strap: driver still tried 0x48.
      { address: 0x48, direction: "R", ack: false, bytes: "" },
      { address: 0x49, direction: "W", ack: true, bytes: "" }, // Address-only probe.
      { address: 0x49, direction: "R", ack: true, bytes: "FF" },
    ]));
    expect([...files.keys()].sort()).toEqual(["logic-1-1", "metadata", "version"]);
    expect(files.get("version")!.toString()).toBe("2");
    const meta = files.get("metadata")!.toString();
    expect(meta).toContain("Normalized synthesized timing");
    expect(meta).toContain("[device 1]\ncapturefile=logic-1\ntotal probes=2\nsamplerate=4 MHz\nunitsize=1\nprobe1=SDA\nprobe2=SCL\n");
    expect(decodeI2c(files.get("logic-1-1")!)).toEqual([
      [ack(0x90), ack(0x01), ack(0xa5), ack(0x00)],
      [ack(0x91), ack(0x0c), nack(0x80)],
      [nack(0x90)],
      [nack(0x91)],
      [ack(0x92)],
      [ack(0x93), nack(0xff)],
    ]);
  });

  it("emits idle without any phantom transaction for an empty log", () => {
    const samples = unzip(encodeSigrok([])).get("logic-1-1")!;
    expect(samples.every((sample) => sample === 3)).toBe(true);
    expect(decodeI2c(samples)).toEqual([]);
  });

  it("does not silently alias out-of-range addresses or coerce malformed bytes", () => {
    expect(() => encodeSigrok([{ address: 0x90, direction: "W", ack: false, bytes: "" }])).toThrow("not 7-bit");
    expect(() => encodeSigrok([{ address: 0x48, direction: "R", ack: true, bytes: "0C ZZ" }])).toThrow("Invalid I2C byte");
  });
});
