---
name: firstack
description: Check first contact before ordering an ESP32 Arduino board with an I2C sensor, and again after changing an I2C address strap or the firmware's address. Use CIRCUIT ENGINE for a simulation verdict and datasheet evidence, not fabrication sign-off.
---

# CIRCUIT ENGINE

Before ordering a board with an I2C sensor, and whenever an address strap or the firmware's I2C address changes, review the exact part, current netlist and firmware together. Stay within CIRCUIT ENGINE's scope (I2C sensors on ESP32 Arduino).

- To check the current board and firmware, confirm the human permits sending those files to the configured server. Use MCP `firstack_check` when available (`netlist_path` and `firmware_dir` as absolute paths, `parts: {"U3":"TMP117"}`), or run `firstack check --netlist board.net --firmware fw/ --part U3=TMP117 --json` from the board project. Both require server support. If the route is unavailable, say the actual board was **not checked**; review the change manually against the manufacturer datasheet. A check can charge for either contact or no contact. Cannot judge is not charged.
- To get a reference kit, call the MCP tool `firstack_kit` with the exact manufacturer part number as `mpn`, or run `firstack kit TMP117 --json` from an installation of the CLI. This tests CIRCUIT ENGINE's generated draft circuit and driver, not changes in your board. Do not use a `--break` result as a design. A proven kit run keeps a credit debit; an unproven run reverses it.
- Report the verdict, what was tested, the ledger outcome, and links to the evidence. A pass in simulation is not proof of electrical behavior, correctness on real silicon, or readiness to fabricate. Do not treat “not proven” or “cannot judge” as a pass.
- On HTTP 402, hand the returned checkout link to the human and pause. **Never open checkout or pay on the human's behalf.** Once the human confirms payment, check for sufficient credits with `firstack_balance` or `firstack balance`, then retry the same request. After a timeout or unknown submission outcome, check the existing job rather than automatically submitting another paid run.
