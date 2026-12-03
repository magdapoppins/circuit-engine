"""Generate this demo's draft netlist without KiCad CLI or modifying fixtures."""

import json
from pathlib import Path


COMPONENTS = (
    # Reference, value, KiCad library, symbol, footprint.
    ("J1", "External 3.3V input", "Connector_Generic", "Conn_01x02", ""),
    ("U2", "ESP32-S3-WROOM-1", "RF_Module", "ESP32-S3-WROOM-1", "RF_Module:ESP32-S3-WROOM-1"),
    ("U3", "TMP1075DR", "Sensor_Temperature", "TMP1075D", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"),
    ("R1", "4k7", "Device", "R", ""),  # SDA pull-up
    ("R2", "4k7", "Device", "R", ""),  # SCL pull-up
    ("R3", "10k", "Device", "R", ""),  # EN pull-up
    ("C1", "10u", "Device", "C", ""),  # MCU bulk decoupling
    ("C2", "100n", "Device", "C", ""),  # MCU bypass
    ("C3", "100n", "Device", "C", ""),  # Sensor bypass
    ("C4", "1u", "Device", "C", ""),  # EN power-on delay
)


def passive(ref, pin):
    return ref, pin, "", "passive"


# Same node fields as the order-key fixture, with explicit physical pad numbers.
NETS = (
    ("/+3V3", (
        passive("J1", 1),
        ("U2", 2, "3V3", "power_in"),
        ("U3", 8, "V+", "power_in"),
        ("U3", 7, "A0", "input"),
        passive("R1", 1), passive("R2", 1), passive("R3", 1),
        passive("C1", 1), passive("C2", 1), passive("C3", 1),
    )),
    ("/GND", (
        passive("J1", 2),
        ("U2", 1, "GND", "power_in"),
        ("U2", 40, "GND", "power_in"),
        ("U2", 41, "GND", "power_in"),
        ("U3", 4, "GND", "power_in"),
        ("U3", 5, "A2", "input"),
        ("U3", 6, "A1", "input"),
        passive("C1", 2), passive("C2", 2), passive("C3", 2), passive("C4", 2),
    )),
    ("/EN", (("U2", 3, "EN", "input"), passive("R3", 2), passive("C4", 1))),
    ("/SDA", (("U2", 12, "IO8", "bidirectional"), ("U3", 1, "SDA", "bidirectional"), passive("R1", 2))),
    ("/SCL", (("U2", 17, "IO9", "bidirectional"), ("U3", 2, "SCL", "input"), passive("R2", 2))),
)


def field(name, value):
    return f"({name} {json.dumps(str(value))})"


def render():
    lines = [
        '(export (version "E")',
        '  (design (source "FirstAck Agentflow draft") (tool "gen.py"))',
        '  (components',
    ]
    for ref, value, lib, part, footprint in COMPONENTS:
        lines.append(f"    (comp {field('ref', ref)} {field('value', value)}")
        if footprint:
            lines.append(f"      {field('footprint', footprint)}")
        lines.append(f"      (libsource {field('lib', lib)} {field('part', part)}))")
    lines.extend(("  )", "  (nets"))
    for code, (name, nodes) in enumerate(NETS, 1):
        lines.append(f"    (net {field('code', code)} {field('name', name)}")
        for ref, pin, function, kind in nodes:
            function_field = " " + field("pinfunction", f"{function}_{pin}") if function else ""
            lines.append(f"      (node {field('ref', ref)} {field('pin', pin)}{function_field} {field('pintype', kind)})")
        lines.append("    )")
    lines.extend(("  )", ")"))
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    Path(__file__).with_name("board.net").write_bytes(render().encode("utf-8"))
