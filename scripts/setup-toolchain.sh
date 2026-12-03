#!/usr/bin/env bash
# Ubuntu/Debian host setup; run as the account that will serve the app, not root.
# Allow ~6 GB and ~10 min on a desktop for the first ESP32 build; optional tools are extra.
set -euo pipefail

usage() {
  printf 'Usage: %s [--ato] [--qemu]\nWarms the ESP32 Arduino toolchain (allow ~6 GB and ~10 min on a desktop).\n' "$0"
}

ato=false
qemu=false
for arg in "$@"; do
  case "$arg" in
    --ato) ato=true ;;
    --qemu) qemu=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if (( EUID == 0 )) || ! command -v apt-get >/dev/null; then
  printf 'Run as the non-root service user on Ubuntu/Debian (sudo is used only for missing apt packages).\n' >&2
  exit 1
fi

data=$HOME/.local/share/firstack
pio_cache=${PLATFORMIO_CORE_DIR:-$HOME/.platformio}
warm=${XDG_CACHE_HOME:-$HOME/.cache}/firstack/esp32dev
venv=$data/platformio
qemu_tmp=
mkdir -p "$data/bin" "$warm" "$pio_cache"
started=$SECONDS
report() {
  local status=$?
  if [[ -n "$qemu_tmp" ]]; then rm -rf -- "$qemu_tmp"; fi
  printf '\nSetup exit %s, elapsed %s s. Disk usage:\n' "$status" "$((SECONDS - started))"
  du -sh -- "$data" "$pio_cache" "$warm" 2>/dev/null || true
  if $ato && [[ -d "$UV_TOOL_DIR/atopile" ]]; then du -sh -- "$UV_TOOL_DIR/atopile" || true; fi
  df -h -- "$data" "$pio_cache" || true
}
export UV_TOOL_DIR=${UV_TOOL_DIR:-$HOME/.local/share/uv/tools}
export UV_TOOL_BIN_DIR=${UV_TOOL_BIN_DIR:-$HOME/.local/bin}
trap report EXIT
printf 'Allow about 6 GB and ~10 min on a desktop for the initial ESP32 toolchain; optional tools are extra.\n'

packages=(build-essential python3 python3-venv ca-certificates)
if $qemu; then
  packages+=(git libglib2.0-bin libpixman-1-0 libsdl2-2.0-0 libslirp0 libgcrypt20 libfdt1)
fi
missing=()
for package in "${packages[@]}"; do
  if [[ $(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null || true) != installed ]]; then
    missing+=("$package")
  fi
done
if ((${#missing[@]})); then
  sudo apt-get update
  sudo apt-get install -y -- "${missing[@]}"
fi

write_if_changed() {
  local target=$1 text=$2
  if ! cmp -s -- "$target" <(printf '%s\n' "$text"); then printf '%s\n' "$text" > "$target"; fi
}

if [[ ! -x "$venv/bin/python" ]]; then python3 -m venv "$venv"; fi
pio_version=6.1.19
if [[ $("$venv/bin/python" -I -c 'from importlib.metadata import version; print(version("platformio"))' 2>/dev/null || true) != "$pio_version" ]]; then
  "$venv/bin/python" -m pip install --disable-pip-version-check "platformio==$pio_version"
fi
ln -sfn -- "$venv/bin/pio" "$data/bin/pio"
export PLATFORMIO_CORE_DIR=$pio_cache PLATFORMIO_SETTING_ENABLE_TELEMETRY=no
export PLATFORMIO_SETTING_CHECK_PLATFORMIO_INTERVAL=0

mkdir -p "$warm/src"
# Match src/lib/driver/gate.ts so the server can reuse the downloaded packages.
write_if_changed "$warm/platformio.ini" '[env:esp32dev]
platform = espressif32
board = esp32dev
framework = arduino'
write_if_changed "$warm/src/main.cpp" '#include <Arduino.h>
#include <Wire.h>
void setup() { Wire.begin(); }
void loop() {}'
"$venv/bin/pio" run -d "$warm" -e esp32dev -j 2

if $ato; then
  if command -v uv >/dev/null; then
    uv_cmd=$(command -v uv)
  else
    uv_cmd=$venv/bin/uv
    if [[ ! -x "$uv_cmd" ]]; then "$venv/bin/python" -m pip install --disable-pip-version-check uv; fi
  fi
  "$uv_cmd" tool install --python 3.14 'atopile==0.15.9'
fi

if $qemu; then
  idf_tag=v5.5
  export IDF_TOOLS_PATH=$data/qemu-idf-$idf_tag
  find_qemu() {
    if [[ -d "$IDF_TOOLS_PATH/tools/qemu-xtensa" ]]; then
      find "$IDF_TOOLS_PATH/tools/qemu-xtensa" -type f -executable -name qemu-system-xtensa -print -quit
    fi
  }
  qemu_bin=$(find_qemu)
  if [[ -z "$qemu_bin" ]]; then
    qemu_tmp=$(mktemp -d)
    # Use Espressif's pinned manifest and installer (including archive hash checks), not upstream QEMU.
    git clone --quiet --depth 1 --filter=blob:none --sparse --branch "$idf_tag" https://github.com/espressif/esp-idf.git "$qemu_tmp/esp-idf"
    git -C "$qemu_tmp/esp-idf" sparse-checkout set tools
    python3 "$qemu_tmp/esp-idf/tools/idf_tools.py" --non-interactive install qemu-xtensa
    qemu_bin=$(find_qemu)
  fi
  if [[ -z "$qemu_bin" ]]; then printf 'Espressif qemu-system-xtensa was not found after install.\n' >&2; exit 1; fi
  ln -sfn -- "$qemu_bin" "$data/bin/qemu-system-xtensa"
  "$qemu_bin" --version
fi

printf 'Add these directories to the service PATH: %s and (for ato) %s\n' "$data/bin" "$UV_TOOL_BIN_DIR"
printf 'Next: run pnpm run doctor with the same environment as the service.\n'
