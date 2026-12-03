#!/usr/bin/env python3
"""Offline HOST_CXX for the unmodified host, first-contact and exhaustive gates.

Set HOST_CXX to this executable's absolute path and FAULTSWEEP_CACHE to a
trusted, shard-exclusive absolute directory outside the disposable gate trees.
FAULTSWEEP_CXX selects a local GCC-compatible compiler executable (default g++).
Keep the compiler, system headers/libraries and toolchain environment fixed for
that cache. Unsupported compiler invocations fail rather than bypassing it.

Before each case set both FAULTSWEEP_ADDRESS (the address in the generated
model attachments) and FIRSTACK_SWEEP_ADDRESS (inherited by the running gate)
to that case's effective model address, not the driver's or sketch's address.
Both accept decimal or 0x hex, including specOnBus's 0x100 silent-bus sentinel.
Do not change the process environment while the gates for a case are running.
Only matching numeric attachment literals in the generated mains are changed;
DeviceX, model/register data and sketches remain literal inputs to the cache.

Count files in CACHE/binaries and CACHE/objects for successful unique links
and DeviceX compilations respectively. No verdicts or runs are cached.
"""

import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


DRIVER = ("DeviceX.cpp", "DeviceX.h", "Arduino.h", "Wire.h", "model.h")
MAINS = {"test_main.cpp", "contact_main.cpp", "exhaustive_main.cpp"}
FLAG = re.compile(r"-std=c\+\+17|-O(?:[0-3sgz]|fast)?|-w|-fmax-errors=[0-9]+")
# Skip comments, raw strings, ordinary strings and character literals. Match a
# whole attachment, but replace only its numeric token; never touch other literals.
TOKENS = re.compile(
    rb'//[^\n]*|/\*.*?\*/|R"(?P<delim>[^ ()\\\t\r\n]{0,16})\(.*?\)(?P=delim)"'
    rb'|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
    rb'|(?<![\w.])Wire\.devices\[(?P<addr>(?:0[xX][0-9a-fA-F]+|0|[1-9][0-9]*)[uU]?)\] = &m;',
    re.DOTALL,
)
ADDRESS_READER = b'''#include <cstdlib>
#include <cstdio>
static int faultsweep_attachment_address() {
  static const int address = [] {
    const char *text = std::getenv("FIRSTACK_SWEEP_ADDRESS");
    const bool starts_with_digit = text && text[0] >= '0' && text[0] <= '9';
    const bool hex = starts_with_digit && text[0] == '0' && (text[1] == 'x' || text[1] == 'X');
    char *end = nullptr;
    const long value = starts_with_digit ? std::strtol(text, &end, hex ? 16 : 10) : -1;
    if (!starts_with_digit || end == text || *end || value < 0 || value > 0x100) {
      std::fputs("faultsweep-cxx: invalid or missing FIRSTACK_SWEEP_ADDRESS\\n", stderr);
      std::exit(2);
    }
    return static_cast<int>(value);
  }();
  return address;
}
'''


def address(text):
    if not re.fullmatch(r"(?:0[xX][0-9a-fA-F]+|[0-9]+)", text):
        raise ValueError(f"invalid attachment address: {text!r}")
    value = int(text, 16 if text.lower().startswith("0x") else 10)
    if not 0 <= value <= 0x100:
        raise ValueError(f"attachment address out of range: {text!r}")
    return value


def normalize(source, expected, name, primary):
    sites = hits = 0

    def replace(match):
        nonlocal sites, hits
        token = match["addr"]
        if token:
            sites += 1
            # Out-of-range literals can be deliberate negative cases; don't
            # rewrite any site whose numeric value isn't the case address.
            number = token.rstrip(b"uU").decode("ascii")
            if int(number, 16 if number.lower().startswith("0x") else 10) == expected:
                hits += 1
                start = match.start("addr") - match.start()
                return match[0][:start] + b"faultsweep_attachment_address()" + match[0][start + len(token):]
        return match[0]

    result = TOKENS.sub(replace, source)
    # test_main has no attachments in sketchOnly mode (and can have none with
    # no positive checks at all). The other two mains must attach the model.
    if not hits and (sites or (name == primary and name != "test_main.cpp")):
        raise ValueError(f"{name}: no model attachment matches FAULTSWEEP_ADDRESS ({expected:#x})")
    return result, hits


def invocation(args):
    if (len(args) < 7 or args[-6] != "-I" or args[-2] != "-o"
            or not all(FLAG.fullmatch(flag) for flag in args[:-6])):
        raise ValueError("expected gate flags followed by -I DIR DeviceX.cpp HARNESS.cpp -o OUTPUT")
    directory = Path(args[-5]).resolve(strict=True)
    driver, main = map(Path, args[-4:-2])
    if (driver.name != "DeviceX.cpp" or main.name not in MAINS
            or any(path.parent.resolve() != directory for path in (driver, main))):
        raise ValueError("expected both gate sources in the include directory")
    return args[:-6], directory, main.name, Path(args[-1]).absolute()


def digest(parts):
    h = hashlib.sha256()
    for value in parts:
        data = value if isinstance(value, bytes) else os.fsencode(value)
        h.update(len(data).to_bytes(8, "big"))
        h.update(data)
    return h.hexdigest()


def snapshot_key(inputs):
    return digest(part for name in sorted(inputs) for part in (name, inputs[name]))


def artifact(cache, namespace, key, build):
    root = cache / namespace
    root.mkdir(exist_ok=True)
    target = root / key
    with (cache / "locks" / key).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not target.is_file():
            with tempfile.TemporaryDirectory(prefix="stage-", dir=cache) as scratch:
                staged = build(Path(scratch))
                os.replace(staged, target)
    return target


def compile_in(stage, inputs, command, target):
    for name, data in inputs.items():
        (stage / name).write_bytes(data)
    subprocess.run(command, cwd=stage, check=True)
    # GCC -MMD omits system/toolchain headers, which must stay fixed within
    # the shard. Reject undeclared user headers rather than caching their use.
    deps = (stage / "deps.d").read_text().replace("\\\n", " ").partition(":")[2].split()
    if not deps or set(deps) - inputs.keys():
        raise ValueError("compiler used an unstaged input; cannot cache this gate")
    result = stage / target
    if not result.is_file() or (target == "program" and not os.access(result, os.X_OK)):
        raise ValueError("compiler succeeded without producing the expected artifact")
    return result


def install(binary, output):
    if not os.access(binary, os.X_OK):
        raise ValueError("cached binary is not executable")
    with tempfile.TemporaryDirectory(prefix=".faultsweep-", dir=output.parent) as tmp:
        staged = Path(tmp) / "program"
        shutil.copy2(binary, staged)
        os.replace(staged, output)


def main(args):
    flags, directory, entry, output = invocation(args)
    expected = address(os.environ.get("FAULTSWEEP_ADDRESS", ""))
    if address(os.environ.get("FIRSTACK_SWEEP_ADDRESS", "")) != expected:
        raise ValueError("FIRSTACK_SWEEP_ADDRESS differs from FAULTSWEEP_ADDRESS")
    cache = Path(os.environ.get("FAULTSWEEP_CACHE", ""))
    if not cache.is_absolute():
        raise ValueError("FAULTSWEEP_CACHE must be an absolute directory")
    cache = cache.resolve()
    if cache.is_relative_to(directory):
        raise ValueError("FAULTSWEEP_CACHE must be outside the gate input directory")
    # These can change compiler resolution or allow hidden mutable inputs.
    for name in ("CPATH", "CPLUS_INCLUDE_PATH", "C_INCLUDE_PATH", "COMPILER_PATH", "GCC_EXEC_PREFIX", "LIBRARY_PATH"):
        if os.environ.get(name):
            raise ValueError(f"unset {name} before using the faultsweep cache")
    executable = shutil.which(os.environ.get("FAULTSWEEP_CXX", "g++"))
    if executable is None:
        raise ValueError("FAULTSWEEP_CXX executable not found")
    compiler = Path(executable).absolute()
    real = compiler.resolve(strict=True)
    wrapper = Path(__file__).resolve()
    if real == wrapper:
        raise ValueError("FAULTSWEEP_CXX points to the wrapper itself")
    stat = real.stat()
    identity = digest((
        str(compiler), str(real), str(stat.st_size), str(stat.st_mtime_ns), str(stat.st_ctime_ns),
        subprocess.check_output([compiler, "--version"]), subprocess.check_output([compiler, "-dumpmachine"]),
        os.environ.get("PATH", ""), os.environ.get("SOURCE_DATE_EPOCH", ""), wrapper.read_bytes(),
    ))

    names = (*DRIVER, "test_main.cpp") + ((entry,) if entry != "test_main.cpp" else ())
    if entry == "contact_main.cpp":
        names += ("sketch.inc",)
    inputs = {name: (directory / name).read_bytes() for name in names}
    for name, data in inputs.items():
        if re.search(rb"\b__(?:DATE|TIME|TIMESTAMP)__\b|\b__has_include(?:_next)?\b", data):
            raise ValueError(f"{name} contains a preprocessor probe that may read unstaged inputs")
    driver = {name: inputs[name] for name in DRIVER}
    changed = False
    for name in MAINS.intersection(inputs):
        inputs[name], hits = normalize(inputs[name], expected, name, entry)
        changed |= hits > 0
    if changed:
        inputs["test_main.cpp"] = ADDRESS_READER + inputs["test_main.cpp"]

    # The existing gates differ only in warning/error-reporting flags. Those do
    # not affect a successful Driver object, so reuse it across their links.
    codegen = [flag for flag in flags if flag != "-w" and not flag.startswith("-fmax-errors=")]
    object_key = digest(("object", identity, *codegen, snapshot_key(driver)))
    binary_key = digest(("binary", identity, *flags, entry, snapshot_key(inputs)))
    (cache / "locks").mkdir(parents=True, exist_ok=True)
    command = [compiler, *flags, "-I", ".", "-MMD", "-MF", "deps.d"]

    def build_binary(stage):
        obj = artifact(cache, "objects", object_key, lambda work: compile_in(
            work, driver, [*command, "-c", "DeviceX.cpp", "-o", "DeviceX.o"], "DeviceX.o"))
        return compile_in(stage, inputs, [*command, obj, entry, "-o", "program"], "program")

    install(artifact(cache, "binaries", binary_key, build_binary), output)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode if error.returncode > 0 else 128 - error.returncode)
    except (OSError, ValueError) as error:
        sys.exit(f"faultsweep-cxx: {error}")
