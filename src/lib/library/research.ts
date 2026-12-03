import { hex } from "../driver/spec";
import { RELEASE_NOTE, hasKeptDebit } from "../kit/billing";
import { describeStraps, fmtValue, selectedRow, type Circuit } from "../kit/circuit";
import type { AddressRow } from "../kit/facts";
import { KIT_RUN_CREDITS } from "../ledger";
import { renderAtopilePackage } from "./atopile-package";
import { flattenFacts } from "./facts";
import { provenCircuit } from "./proven-circuit";
import { loadPart, SIMULATED, type Loaded } from "./read";
import { readResearchAdvisory } from "./research-advisory";
import type { FactSource, PartFact } from "./types";

export const PASS_MEANING = "firmware and wiring agree with the datasheet in simulation";
const kitNext = `Not yet proven: run firstack_kit (${KIT_RUN_CREDITS} credits, kept only on a pass).`;
const fmtCap = (farad: number) => fmtValue(farad, "F").replace(/^([\d.]+)/, "$1 ");
const cleanLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const renderValue = ({ value, unit }: PartFact) => unit ? `${value} ${unit}` : value;

export interface ResearchFact extends Omit<PartFact, "correctable"> {
  /** Our own concise reading, not a quotation or fetched page text. */
  passage: string;
  /** The stored merge records the agreement threshold, not all per-field vote totals. */
  agreement: { count: number | null; kind: "at_least" | "exact" | "not_recorded" };
}

type Citation = Pick<FactSource, "url" | "page" | "section">;
interface Instruction { text: string; source: Citation }
interface ResearchAddress extends AddressRow { hex: string; citation: Citation }
export interface ResearchResult {
  mpn: string;
  mcu: "esp32";
  verdict: "proven" | "not_proven";
  meaning: string | null;
  reason: string;
  simulation: string | null;
  datasheet: { url: string; revision: string | null } | null;
  facts: ResearchFact[];
  address_table: ResearchAddress[];
  selected_address: ResearchAddress | null;
  wiring: Instruction[];
  provenance: { evidence: "stored kit run" | "stored library"; driver_generator: { provider: string; model: string } | null };
  files: { paths: string[]; released: boolean; download: string; atopile_package: string | null; note: string };
  bus_advisory?: ReturnType<typeof readResearchAdvisory>;
  summary: string;
  next_prompt: string;
}

/** Page references checked against the public PDF, only for this exact revision. */
function tmp1075Locator(key: string): { page: number; section: string } | null {
  if (key.startsWith("pin:")) return { page: 4, section: "§5 Pin Configuration and Functions (TMP1075 D/DGK)" };
  if (key.startsWith("address:") || key === "addresses") return { page: 14, section: "§7.3.2.2, Table 7-2, TMP1075 Address Pins State" };
  if (key.startsWith("supply:") || key.startsWith("circuit:supply:")) return { page: 5, section: "§6.3 Recommended Operating Conditions (TMP1075)" };
  if (key.startsWith("circuit:pullup")) return { page: 25, section: "§8.2.1 Design Requirements and Figure 8-1" };
  if (key.startsWith("circuit:decoupling:")) return { page: 25, section: "Figure 8-1, supply bypass capacitor" };
  if (key.startsWith("meas:")) return { page: 21, section: "§7.5.1.1 Temperature Register and Table 7-7" };
  return null;
}

function locate(part: Loaded, key: string, url: string | null, section: string | null = null): Citation {
  const exact = part.mpn === "TMP1075" && !!part.spec?.datasheet_revision?.match(/\bSBOS854F\b/i) &&
    !!url?.match(/^https:\/\/(?:www\.)?ti\.com\/lit\/ds\/symlink\/tmp1075\.pdf$/i);
  const known = exact ? tmp1075Locator(key) : null;
  const page = section?.match(/\b(?:page|p\.)\s*(\d+)\b/i)?.[1];
  return { url, page: page ? Number(page) : known?.page ?? null, section: section ?? known?.section ?? null };
}

function addressTable(part: Loaded): ResearchAddress[] {
  return (part.circuit_facts?.address_table ?? []).map((r, i) => ({
    ...r, hex: hex(r.address), citation: locate(part, `address:${i}`, part.circuit_facts!.source_url, r.source),
  }));
}

function factsOf(part: Loaded, addresses: ResearchAddress[], proven: boolean): ResearchFact[] {
  const examples = proven ? part.run?.gate?.examples : null;
  const hint = examples ? { examples_passed: examples.pass, passed: examples.passed, total: examples.total, results: examples.results } : null;
  const facts = flattenFacts(part.spec, part.circuit_facts, hint).filter((fact) =>
    // The circuit pin table is package-specific; the generic driver reading can combine variants.
    !(part.circuit_facts?.supply.length && fact.key.startsWith("supply:")) &&
    !(addresses.length && fact.key === "addresses") && !fact.key.startsWith("address:") &&
    !["timing", "registers", "commands", "examples"].includes(fact.group));
  for (const measurement of part.spec?.measurements ?? []) {
    const scale = facts.find((fact) => fact.key === `meas:${measurement.id}:scale`);
    if (!measurement.conversion.linear || !scale) continue;
    const { scale_numerator, scale_denominator, offset } = measurement.conversion;
    const counts = `${measurement.signed ? "signed " : ""}raw bits ${measurement.field_msb}..${measurement.field_lsb}`;
    const gain = scale_denominator === 1 ? `${scale_numerator}` : `(${scale_numerator}/${scale_denominator})`;
    const addend = offset ? (offset < 0 ? ` - ${-offset}` : ` + ${offset}`) : "";
    facts.push({ ...scale, key: `meas:${measurement.id}:formula`, label: `${measurement.id} conversion`,
      value: `${measurement.id}${scale.unit ? ` in ${scale.unit}` : ""} = (${counts}) × ${gain}${addend}`, unit: null });
  }
  addresses.forEach((row, i) => {
    const straps = Object.entries(row.straps).map(([pin, level]) => `${pin} = ${level}`).join(", ");
    facts.push({ key: `address:${i}`, group: "circuit", label: `7-bit I2C address${straps ? ` when ${straps}` : row.variant ? ` for ${row.variant}` : ""}`,
      value: row.hex, unit: null, source: { ...row.citation, fetched_at: part.circuit_facts!.fetched_at, revision: part.spec?.datasheet_revision ?? null },
      agreed: "votes", agreed_detail: "two readings of the datasheet agree", correctable: false });
  });
  return facts.map((fact) => {
    const { key, source, agreed } = fact;
    // Pin roles are our vocabulary, not snippets of the datasheet's free-text function column.
    const role = key.startsWith("pin:") ? part.circuit_facts?.pins.find(({ number }) => key === `pin:${number}`)?.role : undefined;
    const roles = { i2c_sda: "I2C data", i2c_scl: "I2C clock", address: "address select", supply: "supply", ground: "ground", no_connect: "no connect", other: "application signal" };
    const value = role ? roles[role] : fact.value;
    const sourceDetail = key === "circuit:pullup_ohm" ? part.circuit_facts?.pullup_source :
      key.startsWith("circuit:decoupling:") ? part.circuit_facts?.decoupling.find((d) => key === `circuit:decoupling:${d.pin}`)?.source :
      key.startsWith("address:") ? addresses[Number(key.split(":")[1])]?.source : undefined;
    return {
      key, group: fact.group, label: fact.label, value, unit: fact.unit,
      agreed, agreed_detail: sourceDetail ? `Source: ${sourceDetail}; no agreement count recorded` : fact.agreed_detail,
      source: { ...source, ...locate(part, key, source.url, sourceDetail ?? source.section) },
      passage: `${fact.label}: ${renderValue({ ...fact, value })}.`,
      agreement: sourceDetail || agreed === "disputed" ? { count: null, kind: "not_recorded" } : { count: 2, kind: "at_least" },
    };
  });
}

function wiringOf(part: Loaded, circuit: Circuit, address: ResearchAddress, facts: ResearchFact[]): Instruction[] {
  const wire: Instruction[] = [{
    text: `Use 7-bit address ${address.hex} (${describeStraps(circuit)}).`, source: address.citation,
  }];
  const mcu = circuit.mcu;
  const add = (text: string, source: Citation) => { if (source.url) wire.push({ text, source }); };
  add(`For the draft's generic ESP32, use SDA GPIO${mcu.sda.gpio}, SCL GPIO${mcu.scl.gpio}; check your board's pinout.`,
    { url: mcu.source_url, page: null, section: "Arduino-ESP32 I2C defaults; board-dependent" });
  for (const pin of circuit.part.pins.filter((pin) => pin.role === "i2c_sda" || pin.role === "i2c_scl")) {
    add(`Connect sensor pin ${pin.number} (${pin.name}) to ${pin.net}.`, locate(part, `pin:${pin.number}`, pin.source_url));
  }
  for (const range of circuit.datasheet.supply) {
    const pin = circuit.part.pins.find((pin) => pin.name === range.pin && pin.net === mcu.rail.net);
    if (pin) add(`Connect ${pin.name} to the ${mcu.rail.net} rail and GND to common ground. ${pin.name} operating range: ${range.min_v}–${range.max_v} V.`,
      locate(part, `circuit:supply:${range.pin}`, pin.source_url));
  }
  for (const cap of circuit.passives.filter((p) => p.purpose === "decoupling" && p.for_pin && [p.a, p.b].includes(mcu.ground_net))) {
    const source = circuit.datasheet.decoupling.find(({ pin, farad }) => pin === cap.for_pin && farad === cap.value)?.source;
    add(`Place ${fmtCap(cap.value)} from ${cap.for_pin} to GND close to the sensor.`, locate(part, `circuit:decoupling:${cap.for_pin}`, cap.source_url, source));
  }
  const pulls = circuit.passives.filter((p) => p.purpose === "pullup" && p.origin === "datasheet");
  const [sda, scl] = [mcu.sda.net, mcu.scl.net].map((net) => pulls.find((p) => [p.a, p.b].includes(net) && [p.a, p.b].includes(mcu.rail.net)));
  const pullSource = locate(part, "circuit:pullup_ohm", circuit.source_url, part.circuit_facts?.pullup_source);
  if (sda && scl && sda.value === scl.value) add(`Use the stored datasheet's ${sda.value / 1000} kΩ pull-up recommendation, one on SDA and one on SCL to ${mcu.rail.net}. Verify the value against your bus loading and clock.`, pullSource);
  else if (circuit.datasheet.pullups_required) add("Use pull-ups on SDA and SCL. Select the values for your bus; there is no matched datasheet value in this draft.", pullSource);
  for (const fact of facts.filter((fact) => fact.agreed !== "disputed" && /^meas:.*:(where|formula)$/.test(fact.key))) add(fact.passage, fact.source);
  return wire;
}

function cite(source: Citation) {
  const link = source.url && source.page ? `${source.url.split("#")[0]}#page=${source.page}` : source.url;
  return [source.page ? `p. ${source.page}` : null, source.section, link].filter(Boolean).join(" · ");
}

export function renderPrompt(research: ResearchResult, target: "claude-code" | "atopile"): string {
  const { mpn, verdict, files, wiring, bus_advisory: advisory } = research;
  if (verdict === "not_proven") return [
    `Research ${mpn} for ESP32. Do not select wiring or firmware constants yet. [CIRCUIT ENGINE stored library]`,
    `${cleanLine(research.reason)} [CIRCUIT ENGINE stored evidence]`,
    `${kitNext} [CIRCUIT ENGINE kit workflow]`,
  ].join("\n");

  const lines = [
    `Add ${mpn} to my ESP32 ${target === "atopile" ? "atopile design" : "board and Arduino firmware"}. A pass means ${PASS_MEANING}; no physical board was tested. [CIRCUIT ENGINE stored kit]`,
    ...wiring.map(({ text, source }) => `${cleanLine(text)} [${cite(source)}]`),
  ];
  if (advisory) lines.push(`For comparison only: ${advisory.recommended_pullup_ohm / 1000} kΩ to ${advisory.rail_v} V per SDA/SCL line is a candidate to prototype at 400 kHz on the separate TMP1075DR + ESP32-C3 fixture, not a value derived for this board. [CIRCUIT ENGINE ${advisory.label}; ${advisory.source}]`);
  if (target === "atopile") lines.push(files.atopile_package
    ? `Fetch the draft package with firstack_atopile_package or GET ${files.atopile_package}. It requires a kept kit debit; no footprint or PCB layout is verified. [CIRCUIT ENGINE kit files]`
    : "This circuit has no supported atopile package export; start from the source circuit below. [CIRCUIT ENGINE kit files]");
  const relevantFiles = files.paths.filter((path) => /\.(?:ato|h|cpp|ino)$/.test(path)).join(", ");
  lines.push(
    `Get the CIRCUIT ENGINE kit${relevantFiles ? ` (${relevantFiles})` : ""} at GET ${files.download} with the API key of a kept kit debit. [CIRCUIT ENGINE kit files]`,
    "Before fab, run firstack_check with the board netlist and firmware (20 credits, kept only on a pass). If you need an Order key, use POST /api/v1/orderkey instead to check and bind the exact design snapshot at the same price. [CIRCUIT ENGINE check workflow]",
  );
  return lines.join("\n");
}

export function getResearch(rawMpn: string, customerId?: string): ResearchResult | null {
  const part = loadPart(rawMpn);
  if (!part) return null;
  const { mpn } = part;
  const circuit = provenCircuit(part);
  const address_table = addressTable(part);
  const row = circuit && selectedRow(circuit);
  const addressUrl = part.circuit_facts?.source_url ?? null;
  const selected_address = row && { ...row, hex: hex(row.address), citation: locate(part, "address:0", addressUrl, row.source) };
  const proven = !!circuit && !!selected_address;
  const facts = factsOf(part, address_table, proven);
  const wiring = circuit && selected_address ? wiringOf(part, circuit, selected_address, facts) : [];
  const generator = part.driverBuild?.generator;
  const bus_advisory = readResearchAdvisory(mpn);
  const root = `/api/v1/parts/${encodeURIComponent(mpn)}`;
  const packageAvailable = proven && part.spec && renderAtopilePackage(part.spec, circuit) !== null;
  const released = !!customerId && !!part.files.length && hasKeptDebit(customerId, mpn);
  const reason = proven ? "Stored unmodified kit passed." : part.lastAttempt?.failed?.[0]?.reason ?? part.run?.failed?.[0]?.reason ??
    (part.live ? "No matching passing circuit run is stored." : "No matching proven kit is stored; only library evidence is available.");
  const result: ResearchResult = {
    mpn, mcu: "esp32", verdict: proven ? "proven" : "not_proven", meaning: proven ? PASS_MEANING : null, reason,
    simulation: proven ? SIMULATED : null,
    datasheet: part.spec?.datasheet_url ? { url: part.spec.datasheet_url, revision: part.spec.datasheet_revision } : addressUrl ? { url: addressUrl, revision: null } : null,
    facts, address_table, selected_address, wiring,
    provenance: { evidence: proven ? "stored kit run" : "stored library", driver_generator: generator ? { provider: generator.provider, model: generator.model } : null },
    files: {
      paths: [...part.files.map(({ path }) => `driver/${path}`), ...(proven ? ["circuit/circuit.ato"] : [])],
      released, download: `${root}/download`, atopile_package: packageAvailable ? `${root}/atopile-package` : null,
      note: released ? "Stored kit files are released to this customer." : RELEASE_NOTE,
    },
    ...(bus_advisory && { bus_advisory }),
    summary: proven ? `${mpn}: proven at ${selected_address.hex}; ${PASS_MEANING}. ${facts.length} sourced fact entries. Ready-to-paste ESP32 instructions included.` : `${mpn}: ${cleanLine(reason)} ${kitNext}`,
    next_prompt: "",
  };
  result.next_prompt = renderPrompt(result, "claude-code");
  return result;
}
