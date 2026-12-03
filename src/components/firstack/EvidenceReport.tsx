import Link from "next/link";
import type { ReactNode } from "react";
import { busPhysics, fleetCounts, readerRows, results, sourceUrl, verdaReceipt } from "@/app/evidence/data";
import as6221 from "../../../out/faultsweep/AS6221.json";
import ina226 from "../../../out/faultsweep/INA226.json";
import tmp1075 from "../../../out/faultsweep/TMP1075.json";
import tmp117 from "../../../out/faultsweep/TMP117.json";
import { SiteNav } from "./SiteNav";
import styles from "./EvidenceReport.module.css";

const number = new Intl.NumberFormat("en-US");
const format = (value: number) => number.format(value);

type Source = { report: string; reproduce: string; revision?: string };

function EvidenceMethod({ source, children }: { source: Source; children?: ReactNode }) {
  return (
    <div className={styles.method}>
      <p><a href={sourceUrl(source.report, source.revision)}>Source and reproduction notes</a>{children}</p>
      <pre className={styles.command}><code>{source.reproduce}</code></pre>
    </div>
  );
}

function EvidenceTable({ caption, columns, children }: {
  caption: string;
  columns: string[];
  children: ReactNode;
}) {
  return (
    <div className={styles.tableWrap}>
      <table>
        <caption>{caption}</caption>
        <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function EvidenceHighlights() {
  const { orderKey, replayBench, exhaustive } = results;
  const [{ agree, tested }] = exhaustive.rows;
  const { driver_gate: gate } = verdaReceipt;
  return (
    <ul className={styles.highlights} aria-label="Evidence highlights">
      <li><a href="#order-key">Order key</a> · Exact passing design: HTTP {orderKey.accepted} (mock order); one firmware byte changed: HTTP {orderKey.changed}.</li>
      <li><a href="#verda">Verda {verdaReceipt.mpn} kit</a> · Proven in simulation on the first round: {gate.examples_passed}/{gate.worked_examples} worked examples.</li>
      <li><a href="#whole-range">Exhaustive decode</a> · {format(agree)}/{format(tested)} raw words agreed for each stored driver: {exhaustive.rows.map(row => row.part).join(" and ")}.</li>
      <li><a href="#fleet">Fresh kit fleet</a> · {fleetCounts.proven}/{fleetCounts.total} proven in simulation in a separate, selected batch.</li>
      <li><a href="#replay-bench">Offline replay bench</a> · Recheck saved attempts with {replayBench.externalCalls} external calls.</li>
    </ul>
  );
}

function EvidencePass() {
  return (
    <section id="pass">
      <h2>What a pass means</h2>
      <p><strong>Firmware and wiring agree with the datasheet in simulation.</strong> No hardware was tested.</p>
      <p>Simulated bus, driver compiled for {results.target} (PlatformIO); the same source runs natively against a sensor model built from the same datasheet reading.</p>
      <p>The circuit sets the simulated bus conditions and device address. The gate checks whether the firmware reaches that device and whether its decode matches the applicable examples and checks.</p>
    </section>
  );
}

function EvidenceOrderKey() {
  const { orderKey } = results;
  return (
    <section id="order-key">
      <h2>Order key: tied to the exact design</h2>
      <p>In the {orderKey.part} Order key rehearsal, the passing design got a signed key and mock order HTTP {orderKey.accepted}. The key is bound to the normalized netlist, firmware files and part mapping. Changing the firmware address back from <code>{orderKey.passingAddress}</code> to <code>{orderKey.changedAddress}</code> changed one byte and got HTTP {orderKey.changed} with the changed file named.</p>
      <p>This exercise used a local credit grant in place of payment. No order went to a fab. The separate agent-flow transcript below instead changes the netlist.</p>
      <p><a href={sourceUrl(orderKey.report, orderKey.revision)}>Order key protocol and recorded rehearsal</a> · <a href={sourceUrl(orderKey.test, orderKey.revision)}>Regression tests</a></p>
    </section>
  );
}

function EvidenceReplayBench() {
  const { replayBench } = results;
  return (
    <section id="replay-bench">
      <h2>Offline replay bench</h2>
      <p>Rebuild the simulated bus from saved readings or labeled snapshots, then recheck saved firmware with the current native model, sanity checks and examples gate. Compare failure classes between reports for parts they share.</p>
      <p>This replay uses no external calls, PlatformIO or atopile. A <code>host_pass</code> is not a production kit verdict, and this is a reproduction tool, not a measured pass rate.</p>
      <EvidenceMethod source={replayBench} />
    </section>
  );
}

function EvidenceFirstContact() {
  const { kit } = results;
  return (
    <section id="first-contact">
      <h2>Earlier first-contact experiment</h2>
      <p>First contact rejected <strong>{kit.firstContactBreaksCaught} of {kit.firstContactBreaksPlanted}</strong> planted breaks. This counts changes that broke simulated contact, not full kit passes: some unbroken circuits were already unproven for other reasons.</p>
      <EvidenceMethod source={kit} />
    </section>
  );
}

function EvidenceGateStrength() {
  const { mutation } = results;
  return (
    <section id="gate-strength">
      <h2>Gate strength</h2>
      <p>A fault counts as rejected only when it makes a previously passing check fail. These are selected mutations of particular baselines, not a defect detection rate or the fresh fleet scores.</p>
      <EvidenceTable caption="Planted driver faults" columns={["Part", "Rejected / planted", "What to notice"]}>
        {mutation.rows.map(row => (
          <tr key={row.part}>
            <th scope="row">{row.part}</th><td>{row.rejected}/{row.planted}</td><td>{row.note}</td>
          </tr>
        ))}
      </EvidenceTable>
      <EvidenceMethod source={mutation} />
    </section>
  );
}

function EvidenceFaultSweep() {
  const { report, revision } = results.faultSweep;
  const receipts = [tmp117, tmp1075, ina226, as6221];
  const singles = receipts.map(({ part, matrix }) => ({
    part, cohort: "Singles", rows: Object.entries(matrix).filter(([fault]) => fault !== "board-pair").map(([, row]) => row),
  }));
  const cohorts = [...singles, { part: tmp117.part, cohort: "Board pairs", rows: [tmp117.matrix["board-pair"]] }];
  return (
    <section id="fault-sweep">
      <h2>Which faults did the gate catch?</h2>
      <p>We changed the wiring or driver of each stored kit and reran the native gate. The table credits the first rejecting check and separates single faults from compatible {tmp117.part} wiring pairs.</p>
      <EvidenceTable caption="Offline fault sweep · first outcome" columns={["Stored kit", "Static", "All-NACK", "Other contact failure", "Examples", "Not caught", "Rejected / tested"]}>
        {cohorts.map(({ part, cohort, rows }) => {
          const count = (key: keyof typeof rows[number]) => rows.map((row) => row[key]).reduce((sum, n) => sum + n);
          const rejected = count("static") + count("nack") + count("contact_other") + count("examples");
          const total = rejected + count("not_caught") + count("native_error");
          return (
            <tr key={`${part}-${cohort}`}>
              <th scope="row"><a href={sourceUrl(`out/faultsweep/${part}.json`, revision)}>{part}</a> · {cohort}</th>
              <td>{format(count("static"))}</td><td>{format(count("nack"))}</td><td>{format(count("contact_other"))}</td>
              <td>{format(count("examples"))}</td><td>{format(count("not_caught"))}</td><td>{format(rejected)}/{format(total)}</td>
            </tr>
          );
        })}
      </EvidenceTable>
      <p>Only pull-up value changes in the static check’s accepted range survived. The simulated bus does not distinguish those values; actual rise time and sink margin are not verified. These scores apply only to the enumerated faults. See <a href="#bus-physics">bus timing Monte Carlo</a> below for what happens to pull-up values on the Order key fixture.</p>
      <p><a href={sourceUrl(report, revision)}>Fault model, run receipts and survivor analysis</a></p>
    </section>
  );
}

function EvidenceBusPhysics() {
  const meta = results.busPhysics;
  const [firstCandidate] = busPhysics.candidates;
  const fixed = (value: number, digits: number) => new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
  return (
    <section id="bus-physics">
      <h2>Bus timing Monte Carlo: the pull-up gap</h2>
      <p><strong>Advisory: datasheet typicals + assumed routing, fixture only.</strong> This ideal RC sweep closes the pull-up gap left by the logic fault sweep above, but it is not part of any Circuit Engine gate or pass.</p>
      <p>On the {meta.fixtureLabel}, Circuit Engine ran {format(busPhysics.fixtureDraws)} joint SDA/SCL draws on {busPhysics.gpuName} ({fixed(busPhysics.fixtureGpuSec, meta.decimals.seconds)} s warmed vs {fixed(busPhysics.fixtureCpuSec, meta.decimals.seconds)} s NumPy CPU) and compared standard pull-ups across {format(firstCandidate.boardDraws)} paired draws each against {meta.fastModeLabel}. Every modeled corner was cross-checked with {busPhysics.ngspiceVersion}: {format(busPhysics.spicePassed)}/{format(busPhysics.spiceTotal)} points passed with maximum relative error {fixed(busPhysics.spiceMaxRelPct, meta.decimals.spicePct)}%.</p>
      <EvidenceTable
        caption={`${meta.busLabel} pull-up comparison · ${meta.fixtureLabel}`}
        columns={["Nominal pull-up (kΩ)", "Fast-mode modeled pass (%)", "Exact RC rise bounds (ns)", meta.loadColumn]}
      >
        {busPhysics.candidates.map(row => (
          <tr key={row.nominalKOhm}>
            <th scope="row">{fixed(row.nominalKOhm, meta.decimals.kohm)} kΩ</th>
            <td>{fixed(row.fastPct, meta.decimals.percent)}%</td>
            <td>{fixed(row.minRiseNs, meta.decimals.ns)}–{fixed(row.maxRiseNs, meta.decimals.ns)} ns</td>
            <td>{fixed(row.maxLoadMa, meta.decimals.ma)} mA</td>
          </tr>
        ))}
      </EvidenceTable>
      <p>All numbers depend on assumed routing capacitance and datasheet typicals, not measured board parasitics or loaded silicon VOL. Measure edge timing on a prototype before changing hardware.</p>
      <EvidenceMethod source={meta}>
        {" · "}
        <a href={sourceUrl(meta.gpuFile, meta.revision)}>GPU receipt</a>
        {" · "}
        <a href={sourceUrl(meta.rerateFile, meta.revision)}>Pull-up sweep receipt</a>
        {" · "}
        <a href={sourceUrl(meta.spiceFile, meta.revision)}>ngspice cross-check</a>
      </EvidenceMethod>
    </section>
  );
}

function EvidenceWholeRange() {
  const { exhaustive } = results;
  return (
    <section id="whole-range">
      <h2>Whole-range check</h2>
      <p>Every raw temperature word was fed through each stored native driver. A separate extractor applied the agreed sign, scale and offset; comparison allowed floating-point rounding only.</p>
      <EvidenceTable caption="Exhaustive decode against the agreed facts" columns={["Stored kit", "Words agreeing / tested", `First failing word with ${exhaustive.scaleMutation} scale error`]}>
        {exhaustive.rows.map(row => (
          <tr key={row.part}>
            <th scope="row">{row.part}</th><td>{format(row.agree)}/{format(row.tested)}</td><td><code>{row.mutantFirstFailure}</code></td>
          </tr>
        ))}
      </EvidenceTable>
      <p>Separate native sanitizer runs were clean on the exercised base paths and detected the planted signed-shift fault. Neither test independently checks the reading of the datasheet, or covers all timing, bus states or memory paths.</p>
      <EvidenceMethod source={exhaustive} />
    </section>
  );
}

function EvidenceOracles() {
  const { qemu, analog } = results;
  return (
    <section id="oracles">
      <h2>Independent oracles</h2>
      <h3>QEMU’s own {qemu.part} sensor model</h3>
      <p>The standalone spike’s target firmware read {qemu.temperatures} from QEMU’s existing model. Moving the model to <code>{qemu.movedModelAddress}</code> left the unchanged firmware’s probe at <code>{qemu.firmwareAddress}</code> with a NACK. The patch changes only the model’s attachment address; the sensor implementation is QEMU’s, not generated from our datasheet reading.</p>
      <p>This corroborates the tested transactions for that fixture only. It is not the live kit gate, does not extend to other parts and does not test physical pins or electrical behavior.</p>
      <EvidenceMethod source={qemu} />
      <h3>ngspice rise-time check</h3>
      <p>For the recorded {analog.part} circuit, ngspice measured <strong>{analog.riseTimeNs} ns</strong> with {analog.pullupKOhm} kΩ pull-ups and {analog.capacitancePf} pF on a line. The ideal RC result matched the closed form; only the Standard-mode rise-time limit was met at that point.</p>
      <p>The capacitance is an input assumption, not measured on a board. This does not certify bus timing, parasitics or pull-up suitability on hardware. The separate sigrok trace is also synthesized, not a bench capture.</p>
      <EvidenceMethod source={analog} />
    </section>
  );
}

function EvidenceFleet() {
  const { fleet } = results;
  return (
    <section id="fleet">
      <h2>Fresh kit fleet</h2>
      <p><strong>{fleetCounts.proven} of {fleetCounts.total} fresh kits were proven in simulation.</strong> {fleetCounts.notProven} were not proven; {fleetCounts.refused} were classified as ineligible by applying the stored-facts rule offline. The new-part pass was {fleet.newPart}.</p>
      <p>Proven by cohort: {fleet.cohorts.map(row => `${row.label}: ${row.proven}/${row.total}`).join(" · ")}.</p>
      <p>The cohort was fixed before generation with no stored drivers. An eligibility refusal means the pipeline did not find a reproducible example, not that the manufacturer printed none. No customer was charged in this batch.</p>
      <p>This is a selected sample, not independently labeled accuracy and not coverage of all parts. It is a historical run at the revision in the report.</p>
      <EvidenceMethod source={fleet}> · <a href={sourceUrl(fleet.data)}>Recorded fleet results</a></EvidenceMethod>
    </section>
  );
}

function EvidenceGeneratorReceipt() {
  const { generatorReceipt: source } = results.verda;
  const { mpn, generator, driver_gate: gate, kit } = verdaReceipt;
  if (!kit.proven || !gate.proven) return null;
  const faults = kit.planted_faults;
  return (
    <>
      <h3>Generator: fresh {mpn} kit</h3>
      <p>{generator.provider} generated the driver with <code>{generator.model}</code>. The kit <strong>passed in simulation{gate.repair_rounds ? " after repair" : " on the first generation round"}</strong>, with {gate.examples_passed}/{gate.worked_examples} worked examples decoded.</p>
      <p>It rejected {faults.rejected}/{faults.planted} planted driver faults. Removing a required wait survived. This is a separate fresh run, not the baseline in the gate-strength table. It says nothing about silicon or repeatability across parts.</p>
      <EvidenceMethod source={{ ...source, reproduce: verdaReceipt.command }}> · <a href={sourceUrl(source.notes, source.revision)}>Generator setup and limits</a></EvidenceMethod>
    </>
  );
}

function EvidenceVerda() {
  const { reader, verda } = results;
  return (
    <section id="verda">
      <h2>Verda</h2>
      <EvidenceGeneratorReceipt />
      <h3>Generator: repair feedback</h3>
      <p>The standalone driver harness separates successful {results.target} builds from proof on a datasheet-example host gate. It does not check the circuit or end-to-end kit behavior. A compile-only part stays unproven.</p>
      <EvidenceTable caption="Driver-harness ablation" columns={["Retry prompt", "Runs", "Proven first try", "First proven on retry"]}>
        {verda.arms.map(arm => (
          <tr key={arm.label}>
            <th scope="row">{arm.label}</th><td>{arm.runs}</td><td>{arm.provenFirst}</td><td>{arm.provenOnRetry}</td>
          </tr>
        ))}
      </EvidenceTable>
      <p>The arms did not retry the same initial drafts. The results do not show that diagnostics fix drivers more often than generic retries.</p>
      <EvidenceMethod source={{ report: verda.ablation, reproduce: verda.reproduce }}> · <a href={sourceUrl(verda.report)}>Generator harness</a></EvidenceMethod>
      <h3>Reader: recorded hosted inference</h3>
      <p>Requests include cache hits and failures. Agreed means agreement by vote, not ground truth. Disputed facts stayed unsettled; blocking facts would prevent relying on that reading for a kit. This was not a live reader dependency of the kit gate.</p>
      <EvidenceTable caption="Recorded Verda readings, text and figures" columns={["Part", "Requests (cached / failed)", "Agreed by vote", "Settled by run", "Disputed", "Blocking"]}>
        {readerRows.map(row => (
          <tr key={row.part}>
            <th scope="row"><a href={sourceUrl(`${reader.data}/${row.part}.json`)}>{row.part}</a></th>
            <td>{row.requests} ({row.cached} / {row.failed})</td><td>{row.agreed}</td><td>{row.byRun}</td><td>{row.disputed}</td><td>{row.blocking}: {row.label}</td>
          </tr>
        ))}
      </EvidenceTable>
      <p>Lost requests left fewer votes. The reader did not settle the blocking timing, address or formula disputes in this run. This does not show better accuracy than another reader.</p>
      <EvidenceMethod source={reader}> · <Link href="/reader">Replay the recorded reading wall</Link></EvidenceMethod>
    </section>
  );
}

function EvidenceAgentFlow() {
  const { flow } = results;
  return (
    <section id="agent-flow">
      <h2>Agent flow transcript</h2>
      <p>Excerpt from a recorded local rehearsal. The CLI, MCP, checks, ledger and signed Order key ran. The address mistake was planted and the fix scripted; an inert checkout and a local credit grant stood in for payment. The mock order route sent nothing to a fab.</p>
      <pre className={styles.transcript} aria-label="Recorded transcript excerpt"><code>{flow.excerpt.join("\n")}</code></pre>
      <EvidenceMethod source={flow}> · <a href={sourceUrl(flow.transcript, flow.revision)}>Full recorded transcript</a></EvidenceMethod>
    </section>
  );
}

function EvidenceLimits() {
  return (
    <section id="known-limits">
      <h2>Known limits</h2>
      <ul>
        <li>The driver and live gate’s sensor model can share the same misread register, timing or formula. Consensus alone is not verification.</li>
        <li>Whole-range arithmetic only covers the tested decoders and modeled inputs. It does not exercise all configuration, timing, protocol or safety paths.</li>
        <li>Package checks are against agreed facts, not a physical footprint or exported board. Layout, assembly and electrical behavior remain unverified.</li>
        <li>Mutation survivors and withheld proofs are reported, not counted as passes. Different cohorts and gate revisions must not be pooled.</li>
        <li>The Order key certifies a simulation result bound to the exact submitted design; it is not permission to fabricate or a record of a purchase.</li>
      </ul>
    </section>
  );
}

export function EvidenceReport() {
  return (
    <main className={styles.page}>
      <article className={styles.article}>
        <header>
          <div className={styles.pageLinks}>
            <Link href="/">← CIRCUIT ENGINE</Link>
            <SiteNav current="evidence" />
          </div>
          <h1>Evidence</h1>
          <p>What we measured, how to repeat it, and where the evidence stops.</p>
          <p className={styles.recorded}>Recorded {results.recordedOn} · not a live benchmark</p>
        </header>
        <EvidenceHighlights />
        <nav className={styles.nav} aria-label="More evidence sections">
          <a href="#pass">Pass</a><a href="#first-contact">Earlier first contact</a><a href="#gate-strength">Gate strength</a>
          <a href="#fault-sweep">Fault sweep</a><a href="#bus-physics">Bus timing</a><a href="#oracles">Oracles</a><a href="#agent-flow">Agent flow</a><a href="#known-limits">Limits</a>
        </nav>
        <EvidencePass />
        <EvidenceOrderKey />
        <EvidenceVerda />
        <EvidenceWholeRange />
        <EvidenceFleet />
        <EvidenceReplayBench />
        <EvidenceFirstContact />
        <EvidenceGateStrength />
        <EvidenceFaultSweep />
        <EvidenceBusPhysics />
        <EvidenceOracles />
        <EvidenceAgentFlow />
        <EvidenceLimits />
      </article>
    </main>
  );
}
