"""Boot the same ESP32 flash twice to prove TMP105 reads and an address NACK."""

import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time


# Exact firmware lines are stricter than a 0.0625 °C tolerance. The last
# stimulus encodes -12.0625 °C in the TMP105 and prints rounded to two decimals.
SAMPLES = ((23500, "23.50"), (41250, "41.25"), (-12063, "-12.06"))
NACK = b"TMP105 0x48 NACK"
QMP_TIMEOUT = 10
SAMPLE_TIMEOUT = 20


class ProofError(Exception):
    pass


class QMP:
    def __init__(self, sock):
        self.sock = sock
        self.pending = b""
        if "QMP" not in self.receive(time.monotonic() + QMP_TIMEOUT):
            raise ProofError("expected QMP greeting")
        self.command("qmp_capabilities")

    def receive(self, deadline):
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("QMP reply timed out")
            line, newline, rest = self.pending.partition(b"\n")
            if newline:
                self.pending = rest
                return json.loads(line)
            self.sock.settimeout(remaining)
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ProofError("QMP disconnected")
            self.pending += chunk

    def command(self, name, **arguments):
        deadline = time.monotonic() + QMP_TIMEOUT
        try:
            self.sock.settimeout(QMP_TIMEOUT)
            request = json.dumps({"execute": name, "arguments": arguments})
            self.sock.sendall(request.encode() + b"\n")
            while True:
                reply = self.receive(deadline)
                if "event" in reply:
                    continue
                if "return" in reply:
                    return reply["return"]
                raise ProofError(f"QMP {name}: {reply}")
        except TimeoutError as exc:
            raise ProofError(f"QMP {name} timed out") from exc


def connect(sock, path, proc):
    deadline = time.monotonic() + QMP_TIMEOUT
    while True:
        if proc.poll() is not None:
            raise ProofError(f"QEMU exited during startup ({proc.returncode})")
        try:
            sock.connect(str(path))
            return
        except (FileNotFoundError, ConnectionRefusedError):
            if time.monotonic() >= deadline:
                raise ProofError("timed out connecting to QMP") from None
            time.sleep(0.02)


def show_tail(path):
    if path.exists():
        with path.open("rb") as log:
            log.seek(max(0, path.stat().st_size - 2048))
            text = log.read().decode(errors="replace").strip()
        if text:
            print(f"QEMU {path.name} tail:\n{text}", file=sys.stderr)


@contextmanager
def boot(qemu, flash, address):
    # Use a short private path even if TMPDIR would exceed the Unix socket limit.
    with tempfile.TemporaryDirectory(prefix="firstack-qemu-", dir="/tmp") as scratch:
        work = Path(scratch)
        shutil.copyfile(flash, work / "flash.bin")  # Each boot gets pristine, writable flash.
        cmd = [
            str(qemu), "-M", f"esp32,tmp105-address={address:#04x}", "-S",
            "-display", "none", "-monitor", "none", "-nic", "none",
            "-drive", "file=flash.bin,if=mtd,format=raw",
            "-serial", "file:serial", "-qmp", "unix:qmp,server=on,wait=off",
        ]
        try:
            with (work / "stderr").open("wb") as err, subprocess.Popen(
                cmd, cwd=work, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
            ) as proc:
                try:
                    with socket.socket(socket.AF_UNIX) as sock:
                        connect(sock, work / "qmp", proc)
                        qmp = QMP(sock)
                        with (work / "serial").open("rb") as uart:
                            yield qmp, uart, proc
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        try:
                            proc.wait(timeout=2)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait()
        except (ProofError, OSError, ValueError):
            show_tail(work / "stderr")
            show_tail(work / "serial")
            raise


def prepare(qmp, address):
    parent = "/machine/unattached"
    children = qmp.command("qom-list", path=parent)
    sensors = [child["name"] for child in children if child["type"] == "child<tmp105>"]
    if len(sensors) != 1:
        raise ProofError(f"expected one TMP105 under {parent}, found {len(sensors)}")
    device = f"{parent}/{sensors[0]}"
    actual = qmp.command("qom-get", path=device, property="address")
    if actual != address:
        raise ProofError(f"QOM TMP105 address mismatch: wanted {address:#04x}, got {actual!r}")
    print(f"QOM TMP105 address={actual:#04x}", flush=True)
    return device


def wait_for_line(uart, proc, expected, stale=None):
    deadline = time.monotonic() + SAMPLE_TIMEOUT
    while time.monotonic() < deadline:
        offset = uart.tell()
        line = uart.readline()
        if line.endswith(b"\n"):
            line = line.removesuffix(b"\n").removesuffix(b"\r")
            if line == expected:
                return time.monotonic()
            if line.startswith(b"TMP105 ") and line not in (stale, b"TMP105 sketch boot"):
                raise ProofError(f"expected {expected.decode()}, got {line.decode(errors='replace')}")
        else:
            if proc.poll() is not None:
                raise ProofError(f"QEMU exited ({proc.returncode}) before {expected.decode()}")
            # Keep a partial UART line until QEMU appends the remaining bytes.
            uart.seek(offset)
            time.sleep(0.02)
    raise ProofError(f"timed out waiting for {expected.decode()}")


def prove(qemu, flash, boot_address, flip_address):
    with boot(qemu, flash, boot_address) as (qmp, uart, proc):
        device = prepare(qmp, boot_address)
        previous = None
        for milli, printed in SAMPLES:
            qmp.command("qom-set", path=device, property="temperature", value=milli)
            if previous is None:
                started = time.monotonic()  # Measure from issuing cont, not process launch.
                qmp.command("cont")
            expected = f"TMP105 T={printed} C".encode()
            seen = wait_for_line(uart, proc, expected, stale=previous)
            print(f"QMP {milli} m°C -> {expected.decode()}", flush=True)
            if previous is None:
                print(f"Boot to first reading: {seen - started:.3f} s after cont", flush=True)
            previous = expected

    with boot(qemu, flash, flip_address) as (qmp, uart, proc):
        device = prepare(qmp, flip_address)
        qmp.command("qom-set", path=device, property="temperature", value=SAMPLES[0][0])
        qmp.command("cont")
        wait_for_line(uart, proc, NACK)
        print(f"Flipped address {flip_address:#04x} -> {NACK.decode()}", flush=True)
    print("PASS: TMP105 3/3 temperatures and flipped-address NACK")


def interrupted(signum, _frame):
    raise ProofError(f"interrupted by signal {signum}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("qemu", type=Path)
    parser.add_argument("flash", type=Path)
    parser.add_argument("boot_address", type=lambda value: int(value, 16))
    parser.add_argument("flip_address", type=lambda value: int(value, 16))
    args = parser.parse_args()
    if {args.boot_address, args.flip_address} != {0x48, 0x49}:
        parser.error("the TMP105 circuit must select opposite A0 straps")
    signal.signal(signal.SIGTERM, interrupted)
    try:
        prove(args.qemu.resolve(), args.flash.resolve(), args.boot_address, args.flip_address)
    except (ProofError, OSError, ValueError, KeyboardInterrupt) as exc:
        print(f"FAIL: TMP105: {exc or 'interrupted'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
