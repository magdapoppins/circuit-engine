import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const wrapper = fileURLToPath(new URL("../.github/actions/firstack-check/check.mjs", import.meta.url));
const apiKey = "fixture-customer-key";
const design_hash = "a".repeat(64);
const id = `ok_${"b".repeat(18)}`;
const key = `fak_${id}.${"c".repeat(43)}`;
const signedKey = { key, id, design_hash };
const contact = { status: "contact", verdict: "Reached U3 at 0x49 in simulation.", result: { verdict: "contact" }, order_key: signedKey, design_hash };

function run(response: unknown, exit: number, apiUrl = "http://127.0.0.1:3100") {
  const root = mkdtempSync(join(tmpdir(), "firstack-ci-test-"));
  try {
    const stub = join(root, "action-repo/bin/firstack.mjs");
    const action = join(root, "action-repo/.github/actions/firstack-check");
    const workspace = join(root, "workspace");
    const firmware = join(workspace, "firmware");
    const temp = join(root, "runner-temp");
    const logPaths = { summary: join(root, "summary"), output: join(root, "output"), calls: join(root, "calls") };
    for (const dir of [dirname(stub), action, firmware, temp]) mkdirSync(dir, { recursive: true });
    for (const file of Object.values(logPaths)) writeFileSync(file, "");
    writeFileSync(join(workspace, "board.net"), "(export)\n");
    writeFileSync(join(firmware, "chip,%3A.ino"), "#include <Wire.h>\nvoid setup() {}\nvoid loop() {}\n");
    writeFileSync(join(workspace, "outside.ino"), "// not firmware evidence\n");
    symlinkSync("../outside.ino", join(firmware, "link.ino"));
    writeFileSync(stub, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(logPaths.calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.error(process.env.FIRSTACK_API_KEY);
console.log(${JSON.stringify(JSON.stringify(response))});
process.exitCode = ${exit};`);
    const result = spawnSync(process.execPath, [wrapper], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTION_PATH: action, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: logPaths.summary, GITHUB_OUTPUT: logPaths.output, FIRSTACK_NETLIST: "board.net",
        FIRSTACK_FIRMWARE_DIR: "firmware", FIRSTACK_PART: "U3=TMP1075\nU4=TMP117", FIRSTACK_URL: apiUrl, FIRSTACK_API_KEY: apiKey },
    });
    const summary = readFileSync(logPaths.summary, "utf8");
    const output = readFileSync(logPaths.output, "utf8");
    const calls = readFileSync(logPaths.calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const tempEntries = readdirSync(temp);
    const artifactPath = /^key_path=(.+)$/m.exec(output)?.[1];
    expect([result.stdout, result.stderr, summary, output].join("\n")).not.toContain(apiKey);
    return { ...result, summary, output, workspace, calls, tempEntries,
      artifactName: artifactPath && relative(temp, artifactPath),
      artifact: artifactPath && JSON.parse(readFileSync(artifactPath, "utf8")) };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

test("uploads only the matching signed order key from one passing CLI call", () => {
  const result = run(contact, 0);
  expect(result.status).toBe(0);
  expect(result.calls).toEqual([["check", "--order-key", "--netlist", join(result.workspace, "board.net"),
    "--firmware", join(result.workspace, "firmware"), "--part", "U3=TMP1075", "--part", "U4=TMP117", "--json"]]);
  expect(result.artifactName).toMatch(/^firstack-[^/]+\/firstack-key\.json$/);
  expect(result.artifact).toEqual(signedKey);
  expect(result.summary).toContain(key);
  expect(result.summary).toContain(design_hash);
  expect(result.summary).toContain('A pass means "firmware and wiring agree with the datasheet in simulation".');
});

test("no-contact summary and annotation treat findings and trace as untrusted text", () => {
  const result = run({ status: "no_contact", verdict: "No contact", result: { verdict: "no_contact",
    findings: [{ firmware_evidence: ["chip,%3A.ino:3", "chip,%3A.ino:4", "../outside.ino:1", "/etc/passwd:1", "chip,%3A.ino:0", "link.ino:1",
      "chip,%3A.ino:3\n::warning::not a command"], fix: `Use 0x49, not 0x48. </pre><img src=x>\n::warning::%0A ${apiKey}` }],
    firmware: { transactions: [{ phase: "loop", direction: "W", address: 0x48, ack: false, bytes: "00" }] },
  } }, 1);
  expect(result.status).toBe(1);
  expect(result.calls).toHaveLength(1);
  expect(result.output).toBe("");
  expect(result.tempEntries).toEqual([]);
  expect(result.stdout.trim().split("\n")).toEqual([
    "::error file=firmware/chip%2C%253A.ino,line=3,title=CIRCUIT ENGINE no contact::Use 0x49, not 0x48. </pre><img src=x> ::warning::%250A [redacted]",
  ]);
  expect(result.summary).toContain("loop W 0x48 NACK 00");
  expect(result.summary).toContain("Use 0x49, not 0x48. &lt;/pre&gt;&lt;img src=x&gt;");
  expect(result.summary).not.toContain("<img");
});

test.each([
  ["contact with no key", { ...contact, order_key: null }, 0, "Cannot judge"],
  ["contact with mismatched hash", { ...contact, design_hash: "d".repeat(64) }, 0, "Cannot judge"],
  ["contact with wrong exit code", contact, 2, "Cannot judge"],
  ["unjudgeable check", { status: "cannot_judge", verdict: "Unsupported board" }, 2, "Unsupported board"],
  ["payment required", { status: "payment_required", verdict: "Payment required", checkout_url: "https://checkout.example/path?a=1&b=2" }, 3, 'A human must <a href="https://checkout.example/path?a=1&amp;b=2">complete checkout</a>'],
  ["unsafe checkout", { status: "payment_required", verdict: "Payment required", checkout_url: "javascript:alert(1)" }, 3, "No usable checkout link"],
])("fails closed: %s", (_name, response, exit, expected) => {
  const result = run(response, exit);
  expect(result.status).toBe(1);
  expect(result.calls).toHaveLength(1);
  expect(result.summary).toContain(expected);
  expect(result.summary).not.toContain("javascript:");
  expect(result.output).toBe("");
  expect(result.tempEntries).toEqual([]);
});

test("rejects an insecure remote API without invoking the CLI", () => {
  const result = run(contact, 0, "http://untrusted.example");
  expect(result.status).toBe(1);
  expect(result.calls).toHaveLength(0);
  expect(result.tempEntries).toEqual([]);
  expect(result.summary).toContain("trusted HTTPS API URL");
});
