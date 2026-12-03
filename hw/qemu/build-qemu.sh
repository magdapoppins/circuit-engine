#!/usr/bin/env bash
# Caller holds .work/lock; install only the emulator and the ESP32 ROMs it needs.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
revision=7411393a2f61e6f0b05af00276d30780769e0839  # esp-develop-9.2.2-20261109
sha=ffa041a08d2eb964efbcc15e0b0fc3b5141344757f5ee22ab4e89f0c4083cf20
python=${QEMU_BUILD_PYTHON:-python3}
pkg-config --exists glib-2.0 pixman-1 zlib libgcrypt slirp || {
  printf '%s\n' 'Install the glib, pixman, zlib, libgcrypt and libslirp development packages before building QEMU.' >&2
  exit 1
}
work=$(mktemp -d "$here/.work/qemu.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/download" "$work/source" "$work/build"
curl -fsSL --retry 2 --max-time 180 "https://codeload.github.com/espressif/qemu/tar.gz/$revision" -o "$work/download/source.tar.gz"
printf '%s  %s\n' "$sha" "$work/download/source.tar.gz" | sha256sum --check --status
src="$work/source/qemu-$revision"
tar -xzf "$work/download/source.tar.gz" -C "$work/source"
patch -d "$src" -p1 < "$here/tmp105-address.patch"
(
  cd "$work/build"
  nice -n 10 "$src/configure" --python="$python" --target-list=xtensa-softmmu \
    --disable-docs --disable-werror --disable-gtk --disable-sdl --enable-slirp \
    --disable-tools --disable-guest-agent --disable-fdt --enable-gcrypt --enable-download --disable-pie
  nice -n 10 ninja -j4 qemu-system-xtensa
)
mkdir -p "$here/bin/patched/bin" "$here/bin/patched/share/qemu"
install -m 644 "$src"/pc-bios/esp32-v3-rom*.bin "$here/bin/patched/share/qemu/"
install -m 755 "$work/build/qemu-system-xtensa" "$here/bin/patched/bin/qemu-system-xtensa"
