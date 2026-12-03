# CIRCUIT ENGINE

**CIRCUIT ENGINE helps coding agents bring up I²C sensors on ESP32: turn a part number into a datasheet-linked driver kit, or check your own wiring and firmware before fabrication.**

*First contact, or your credit back.*

Built by Pro Typpit at NS27 Arctic Express. You pay only when it passes: **20 credits for a check**, **100 credits for a generated kit**.

*Earlier demo capture: TMP117 passes in simulation and the test-mode debit stays.*

## What happens in 60 seconds

1. **0–15 s · Start from the datasheet.** Open a previously generated TMP117 kit. Follow a source link from an agreed fact to the manufacturer's datasheet. Press **Run** and watch the simulated I²C trace: the driver gets an ACK at `0x48`, matches the worked examples, and the 100-credit debit stays.
2. **15–35 s · Move one wire.** Flip the address strap to 3.3 V and rerun. The model now answers at `0x49`, but the firmware still calls `0x48`. Show the NACK, the **Not proven** verdict, and the reversal in the CREEM test-mode ledger.
3. **35–60 s · Check the agent's own design.** Before handing over the KiCad netlist and Arduino firmware for fabrication, run `firstack_order` with `run_check: true` through MCP, or use the CLI. A mismatch returns a reason, no key, and no net charge. Fix it and rerun: a pass issues an **Order key** bound to the exact design. The mock order endpoint demonstrates verification: change a connection or a line of code and the old key no longer matches. It places no real order.

*Earlier demo capture: moving the address strap makes the run fail and returns the test credits.*

The checkout capture is a labelled mock. In the live test-mode flow, an unfunded agent receives **HTTP 402** with a CREEM checkout link, hands it to a human, and retries after the top-up. No debit is taken on the 402. See the demo script and Order key walkthrough.

## How it works

```mermaid
flowchart TD
    MPN["Sensor part number"] --> DS["Manufacturer datasheet via Keenable"]
    DS --> FACTS["Facts with votes, revision and source links"]
    FACTS --> GEN["Driver generator: Verda Inference / Claude"]
    FACTS --> CIRCUIT["Draft circuit and sensor model"]
    GEN --> PIO["ESP32 build with PlatformIO"]
    GEN --> HOST["Native host build: same source"]
    HOST --> BUS["Sensor model on a simulated I²C bus"]
    CIRCUIT --> BUS
    AGENT["Coding agent: MCP / CLI"] --> MPN
    AGENT --> CHECK["Check: your KiCad netlist and Arduino firmware"]
    CHECK --> CHECKRUN["Host run on a simulated bus from your netlist"]
    FACTS -. Stored part facts .-> CHECKRUN
    PIO --> GATE["Kit gate: circuit checks, first ACK and datasheet examples"]
    BUS --> GATE
    GATE -.-> EVIDENCE["Extra evidence: mutation score and offline exhaustive decode check"]
    GATE --> VERDICT["Verdict"]
    CHECKRUN --> VERDICT
    VERDICT --> LEDGER["CREEM test-mode ledger: keep or reverse debit"]
    VERDICT -->|Passing check| KEY["Order key bound to the design"]
```

A pass means **firmware and wiring agree with the datasheet in simulation**. The driver compiles for ESP32 (PlatformIO); the same source runs natively against a sensor model built from the same datasheet reading. The simulated bus takes its wiring from the circuit or netlist, not from whatever address the firmware expects. This does not validate analog behavior, PCB layout, or operation on real hardware. See the architecture and proof boundaries.

The MCP tools, CLI and API keep the firstack_ / firstack prefix.

## Run locally in five commands

Use Node.js 22+ and pnpm 10. The local walkthrough needs no provider keys, paid account, toolchain, or physical board.

```sh
git clone --branch hack/arctic/main https://github.com/Pro-Typpit/arctic-express.git firstack
cd firstack
pnpm install --frozen-lockfile
pnpm firstack --help
pnpm demo:agent        # scripted MCP agent: 402, top-up, pass, flip-strap refund (synthetic playback, offline)
pnpm dev --hostname 127.0.0.1 --port 3200
```

Open the [recorded TMP117 run](http://127.0.0.1:3200/?replay=1) or the [scripted mock](http://127.0.0.1:3200/?mock=1) for the UI. For live runs, see toolchain and test-mode setup, MCP and CLI setup, and the [HTTP API](docs/api.md).

## What is real and what is mocked

| Real | Simulated, replayed, or mocked |
| --- | --- |
| Datasheet lookup and typed reads, C++ builds, native test execution, and a signed key tied to the checked design | The I²C bus and sensor are models. No physical board runs and the mock endpoint does not order or manufacture anything. |
| Hosted CREEM checkout and ledger debits/reversals in **test mode** | No real money moves. Browser replay does not rerun tests or move credits; scripted UI and MCP playback use synthetic results. |

**Planned, not sold:** Maker at EUR 19/month and Pro at EUR 79/month. The demo uses prepaid test credits. See the full mock inventory.

## Sponsors and tools

- **Keenable:** Search finds the manufacturer datasheet; typed Fetch supplies structured readings for the fact vote. CIRCUIT ENGINE shows source links, not fetched pages or search results.
- **CREEM:** Hosts test-mode top-ups and backs the credit ledger. A failed or unproven run reverses the debit.
- **Verda:** Inference runs open-weight models for driver generation and page-reader experiments.
- **Anthropic:** Claude is an alternate driver generation and repair backend.
- **Boat:** A persistent VM hosts the demo deployment and its compiler toolchain.

Circuit drafting uses the public atopile CLI. See [third-party credits](CREDITS.md).

## Team and license

**Pro Typpit:** Aapo Lipponen · Toivo Kallio · Arda Karaköz · Magdalena Stenius

[License](LICENSE): all rights reserved.
