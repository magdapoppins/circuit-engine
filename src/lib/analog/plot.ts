import type { RiseTimeRun } from "./rise-time";

/** Standalone report figure: SVG stays printable; rise-time.json is its table view. */
export function renderEdges(run: RiseTimeRun): string {
  const edges = run.edges.filter(edge => [10, 100, 400].includes(edge.capacitancePf));
  const maxUs = edges[2].samples.at(-1)!.seconds * 0.6e6;
  const x = (seconds: number) => 68 + (seconds * 1e6 / maxUs) * 568;
  const y = (volts: number) => 264 - (volts / run.supplyV) * 174;
  const f = (n: number) => Number(n.toPrecision(3));
  const wave = edges.map(({ samples, capacitancePf, at30, at70, riseNs }, i) => {
    const coords = samples.filter((s, j) => s.seconds * 1e6 <= maxUs && (!j || j % 8 === 0));
    const last = samples.findIndex(s => s.seconds * 1e6 > maxUs);
    if (last > 0) {
      const a = samples[last - 1], b = samples[last];
      const seconds = maxUs * 1e-6;
      coords.push({ seconds, volts: a.volts + (b.volts - a.volts) * ((seconds - a.seconds) / (b.seconds - a.seconds)) });
    }
    const path = coords.map((s, j) => `${j ? "L" : "M"}${x(s.seconds).toFixed(2)} ${y(s.volts).toFixed(2)}`).join(" ");
    return `<g class="s${i}"><path d="${path}" class="wave"/><path class="wave" d="M${68 + 189 * i} 68h24"/>
<text x="${100 + 189 * i}" y="72">${capacitancePf} pF · ${f(riseNs)} ns</text>
${[at30, at70].map((t, j) => `<circle cx="${x(t)}" cy="${y(run.supplyV * (j ? 0.7 : 0.3))}" r="4" tabindex="0"><title>${capacitancePf} pF: ${j ? 70 : 30}% at ${f(t * 1e9)} ns</title></circle>`).join("")}
<text x="${x(at70) + 10}" y="${y(run.supplyV * 0.7) + (i === 0 ? 17 : -9)}">${capacitancePf} pF</text></g>`;
  }).join("\n");
  const levels = [[0, "0"], [0.3, "30%"], [0.7, "70%"], [1, "100%"]] as const;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="688" height="328" viewBox="0 0 688 328" role="img" aria-labelledby="title desc">
<title id="title">I²C open-drain release · simulated in ngspice</title>
<desc id="desc">Voltage as percentage of the pull-up supply versus time after release, for 10, 100 and 400 picofarads. Dashed grid lines show the 30 and 70 percent timing thresholds. The legend gives each simulated rise time.</desc>
<style>
.bg{fill:#fff} text{font:13px system-ui,sans-serif;fill:#191919;paint-order:stroke;stroke:#fff;stroke-width:3;stroke-linejoin:round;stroke-dasharray:none}
.title{font-size:19px;font-weight:650} .grid{stroke:#bbb;stroke-dasharray:3 5}
.s0{color:#257de0} .s1{color:#f47230;stroke-dasharray:9 3} .s2{color:#00b894;stroke-dasharray:3 3}
.wave{fill:none;stroke:currentColor;stroke-width:2} circle{fill:currentColor;stroke:#fff;stroke-width:2;stroke-dasharray:none}
@media(prefers-color-scheme:dark){.bg{fill:#191919} text{fill:#efefef;stroke:#191919} .grid{stroke:#777} circle{stroke:#191919} .s0{color:#338ced} .s1{color:#e76624} .s2{color:#00a888}}
</style>
<rect width="688" height="328" class="bg"/>
<text class="title" x="22" y="30">I²C open-drain release · ngspice</text>
<text x="22" y="50">Ideal RC at ${run.supplyV} V · ${f(run.resistanceOhm / 1000)} kΩ · normalized voltage</text>
${levels.map(([level, label]) => `<path class="grid" d="M68 ${y(level * run.supplyV)}H636"/><text x="60" y="${y(level * run.supplyV) + 4}" text-anchor="end">${label}</text>`).join("")}
${[0, 0.25, 0.5, 0.75, 1].map(t => `<text x="${x(t * maxUs * 1e-6)}" y="285" text-anchor="middle">${f(t * maxUs)}</text>`).join("")}
<text x="352" y="310" text-anchor="middle">Time after release (µs)</text>
${wave}
</svg>\n`;
}
