// One live, billable CREEM test-mode take. See out/video-beats/README.md.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const size = { width: 1920, height: 1080 };
const budgets = [4, 8, 3, 3, 3, 3, 12, 3, 7, 10, 4]; // 60 seconds; includes visible result holds.
const mpn = 'TMP117';
const mockNote = 'mock order: nothing is manufactured';
const finding = 'Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49.';
const mismatch = /firmware calls 0x48; this circuit answers at 0x49/i;
const orderRoutes = ['/api/v1/order', '/api/v1/check', '/api/v1/orderkey'];
const normalized = (s) => s.replace(/\s+/g, ' ').trim();
const present = (s) => typeof s === 'string' && s.length > 0;
const check = (ok, message) => { if (!ok) throw new Stop(message); };
class Stop extends Error {}

let checkpoint = 'setup';
let browser, scratch, out, capture, start, deadline, stage;
let orderFlow = false;
const cues = [];
const takeId = randomUUID();
const msLeft = () => {
  const left = Math.floor(deadline - performance.now());
  check(left > 0, 'Beat exceeded its budget');
  return left;
};
const at = () => Math.max(0, Date.now() / 1000 - start);
const sec = (n) => Number(n.toFixed(3));
function evidence(text) {
  stage.cues.push({ at_s: sec(at()), text: normalized(text) });
}
const css = `
.chip-key, .topup, .result-why:not([title]), nextjs-portal { display: none !important }
.source [data-beats-count] { display: none !important }
#beats-caption, #beats-api { box-sizing: border-box; position: fixed; z-index: 2147483647;
  pointer-events: none; font-family: system-ui, sans-serif; color: #eef4fa; }
#beats-caption { bottom: 8px; left: 50%; transform: translateX(-50%); width: max-content;
  max-width: 90vw; padding: 8px 18px; border: 1px solid #53677d; border-radius: 8px;
  background: #101923; font-size: 24px; text-align: center; }
#beats-api { inset: 0; background: #101923; display: grid; align-content: center; padding: 0 170px; }
#beats-api p { color: #a4c0db; font-size: 28px; margin: 0 0 22px; }
#beats-api h1 { font-size: 64px; margin: 0 0 32px; }
#beats-api pre { white-space: pre-wrap; font-size: 30px; line-height: 1.5; padding: 32px;
  border: 1px solid #53677d; border-radius: 12px; background: #0a1119; margin: 0; }
`;

async function waitFor(fn, description) {
  do {
    const value = await fn();
    if (value) return value;
    await pause(Math.min(50, Math.max(0, deadline - performance.now())));
  } while (performance.now() < deadline);
  throw new Stop(`Timed out waiting for ${description}`);
}

// Capture compositor frames via Playwright's CDP session. Use browser frame timestamps to preserve
// real elapsed time, including screens that do not repaint between actions. No replay or second UI pass.
async function record(context, page, dir) {
  const cdp = await context.newCDPSession(page);
  const frames = [];
  let recordingError = false;
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    try {
      const timestamp = metadata.timestamp;
      if (!Number.isFinite(timestamp) || (frames.length && timestamp <= frames.at(-1).timestamp)) return;
      const file = `${frames.length}.jpg`;
      writeFileSync(join(dir, file), Buffer.from(data, 'base64'));
      frames.push({ file, timestamp });
    } catch { recordingError = true; }
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 });
  return {
    frames,
    async stop() {
      await cdp.send('Page.stopScreencast');
      await cdp.detach();
      check(!recordingError && frames.length > 1, 'Continuous capture failed');
    },
  };
}

function encode(args) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-n', ...args], { stdio: 'ignore' });
  check(result.status === 0, 'ffmpeg failed for the current output');
}
const webm = ['-an', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '7', '-b:v', '0', '-crf', '29', '-threads', '3', '-row-mt', '1', '-pix_fmt', 'yuv420p'];
async function render(end) {
  const frames = capture.frames.filter((frame) => frame.timestamp < start + end);
  const list = frames.map(({ file, timestamp }, i) =>
    `file '${file}'\nduration ${((frames[i + 1]?.timestamp ?? start + end) - timestamp).toFixed(6)}\n`).join('');
  const timeline = join(scratch, 'frames.ffconcat');
  await writeFile(timeline, `ffconcat version 1.0\n${list}file '${frames.at(-1).file}'\n`);
  const full = join(out, '00-full.webm');
  encode(['-f', 'concat', '-safe', '1', '-i', timeline, '-t', end.toFixed(3), '-vf', 'fps=25,scale=1920:1080', ...webm, full]);
  for (const beat of cues) {
    checkpoint = `slice ${beat.clip}`;
    encode(['-ss', String(beat.start_s), '-i', full, '-t', String(beat.duration_s), ...webm, join(out, beat.clip)]);
  }
}

async function main() {
  check(process.argv.length <= 4, 'Usage: node scripts/demo-beats.mjs [output-dir] [loopback-base-url]');
  const outRoot = resolve(process.argv[2] ?? 'out/video-beats');
  const base = new URL(process.argv[3] ?? 'http://localhost:3100');
  check(['http:', 'https:'].includes(base.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    && base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash, 'Supply a loopback origin with no credentials, path or query');
  const key = process.env.KIT_DEMO_API_KEY?.trim();
  check(present(key), 'Export the CREEM test-mode customer KIT_DEMO_API_KEY first');
  check(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0, 'ffmpeg is required');
  const requireRecorder = createRequire(new URL('./record/package.json', import.meta.url));
  const { chromium } = requireRecorder('playwright-core');

  const request = async (path, method, body, timeout = msLeft()) => {
    const response = await fetch(new URL(path, base), {
      method, redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'x-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (method === 'OPTIONS') return response;
    return { status: response.status, body: await response.json() };
  };
  checkpoint = 'read-only preflight';
  const [balance, stored, ...routes] = await Promise.all([
    request('/api/v1/balance', 'GET', undefined, 8000),
    request('/api/v1/kit?mpn=TMP117', 'GET', undefined, 8000),
    ...orderRoutes.map((path) => request(path, 'OPTIONS', undefined, 8000)),
  ]);
  const reserve = Number(process.env.DEMO_BEATS_RESERVE ?? 0);
  check(Number.isSafeInteger(reserve) && reserve >= 0, 'DEMO_BEATS_RESERVE must be a nonnegative integer');
  check(balance.status === 200 && Number.isInteger(balance.body.balance) && balance.body.balance >= reserve + 200, 'Demo balance must cover the reserve plus two kit debits');
  const spec = stored.body.kit?.facts?.driver;
  check(stored.status === 200 && stored.body.kit?.mpn === mpn && present(stored.body.kit?.generated_at)
    && spec?.datasheet_url && /^https:\/\/(?:www\.)?ti\.com\//i.test(spec.datasheet_url)
    && stored.body.kit.circuit && stored.body.kit.driver?.files?.length, 'Stored TMP117 kit with TI source, draft circuit and driver is required');
  check(routes.every((r) => r.ok || [404, 405].includes(r.status)), 'Could not discover the closing API routes');
  orderFlow = routes.every((r) => r.ok && /\bPOST\b/.test(r.headers.get('allow') ?? ''));
  const fixture = (path) => readFile(new URL(`../test/fixtures/check/${path}`, import.meta.url), 'utf8');
  const netlist = await fixture('faults/strap_vcc.net');
  const sketch = await fixture('fw/tmpnode/tmpnode.ino');
  const corrected = sketch.replace('TMP117_ADDR = 0x48', 'TMP117_ADDR = 0x49');
  check(sketch !== corrected, 'The fixture correction no longer matches');
  const design = (content) => ({ netlist, firmware_files: [{ path: 'tmpnode.ino', content }], parts: { U3: mpn }, mcu_ref: 'U2' });
  const bad = design(sketch);
  const fixed = design(corrected);

  checkpoint = 'browser setup';
  await mkdir(outRoot, { recursive: true });
  const existing = await readdir(outRoot);
  check(!existing.some((name) => name.endsWith('.webm') || name === 'cues.json'), 'Output already has a recording; specify a new output directory');
  out = outRoot;
  scratch = await mkdtemp(join(out, '.frames-'));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true });
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, serviceWorkers: 'block' });
  await context.addInitScript(({ origin, token, css }) => {
    if (location.origin !== origin || window !== window.top) return;
    localStorage.setItem('partsdesk.apiKey', token);
    const install = () => {
      if (!document.documentElement) return;
      if (!document.getElementById('beats-style')) {
        const style = document.createElement('style');
        style.id = 'beats-style';
        style.textContent = css;
        document.documentElement.append(style);
      }
      document.querySelectorAll('.source > span').forEach((el) => {
        if (/^\d+ facts agreed by two readings/.test(el.textContent)) el.setAttribute('data-beats-count', '');
      });
    };
    new MutationObserver(install).observe(document, { childList: true, subtree: true });
    install();
  }, { origin: base.origin, token: key, css });
  const page = await context.newPage();
  let expectedPost = null;
  let browserPosts = 0;
  let blockedPost = false;
  await page.route('**/*', async (route) => {
    const r = route.request();
    const url = new URL(r.url());
    if (url.origin !== base.origin) return route.abort();
    if (['GET', 'HEAD'].includes(r.method())) return route.continue();
    if (r.method() === 'POST' && url.pathname === '/api/v1/kit' && expectedPost && !expectedPost.sent) {
      let body;
      try { body = r.postDataJSON(); } catch { /* do not print the body */ }
      if (body && Object.keys(body).length === (expectedPost.mutation ? 2 : 1) && body.mpn === mpn
        && body.mutate === expectedPost.mutation && r.headers()['x-api-key'] === key) {
        expectedPost.sent = true;
        browserPosts++;
        return route.continue({ headers: { ...r.headers(), 'idempotency-key': `demo-beats-${takeId}-${browserPosts}` } });
      }
    }
    blockedPost = true;
    return route.abort();
  });

  let apiJob = null;
  let activeJob = null;
  const terminal = new Map();
  page.on('response', async (response) => {
    const url = new URL(response.url());
    if (url.origin !== base.origin || !url.pathname.startsWith('/api/v1/kit/') || response.request().method() !== 'GET' || !response.ok()) return;
    try {
      const body = await response.json();
      if (body.job?.id && ['done', 'error'].includes(body.job.status)) terminal.set(body.job.id, body);
    } catch { /* a missing valid terminal response fails the beat */ }
  });
  const nav = await page.goto(new URL('/?mpn=', base).href, { waitUntil: 'networkidle', timeout: 10000 });
  check(nav?.ok() && new URL(page.url()).origin === base.origin, 'Live app did not load at the loopback origin');
  const input = page.getByRole('textbox', { name: 'Manufacturer part number' });
  const run = page.locator('.run-btn');
  const flip = page.locator('.break-btn').filter({ hasText: 'Flip address pin' });
  await input.waitFor({ timeout: 5000 });
  // Some builds default an empty query to TMP117. Clear it off camera too.
  await input.fill('', { timeout: 3000 });
  await input.blur();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const read = async (selector, pattern, description) => {
    const actual = await waitFor(async () => {
      const el = page.locator(selector).first();
      if (!await el.isVisible()) return false;
      const text = normalized(await el.innerText({ timeout: msLeft() }));
      return (typeof pattern === 'string' ? text === pattern : pattern.test(text)) && text;
    }, description);
    // Record only the asserted match. A broad match must not copy arbitrary surrounding DOM text.
    const match = typeof pattern === 'string' ? pattern : actual.match(pattern)[0];
    evidence(match);
    return match;
  };
  const showCaption = async (text) => {
    await page.evaluate((text) => {
      document.getElementById('beats-caption')?.remove();
      const caption = document.createElement('div');
      caption.id = 'beats-caption';
      caption.textContent = text;
      document.body.append(caption);
    }, text);
    await read('#beats-caption', text, 'verified take caption');
  };
  const showApi = async (title, route, fields) => {
    const lines = fields.map(([name, value]) => `${name}: ${value}`);
    await page.evaluate(({ title, route, lines }) => {
      document.getElementById('beats-caption')?.remove();
      document.getElementById('beats-api')?.remove();
      const view = document.createElement('section');
      view.id = 'beats-api';
      for (const [tag, text] of [['p', 'CIRCUIT ENGINE · LIVE API · CREEM TEST MODE'], ['h1', title], ['p', route], ['pre', lines.join('\n')]]) {
        const node = document.createElement(tag);
        node.textContent = text;
        view.append(node);
      }
      document.body.append(view);
    }, { title, route, lines });
    await read('#beats-api h1', title, 'API title');
    await read('#beats-api p:first-child', 'CIRCUIT ENGINE · LIVE API · CREEM TEST MODE', 'API evidence header');
    await read('#beats-api p:nth-of-type(2)', route, 'API route caption');
    await read('#beats-api pre', normalized(lines.join(' ')), 'allowlisted API evidence');
  };
  const beat = async (index, name, fn, hold = 1200) => {
    checkpoint = name;
    const began = at();
    deadline = performance.now() + budgets[index] * 1000;
    stage = { clip: `${String(index + 1).padStart(2, '0')}-${name}.webm`, budget_s: budgets[index], start_s: sec(began), cues: [] };
    try {
      await fn();
      stage.asserted_s = sec(at() - began);
      check(msLeft() > hold, 'Result appeared too late to hold on screen');
      await pause(hold);
      msLeft();
    } catch (error) {
      console.error(`${stage.clip}: stopped after ${sec(at() - began)}s / ${stage.budget_s}s`);
      throw error;
    }
    const end = at();
    Object.assign(stage, { end_s: sec(end), duration_s: sec(end - began) });
    cues.push(stage);
    console.log(`${stage.clip}: ${stage.duration_s.toFixed(3)}s / ${stage.budget_s}s (asserted at ${stage.asserted_s.toFixed(3)}s)`);
  };
  const clickRun = async (button, mutation) => {
    expectedPost = { mutation, sent: false };
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url() === new URL('/api/v1/kit', base).href && response.request().method() === 'POST', { timeout: msLeft() }),
      button.click({ timeout: msLeft() }),
    ]);
    check(expectedPost.sent && !blockedPost, 'Unexpected browser POST');
    expectedPost = null;
    check(response.status() === 202, `Kit submission returned HTTP ${response.status()}, expected 202`);
    const submitted = await response.json();
    check(submitted.job?.mpn === mpn && (submitted.job.mutate ?? undefined) === mutation && !submitted.reused && present(submitted.job.id), 'Kit submission did not start a fresh requested run');
    check(activeJob !== submitted.job.id, 'The flip reused the baseline job');
    activeJob = submitted.job.id;
    evidence('POST /api/v1/kit → HTTP 202 (asserted)');
  };
  const finished = async (pass) => {
    apiJob = await waitFor(() => terminal.get(activeJob), 'the terminal response to the UI job poll');
    const { job, ledger } = apiJob;
    const result = job.result;
    const contact = result?.gate?.firstContact;
    check(job.status === 'done' && job.cached === true && job.proven === pass && result?.proven === pass, 'Kit finished with the wrong verdict or did not use the stored kit');
    check(result.circuit && result.svg && result.gate?.compile?.driver?.pass === true && result.gate.checks?.pass === true, 'Missing draft circuit, passing circuit checks or PlatformIO build');
    check(contact?.pass === pass && contact.bus?.address === (pass ? 0x48 : 0x49)
      && contact.transactions?.some((t) => t.address === 0x48 && t.ack === pass), 'Missing simulated 0x48 ACK/NACK and circuit address evidence');
    check(ledger?.credits === 100 && present(ledger.debit_tx) && ledger.reversed === !pass
      && (pass ? ledger.reverse_tx === null : present(ledger.reverse_tx)), 'Expected one 100-credit debit and the matching settlement');
    if (pass) {
      check(apiJob.files_released === true && result.driver?.files?.some((f) => /\.(?:cpp|h|ino)$/.test(f.path) && present(f.content) && !f.excerpt)
        && result.gate.examples?.total > 0 && result.gate.examples.passed === result.gate.examples.total,
      'Expected released driver source and all datasheet examples matched');
    } else {
      check(/^ADD0 moved from GND to SUPPLY: .*0x49 instead of 0x48/i.test(result.evidence?.mutation_applied ?? ''), 'Kit did not flip the ADD0 strap');
    }
    evidence(`Kit poll: ${pass ? 'pass · 100 credits kept · ACK at 0x48' : 'no first contact · 100 credits reversed · NACK at 0x48'} (asserted)`);
  };
  const shownBalance = async (expected) => read('.chip-balance b', String(expected), 'reconciled live balance');

  checkpoint = 'capture start';
  capture = await record(context, page, scratch);
  deadline = performance.now() + 3000;
  start = (await waitFor(() => capture.frames[0], 'the first 1080p frame')).timestamp;
  await beat(0, 'type-part', async () => {
    await input.pressSequentially(mpn, { delay: 105, timeout: msLeft() });
    check(await input.inputValue({ timeout: msLeft() }) === mpn && !await page.locator('.mock-badge').isVisible(), 'Expected live TMP117 input, not replay or mock data');
    evidence('TMP117 (part input)');
    await read('.caption', 'SIMULATED BUS · CREEM TEST MODE', 'simulation label');
    await shownBalance(balance.body.balance);
  });
  await beat(1, 'run', async () => {
    await read('.run-btn', 'RUN Enter', 'Run button');
    await showCaption('Stored TMP117 kit · running the simulation live');
    await clickRun(run, undefined);
    await finished(true);
  }, 800);
  await beat(2, 'sourced-facts', async () => {
    await read('.facts .panel-title', /^Datasheet via Keenable$/i, 'sourced datasheet panel');
    await read('.source > b', 'Found and read through Keenable', 'source attribution');
    const sourced = page.locator('.fact a.fact-source[href^="https://www.ti.com/"], .fact a.fact-source[href^="https://ti.com/"]');
    await waitFor(async () => await sourced.count() >= 2 && await sourced.first().isVisible(), 'two manufacturer-linked facts');
    await read('.fact a.fact-source', /ti\.com(?: · p\. \d+)? ↗/, 'TI fact citation');
    await showCaption('Facts linked to the manufacturer’s datasheet');
  }, 2000);
  await beat(3, 'driver-and-circuit', async () => {
    await page.locator('.circuit-svg').waitFor({ timeout: msLeft() });
    await read('.lamp-pass .lamp-text', /Compiles for ESP32 \(PlatformIO\)/, 'PlatformIO driver build');
    await read('.circuit .panel-note', 'draft circuit from the datasheet', 'draft circuit');
    await showCaption('Driver compiled for ESP32 (PlatformIO) · draft circuit from the datasheet');
  }, 2200);
  await beat(4, 'bus-trace', async () => {
    await read('.trace-title', /Bus trace simulated I2C/i, 'simulated trace');
    await read('.trace-line code', /^[WR] 0x48 ACK\b/, 'visible ACK');
    await showCaption('Simulated bus: the same driver source runs natively against a sensor model built from the same datasheet reading');
  }, 2200);
  await beat(5, 'pass-kept', async () => {
    await read('.result-pass .badge', /^(?:PROVEN|PASS)$/, 'passing verdict');
    await read('.result-pass .result-sub', /against the datasheet in simulation/i, 'simulation verdict subtitle');
    await read('.move-debit .amount', /(?:−|-)100 (?:cr|credits)\b/, '100-credit debit');
    await read('.move-kept b', 'charge stays', 'kept debit');
    await shownBalance(balance.body.balance - 100);
    await showCaption('PASS · 100 credits kept. Firmware and wiring agree with the datasheet in simulation.');
  }, 2200);
  await beat(6, 'flip-no-contact-reversed', async () => {
    await showCaption('Flip address pin');
    await clickRun(flip, 'flip-strap');
    await finished(false);
    await read('.result-fail .badge', /^(?:NOT PROVEN|NO CONTACT)$/, 'failed verdict');
    await read('.result-fail .result-why', mismatch, 'visible 0x48/0x49 failure reason');
    await read('.trace-line.nack code', /^[WR] 0x48 NACK\b/, 'visible NACK');
    await read('.move-reverse label', /^reversal of that debit$/i, 'reversal card');
    await read('.move-reverse .amount', /\+100 (?:cr|credits)\b/, '100-credit reversal');
    await read('.move-reverse em', mismatch, 'reason on reversal card');
    await shownBalance(balance.body.balance - 100);
    await showCaption('NO CONTACT · 100 credits reversed. Firmware calls 0x48; with ADD0 flipped, the circuit answers at 0x49.');
  }, 2200);

  if (orderFlow) {
    let issued;
    await beat(7, 'order-refused', async () => {
      const { status, body } = await request(orderRoutes[0], 'POST', bad);
      const error = body.error?.code ?? body.error;
      check([402, 428].includes(status) && error === 'order_key_required' && body.mock === mockNote
        && (body.order === 'refused' || (status === 428 && body.order === undefined)), `Expected no-key mock-order refusal, got HTTP ${status}`);
      stage.http_status = status;
      await showApi('Refused: no order key', 'POST /api/v1/order', [['error', error], ['mock', body.mock]]);
    });
    await beat(8, 'check-bad-fixture', async () => {
      const { status, body } = await request(orderRoutes[1], 'POST', bad);
      const ledger = body.ledger;
      const badAddress = body.check?.findings?.find((f) => f.id === 'address_mismatch' && f.what === finding);
      check(status === 200 && body.check?.verdict === 'no_contact' && body.check.firmware?.host === 'run'
        && body.check.firmware.addresses?.some((a) => a.address === '0x48' && a.ack === false) && badAddress
        && body.order_key == null && ledger?.credits === 20 && ledger.reversed === true
        && present(ledger.debit_tx) && present(ledger.reverse_tx) && ledger.reason === `no contact: ${finding}`,
      `Expected a simulated address mismatch and 20-credit reversal from /check, got HTTP ${status}`);
      await showApi('NO CONTACT · wrong address', 'POST /api/v1/check · TMP117 fixture', [
        ['HTTP', status], ['verdict', body.check.verdict], ['credits', ledger.credits], ['reversed', ledger.reversed], ['reason', ledger.reason],
      ]);
    });
    await beat(9, 'corrected-check-and-key', async () => {
      // /orderkey is itself the paid check. Do not separately POST the fixed design to /check.
      const { status, body } = await request(orderRoutes[2], 'POST', fixed);
      const ledger = body.ledger;
      issued = body.order_key;
      check(status === 200 && body.check?.verdict === 'contact' && body.check.firmware?.host === 'run'
        && body.check.firmware.addresses?.some((a) => a.address === '0x49' && a.ack === true)
        && body.check.examples?.total > 0 && body.check.examples.decoded === body.check.examples.total
        && ledger?.credits === 20 && ledger.reversed === false && present(ledger.debit_tx) && ledger.reverse_tx === null
        && /^fak_[\w.-]+$/.test(issued?.key ?? '') && /^[0-9a-f]{64}$/.test(issued.design_hash) && issued.design_hash === body.design_hash,
      `Expected contact and key issuance from the corrected /orderkey check, got HTTP ${status}`);
      await showApi('CONTACT · order key issued (hidden)', 'POST /api/v1/orderkey · firmware corrected to 0x49', [
        ['HTTP', status], ['verdict', body.check.verdict], ['credits kept', ledger.credits], ['reversed', ledger.reversed],
      ]);
    });
    await beat(10, 'mock-order-accepted', async () => {
      const { status, body } = await request(orderRoutes[0], 'POST', { ...fixed, key: issued.key });
      check(status === 200 && body.order === 'mock-accepted' && body.mock === mockNote
        && body.design_hash === issued.design_hash, `Expected mock acceptance of the same passed design, got HTTP ${status}`);
      await showApi('Mock order accepted', 'POST /api/v1/order · same corrected files', [['HTTP', status], ['order', body.order], ['mock', body.mock]]);
    }, 1700);
  }
  check(browserPosts === 2 && !blockedPost, 'The UI did not send exactly the two intended kit submissions');
  const end = at();
  check(end <= 60, 'Full take exceeded 60 seconds');
  checkpoint = 'finish capture';
  await capture.stop();
  await browser.close();
  browser = null;
  await render(end);
  await writeFile(join(out, 'cues.json'), `${JSON.stringify({ width: size.width, height: size.height, duration_s: sec(end), budget_s: budgets.reduce((a, b) => a + b), order_flow: orderFlow ? 'recorded' : 'skipped: closing POST routes not advertised', clips: cues }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Full take: ${sec(end)}s; order flow ${orderFlow ? 'recorded' : 'skipped (routes unavailable)'}. Output: ${out}`);
}

try {
  await main();
} catch (error) {
  // Never dump Playwright call logs, network exceptions, bodies or headers.
  console.error(`Take stopped at ${checkpoint}: ${error instanceof Stop ? error.message : 'operation failed (details suppressed)'}`);
  if (out) console.error('Treat the take as incomplete; do not retry blindly, since an in-flight debit may still settle.');
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
