import { acceptMonitorWebhook } from "@/lib/history/monitors";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });

  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return new Response(null, { status: 413 });
      }
      chunks.push(value);
    }
  } catch {
    return new Response(null, { status: 400 });
  } finally {
    reader.releaseLock();
  }

  try {
    const { status } = acceptMonitorWebhook(request.headers, Buffer.concat(chunks, length));
    return new Response(null, { status });
  } catch {
    // Never echo or log the provider payload, signature or key on errors.
    return new Response(null, { status: 500 });
  }
}
