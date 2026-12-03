# Writes tmp1075node.net: the check fixture board (test/fixtures/check/faults/strap_vcc.net, a real kicad-cli export
# of an ESP32-C3-WROOM-02 with a TMP117 whose address pin is on +3V3) with U3 re-pinned as a TMP1075 in SOIC-8:
# SDA 1, SCL 2, ALERT 3, GND 4, A2 5, A1 6, A0 7, V+ 8. A0 takes ADD0's place on +3V3; A1 and A2 go to GND.
# So the straps select 0x49. This netlist is derived by this script, not exported from a schematic.
#   python3 -I test/fixtures/orderkey/gen.py
import re
from pathlib import Path

here = Path(__file__).parent
text = (here.parent / "check" / "faults" / "strap_vcc.net").read_text()
PINS = {"1": ("2", "SCL"), "2": ("4", "GND"), "3": ("3", "ALERT"), "4": ("7", "A0"), "5": ("8", "V+"), "6": ("1", "SDA")}
node = re.compile(r'(?P<indent>[ \t]*)\(node\s*\(ref "U3"\)\s*\(pin "(?P<pin>\d+)"\)\s*\(pinfunction "[^"]*"\)\s*\(pintype "(?P<type>[^"]*)"\)\s*\)\n')

def block(indent, pin, name, kind):
    return f'{indent}(node\n{indent}\t(ref "U3")\n{indent}\t(pin "{pin}")\n{indent}\t(pinfunction "{name}_{pin}")\n{indent}\t(pintype "{kind}")\n{indent})\n'

def repin(match):
    indent, old, kind = match["indent"], match["pin"], match["type"]
    if old not in PINS:  # the WSON's exposed pad: the SOIC has none
        return ""
    pin, name = PINS[old]
    out = block(indent, pin, name, kind)
    if name == "GND":
        out += block(indent, "6", "A1", "input") + block(indent, "5", "A2", "input")
    return out

text, count = node.subn(repin, text)
assert count >= 6, count
for old, new in (("TMP117AIDRVR", "TMP1075DR"), ("TMP117xxDRV", "TMP1075D"), ("tmp117.pdf", "tmp1075.pdf"), ("Package_SON:WSON-6-1EP_2x2mm_P0.65mm_EP1x1.6mm", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm")):
    text = text.replace(old, new)
(here / "tmp1075node.net").write_text(text)
print(f"{count} U3 nodes re-pinned")
