# After each build, write a merged factory image (flash at 0x0) to dist/<env>.factory.bin
Import("env")
import os, subprocess, sys

def merge(source, target, env):
    build = env.subst("$BUILD_DIR")
    out = os.path.join(env.subst("$PROJECT_DIR"), "dist")
    os.makedirs(out, exist_ok=True)
    dst = os.path.join(out, env.subst("$PIOENV") + ".factory.bin")
    esptool = os.path.join(env.PioPlatform().get_package_dir("tool-esptool"), "esptool")
    parts = []
    for off, name in (("0x0", "bootloader.bin"), ("0x8000", "partitions.bin"),
                      ("0xe000", "boot_app0.bin"), ("0x10000", "firmware.bin")):
        if name == "boot_app0.bin":
            p = os.path.join(env.PioPlatform().get_package_dir("framework-arduinoespressif32"),
                             "tools", "partitions", "boot_app0.bin")
        else:
            p = os.path.join(build, name)
        parts += [off, p]
    cmd = [esptool, "--chip", "esp32s3", "merge-bin", "-o", dst,
           "--flash-mode", "dio", "--flash-freq", "80m", "--flash-size", "16MB"] + parts
    print("Exporting", dst)
    subprocess.check_call(cmd)

env.AddPostAction("$BUILD_DIR/${PROGNAME}.bin", merge)
