# TMP1075 CI fixture

Use the [workflow in docs/ci.md](../../docs/ci.md) with `board.net` and `fw/` at the root of your repository. `board.net` and the sketches are derived from `test/fixtures/orderkey`: the netlist wires TMP1075 U3 to an ESP32-C3 and straps A0 to +3V3 (address `0x49`). `fw/tmp1075node/tmp1075node.ino` uses `0x49` on line 3.

To see the failure, also copy `no-contact/` and set `firmware-dir: no-contact/fw`. The original fixture there still uses `0x48` on line 3; expect a simulated NACK in the job summary, a fix annotation on that line, and no order-key artifact. Switch back to `fw` for the corrected address. A passing run on a funded API consumes credits.
