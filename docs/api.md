# CIRCUIT ENGINE API (contract v0)

Builders code against this; announce a change on the bus before building on it. The machine-readable v1 contract
is served at `/openapi.json`. See [Agent quick start](agents.md) for tool selection and human top-ups.

## Conventions

- JSON. Customer auth: header `x-api-key: <customer key>` (not the CREEM or Keenable key).
- Credits are integers. The kit run price is `KIT_RUN_CREDITS` (100 credits) in `src/lib/ledger.ts`.
- **Pay only if proven:** debit at job start and reverse if the gate does not pass. A compiled but unproven
  run costs zero net credits. `verdict.charged` is the final state for item responses.
- Ordinary errors have `{"error": {"code": "string", "message": "string"}}`; payment, eligibility and
  the missing Order key precondition have their own shapes.
- HTTP 402 means insufficient credits for a check or run; nothing is debited. Give the human `checkout_url`
  (a CREEM checkout for this customer's 200-credit pack), wait for the credit balance to cover `credits_needed`,
  then retry with the same input and idempotency key (if supported):

```json
{ "error": "payment_required", "credits_needed": 100, "balance": 10,
  "checkout_url": "https://example.com/checkout", "retry_after_payment": true,
  "price": 100, "required": 100, "shortfall": 90, "topup": { "checkout_url": "https://example.com/checkout" } }
```

`credits_needed` is the full operation price, not the shortfall; `price`, `required` and `topup.checkout_url` remain for older clients.
Route code uses `withCharge(customer, itemId, KIT_RUN_CREDITS, work, item)` in `src/lib/ledger.ts`:
it debits, runs `work()`, and reverses the debit when work returns `{proven: false, cause: "..."}` or throws.
When it answers `{paid: false, response}`, return `response`. For jobs that finish later, use
`charge(customerId, itemId, KIT_RUN_CREDITS, item)` at acceptance and `refund(itemId, gateReason)` on failure.
Repeated charges and reversals of the same job ID move the balance at most once each. Route code must reuse the
job ID on a retry and deduplicate the job execution separately.

## Shapes

Verdict:

```json
{
  "status": "ok | risk | unknown",
  "price": { "amount": 1.23, "currency": "EUR", "per_qty": 1 },
  "stock": { "in_stock": true, "quantity": 5000 },
  "lifecycle": "active | nrnd | eol | obsolete | unknown",
  "reasons": ["..."],
  "sources": [ { "url": "https://...", "fetched_at": "2026-12-03T10:00:00Z", "fields": { } } ],
  "charged": true
}
```

`price` and `stock` are `null` when not proven; `stock.quantity` may be `null`.

Item:

```json
{
  "id": "itm_...", "kind": "check | driver", "status": "pending | running | done | failed",
  "input": { }, "verdict": null, "driver": null, "created_at": "2026-12-03T10:00:00Z"
}
```

`verdict` is `null` until `status` is `done` or `failed`. For driver items, `driver` is:

```json
{ "target": "esp32", "compiled": true, "compile_log": "...", "files": [ { "path": "DeviceX.h", "content": "..." } ],
  "proven": true, "verdict": "proven against datasheet https://... in simulation, 2026-12-03", "evidence": { } }
```

`files` are `DeviceX.h`, `DeviceX.cpp`, `examples/Basic/Basic.ino` and `README.md` (handed over also when not
proven). `proven` is the paid state: the ESP32 build passed AND the driver decoded at least two worked examples
printed in the datasheet through a simulated I2C device. `compiled` alone is never charged. `evidence` (see
`Evidence` in `src/lib/driver/run.ts`) has the datasheet URL, facts agreed/disputed, repair rounds, examples
passed, timings and Keenable cost. The item's `verdict` is `status: "ok"` when proven and `"unknown"` otherwise,
`reasons[0]` is the verdict sentence, `sources[0]` the datasheet.

## Endpoints

### POST /api/v1/check, GET /api/v1/check

The customer's own KiCad netlist and own firmware, run together (`docs/check.md`; measured in `docs/check-results.md`).
(An older parts-status endpoint of this name was never on the integration branch; this replaces its description.)

```json
{ "netlist": "(export (version \"E\") ...)",
  "firmware_files": [ { "path": "tmpnode.ino", "content": "#include <Wire.h> ..." } ],
  "parts": { "U3": "TMP117" }, "mcu_ref": "U2" }
```

`netlist` is the text `kicad-cli sch export netlist` writes (at most 2 MB). `firmware_files` are the sources of an
Arduino sketch or PlatformIO project (at most 60 files, 300 kB each, 1.5 MB together; relative paths).
`parts` maps references to part numbers; `mcu_ref` is optional (found from the netlist). Also accepted: `firmware`
for `firmware_files`, `parts` as `[{"ref": "U3", "mpn": "TMP117"}]`, `mcu` for `mcu_ref`.

Answers 200 when the run is over (seconds; it is not a background job):

```json
{ "id": "chk_...",
  "check": { "verdict": "no_contact",
    "summary": "No contact: Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49.",
    "findings": [ { "id": "address_mismatch", "severity": "error", "what": "Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49.",
      "netlist_evidence": { "refs": ["U3"], "pins": ["U3 ADD0"], "nets": ["+3V3"] }, "firmware_evidence": ["tmpnode.ino:4"],
      "datasheet": { "url": "https://ti.com/lit/ds/symlink/tmp117.pdf" }, "fix": "Use 0x49 in the firmware, or strap ADD0 for 0x48." } ],
    "cannot_judge": [], "board": { "mcu": {}, "parts": [] },
    "firmware": { "host": "run", "host_detail": "...", "sandbox": "...", "target_build": { "ok": null, "detail": "not run ..." },
      "wire_begin": { "sda": 6, "scl": 7, "explicit": true, "where": "tmpnode.ino:18" },
      "addresses": [ { "address": "0x48", "ack": false, "where": "tmpnode.ino:4" } ], "transactions": [], "serial": [] },
    "examples": { "decoded": 0, "total": 0, "text": "could not observe a decoded value", "results": [] },
    "proves": "...", "does_not_prove": "...", "supported": { "mcu_modules": [], "parts": [] } },
  "ledger": { "credits": 20, "debit_tx": "...", "reverse_tx": "...", "reversed": true, "reason": "no contact: Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49." } }
```

- `verdict`: `contact`, `no_contact` or `cannot_judge`. Severity `error` findings make it `no_contact`; `warning`
  (decoupling, strapping pins, pull-up value, decode mismatch) and `info` do not change it.
- Money, one rule as on the kit route: you pay only when it passes. 20 credits (`CHECK_CREDITS` in
  `src/lib/check/api.ts`) are debited when the run starts and **kept only on `contact`**. `no_contact` and a run
  that ends in `cannot_judge` are reversed, `ledger.reversed: true` with `reason`. An unsupported MCU or part, an
  unreadable netlist or a missing reference is answered before any debit (`ledger.credits: 0`).
- 429 `free_checks_used`: the same design (hash of netlist, firmware files and part mapping) has failed 10 free
  checks for this customer in the last 24 hours. A changed design starts a new count.
- 402 `payment_required` with `checkout_url` when the balance is short, as on the kit route; 400 for a refused
  upload; 413 over the size limit; 401 without a key.
- `firmware.host` says whether the firmware was `run` or only `read`; `target_build` whether the ESP32 build was
  made (the server builds with PlatformIO only when started with `CHECK_PIO=1`).
- `GET /api/v1/check` returns `{price, supported: {mcu_modules, parts}, limits, proves, does_not_prove}` and runs nothing.

### POST /api/v1/import/schematic

Free. `{"schematic": "<text of a .kicad_sch>", "file_name": "board.kicad_sch"}` returns `{netlist, components, nets, warnings}`.
Feed `netlist` to `POST /api/v1/check`. A hierarchical sheet, or a file that is not a schematic, gets 422
`schematic_not_imported`. Limits and conventions: [docs/notes/schematic-import.md](notes/schematic-import.md).

### POST /api/v1/driver

```json
{ "mpn": "BME280", "manufacturer": "Bosch", "datasheet_url": "https://...", "target": "esp32" }
```

`mpn` required, `target` defaults to `esp32` (the only target). → 202 `{ "item": Item }` with status `pending`,
or the 402. The item is debited on acceptance (20 credits, `DRIVER_ITEM_CREDITS`) and the debit is reversed when
the driver is not proven or the run fails. The run takes about one to four minutes: poll the item. Pipeline:
`docs/notes/driver-pipeline.md`; measured results: `docs/driver-results.md`.

### POST /api/v1/kit, GET /api/v1/kit/:id, GET /api/v1/kit?mpn=

`POST { "mpn": "TMP117", "mutate": "flip-strap" }` (`mutate` optional) → 202 `{ job, ledger, poll }`, or the 402.
One run is debited on acceptance (100 credits, `KIT_RUN_CREDITS` in `src/lib/ledger.ts`) and reversed when the run
is not proven, with the gate's sentence as the ledger row's `cause`. The job id is the ledger's `item_id`.

- **Part numbers** are read in one spelling everywhere (POST, `?mpn=`, the store): trimmed, uppercase, no spaces,
  any dash a hyphen. `tmp117` is `TMP117`.
- **Eligibility.** An empty or implausible part number, or stored facts identifying a non-I2C bus or lacking
  a reproducible numeric or CRC example, returns 422 before any debit. For example:

  ```json
  { "error": "not_eligible", "reason": "The datasheet names a bus other than I2C.",
    "what_would_make_it_eligible": "Use a part with an I2C-compatible interface documented in its datasheet." }
  ```
- **One run per request.** With an `Idempotency-Key` header (or `request_id` in the body) a repeated request is
  the same job and the same debit; the same key with another part or break is 409 `idempotency_key_reused`.
  Without a key, a second POST for the same part and break answers with the customer's job that is still running,
  or with their proven job whose answer they have not read yet (a client that hung up), and `reused: true`:
  no second run, no second debit. Reading the finished job (`GET /api/v1/kit/:id`) is what counts as received.
- **A lost run is not charged.** A debit whose job died with the server is reversed (`cause`: the run was
  interrupted) when the kit routes load after the restart and on the next kit request.
- **Breaks** (`mutate`) need a stored kit and have to change something on it. Otherwise 400
  `{"error": {"code": "mutation_not_applicable", "message", "applicable": [the breaks that do apply]}}`; nothing
  runs, nothing is debited.
- **The store is ours.** A customer request never regenerates a stored kit and never chooses the document:
  `fresh` and `datasheet_url` answer 403 `forbidden` unless the operator's key is sent as `x-admin-key`
  (`KIT_ADMIN_KEY` in the server's environment; unset means nobody). A generation is stored only when the
  document that was read names the part in its title or on its first page (family names like `TMP117x` count);
  otherwise the run ends `not proven: the document found is not this part's datasheet`, is reversed, and nothing
  is written. A generation that produced no driver is not stored either; the next run tries again.
- **Runs of one part take turns** on the server; two at once both get their own answer.

Poll `GET /api/v1/kit/:id` → `{ job, ledger: { credits, debit_tx, reverse_tx, reversed }, files_released }`; the
job reads `done` only after the ledger is settled. Only the customer who started a job can read it (404 otherwise).

`GET /api/v1/kit?mpn=TMP117` → `{ kit }`, the stored kit (facts, circuit, drawing, `driver_verdict`,
`generated_at`), free, nothing runs.

**Who gets the files.** Facts, the drawing and the verdict go to anyone with a key. The driver files and the
atopile source go only to a customer with a kept debit for the part (a proven run of theirs, not reversed):

| answer | with a kept debit for the part | without |
| --- | --- | --- |
| `GET /api/v1/kit?mpn=` | `kit.files_released: true`, `kit.driver.files[].content`, `kit.ato` | `files_released: false`, `driver.files: [{path, withheld: true}]`, `ato: null`, `release_note` |
| `GET /api/v1/kit/:id`, proven | `files_released: true`, whole `job.result` | (a proven run is a kept debit) |
| `GET /api/v1/kit/:id`, not proven | whole `job.result` (they own the part's files already) | `files_released: false`; `result.driver.files[]` are `{path, content, excerpt: true}` with the first lines only, `result.ato` likewise; facts, gate and reason whole |

Details: `docs/notes/kit-gate.md`, `docs/e2e.md`.

### GET /api/v1/items/:id

→ 200 `{ "item": Item }`; 404 for an unknown id or another customer's item.

### GET /api/v1/history?mpn=TMP117

Part of a kit's evidence, not sold on its own and not charged; answered only for a part that has a stored kit
(404 `no_kit` otherwise): the maker's product page for the part and our
dated readings of it (lifecycle, datasheet revision) from sampled past copies, `changed`, a one-line `summary`
and the provider cost. No page text is returned. 400 `invalid_mpn`, 404 `maker_page_not_found`, 502
`history_unavailable`. Needs Keenable Time Machine on the key in use. Results: `docs/history-results.md`.
`POST /api/keenable/monitor` receives signed monitor callbacks only (kit watches, `src/lib/history/monitors.ts`).

### GET /api/v1/status?mpn=TMP117AIDRVR&kit=TMP117

The kit's status line (lifecycle, and price and stock when two sources agree; otherwise `unknown`). Part of a
kit, not sold on its own and not charged: answered only when `kit` (default: `mpn`) is a stored kit and `mpn`
starts with it (404 `no_kit` otherwise). `manufacturer` is optional. Code: `src/lib/status/`.

### POST /api/v1/customers

For the demo: `{ "email": "you@example.com" }` → 201
`{ "customer_id": "cus_...", "email": "...", "api_key": "pd_...", "balance": 0 }`. The key is shown once:
409 `customer_exists` for an email that already has one. No auth.

### GET /api/v1/balance

→ 200 `{ "balance": 42, "unit": "credits" }`. Reads the current CREEM credit account on every request;
a CREEM grant is visible without a webhook or a local top-up row.

### GET /api/v1/ledger

→ 200, newest first:

```json
{ "entries": [ { "id": "led_reverse", "item_id": "itm_...", "kind": "reverse", "amount": 100,
  "amount_eur": 9.50, "reason": "kit_run_not_proven", "reversal_of": "led_debit",
  "cause": "no acknowledge at 0x48", "creem_tx_id": "cct_...", "created_at": "2026-12-03T10:00:00Z",
  "item": { "kind": "driver", "status": "done", "input": { } } } ] }
```

`amount` (credits) and `amount_eur` are positive; `kind` (`debit`, `reverse`, `topup`) gives the direction.
`reason` is `kit_run` (debit), `kit_run_not_proven` (reversal), `topup` (pack purchase) or `grant` (manual
credit). A reversal points at the debit's local ledger `id`, not its CREEM transaction ID; `cause` is the
gate's plain-language explanation. Both fields are `null` on non-reversals. Historical reversals may lack the
original cause. Topups and grants have no `item_id` or `item`; a CREEM-granted topup may have no `creem_tx_id`.
Euros are rounded to cents using the purchase pack's rate (`pack credits / euro price`); new debits and
manual grants use the latest locally recorded pack, or the default €19/200-credit rate until one is recorded.
A reversal uses its debit's original rate, even after another purchase.

### POST /api/v1/topup

```json
{ "pack": "200", "success_url": "https://..." }
```

Packs: `"200"` = 200 credits for EUR 19 (default), `"600"` = 600 credits for EUR 49. `credits: n` instead of
`pack` picks the smallest pack that covers n.
→ 200 `{ "checkout_id": "ch_...", "checkout_url": "https://...", "pack": "200", "credits": 200, "price_eur": 19,
"api_key": "pd_..." }`.
Without `x-api-key`, send `email` too: this creates a new customer and returns its `api_key` (409 when the
email already has one); with the header, `api_key` is omitted. Credits arrive after the payment.

### POST /api/creem/webhook

Called by CREEM with the raw event body; verify the signature (see `docs/creem-notes.md`) before reading it.
Header `creem-signature` = hex HMAC-SHA256 of the raw body with `CREEM_WEBHOOK_SECRET`; bad or missing → 401.
On `checkout.completed`: make sure the pack's credits are in the account once per checkout and add a `topup`
ledger row. If CREEM already granted them (the pack products carry a credits feature) nothing is credited;
otherwise we credit with idempotency key = order id. A repeated event id is answered without acting.
→ 200 `{ "received": true, "result": "credited | granted_by_creem | already_settled | logged | ..." }`.
Every accepted event is kept in the `webhook_events` table with its payload.

### POST /api/v1/demo/item

`{ "prove": true }` costs 1 credit; `{ "prove": false }` is debited and reversed. Shows the whole loop
without product logic. → 200 `{ "item": Item, "charged": true, "credits": 1, "balance": 41 }`, or the 402.

### GET /api/health

→ 200 `{ "ok": true, "keenable": true, "creem": true }`. The booleans are live calls (one Keenable search
with 1 result, one CREEM product search), so do not poll it tightly.

## Order key and mock order

- `POST /api/v1/orderkey` takes the same body as `POST /api/v1/check` and is the same run with the same money
  (20 credits kept only on `contact`; 402 on an empty balance; 429 `free_checks_used`). On `contact` it also returns
  `order_key: { key, id, design_hash, firmware_hash }`: a key signed with `ORDERKEY_SECRET` and bound to this
  customer and to the hash of exactly these files. Without the secret no key is issued.
- `POST /api/v1/order {netlist, firmware_files | firmware_hash, parts, key}` checks a mock order; nothing is
  manufactured. No key with sufficient check credits: 428 `{ "error": "order_key_required", "next": "..." }`.
  Run `POST /api/v1/orderkey` on the same files, then retry with the key. If the balance is short, the order
  route instead returns the standard 402 to fund that check. Paying does not issue a key or place an order.
  Valid key for this design: 200 `{ "order": "mock-accepted" }`.
  Changed design: 409 `design_changed` naming the changed file. A key revoked by a re-run after a datasheet change:
  410. Someone else's key: 403.
- `POST /api/v1/orderkey/monitor` accepts a signed Keenable Monitor notification for a part's page; keys for
  designs using that part are re-checked before they are trusted again.
