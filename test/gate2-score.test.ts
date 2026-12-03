import { describe, expect, it } from "vitest";
import type { HostResult } from "../src/lib/driver/gate";
import { mutationRegression } from "../src/lib/kit/gates";

const result = (passes: boolean, completed = true): HostResult => ({
  built: true, completed, examples: [], log: "", seconds: 0,
  checks: [
    { name: "device_id", pass: false, detail: "already missing on the baseline" },
    { name: "oracle_0", pass: passes, detail: "independent check" },
  ],
});

describe("mutation evidence against the unmodified driver", () => {
  it("credits a new arithmetic failure even if the baseline already lacked ID validation", () => {
    expect(mutationRegression(result(true), result(false))).toBe("oracle_0: independent check");
  });

  it("does not credit a fault masked by a failed baseline or an incomplete run", () => {
    expect(mutationRegression(result(false), result(false))).toBeNull();
    expect(mutationRegression(result(true), result(false, false))).toBeNull();
  });
});
