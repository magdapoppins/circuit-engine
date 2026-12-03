import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/firstack.mjs", import.meta.url));
const key = "synthetic-cli-test-credential";
const id = "kit_0000000000000001";
const kitPath = "/api/v1/kit";
const poll = `${kitPath}/${id}`;
const checkout = "https://checkout.example.invalid/session";
const datasheet = "https://maker.example.invalid/document.pdf";
const ledger = { credits: 100, debit_tx: "test_debit", reverse_tx: null, reversed: false };

type Request = { method: string | undefined; path: string | undefined; body?: unknown };
type Reply = { status?: number; data?: unknown; raw?: string; location?: string };

async function mock(handle: (request: Request) => Reply, test: (url: string, requests: Request[]) => Promise<void>) {
  const requests: Request[] = [];
  const authChecks: boolean[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { method: req.method, path: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined };
    requests.push(request);
    authChecks.push(req.headers["x-api-key"] === key);
    const { status = 200, data, raw, location } = handle(request);
    res.writeHead(status, location ? { location } : { "content-type": raw !== undefined ? "text/html" : "application/json" });
    res.end(raw ?? JSON.stringify(data ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string" || address.port === 3100) throw new Error("Expected an ephemeral test port");
    await test(`http://127.0.0.1:${address.port}`, requests);
    expect(authChecks.every(Boolean)).toBe(true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function cli(url: string, args: string[], cwd?: string, apiKey = key) {
  const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [bin, ...args], { cwd, env: { ...process.env, FIRSTACK_URL: url, FIRSTACK_API_KEY: apiKey }, timeout: 4_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? null : 0, stdout, stderr }));
  });
  expect(result.stdout.includes(key) || result.stderr.includes(key)).toBe(false);
  expect(result.stderr).toBe("");
  return result;
}

function finished(proven: boolean): Reply {
  return { data: {
    job: { id, status: "done", mpn: "TMP117", proven,
      verdict: proven ? "Synthetic: proven against the datasheet in simulation." : "Synthetic: not proven; no ACK.",
      result: { evidence: { datasheet_url: datasheet, strength: { mutation_score: null } }, driver: { files: [{ path: "test.ino", content: "// test" }] } } },
    ledger: proven ? ledger : { ...ledger, reversed: true, reverse_tx: "test_reverse" }, files_released: proven,
  } };
}

describe("firstack CLI", () => {
  it("submits once and polls a running kit through to proof, with sourced evidence", async () => {
    let polled = false;
    await mock((req) => {
      if (req.method === "POST") return { status: 202, data: { job: { id, status: "running" }, ledger, poll: "/wrong-path" } };
      if (!polled) {
        polled = true;
        return { data: { job: { id, status: "running" } } };
      }
      return finished(true);
    }, async (url, requests) => {
      const result = await cli(url, ["kit", "TMP117", "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "proven", job_id: id, poll, proven: true, datasheet_url: datasheet,
        ledger, files_released: true, result: { driver: { files: [{ path: "test.ino" }] }, evidence: { strength: { mutation_score: null } } } });
      expect(requests).toEqual([{ method: "POST", path: kitPath, body: { mpn: "TMP117" } }, { method: "GET", path: poll }, { method: "GET", path: poll }]);
    });
  });

  it("sends --break as mutate and prints the failure, refund and links", async () => {
    await mock((req) => req.method === "POST" ? { status: 202, data: { job: { id } } } : finished(false), async (url, requests) => {
      const result = await cli(url, ["kit", "TMP117", "--break", "flip-strap"]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe(`Synthetic: not proven; no ACK.\nDebit reversed (100 credits returned).\nDatasheet: ${datasheet}\nJob: ${url}${poll}\n`);
      expect(requests[0]?.body).toEqual({ mpn: "TMP117", mutate: "flip-strap" });
    });
  });

  it("leaves payment to the human and does not retry or poll a 402", async () => {
    await mock(() => ({ status: 402, data: { price: 100, balance: 12, topup: { checkout_url: checkout } } }), async (url, requests) => {
      const result = await cli(url, ["kit", "TMP117", "--json"]);
      expect(result.code).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "payment_required", required: 100, balance: 12, checkout_url: checkout, debited: false });
      expect(requests).toHaveLength(1);
    });
  });

  it("returns the job path on poll failure without resubmitting", async () => {
    await mock((req) => req.method === "POST" ? { status: 202, data: { job: { id } } } : { status: 503, raw: "unavailable" }, async (url, requests) => {
      const result = await cli(url, ["kit", "TMP117", "--json"]);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "cannot_judge", poll });
      expect(requests.map((req) => req.method)).toEqual(["POST", "GET"]);
    });
  });

  it("treats a terminal infrastructure error as cannot judge, not a gate failure", async () => {
    await mock((req) => req.method === "POST" ? { status: 202, data: { job: { id } } } : {
      data: { job: { id, status: "error", error: key, proven: false }, ledger: { ...ledger, reversed: true } },
    }, async (url) => {
      const result = await cli(url, ["kit", "TMP117", "--json"]);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "cannot_judge", ledger: { reversed: true } });
    });
  });

  it("reports eligibility refusals and redacts any reflected authentication", async () => {
    await mock(() => ({ status: 422, data: {
      error: "not_eligible", reason: `Invalid part: ${key}`, what_would_make_it_eligible: "Provide a supported part.", api_key: key,
    } }), async (url) => {
      const result = await cli(url, ["kit", "TMP117", "--json"]);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ error_code: "not_eligible", http_status: 422, reason: "Invalid part: [redacted]",
        what_would_make_it_eligible: "Provide a supported part." });
    });
  });

  it("does not follow redirects with the credential or replay checkout", async () => {
    await mock(() => ({ status: 307, location: "/elsewhere" }), async (url, requests) => {
      const result = await cli(url, ["buy", "--json"]);
      expect(result.code).toBe(2);
      expect(requests).toEqual([{ method: "POST", path: "/api/v1/topup", body: {} }]);
    });
  });

  it("reads balance and requests a checkout without following the link or paying", async () => {
    await mock((req) => req.method === "GET" ? { data: { balance: 23, unit: "credits" } } : {
      data: { checkout_url: checkout, credits: 200, price_eur: 19, api_key: key },
    }, async (url, requests) => {
      const balance = await cli(url, ["balance", "--json"]);
      expect(balance.code).toBe(0);
      expect(JSON.parse(balance.stdout)).toMatchObject({ balance: 23, unit: "credits" });
      const buy = await cli(url, ["buy", "--json"]);
      expect(buy.code).toBe(3);
      expect(JSON.parse(buy.stdout)).toMatchObject({ checkout_url: checkout, credits: 200, price_eur: 19, paid: false });
      expect(requests).toEqual([{ method: "GET", path: "/api/v1/balance" }, { method: "POST", path: "/api/v1/topup", body: {} }]);
    });
  });

  it("produces JSON for argument and credential errors, before any request", async () => {
    await mock(() => ({}), async (url, requests) => {
      for (const result of [await cli(url, ["balance", "--json", `--${key}`]), await cli(url, ["balance", "--json"], undefined, "")]) {
        expect(result.code).toBe(2);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: "cannot_judge" });
      }
      expect(requests).toHaveLength(0);
    });
  });
});

const checkArgs = ["check", "--netlist", "board.net", "--firmware", "fw/", "--part", "U3=TMP117", "--json"];
async function project(test: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "firstack-cli-"));
  try {
    await mkdir(join(cwd, "fw/src"), { recursive: true });
    await writeFile(join(cwd, "board.net"), "(synthetic-netlist)\n");
    await writeFile(join(cwd, "fw/src/Sensor.h"), "// header\n");
    await writeFile(join(cwd, "fw/board.ino"), "// sketch\n");
    await test(cwd);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

describe("firstack check", () => {
  it("sends the check route's input shape and handles an HTML 404 honestly", async () => {
    await project(async (cwd) => {
      await mkdir(join(cwd, "fw/.private"));
      await writeFile(join(cwd, "fw/.private/config.h"), "// excluded\n");
      await writeFile(join(cwd, "fw/secrets.h"), "// excluded\n");
      await writeFile(join(cwd, "fw/readme.txt"), "// excluded\n");
      await writeFile(join(cwd, "outside.c"), "// excluded\n");
      await symlink(join(cwd, "outside.c"), join(cwd, "fw/alias.c"));
      await mock(() => ({ status: 404, raw: "<h1>Page not found</h1>" }), async (url, requests) => {
        const result = await cli(url, checkArgs, cwd);
        expect(result.code).toBe(2);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: "cannot_judge", http_status: 404, verdict: expect.stringContaining("not on this server yet") });
        expect(requests).toEqual([{ method: "POST", path: "/api/v1/check", body: { netlist: "(synthetic-netlist)\n", parts: [{ ref: "U3", mpn: "TMP117" }],
          firmware: [{ path: "board.ino", content: "// sketch\n" }, { path: "src/Sensor.h", content: "// header\n" }] } }]);
      });
    });
  });

  it.each([["contact", 0], ["no_contact", 1], ["cannot_judge", 2]])("maps %s to exit %s", async (verdict, code) => {
    const response = { id: "chk_0000000000000001", check: { verdict, summary: "Synthetic check result.", board: { parts: [{ datasheet_url: datasheet }] } },
      ledger: code === 2 ? { credits: 0, debit_tx: null, reversed: false } : ledger };
    await project((cwd) => mock(() => ({ data: response }), async (url) => {
      const result = await cli(url, checkArgs, cwd);
      expect(result.code).toBe(code);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: verdict, verdict: response.check.summary, result: { verdict }, ledger: response.ledger });
      const readable = await cli(url, checkArgs.slice(0, -1), cwd);
      expect(readable.stdout).toContain(code === 2 ? "Not charged." : "Ledger shows a debit of 100 credits");
      expect(readable.stdout).toContain(`Datasheet: ${datasheet}`);
    }));
  });

  it("prints the checkout link from a board check 402", async () => {
    await project((cwd) => mock(() => ({ status: 402, data: { checkout_url: checkout } }), async (url, requests) => {
      const result = await cli(url, checkArgs.slice(0, -1), cwd);
      expect(result.code).toBe(3);
      expect(result.stdout).toContain(`Checkout: ${checkout}`);
      expect(requests).toHaveLength(1);
    }));
  });

  it.each([
    ["binary data", Buffer.from([0xff, 0x00])],
    ["oversized source", "x".repeat(300_001)],
    ["credential assignment", "const char *password = \"synthetic-private-value\";"],
    ["configured key", `// ${key}`],
  ])("rejects %s before upload", async (_label, payload) => {
    await project(async (cwd) => {
      await writeFile(join(cwd, "fw/input.cpp"), payload);
      await mock(() => ({}), async (url, requests) => {
        const result = await cli(url, checkArgs, cwd);
        expect(result.code).toBe(2);
        expect(requests).toHaveLength(0);
      });
    });
  });

  it("rejects a selected netlist symlink and a symlinked firmware root before upload", async () => {
    await project(async (cwd) => {
      await symlink("board.net", join(cwd, "alias.net"));
      await symlink("fw", join(cwd, "alias"), "dir");
      await mock(() => ({}), async (url, requests) => {
        for (const args of [[...checkArgs, "--netlist", "alias.net"], [...checkArgs, "--firmware", "alias/"]]) {
          const result = await cli(url, args, cwd);
          expect(result.code).toBe(2);
          expect(JSON.parse(result.stdout).verdict).toContain("symlinks");
        }
        expect(requests).toHaveLength(0);
      });
    });
  });
});
