import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const qemu = fileURLToPath(new URL("../hw/qemu/bin/patched/bin/qemu-system-xtensa", import.meta.url));
const runner = fileURLToPath(new URL("../scripts/qemu-run.sh", import.meta.url));
const hasPatchedQemu = (() => {
  try {
    accessSync(qemu, constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

// Give a cold PlatformIO build time to finish, but bound failures too.
const RUN_TIMEOUT = 240_000;
test.skipIf(!hasPatchedQemu)("TMP105 firmware follows QMP temperatures and NACKs after the address flip", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "firstack qemu test-"));
  try {
    const { stdout } = await exec(runner, ["TMP105"], { cwd, timeout: RUN_TIMEOUT, maxBuffer: 1024 * 1024 });
    const lines = stdout.split(/\r?\n/);
    expect(lines.filter((line) => line.startsWith("QOM TMP105 address="))).toEqual([
      "QOM TMP105 address=0x48",
      "QOM TMP105 address=0x49",
    ]);
    expect(lines.filter((line) => line.startsWith("QMP "))).toEqual([
      "QMP 23500 m°C -> TMP105 T=23.50 C",
      "QMP 41250 m°C -> TMP105 T=41.25 C",
      "QMP -12063 m°C -> TMP105 T=-12.06 C",
    ]);
    expect(stdout).toMatch(/^Boot to first reading: \d+\.\d{3} s after cont\r?$/m);
    expect(lines).toContain("Flipped address 0x49 -> TMP105 0x48 NACK");
    expect(lines).toContain("PASS: TMP105 3/3 temperatures and flipped-address NACK");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, RUN_TIMEOUT + 10_000);
