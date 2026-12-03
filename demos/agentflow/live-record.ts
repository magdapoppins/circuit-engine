import { writeFile } from "node:fs/promises";
import type { ApiEvent } from "../../src/lib/api-events";
import type { FlowOptions } from "./live-flow";

/** Export the demo customer's exact server-defined events, not API replies or a model transcript. */
export async function recordCompletedFlow({ baseUrl, apiKey, signal }: FlowOptions, path: string, requirePio: boolean) {
  const response = await fetch(`${baseUrl}/api/v1/events`, {
    headers: { "x-api-key": apiKey }, redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new Error("Could not read the recorded event stream.");
  }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = "", finished = false;
  const events: ApiEvent[] = [];
  try {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split("\n\n");
      pending = frames.pop()!;
      if (pending.length > 65_536) throw new Error("Event feed exceeded the recording limit.");
      for (const frame of frames) {
        const lines = frame.split("\n");
        const data = lines.find(line => line.startsWith("data: "));
        if (!lines.includes("event: api") || !data) continue;
        const event = JSON.parse(data.slice(6)) as ApiEvent;
        if (event.display?.source) events.length = 0;
        events.push(event);
        if (event.route === "POST /api/v1/order" && event.status === 409 && events[0]?.display?.source) {
          finished = true; break;
        }
        if (events.length > 64) throw new Error("Event feed exceeded the recording limit.");
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
  const source = events[0]?.display?.source;
  const research = events.findIndex(event => event.route === "GET /api/v1/parts/{mpn}/research" && event.status === 200);
  const refused = events.findIndex(event => event.route === "POST /api/v1/order" && (event.status === 402 || event.status === 428));
  const payment = events.findIndex(event => event.route === "POST /api/v1/check" && event.status === 402);
  const funded = events.findIndex(event => event.display?.cue === "test-funded");
  const nack = events.find(event => event.route === "POST /api/v1/check" && event.display?.checkVerdict === "no_contact");
  const fix = events.findIndex(event => event.display?.cue === "strap-fixed");
  const pass = events.find(event => event.route === "POST /api/v1/orderkey" && event.display?.badge === "passed");
  const accepted = events.findIndex(event => event.route === "POST /api/v1/order" && event.display?.order === "mock-accepted");
  const edited = events.findIndex(event => event.display?.cue === "design-edited");
  const milestones = [research, refused, payment, funded, nack ? events.indexOf(nack) : -1, fix, pass ? events.indexOf(pass) : -1, accepted, edited];
  if (!finished || !source || !milestones.every((index, i) => index > (milestones[i - 1] ?? 0)) ||
    !nack?.display?.trace?.some(e => e.address === 0x48 && !e.ack) || nack.creditsCharged !== 20 || nack.creditsReversed !== 20 ||
    !pass?.display?.trace?.some(e => e.address === 0x48 && e.ack) || pass.creditsCharged !== 20 || pass.creditsReversed !== 0 ||
    (requirePio && (!nack.display.targetCompiled || !pass.display.targetCompiled))) {
    throw new Error("The event recording did not contain the verified stage sequence.");
  }
  // Refuse to overwrite an existing take. The operator chooses which recording gets checked in.
  await writeFile(path, JSON.stringify({ source, events }, null, 2) + "\n", { flag: "wx" });
  console.log(`Recorded ${events.length} API events (${source}).`);
}
