import { crc32 } from "node:zlib";
import type { Transaction } from "./gates";

const metadata = `[global]
sigrok version=0.5.2
comment=Normalized synthesized timing from host-model transactions; not a hardware capture.

[device 1]
capturefile=logic-1
total probes=2
samplerate=4 MHz
unitsize=1
probe1=SDA
probe2=SCL
`;

function logicSamples(transactions: readonly Transaction[]): Buffer {
  const samples: number[] = [];
  const sdaMask = 1;
  const sclMask = 2;
  // 4 MHz / 100 kHz = 40 samples per bit, 20 per half-period.
  const half = 20;
  const hold = 2;
  let sda = 1;
  const emit = (level: number, count: number) => {
    for (let i = 0; i < count; i++) samples.push(level);
  };
  const low = (nextSda: number) => {
    // Drop SCL first, then change SDA while low. Keep SDA set through the high half.
    emit(sda, hold);
    sda = nextSda;
    emit(sda, half - hold);
  };
  const bit = (value: number) => {
    low(value);
    emit(sclMask | sda, half);
  };
  const byte = (value: number, ack: boolean) => {
    for (let shift = 7; shift >= 0; shift--) bit((value >> shift) & sdaMask);
    bit(ack ? 0 : 1);
  };

  emit(sclMask | sdaMask, half);
  for (const { address, direction, ack, bytes } of transactions) {
    if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
      throw new RangeError(`I2C address is not 7-bit: ${address}`);
    }
    sda = 0;
    emit(sclMask, half); // START: SDA falls while SCL stays high.
    byte((address << 1) | (direction === "R" ? 1 : 0), ack);

    // A rejection is transaction-level: queued write bytes do not locate the NACK.
    if (ack && bytes.trim()) {
      const data = bytes.trim().split(/\s+/);
      data.forEach((value, i) => {
        if (!/^[\da-f]{2}$/i.test(value)) throw new Error(`Invalid I2C byte: ${value}`);
        byte(Number.parseInt(value, 16), direction === "W" || i < data.length - 1);
      });
    }

    low(0);
    emit(sclMask, half);
    sda = 1;
    emit(sclMask | sdaMask, half); // STOP: SDA rises while SCL stays high.
  }
  return Buffer.from(samples);
}

/** Write a ZIP32 archive with stored entries, no extra fields or data descriptors. */
function storedZip(entries: readonly (readonly [string, Buffer])[]): Buffer {
  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [filename, payload] of entries) {
    const name = Buffer.from(filename, "ascii");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // Version needed to extract (2.0).
    local.writeUInt16LE(0x21, 12); // DOS date: 1980-01-01. Time and compression method are zero.
    local.writeUInt32LE(crc32(payload), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // Made by ZIP 2.0.
    local.copy(central, 6, 4); // Common fields: needed version through extra-field length.
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((size, chunk) => size + chunk.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...directory, end]);
}

/**
 * Encode a sigrok v2 session with normalized synthesized timing. The host model
 * didn't record wire timing or repeated STARTs; each row gets its own START/STOP.
 */
export function encodeSigrok(transactions: readonly Transaction[]): Buffer {
  return storedZip([
    ["version", Buffer.from("2")],
    ["metadata", Buffer.from(metadata)],
    ["logic-1-1", logicSamples(transactions)],
  ]);
}
