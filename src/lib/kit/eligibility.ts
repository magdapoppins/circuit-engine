import { parseBytes, parseHex, type Spec } from "../driver/spec";
import { fetchTyped } from "../keenable";
import { normaliseMpn } from "./kit";

function notEligible(reason: string, what_would_make_it_eligible: string) {
  return { error: "not_eligible", reason, what_would_make_it_eligible } as const;
}

export function ineligibleBus(spec: Spec | null) {
  const bus = spec?.bus?.normalize("NFKC").trim();
  if (!bus || /^(?:unknown|unspecified|not (?:stated|specified)|n\/?a)$/i.test(bus)) return null;
  return /\bi\W?2\W?c\b|\biic\b|\bsmbus\b|\btwo[ -]wire\b/i.test(bus) ? null : notEligible(
    "The datasheet names a bus other than I2C.",
    "Use a part with an I2C-compatible interface documented in its datasheet.",
  );
}

export const invalidPartNumber = {
  error: "not_eligible",
  reason: "The request does not contain a plausible manufacturer part number.",
  what_would_make_it_eligible: "Send the manufacturer part number from the datasheet, for example TMP117.",
} as const;

export function eligiblePartNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const mpn = normaliseMpn(value);
  return /^[A-Z0-9][A-Z0-9._-]{1,58}[A-Z0-9]$/.test(mpn) && /\d/.test(mpn) ? mpn : null;
}

const noExample = notEligible(
  "No reproducible worked numeric or CRC example was found in the datasheet.",
  "A manufacturer datasheet with a worked example giving the raw bytes and their expected reading, or the input bytes and expected CRC, would make it eligible.",
);

const orphanExamples = notEligible(
  "Worked numeric examples were found in the datasheet, but there was no single agreed measurement to attach them to.",
  "The datasheet must identify the measurement and its conversion for those examples, so both readings can agree on how to reproduce them.",
);

export async function factsRefusal(spec: Spec | null): Promise<ReturnType<typeof notEligible> | null> {
  const busRefusal = ineligibleBus(spec);
  if (busRefusal) return busRefusal;
  const numeric = spec?.worked_examples.some((example) => {
    const measurement = spec.measurements.find((m) => m.id === example.measurement_id);
    return measurement && Number.isSafeInteger(example.raw) && example.raw >= 0 && example.raw < 2 ** (8 * measurement.n_bytes)
      && Number.isFinite(example.expected_value) && !!example.quote?.trim();
  });
  if (numeric || (spec && await readCrcExample(spec))) return null;
  if (spec?.disputed?.some(({ key, seen }) => key.startsWith("ex:") && seen.includes("agreed, but no single agreed measurement to attach it to"))) {
    return orphanExamples;
  }
  return noExample;
}

// Spec represents CRC parameters but not printed vectors. Ask for vectors only when they could make a
// difference, and verify the input/output pair with the same CRC-8 algorithm as the sensor model.
async function readCrcExample(spec: Spec): Promise<boolean> {
  const crc = spec.crc;
  if (!crc || ![crc.polynomial, crc.init, crc.xor_out].every((n) => Number.isInteger(n) && n >= 0 && n <= 0xff) || !crc.polynomial) return false;
  const schema = {
    type: "object",
    properties: {
      examples: {
        type: "array",
        description: "Only worked CRC-8 examples explicitly printed in this datasheet. Never compute or supply missing values; return an empty array if none are printed.",
        items: { type: "object", properties: {
          input_hex: { type: "string", description: "Complete input bytes, as hex such as 0xBEEF (do not include the CRC byte)." },
          expected_hex: { type: "string", description: "The printed expected CRC byte, in hex." },
          quote: { type: "string", description: "The short printed example or table row that contains both values." },
        } },
      },
    },
  };
  const read = async () => {
    const [page] = await fetchTyped<{ examples?: { input_hex?: string; expected_hex?: string; quote?: string }[] }>(
      [spec.datasheet_url], schema, { maxChars: 400_000, timeoutMs: 240_000, retries: 1 },
    ).catch(() => []);
    const vectors = new Set<string>();
    if (!page || page.error || !Array.isArray(page.structured?.examples)) return vectors;
    for (const example of page.structured.examples) {
      const bytes = parseBytes(example?.input_hex);
      const expected = parseHex(example?.expected_hex);
      if (!bytes?.length || expected === null || expected > 0xff || typeof example.quote !== "string" || !example.quote.trim()) continue;
      let value = crc.init;
      for (const byte of bytes) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit++) value = ((value << 1) ^ (value & 0x80 ? crc.polynomial : 0)) & 0xff;
      }
      if ((value ^ crc.xor_out) === expected) vectors.add(bytes.join(","));
    }
    return vectors;
  };
  // Match the driver's two-reading agreement policy for worked examples.
  const first = await read();
  if (!first.size) return false;
  const second = await read();
  return [...first].some((vector) => second.has(vector));
}
