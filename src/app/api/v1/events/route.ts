import { timingSafeEqual } from "node:crypto";
import { apiError, customerFrom, handle, unauthorized } from "@/lib/api";
import { demoCues, noteApiCue, noteApiSource, openApiEventStream, observeApiCall, type DemoCue } from "@/lib/api-events";
import { findCustomerByApiKey } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const privateHeaders = { "cache-control": "private, no-store, no-transform", "referrer-policy": "no-referrer" };

function demoKeyMatches(key: string | null): boolean {
  const expected = process.env.KIT_DEMO_API_KEY?.trim();
  if (process.env.KIT_DEMO_MODE !== "1" || !expected || !key) return false;
  const a = Buffer.from(key), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function privateResponse(run: () => Promise<Response>): Promise<Response> {
  const response = await handle(run);
  for (const [name, value] of Object.entries(privateHeaders)) response.headers.set(name, value);
  return response;
}

export const GET = (request: Request) => privateResponse(async () => {
  let key = request.headers.get("x-api-key")?.trim();
  if (key === undefined) {
    const query = new URL(request.url).searchParams.getAll("key");
    if (query.length === 1 && demoKeyMatches(query[0])) key = query[0];
  }
  if (!key || !findCustomerByApiKey(key)) return unauthorized();
  const stream = openApiEventStream(key, request.headers.get("last-event-id"), request.signal);
  if (!stream) {
    const response = apiError(429, "too_many_streams", "Too many active event streams. Close an existing stream and retry.");
    response.headers.set("retry-after", "15");
    return response;
  }
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" },
  });
});

// The demo's marker is tiny. Bound its body even when no Content-Length is sent.
async function readMarker(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(256);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
      if (size + value.length > bytes.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, size);
      size += value.length;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export const POST = (request: Request) => observeApiCall("POST /api/v1/events", () => privateResponse(async () => {
  if (!customerFrom(request)) return unauthorized();
  if (!demoKeyMatches(request.headers.get("x-api-key")?.trim() ?? null)) {
    return apiError(403, "not_demo_customer", "Source markers are available only to the configured demo customer in demo mode.");
  }
  const body = await readMarker(request);
  if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1) {
    if ("source" in body && (body.source === "live agent" || body.source === "scripted agent")) {
      noteApiSource(body.source);
      return new Response(null, { status: 204 });
    }
    if ("cue" in body && typeof body.cue === "string" && Object.hasOwn(demoCues, body.cue)) {
      noteApiCue(body.cue as DemoCue);
      return new Response(null, { status: 204 });
    }
  }
  return apiError(400, "invalid_source", "Send one supported demo source or cue.");
}));
