import Link from "next/link";
import type { KitProvenance } from "../../lib/kit/provenance";

function providerName(provider: string): string {
  switch (provider.toLowerCase()) {
    case "verda":
    case "verda-inference": return "Verda";
    case "anthropic": return "Anthropic";
    default: return provider;
  }
}

const modelName = (model: string) => model === "deepseek-4-1-flash-1017" ? "DeepSeek V4.1 Flash 1017" : model;

export function ProviderAttribution({ provenance, part }: { provenance?: KitProvenance; part?: string }) {
  const { generator, reader } = provenance ?? {};
  return (
    <div>
      {generator && <small>Driver written by: {modelName(generator.model)} on {providerName(generator.provider)}</small>}
      <small>
        {reader ? (
          <Link href={part ? { pathname: reader.href, query: { part } } : reader.href} title="Separate recording for this datasheet URL, not a reading from this kit run">
            Datasheet figures read by: Verda (recorded)
          </Link>
        ) : (
          <Link href="/reader">Recorded datasheet readings</Link>
        )}
      </small>
    </div>
  );
}
