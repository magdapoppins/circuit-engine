# FirstAck demo board draft

Regenerate `board.net` from the repository root with `python3 -I demos/agentflow/gen.py`.
The netlist takes regulated 3.3 V at J1 (pin 1: +3.3 V, pin 2: ground). It is a
minimal demo input, not a fabrication or layout package.

`firmware/firmware.ino` opens SDA on GPIO8 and SCL on GPIO9. The board straps
A2 and A1 low and A0 high, selecting `0x49`. The sketch intentionally uses
`0x48`; change only `TMP1075_ADDR` to `0x49` for the corrected demo input.
