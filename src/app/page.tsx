import { redirect } from "next/navigation";
import { KitScreen } from "@/components/KitScreen";

// Set to "/workstation" to make the Workstation the entry point; null keeps the kit screen at /.
const ROOT_REDIRECT: string | null = null;

// Query: ?replay=1 replays a recorded real pass and fail (fallback when the backend is down);
// ?mock=1 (or env NEXT_PUBLIC_KIT_MOCK=1) plays the scripted run; ?mpn=TMP117 presets the part;
// ?autorun=pass|no-pullups|flip-strap|swap-bus starts on load; mock only: ?balance=0 (shows the 402), ?speed=20.
export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (ROOT_REDIRECT !== null) redirect(ROOT_REDIRECT);
  const params = await searchParams;
  const one = (key: string) => (Array.isArray(params[key]) ? params[key][0] : params[key]);
  const mock = process.env.NEXT_PUBLIC_KIT_MOCK === "1" || one("mock") === "1";
  const number = (key: string) => {
    const value = Number(one(key));
    return one(key) !== undefined && Number.isFinite(value) ? value : undefined;
  };
  // The demo customer of this server (pnpm demo:customer), used when the browser has no key of its own.
  const demoKey = mock ? "" : (process.env.KIT_DEMO_API_KEY ?? "");
  return <KitScreen replay={!mock && one("replay") === "1"} demoKey={demoKey} mock={mock} initialMpn={one("mpn") ?? "TMP117"} autorun={one("autorun")} mockBalance={number("balance")} mockSpeed={number("speed")} />;
}
