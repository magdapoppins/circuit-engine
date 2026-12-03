import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, copyFile, link, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { card, overlay, overlayCss } from './cards.mjs';
import { cards, demo } from './cues.mjs';

const args = process.argv.slice(2);
const real = args.includes('--real');
const keepFrames = args.includes('--keep-frames');
const mock = !real;
const mpn = mock ? 'TMP117' : (process.env.FIRSTACK_VIDEO_PART || 'TMP105');
const mode = real ? 'real' : 'mock';
const base = `http://localhost:${process.env.FIRSTACK_VIDEO_PORT || '3100'}`;
const key = process.env.FIRSTACK_VIDEO_KEY;
const emptyKey = process.env.FIRSTACK_VIDEO_EMPTY_KEY;
const fps = 5;
const viewport = { width: 1920, height: 1080 };
const shot = { type: 'png', timeout: 5000 };
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
if (hasFfmpeg) Object.assign(shot, { type: 'jpeg', quality: 91 });
let checkpoint = 'setup';

function insist(ok, message) {
  if (!ok) throw new Error(message);
}

async function kitPage(context, { preview = false, payment = false } = {}) {
  const page = await context.newPage();
  const url = new URL('/', base);
  if (mock) url.searchParams.set('mock', '1');
  url.searchParams.set('mpn', mpn);
  if (preview) url.searchParams.set('speed', '20');
  if (mock && payment) url.searchParams.set('balance', '0');
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  insist(response?.ok(), 'Kit page unavailable');
  await page.addStyleTag({ content: overlayCss });
  await page.locator('.run-btn').waitFor();
  if (mock) await page.getByText('MOCK DATA', { exact: true }).waitFor();
  else insist(!await page.getByText('MOCK DATA', { exact: true }).isVisible(), 'Real recording must not be mocked');
  await page.evaluate(() => document.fonts.ready);
  return page;
}

const frame = (i) => `frame-${String(i).padStart(4, '0')}.${hasFfmpeg ? 'jpg' : 'png'}`;

// Capture on a wall clock; duplicate a previous frame if Chrome misses a tick.
// This keeps the edit points and final duration fixed even under contention.
async function recordDemo(context, frames) {
  checkpoint = 'opening kit screen';
  const page = await kitPage(context);
  const preview = mock ? await kitPage(context, { preview: true }) : null;
  if (preview) {
    await preview.locator('.run-btn').click();
    await preview.locator('.verdict-pass').waitFor({ timeout: 8000 });
  }
  const field = page.getByRole('textbox', { name: 'Manufacturer part number' });
  const run = page.locator('.run-btn');
  const flip = page.getByRole('button', { name: /flip address pin/i });
  const strip = ['simulated bus · CREEM test mode', ...(mock ? ['MOCK DATA · scenario'] : mpn === 'TMP117' ? ['host model'] : [])].join(' · ');
  const say = async (target, beat, note = strip, pointer) => {
    const box = pointer ? await pointer.boundingBox() : null;
    await overlay(target, {
      caption: demo[mode][beat], strip: note,
      point: box ? { x: box.x + box.width - 7, y: box.y + box.height - 4 } : undefined,
    });
  };
  await field.fill('');
  await say(page, 0, strip, field);
  if (preview) await say(preview, 0, `${strip} · preview`);
  let typing;
  let active = page;
  let firstBalance;
  let lastFrame;
  const tick = 1000 / fps;
  const start = performance.now();
  for (let i = 0; i < 60 * fps; i++) {
    const deadline = start + i * tick;
    await delay(Math.max(0, deadline - performance.now()));
    switch (i) {
      case 2:
        // Let individual keystrokes land in successive capture frames.
        typing = field.pressSequentially(mpn, { delay: 150 });
        break;
      case 3 * fps:
        await typing;
        await field.blur();
        if (preview) active = preview;
        break;
      case 8 * fps:
        checkpoint = 'clean Run click';
        active = page;
        firstBalance = await page.locator('.chip-balance b').textContent();
        insist(/^\d+$/.test(firstBalance ?? ''), 'Funded balance must be visible');
        await say(page, 1, strip, run);
        await run.click();
        break;
      case 22 * fps:
        checkpoint = 'pass and address-pin mutation';
        insist(await page.locator('.verdict-pass').isVisible(), 'No proven result in the green slot; prewarm the kit');
        insist(await page.locator('.lamps .lamp-pass').count() === 4, 'Expected four green lamps');
        insist(await page.locator('.circuit-svg').isVisible() && await page.locator('a.fact-source').first().isVisible(), 'Drawing or linked facts missing');
        insist(await page.locator('.row-debit').first().isVisible(), 'No visible debit');
        await say(page, 2, strip, flip);
        if (real) await flip.click();
        break;
      case 27 * fps:
        if (mock) await flip.click();
        break;
      case 38 * fps:
        await say(page, 3);
        break;
      case 54 * fps: {
        checkpoint = 'red NACK and ledger reversal';
        const failed = page.locator('.lamps .lamp-fail').filter({ hasText: /NACK|no ACK|nothing acknowledged/i });
        insist(await failed.isVisible(), 'No visible first-contact NACK');
        insist(await page.locator('.lamps .lamp-pass').count() === 2, 'Compile and static-check lamps must stay green');
        insist(await page.locator('.move-reverse').isVisible() && await page.locator('.row-reverse').first().isVisible(), 'No visible reversal');
        const balance = Number(await page.locator('.chip-balance b').textContent());
        const debit = await page.locator('.move-debit b').textContent();
        const cost = Number(debit?.match(/\d+/)?.[0]);
        insist(cost > 0 && balance === Number(firstBalance) - cost, 'Failed run did not restore the post-pass balance');
        await say(page, 4);
        break;
      }
    }
    const path = join(frames, frame(i));
    const isLate = performance.now() > deadline + tick;
    if (isLate && lastFrame) await link(lastFrame, path);
    else {
      await active.screenshot({ ...shot, path });
      lastFrame = path;
    }
  }
  await copyFile(join(frames, frame(21 * fps + 3)), join(frames, `proof.${hasFfmpeg ? 'jpg' : 'png'}`));
  await copyFile(join(frames, frame(55 * fps)), join(frames, `reversal.${hasFfmpeg ? 'jpg' : 'png'}`));
}

async function checkoutHost(context) {
  const page = await kitPage(context, { payment: true });
  const run = page.locator('.run-btn');
  // Read only the host from the returned link. A live session URL never goes in pixels or logs.
  const pending = real ? page.waitForResponse((response) => response.url() === `${base}/api/v1/kit` && response.request().method() === 'POST' && response.status() === 402) : null;
  await run.click();
  if (pending) {
    const response = await pending;
    const value = await response.json();
    const url = new URL(value.checkout_url ?? value.topup?.checkout_url);
    insist(url.protocol === 'https:' && /(^|\.)creem\.io$/i.test(url.hostname), 'Unexpected checkout host');
    return `${url.origin}/[session redacted]`;
  }
  await page.locator('.topup-link').waitFor();
  return 'https://checkout.example/mock-200-credits';
}

async function renderCards(context, dir, checkout) {
  const page = await context.newPage();
  const opening = [
    [5, { slug: 'Pro Typpit · NS27 Arctic Express', title: 'CIRCUIT ENGINE', detail: 'First contact, or your credit back.', caption: cards.title }],
    [15, { slug: 'Measured case · LPS27DEWO · from-memory baseline', title: '<del>4096</del> <strong>2700</strong>', detail: 'Wrong pressure scale (LSB/hPa) → decoded pressure 34% low.', caption: cards.problem }],
  ];
  const ending = [
    [14, { slug: mock ? 'MOCK DATA · example response' : 'Captured API status · CREEM test mode', title: 'HTTP 402',
      terminal: `payment_required\nbalance: 0 credits\ncheckout_url: ${real ? checkout : ''}`, link: mock ? checkout : undefined, caption: cards.payment }],
    [14, { slug: 'Illustrated tool sequence · not a recording of a payment', title: 'The agent is the customer.',
      terminal: `> firstack_kit({mpn: "${mpn}"})\n< HTTP 402 · forward checkout link to owner\n  Owner tops up in CREEM test mode\n> firstack_balance(…) · wait for credits\n> firstack_kit({mpn: "${mpn}"}) · same request`, caption: cards.agent }],
    [12, { slug: 'Simulation only · circuit is a draft', title: 'CIRCUIT ENGINE', detail: 'First contact, or your credit back.', caption: cards.close }],
  ];
  for (const [part, list] of [['intro', opening], ['outro', ending]]) {
    let index = 0;
    for (const [seconds, content] of list) {
      await card(page, content);
      const first = join(dir[part], frame(index++));
      await page.screenshot({ ...shot, path: first });
      for (let j = 1; j < seconds * fps; j++) await link(first, join(dir[part], frame(index++)));
    }
  }
}

function ffmpeg(dir, args) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { cwd: dir, stdio: 'inherit' });
  insist(result.status === 0, 'ffmpeg failed');
}

async function encode(dir) {
  for (const [part, ext] of [['intro', 'intro.mp4'], ['demo', 'take-a-60s.mp4'], ['outro', 'outro.mp4']]) {
    ffmpeg(dir, ['-framerate', String(fps), '-threads', '1', '-i', `${part}/frame-%04d.jpg`, '-an', '-c:v', 'libx264',
      '-threads', '2', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ext]);
  }
  await writeFile(join(dir, 'cut.txt'), "file 'intro.mp4'\nfile 'take-a-60s.mp4'\nfile 'outro.mp4'\n");
  ffmpeg(dir, ['-f', 'concat', '-safe', '1', '-i', 'cut.txt', '-c', 'copy', '-movflags', '+faststart', 'take-b-120s.mp4']);
  await Promise.all(['intro.mp4', 'outro.mp4', 'cut.txt'].map((path) => rm(join(dir, path))));
}

async function main() {
  insist(args.every((arg) => ['--real', '--keep-frames'].includes(arg)), 'Use --real or --keep-frames');
  insist(/^http:\/\/localhost:\d{1,5}$/.test(base), 'Use a numeric loopback port');
  insist(!real || (key && emptyKey && key !== emptyKey), 'Real mode needs two distinct customer keys');
  insist(['TMP105', 'TMP117'].includes(mpn), 'Only the documented demo parts are supported');
  const root = join(homedir(), 'arctic-wt', 'video-out');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, `${mode}-`));
  const frames = Object.fromEntries(['intro', 'demo', 'outro'].map((part) => [part, join(dir, part)]));
  await Promise.all(Object.values(frames).map((path) => mkdir(path)));
  console.log(`Recording ${mode} to ${dir}`);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const payment = real ? await browser.newContext({ viewport, deviceScaleFactor: 1 }) : context;
    for (const [ctx, apiKey] of real ? [[context, key], [payment, emptyKey]] : []) {
      await ctx.addInitScript(({ origin, apiKey }) => {
        if (location.origin === origin) localStorage.setItem('partsdesk.apiKey', apiKey);
      }, { origin: base, apiKey });
    }
    checkpoint = 'customer balance preflight';
    if (real) {
      for (const [ctx, apiKey, mustBeEmpty] of [[context, key, false], [payment, emptyKey, true]]) {
        const response = await ctx.request.get(`${base}/api/v1/balance`, {
          headers: { 'x-api-key': apiKey }, maxRedirects: 0, timeout: 5000,
        });
        insist(response.ok(), 'Balance endpoint failed');
        const { balance } = await response.json();
        insist(Number.isInteger(balance) && (mustBeEmpty ? balance === 0 : balance > 0), 'Unexpected recording customer balance');
      }
    }
    checkpoint = 'HTTP 402 card';
    const checkout = await checkoutHost(payment);
    await recordDemo(context, frames.demo);
    checkpoint = 'title, agent, and closing cards';
    await renderCards(context, frames, checkout);
  } finally {
    await browser.close();
  }
  if (hasFfmpeg) {
    checkpoint = 'MP4 encoding';
    await encode(dir);
    for (const name of ['proof.jpg', 'reversal.jpg']) await copyFile(join(frames.demo, name), join(dir, name));
    if (!keepFrames) await Promise.all(Object.values(frames).map((path) => rm(path, { recursive: true })));
  }
  console.log(hasFfmpeg ? 'Wrote take-a-60s.mp4 and take-b-120s.mp4.' : 'ffmpeg absent; wrote 5 fps PNG sequences (intro, demo, outro).');
}

main().catch((error) => {
  // Real browser/server exceptions can embed request or response data. Never print them.
  console.error(`Recording stopped during ${checkpoint}${real ? '.' : `: ${error.message}`}`);
  process.exitCode = 1;
});
