// Generator + gate of the pipeline (src/lib/driver, unchanged) run on a HAND-COMPLETED spec for MPU-6050.
// Why: the two automatic runs (evidence files beside this one) lacked accel/gyro scales and the wake-up write.
// Run from the repo root: pnpm tsx hw/generated/MPU6050/provenance/generate.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { proveDriver } from "../../../../src/lib/driver/gate";
import { commandLlm } from "../../../../src/lib/driver/generate";
import type { MeasurementSpec, RegisterSpec, Spec } from "../../../../src/lib/driver/spec";

const URL = "https://cdn.sparkfun.com/datasheets/Sensors/Accelerometers/RM-MPU-6000A.pdf";
const reg = (name: string, address: number, reset_value = 0, access = "R"): RegisterSpec =>
  ({ name, address, width_bits: 8, access, reset_value, bit_fields: [] });

const registers: RegisterSpec[] = [
  reg("GYRO_CONFIG", 0x1b, 0, "RW"),
  reg("ACCEL_CONFIG", 0x1c, 0, "RW"),
  ...["ACCEL_XOUT_H", "ACCEL_XOUT_L", "ACCEL_YOUT_H", "ACCEL_YOUT_L", "ACCEL_ZOUT_H", "ACCEL_ZOUT_L", "TEMP_OUT_H", "TEMP_OUT_L",
    "GYRO_XOUT_H", "GYRO_XOUT_L", "GYRO_YOUT_H", "GYRO_YOUT_L", "GYRO_ZOUT_H", "GYRO_ZOUT_L"].map((n, i) => reg(n, 0x3b + i)),
  { ...reg("PWR_MGMT_1", 0x6b, 0x40, "RW"), bit_fields: [
    { name: "SLEEP", msb: 6, lsb: 6, description: "1 = sleep mode; the device powers up asleep" },
    { name: "CLKSEL", msb: 2, lsb: 0, description: "clock source; 1 = gyro X PLL, recommended over the internal oscillator" },
  ] },
  reg("WHO_AM_I", 0x75, 0x68),
];

const word = (id: string, unit: string, register: number, numerator: number, denominator: number, offset = 0): MeasurementSpec => ({
  id, quantity: id, unit, source: { register }, byte_offset: 0, n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 0, signed: true,
  conversion: { linear: true, scale_numerator: numerator, scale_denominator: denominator, offset },
});

export const spec: Spec = {
  mpn: "MPU-6050", manufacturer: "InvenSense", datasheet_url: URL, datasheet_revision: "RM-MPU-6000A-00 rev 4.0",
  fetched_at: new Date().toISOString(), bus: "I2C", i2c_addresses: [0x68, 0x69], protocol: "register_pointer",
  register_width_bits: 8, lsb_first: false, supply: { min_v: 2.375, max_v: 3.46 }, registers, commands: [],
  timings: { power_up_ms: 100, conversion_time_ms: 30 },
  start_writes: [{ register: 0x6b, mask: 0x47, value: 0x01, purpose: "leave sleep mode, clock from gyro X PLL" }],
  crc: null, crc_known: true,
  measurements: [
    word("acceleration_x", "g", 0x3b, 1, 16384), word("acceleration_y", "g", 0x3d, 1, 16384), word("acceleration_z", "g", 0x3f, 1, 16384),
    word("temperature", "C", 0x41, 1, 340, 36.53),
    word("angular_velocity_x", "deg/s", 0x43, 1, 131), word("angular_velocity_y", "deg/s", 0x45, 1, 131), word("angular_velocity_z", "deg/s", 0x47, 1, 131),
  ],
  // The register map prints no raw-value example, so the gate cannot call this proven. None are made up here.
  worked_examples: [], facts: { agreed: 0, disputed: 0 }, disputed: [], source_url: URL,
};

async function main() {
  const out = join(process.cwd(), "out-mpu-hand");
  const gate = await proveDriver(spec, commandLlm(), join(out, "work"), console.error);
  for (const file of gate.files) {
    const path = join(out, "library", file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
  writeFileSync(join(out, "result.json"), JSON.stringify({ decision: gate.decision, rounds: gate.rounds, seconds: gate.seconds, prompt_names_part: gate.prompt_names_part }, null, 1));
  writeFileSync(join(out, "spec.json"), JSON.stringify(spec, null, 1));
  console.log(gate.decision.verdict, JSON.stringify(gate.seconds), "prompt names part:", gate.prompt_names_part);
}

if (process.argv[1]?.endsWith("generate.ts")) void main();
