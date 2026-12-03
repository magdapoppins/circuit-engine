// Small, source-scoped additions from application sections/figures that the typed pin/passive
// readings missed. Never use a family resemblance, an unknown source, or a guessed value.
import type { CircuitFacts, Role } from "./facts";

interface Source {
  mpn: string;
  source_url: string;
}

const part = ({ mpn }: Source) => mpn.trim().toUpperCase();
const pinName = (name: string) => name.normalize("NFKC").toUpperCase().replace(/\s/g, "").replace(/[\p{Pd}−]/gu, "-");
const matchesPin = (pin: { number: string; name: string; role?: Role } | undefined, number: string, name: string, role: Role) =>
  pin?.role === role && pin.number === number && pinName(pin.name) === name;

function sourceUrl(source: Source): URL | null {
  try {
    const url = new URL(source.source_url);
    return url.protocol === "https:" && !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function tiDatasheet(source: Source, model: string): boolean {
  const url = sourceUrl(source);
  return part(source) === model && !!url && ["ti.com", "www.ti.com"].includes(url.hostname) &&
    [`/lit/ds/symlink/${model.toLowerCase()}.pdf`, `/lit/gpn/${model.toLowerCase()}`].includes(url.pathname);
}

/** A verified, optional output in the polling-only circuit. Never infer permission from a pin name alone. */
export function unusedPinEvidence(source: Source, pin: { number: string; name: string; role?: Role }): string | null {
  if (tiDatasheet(source, "INA226") && matchesPin(pin, "3", "ALERT", "other")) {
    return "If the alert function is not used, Alert can be left floating (datasheet p.12, §6.3.1.2)";
  }
  if (tiDatasheet(source, "TMP4719") && (matchesPin(pin, "7", "T_CRIT", "other") || matchesPin(pin, "8", "ALERT", "other"))) {
    return "T_CRIT and ALERT can be left floating if unused (datasheet p.4, Pin Functions)";
  }
  return null;
}

/** This document's Figure 1 labels 100 nF between VDD and GND; the label is not in page text. */
export function auditedDecoupling(facts: CircuitFacts): CircuitFacts["decoupling"] {
  if (facts.decoupling.length || facts.disputed.some((d) => d.key.startsWith("decap:"))) return facts.decoupling;
  const url = sourceUrl(facts);
  const supply = facts.pins.filter((pin) => pin.role === "supply");
  if (["SHT40", "SHT45"].includes(part(facts)) && url?.hostname === "sensirion.com" &&
      url.pathname === "/media/documents/33FD6951/6555C40E/Sensirion_Datasheet_SHT4x.pdf" &&
      supply.length === 1 && matchesPin(supply[0], "3", "VDD", "supply") &&
      facts.pins.some((pin) => matchesPin(pin, "4", "VSS", "ground"))) {
    return [{ pin: supply[0].name, farad: 100e-9, source: "datasheet p.3, Figure 1 (audited diagram)" }];
  }
  return facts.decoupling;
}

/** Reference circuit, not a shunt sized for the customer's load. Pins are verified against one package. */
export function auditedShunt(facts: CircuitFacts): { supplySide: string; loadSide: string; busSense?: string; ohm: number; source: string } | null {
  const { pins, disputed } = facts;
  if (disputed.some(({ key }) => key === "pin_count" || key.startsWith("pin:"))) return null;
  const has = (number: string, name: string) => pins.some((pin) => matchesPin(pin, number, name, "other") && pin.tie === "external" &&
    !facts.address_pins.some((addressPin) => pinName(addressPin) === name));
  if (tiDatasheet(facts, "INA219") && has("1", "IN+") && has("2", "IN-")) {
    return { supplySide: "1", loadSide: "2", ohm: 0.002, source: "datasheet p.25, §9.2.1–2 (12 V, 10 A example)" };
  }
  if (tiDatasheet(facts, "INA226") && has("10", "IN+") && has("9", "IN-") && has("8", "VBUS")) {
    return { supplySide: "10", loadSide: "9", busSense: "8", ohm: 0.002, source: "datasheet p.15, §6.5.1 (12 V, 10 A example)" };
  }
  return null;
}
