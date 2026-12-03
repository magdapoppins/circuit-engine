import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as badge } from "@/app/api/v1/orderkey/[id]/badge.svg/route";
import { GET as verify } from "@/app/api/v1/orderkey/[id]/verify/route";
import { POST as postOrderKey } from "@/app/api/v1/orderkey/route";
import type { Db } from "@/lib/db";
import { ensureCustomer, entries, grant } from "@/lib/ledger";
import { fingerprint } from "@/lib/orderkey/hash";
import { issueKey, revokeKey } from "@/lib/orderkey/keys";
import { BASE, fakeCreem } from "./fake-creem";

const exec = promisify(execFile);
const cli = join(__dirname, "..", "bin", "firstack.mjs");
const fixture = join(__dirname, "fixtures", "orderkey");
const netlist = join(fixture, "tmp1075node.net");
const source = readFileSync(join(fixture, "fw", "tmp1075node", "tmp1075node.ino"), "utf8");
const path = "tmp1075node.ino";
const design = { netlist: readFileSync(netlist, "utf8"), firmware: [{ path, content: source }], parts: [{ ref: "U3", mpn: "TMP1075" }] };
const fp = fingerprint(design);
const globals = globalThis as typeof globalThis & { partsDeskDb?: Db; partsDeskPacks?: unknown };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const route = (id: string, operation: string) => `/api/v1/orderkey/${id}/${operation}`;
const hashQuery = (p: typeof fp) => new URLSearchParams({ netlist_hash: p.netlist, firmware_hash: p.firmware, mapping_hash: p.mapping });
const addr = (id: string, end: string) => `http://localhost${route(id, end)}`;

let fw: string;
let customer: Awaited<ReturnType<typeof ensureCustomer>>;
let signed: ReturnType<typeof issueKey>;
beforeEach(async () => {
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("ORDERKEY_SECRET", "test-secret-of-enough-length");
  fw = mkdtempSync(join(realpathSync(tmpdir()), "firstack-ci-"));
  writeFileSync(join(fw, path), source);
  customer = await ensureCustomer("cigate@example.invalid");
  signed = issueKey(customer.id, fp, design, null);
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(fw, { recursive: true, force: true });
});

const request = (id = signed.id, hashes = hashQuery(fp), apiKey = customer.api_key) => new Request(addr(id, `verify?${hashes}`), {
  headers: { "x-api-key": apiKey, "x-order-key": signed.key },
});

describe("read-only Order key CI endpoints", () => {
  it("binds verify to a customer and signature; explains all changed inputs without the source", async () => {
    const reply = await verify(request(), params(signed.id));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(await reply.json()).toMatchObject({ status: "valid", id: signed.id, design_hash: fp.design_hash });
    const mismatch = fingerprint({
      ...design,
      netlist: design.netlist.replace('name "/+3V3"', 'name "/TEST-NET"'),
      firmware: [{ path, content: "different" }],
      parts: [{ ref: "U3", mpn: "TMP117" }],
    });
    const changed = await verify(request(signed.id, hashQuery(mismatch)), params(signed.id));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ status: "changed", passed_hash: fp.design_hash, design_hash: mismatch.design_hash,
      changed: ["netlist", expect.stringMatching(/^firmware/), "part mapping"] });

    const stranger = await ensureCustomer("other-ci@example.invalid");
    expect((await verify(request(signed.id, hashQuery(fp), stranger.api_key), params(signed.id))).status).toBe(403);
    expect((await verify(new Request(addr(signed.id, "verify")), params(signed.id))).status).toBe(401);
    expect((await verify(request("ok_000000000000000000"), params("ok_000000000000000000"))).status).toBe(403);
    expect((await verify(request(signed.id, new URLSearchParams()), params(signed.id))).status).toBe(400);
    expect(entries(customer.id)).toHaveLength(0);
  });

  it("serves a public status-only badge and gives revocation priority over a mismatch", async () => {
    const getBadge = (hash?: string) => badge(new Request(addr(signed.id, `badge.svg${hash ? `?design_hash=${hash}` : ""}`)), params(signed.id));
    const valid = await getBadge(fp.design_hash);
    expect(valid.status).toBe(200);
    expect(valid.headers.get("content-type")).toContain("image/svg+xml");
    expect(valid.headers.get("cache-control")).toBe("no-store");
    const svg = await valid.text();
    expect(svg).toContain("CIRCUIT ENGINE: passed");
    for (const secret of [signed.id, signed.key, fp.design_hash, customer.api_key]) expect(svg).not.toContain(secret);
    expect(await (await getBadge("0".repeat(64))).text()).toContain("CIRCUIT ENGINE: changed");
    expect((await getBadge("not-a-hash")).status).toBe(400);
    const missing = "ok_000000000000000000";
    expect((await badge(new Request(addr(missing, "badge.svg")), params(missing))).status).toBe(404);
    revokeKey(signed.id, "test revision");
    expect(await (await getBadge("0".repeat(64))).text()).toContain("CIRCUIT ENGINE: revoked");
    const reply = await verify(request(), params(signed.id));
    expect(reply.status).toBe(410);
    expect(await reply.json()).toMatchObject({ status: "revoked", reason: "test revision" });
  });
});

async function runCli(args: string[], url: string) {
  const result = await exec(process.execPath, [cli, ...args, "--netlist", netlist, "--firmware", fw, "--part", "U3=tmp1075", "--json"], {
    env: { ...process.env, FIRSTACK_API_KEY: customer.api_key, FIRSTACK_URL: url },
  }).catch((error: { code?: number; stdout: string; stderr: string }) => ({ ...error, code: error.code ?? -1 }));
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(customer.api_key);
  return JSON.parse(result.stdout);
}

it("runs the actual CLI against a loopback stand-in for check and the verify handler", async () => {
  const seen: { path: string; method: string | undefined; body: string; key?: string | string[] }[] = [];
  let checkReply = { status: 200, body: { check: { verdict: "contact", summary: "Contact in simulation." }, design_hash: fp.design_hash, order_key: signed } as unknown };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: url.pathname, method: req.method, body, key: req.headers["x-order-key"] });
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/v1/orderkey") {
      res.statusCode = checkReply.status;
      res.end(JSON.stringify(checkReply.body));
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
    const result = await verify(new Request(url, { headers }), params(signed.id));
    res.statusCode = result.status;
    res.end(await result.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("local server not listening");
    const url = `http://127.0.0.1:${address.port}`;
    expect(await runCli(["check", "--order-key"], url)).toMatchObject({ status: "contact", exit_code: 0, order_key: signed, design_hash: fp.design_hash });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/v1/orderkey" });
    expect(JSON.parse(seen[0].body).firmware).toEqual(design.firmware);
    checkReply = { status: 200, body: { check: { verdict: "contact", summary: "Contact but no key." } } };
    expect(await runCli(["check", "--order-key"], url)).toMatchObject({ status: "cannot_judge", exit_code: 2 });
    checkReply = { status: 200, body: { check: { verdict: "no_contact", summary: "NACK", firmware: { transactions: [{ ack: false }] } } } };
    const noContact = await runCli(["check", "--order-key"], url);
    expect(noContact).toMatchObject({ status: "no_contact", exit_code: 1, result: { firmware: { transactions: [{ ack: false }] } } });
    expect(noContact).not.toHaveProperty("order_key");
    checkReply = { status: 402, body: { error: "payment_required", credits_needed: 20, balance: 0, checkout_url: "https://checkout.example.invalid", retry_after_payment: true } };
    expect(await runCli(["check", "--order-key"], url)).toMatchObject({ status: "payment_required", exit_code: 3, required: 20, checkout_url: "https://checkout.example.invalid/" });

    const args = ["verify", "--key", signed.key];
    writeFileSync(join(fw, path), source.replace(/\n/g, "\r\n"));
    const same = await runCli(args, url);
    expect(same).toMatchObject({ status: "valid", exit_code: 0, design_hash: fp.design_hash });
    expect(JSON.stringify(same)).not.toContain(signed.key);
    expect(seen.slice(-1)[0]).toMatchObject({ method: "GET", path: route(signed.id, "verify"), body: "", key: signed.key });
    writeFileSync(join(fw, path), source + "\n// after CI\n");
    expect(await runCli(args, url)).toMatchObject({ status: "changed", exit_code: 1, changed: [expect.stringMatching(/^firmware/)] });
    revokeKey(signed.id, "test revision");
    expect(await runCli(args, url)).toMatchObject({ status: "revoked", exit_code: 1, reason: "test revision" });
    expect(seen).toHaveLength(7);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

const nativeAvailable =
  spawnSync(process.env.HOST_CXX || "/usr/bin/g++", ["--version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "/bin/true"], { stdio: "ignore" }).status === 0;

it.skipIf(!nativeAvailable)("runs the composite step on both sample sketches against the real check handler and stand-in credits", async () => {
  vi.stubEnv("KIT_OUT_ROOT", fw);
  vi.stubEnv("CHECK_PIO", "0");
  cpSync(join(fixture, "kit"), join(fw, "kit"), { recursive: true });
  await grant(customer.id, 100, "ci-test-credit-grant");
  const captured: { issued?: { id: string; key: string; fingerprint: Record<string, string> } } = {};
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const headers = { "x-api-key": String(req.headers["x-api-key"] ?? ""), "content-type": "application/json" };
    const request = new Request(`http://localhost${req.url}`, { method: "POST", headers, body });
    const reply = await postOrderKey(request);
    const text = await reply.text();
    if (reply.ok) captured.issued = JSON.parse(text).order_key;
    res.statusCode = reply.status;
    res.setHeader("content-type", "application/json");
    res.end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("local server not listening");
    const workspace = join(__dirname, "..", "examples", "ci");
    const action = join(__dirname, "..", ".github", "actions", "firstack-check");
    const summary = join(fw, "summary");
    const output = join(fw, "output");
    const runAction = (firmware: string) => {
      writeFileSync(summary, "");
      writeFileSync(output, "");
      return exec(process.execPath, [join(action, "check.mjs")], { env: {
        ...process.env, GITHUB_ACTION_PATH: action, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: fw,
        GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, FIRSTACK_NETLIST: "board.net", FIRSTACK_FIRMWARE_DIR: firmware,
        FIRSTACK_PART: "U3=TMP1075", FIRSTACK_URL: `http://127.0.0.1:${addr.port}`, FIRSTACK_API_KEY: customer.api_key,
      } });
    };
    const bad = await runAction("no-contact/fw").catch((error: { code: number; stdout: string }) => error);
    expect(bad).toMatchObject({ code: 1 });
    expect(bad.stdout).toContain("::error file=no-contact/fw/tmp1075node/tmp1075node.ino,line=3");
    expect(readFileSync(summary, "utf8")).toMatch(/Use 0x49[\s\S]*0x48 NACK/);
    expect(readFileSync(output, "utf8")).toBe("");
    const good = await runAction("fw");
    expect(good.stdout).toBe("");
    const keyPath = /^key_path=(.+)$/m.exec(readFileSync(output, "utf8"))?.[1];
    expect(keyPath).toMatch(/firstack-key\.json$/);
    if (!keyPath) throw new Error("passing action did not report an artifact path");
    const artifact = JSON.parse(readFileSync(keyPath, "utf8"));
    expect(artifact).toMatchObject({ design_hash: expect.stringMatching(/^[a-f0-9]{64}$/), key: expect.stringMatching(/^fak_ok_/) });
    expect(readFileSync(summary, "utf8")).toContain(artifact.key);
    const issued = captured.issued;
    if (!issued) throw new Error("passing check did not issue a key");
    const verifySnapshot = (hashes: Record<string, string>) => verify(new Request(addrForSnapshot(hashes), {
      headers: { "x-api-key": customer.api_key, "x-order-key": issued.key },
    }), params(issued.id));
    const addrForSnapshot = (hashes: Record<string, string>) => `http://localhost${route(issued.id, `verify?${new URLSearchParams(hashes)}`)}`;
    const valid = await verifySnapshot(issued.fingerprint);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ status: "valid", design_hash: artifact.design_hash });
    const passingSource = readFileSync(join(workspace, "fw/tmp1075node/tmp1075node.ino"), "utf8");
    const changed = fingerprint({ ...design, firmware: [{ path: "tmp1075node/tmp1075node.ino", content: passingSource + " " }] });
    const stale = await verifySnapshot({ ...issued.fingerprint, firmware_hash: changed.firmware });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ status: "changed", changed: [expect.stringMatching(/^firmware/)] });
    expect(entries(customer.id).map((entry) => entry.kind).sort()).toEqual(["debit", "debit", "reverse", "topup"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
