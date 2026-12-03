#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 1 || ${1^^} != TMP105 ]]; then
  printf 'Usage: %s TMP105 (only the TMP105 spike fixture is supported)\n' "$0" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "$0")/../hw/qemu" && pwd)
qemu="$here/bin/patched/bin/qemu-system-xtensa"
work="$here/.work"
mkdir -p "$work"
run=$(mktemp -d "$work/run.XXXXXXXX")
trap 'rm -rf -- "$run"' EXIT

# Resolve the attached device from the circuit's strap, never from the firmware.
strap=$(bash -c 'while IFS= read -r line; do [[ $line != A0=* ]] || printf "%s\n" "${line#A0=}"; done < "$1"' _ "$here/firmware/strap.conf")
case "$strap" in
  GND) address=0x48; flipped=0x49 ;;
  VDD) address=0x49; flipped=0x48 ;;
  *) printf 'Invalid TMP105 circuit strap: expected one A0=GND or A0=VDD\n' >&2; exit 1 ;;
esac
command -v pio >/dev/null || { printf 'PlatformIO (pio) is required.\n' >&2; exit 1; }

# Serialize cache writes; each pair of boots gets its own fresh flash image.
(
  flock 9
  if [[ ! -x $qemu ]]; then
    printf 'Building the pinned Espressif QEMU with its board address selector…\n' >&2
    if ! bash "$here/build-qemu.sh" >"$run/qemu-build.log" 2>&1; then
      tail -n 40 "$run/qemu-build.log" >&2
      exit 1
    fi
  fi
  if ! nice -n 10 env PLATFORMIO_BUILD_DIR="$work/pio" pio run -d "$here/firmware" -j4 -s >"$run/pio.log" 2>&1; then
    tail -n 40 "$run/pio.log" >&2
    exit 1
  fi
  packages=${PLATFORMIO_PACKAGES_DIR:-${PLATFORMIO_CORE_DIR:-$HOME/.platformio}/packages}
  python3 -I - "$work/pio/esp32dev" "$packages/framework-arduinoespressif32/tools/partitions/boot_app0.bin" "$run/flash.img" <<'PY'
import sys
from pathlib import Path

build, app0, out = map(Path, sys.argv[1:])
image = bytearray(b'\xff' * (4 * 1024 * 1024))
segments = [(0x1000, build / 'bootloader.bin'), (0x8000, build / 'partitions.bin'),
            (0xe000, app0), (0x10000, build / 'firmware.bin'), (len(image), None)]
for (offset, path), (limit, _) in zip(segments, segments[1:]):
    data = path.read_bytes()
    if not data or offset + len(data) > limit:
        raise SystemExit(f'Invalid ESP32 flash segment: {path.name}')
    image[offset:offset + len(data)] = data
out.write_bytes(image)
PY
) 9>"$work/lock"

python3 -I "$here/run.py" "$qemu" "$run/flash.img" "$address" "$flipped"
