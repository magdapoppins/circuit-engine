#!/usr/bin/env python3 -I
"""Spec JSON -> ESP32 driver library, written by a model on Verda Inference, then gated.

  python3 -I scripts/verda/codegen.py scripts/verda/specs/TMP117.json --model glm-5-4 [--repairs N] [--out build/verda/runs]

Steps: one chat/completions call -> parse files -> host gate (g++, expected values parsed from the spec's
datasheet examples) -> PlatformIO compile gate (esp32dev) -> optionally up to --repairs N repair calls with the errors.
Writes <out>/<model>/<PART>/{lib/..., record.json, raw_*.txt}. Stdlib only. Needs VERDA_API_KEY in the
environment or in $RENKI_SECRETS_DIR/arctic-verda.env (never printed)."""
import argparse, glob, json, os, re, shutil, subprocess, sys, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
URL = "https://inference.verda.com/v1/chat/completions"
# USD per 1M tokens (input, cached input, output), launch prices on verda.com/inference, 2026-12-03
PRICES = {"deepseek-4-1-flash-1017": (0.075, 0.003, 0.30), "glm-5-4": (0.98, 0.182, 3.08), "kimi-k3-1-pro": (1.90, 0.19, 9.50)}
BUDGET_USD = 200.0  # raised from 20 by the team lead; real spend is far lower
FEWSHOT = {"default": "TMP117", "TMP117": "SHT40"}  # never show the model the answer for the part it is generating

# The gate calls these names, so the prompt has to name them. Values are not given.
CONTRACT = {
 "SHT40": "float-free CRC: `inline uint8_t sht40_crc8(const uint8_t *d, size_t n)`; `inline float sht40_temp_c(uint16_t raw)`; `inline float sht40_rh(uint16_t raw)` (clamped 0..100).",
 "TMP117": "`inline float tmp117_temp_c(uint16_t raw)` (raw is the two's complement register value).",
 "INA219": "`inline uint16_t ina219_calibration(float current_lsb_a, float rshunt_ohm)` (the register value; must reproduce the datasheet example exactly); `inline float ina219_current_a(uint16_t raw, float current_lsb_a)`; `inline float ina219_power_w(uint16_t raw, float current_lsb_a)`; plus shunt/bus voltage helpers.",
 "VEML7700": "`inline float veml7700_resolution(uint8_t gain_code, uint8_t it_code)` in lux per count, where gain_code is the CONF register ALS_GAIN field value (1 = x2) and it_code is the ALS_IT field value (0 = 100 ms, 1 = 200 ms, 2 = 400 ms, 3 = 800 ms); `inline float veml7700_lux(uint16_t raw, uint8_t gain_code, uint8_t it_code)`.",
 "BME280": "a struct holding the calibration coefficients, a function that parses them from the two calibration register blocks, and compensation functions for temperature, pressure and humidity that return the datasheet's fixed-point integers (T in 0.01 degC, P in Q24.8 Pa, H in Q22.10 %RH).",
}
REQUIRED = lambda p: [f"src/{p}.h", f"src/{p}.cpp", f"src/{p.lower()}_math.h", "examples/Basic/Basic.ino", "README.md"]

SYSTEM = """You write small, correct Arduino-framework (ESP32, PlatformIO) I2C sensor drivers from a datasheet fact sheet. \
Use only the facts in the spec JSON for constants, addresses, commands, scale factors and formulas; if you must use \
something that is not in the spec, add a comment `// ASSUMPTION:` on that line. Do not invent features. Output only the files, no commentary."""

def user_prompt(part, spec, fewshot_part):
    ex = ""
    for rel in REQUIRED(fewshot_part):
        ex += f"=== FILE: {rel} ===\n" + open(os.path.join(HERE, "fewshot", fewshot_part, rel)).read().rstrip() + "\n=== END FILE ===\n"
    return f"""Generate the library for {part} from this spec (extracted from the datasheet at {spec.get('source_url')}).

SPEC JSON:
{json.dumps(spec, indent=1, ensure_ascii=False)}

Required files, exactly these paths:
{chr(10).join('- ' + r for r in REQUIRED(part))}

Rules:
- `src/{part.lower()}_math.h` is header-only, pure, includes only <stdint.h>/<stddef.h>, no Arduino.h, so it compiles on a host g++ for tests. All register decoding and conversion math lives there. It must provide: {CONTRACT[part]}
- `src/{part}.h` declares class `{part}` with `bool begin(uint8_t addr = <default>, TwoWire &w = Wire)` and read methods returning bool with out-parameters; `src/{part}.cpp` implements it. Use the byte order, address, init sequence, timing and CRC/ID checks the spec gives.
- `examples/Basic/Basic.ino` is a minimal sketch that prints readings at 115200 baud.
- `README.md`: source URL and fetch date, wiring for an ESP32 DevKit (SDA GPIO21, SCL GPIO22), I2C addresses, a list of anything marked ASSUMPTION, and the line "Not tested on hardware."
- Keep it compact. No external libraries.

Format: each file as
=== FILE: <path> ===
<file content>
=== END FILE ===

Example of the expected shape, for a different part ({fewshot_part}):
{ex}"""

# ---------------------------------------------------------------- API
def api_key():
    k = os.environ.get("VERDA_API_KEY")
    if k: return k
    f = os.path.join(os.environ.get("RENKI_SECRETS_DIR", ""), "arctic-verda.env")
    for l in open(f):
        if l.startswith("VERDA_API_KEY="): return l.split("=", 1)[1].strip().strip('"\'')
    sys.exit("no VERDA_API_KEY")

LEDGER = os.path.join(os.path.dirname(HERE), "..", "build", "verda", "ledger.jsonl")
def spent():
    try: return sum(json.loads(l)["usd"] for l in open(LEDGER))
    except FileNotFoundError: return 0.0

def cost(model, u):
    pi, pc, po = PRICES[model]; cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens", 0)
    return ((u["prompt_tokens"] - cached) * pi + cached * pc + u["completion_tokens"] * po) / 1e6

def chat(model, messages, effort=None, max_tokens=24000):
    if spent() >= BUDGET_USD: sys.exit(f"budget cap reached: ${spent():.2f}")
    body = {"model": model, "messages": messages, "max_tokens": max_tokens, "temperature": 0.2}
    if effort: body["reasoning_effort"] = effort
    for attempt in range(3):
        req = urllib.request.Request(URL, json.dumps(body).encode(), {"Authorization": "Bearer " + api_key(), "Content-Type": "application/json"})
        t = time.time()
        try:
            d = json.load(urllib.request.urlopen(req, timeout=900)); break
        except urllib.error.HTTPError as e:
            err = e.read()[:300]
            if e.code in (429, 500, 502, 503, 504) and attempt < 2: time.sleep(5 * (attempt + 1)); continue
            raise RuntimeError(f"HTTP {e.code} {err!r}")
        except (urllib.error.URLError, TimeoutError) as e:
            if attempt < 2: continue
            raise RuntimeError(str(e))
    sec = time.time() - t; u = d["usage"]; usd = cost(model, u)
    os.makedirs(os.path.dirname(LEDGER), exist_ok=True)
    open(LEDGER, "a").write(json.dumps({"model": model, "usd": usd, "prompt": u["prompt_tokens"], "completion": u["completion_tokens"]}) + "\n")
    msg = d["choices"][0]
    return {"text": msg["message"].get("content") or "", "finish": msg["finish_reason"], "seconds": round(sec, 1),
            "prompt_tokens": u["prompt_tokens"], "completion_tokens": u["completion_tokens"],
            "reasoning_tokens": u.get("reasoning_tokens", 0), "usd": usd}

# ---------------------------------------------------------------- parse
def parse_files(text, part):
    """Tolerant: `=== FILE: path ===` markers (optionally bold/heading/backticked), optional ``` fences, optional END marker.
    Fallback: fenced blocks whose first line is a comment/heading naming a required path."""
    files = {}
    marker = re.compile(r"^[#*\s`]*(?:=+\s*)?FILE:\s*`?([\w./-]+)`?[\s=*`]*$", re.M | re.I)
    ms = list(marker.finditer(text))
    for i, m in enumerate(ms):
        body = text[m.end(): ms[i + 1].start() if i + 1 < len(ms) else len(text)]
        body = re.sub(r"^=+\s*END FILE\s*=+\s*$", "", body, flags=re.M | re.I)
        fence = re.search(r"```[\w+-]*\n(.*?)\n```", body, re.S)
        body = fence.group(1) if fence else body
        files[m[1].strip().lstrip("./")] = body.strip("\n") + "\n"
    if not files:
        for blk in re.finditer(r"```[\w+-]*\n(.*?)\n```", text, re.S):
            first = blk[1].splitlines()[0] if blk[1] else ""
            for r in REQUIRED(part):
                if r in first or os.path.basename(r) in first: files[r] = blk[1] + "\n"
    # normalise paths like lib/TMP117/src/x.h
    out = {}
    for k, v in files.items():
        for r in REQUIRED(part):
            if k == r or k.endswith("/" + r): out[r] = v
    return out

def write_lib(root, files):
    shutil.rmtree(root, ignore_errors=True)
    for rel, txt in files.items():
        p = os.path.join(root, rel); os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w").write(txt)

# ---------------------------------------------------------------- gates
def cxx():
    if os.environ.get("CXX"): return os.environ["CXX"].split()
    for c in ("g++", "c++", "clang++"):
        if shutil.which(c): return [c]
    z = glob.glob(os.path.expanduser("~/.local/lib/python3*/site-packages/ziglang/zig"))
    if z: return [z[0], "c++"]
    sys.exit("no C++ compiler (apt g++, or pip install --user ziglang)")

def cases(part, spec):
    """Expected values come from the spec's datasheet examples (same approach as the spike's tests.py)."""
    s = spec["spec"]; x = spec.get("extra") or {}; c = []
    if part == "SHT40":
        for e in s["worked_examples"]:
            m, o = re.search(r"0x([0-9A-F]{4})", e["input"]), re.search(r"0x([0-9A-F]{2})", e["output"])
            if m and o: v = m[1]; c.append((f"CRC({v})", f"[]{{uint8_t d[2]={{0x{v[:2]},0x{v[2:]}}};return (double)sht40_crc8(d,2);}}()", int(o[1], 16), 0))
    if part == "TMP117":
        for e in x.get("temperature_data_format_examples", []):
            c.append((e["hex"], f"tmp117_temp_c(0x{e['hex']})", float(e["temperature_c"]), 0.001))
    if part == "INA219":
        t = x.get("examples", "")
        h = lambda k: re.search(k + r"\W+(?:0\dh\D*?)?([0-9A-F]{4})h", t)
        if h("Calibration"): c.append(("calibration(1mA,2mOhm)", "ina219_calibration(0.001f,0.002f)", int(h("Calibration")[1], 16), 0))
        if h("Current"): c.append(("current", f"ina219_current_a(0x{h('Current')[1]},0.001f)", 10.0, 0.001))
        if h("Power"): c.append(("power", f"ina219_power_w(0x{h('Power')[1]},0.001f)", 119.8, 0.01))
    if part == "VEML7700":
        seen = {}
        for row in x.get("resolution_table", "").split(";"):
            f = [i.strip() for i in row.split(",")]
            if len(f) == 6 and f[0] == "x2": seen[int(f[2])] = float(f[5])
        for it, r in seen.items():
            c.append((f"res x2 {it}ms", f"veml7700_resolution(1,{ {100: 0, 200: 1, 400: 2, 800: 3}[it] })", r, 1e-5))
    return c

def host_gate(part, spec, root):
    cs = cases(part, spec); d = os.path.join(root, "host"); os.makedirs(d, exist_ok=True)
    body = "".join(f'  {{ double g={e}; bool ok=std::fabs(g-({w}))<={tol}; printf("%s {n}: got %g want %g\\n",ok?"PASS":"FAIL",g,(double)({w})); f+=!ok; }}\n' for n, e, w, tol in cs)
    open(f"{d}/t.cpp", "w").write(f'#include <cstdio>\n#include <cmath>\n#include "{part.lower()}_math.h"\nint main(){{int f=0;\n{body}  return f;}}\n')
    r = subprocess.run(cxx() + ["-std=c++17", "-Wall", f"-I{root}/lib/src", f"{d}/t.cpp", "-o", f"{d}/t"], capture_output=True, text=True)
    if r.returncode:
        # a missing contract function is a failure even for BME280
        return {"result": "COMPILE FAIL", "cases": len(cs), "log": r.stderr[:2500]}
    if not cs: return {"result": "UNPROVEN", "cases": 0, "log": "math header compiles on host; no datasheet example in the spec"}
    r = subprocess.run([f"{d}/t"], capture_output=True, text=True)
    return {"result": "PASS" if r.returncode == 0 else "FAIL", "cases": len(cs), "log": r.stdout[:2500]}

def pio_gate(part, root, lock=os.path.join(os.path.dirname(HERE), "..", "build", "verda", "pio.lock")):
    import fcntl
    d = os.path.join(root, "pio"); shutil.rmtree(d, ignore_errors=True); os.makedirs(d + "/src"); os.makedirs(d + "/lib")
    shutil.copytree(f"{root}/lib", f"{d}/lib/{part}", ignore=shutil.ignore_patterns("examples"))
    shutil.copy(f"{root}/lib/examples/Basic/Basic.ino", d + "/src/main.cpp")
    open(d + "/platformio.ini", "w").write("[env:esp32dev]\nplatform = espressif32\nboard = esp32dev\nframework = arduino\n")
    os.makedirs(os.path.dirname(lock), exist_ok=True)
    with open(lock, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)  # one PlatformIO at a time (first run downloads the toolchain)
        t = time.time(); r = subprocess.run(["pio", "run", "-d", d], capture_output=True, text=True)
    out = r.stdout + r.stderr; open(d + "/pio.log", "w").write(out)
    errs = [l for l in out.splitlines() if re.search(r"error|undefined reference", l, re.I)][:15]
    return {"compiled": r.returncode == 0, "seconds": round(time.time() - t, 1), "log": "\n".join(errs)[:3000]}

def gates(part, spec, root):
    h = host_gate(part, spec, root)
    p = pio_gate(part, root) if h["result"] != "COMPILE FAIL" or True else None
    return h, p

def ok(h, p): return h["result"] in ("PASS", "UNPROVEN") and p["compiled"]

def repair_prompt(h, p):
    s = "The gates found problems. Fix them and return ALL files again in the same format.\n"
    if h["result"] in ("COMPILE FAIL", "FAIL"): s += f"\nHost test ({h['result']}):\n{h['log']}\n"
    if not p["compiled"]: s += f"\nPlatformIO esp32dev compile errors:\n{p['log']}\n"
    return s

# ---------------------------------------------------------------- main
ABLATION = os.path.join("out", "verda-ablation")
NO_FEEDBACK = "the gate failed, try again"

def run(spec_path, model, repairs, out_root, effort, rep=1, feedback="counterexample", tag=None):
    spec = json.load(open(spec_path)); part = spec["part"]
    model_dir = model + (f"@{effort}" if effort else "")
    if tag is not None:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", tag):
            raise ValueError("--tag must contain only letters, digits, underscores or hyphens")
        if not all(re.fullmatch(r"[A-Za-z0-9_.@-]+", name) and name not in (".", "..") for name in (model_dir, part)):
            raise ValueError("invalid model, effort or part for tagged output")
        tag_dir = os.path.join(ABLATION, tag)
        out_root = os.path.join(tag_dir, "runs")
    root = os.path.join(out_root, model_dir, f"r{rep}", part)
    os.makedirs(root, exist_ok=tag is None)
    fs = FEWSHOT.get(part, FEWSHOT["default"])
    msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user_prompt(part, spec, fs)}]
    rec = {"part": part, "model": model, "effort": effort, "attempts": []}
    for attempt in range(1 + repairs):
        try: r = chat(model, msgs, effort)
        except Exception as e: rec["attempts"].append({"error": str(e)}); break
        open(f"{root}/raw_{attempt}.txt", "w").write(r["text"])
        files = parse_files(r["text"], part); a = {k: r[k] for k in ("seconds", "prompt_tokens", "completion_tokens", "reasoning_tokens", "usd", "finish")}
        missing = [f for f in REQUIRED(part) if f not in files]; a["missing_files"] = missing
        if missing:
            a.update(host={"result": "NO FILES", "log": ""}, pio={"compiled": False, "log": "missing " + ",".join(missing)}); rec["attempts"].append(a)
            if attempt < repairs: msgs += [{"role": "assistant", "content": r["text"][:6000]}, {"role": "user", "content": NO_FEEDBACK if feedback == "none" else f"Missing or unparsable files: {missing}. Return ALL files in the === FILE: === format."}]; continue
            break
        write_lib(f"{root}/lib", files)
        h, p = gates(part, spec, root); a.update(host=h, pio=p); rec["attempts"].append(a)
        if ok(h, p) or attempt == repairs: break
        msgs += [{"role": "assistant", "content": r["text"]}, {"role": "user", "content": NO_FEEDBACK if feedback == "none" else repair_prompt(h, p)}]
    last = rec["attempts"][-1]; first = rec["attempts"][0]
    good = lambda a: "host" in a and ok(a["host"], a["pio"])
    rec["summary"] = {"compiled": bool(last.get("pio", {}).get("compiled")), "host": last.get("host", {}).get("result", "ERROR"),
        "first_try_ok": good(first), "repaired": len(rec["attempts"]) > 1 and good(last) and not good(first), "repair_used": len(rec["attempts"]) > 1, "repair_calls": len(rec["attempts"]) - 1,
        "seconds": round(sum(a.get("seconds", 0) for a in rec["attempts"]), 1), "prompt_tokens": sum(a.get("prompt_tokens", 0) for a in rec["attempts"]),
        "completion_tokens": sum(a.get("completion_tokens", 0) for a in rec["attempts"]), "usd": round(sum(a.get("usd", 0) for a in rec["attempts"]), 5)}
    json.dump(rec, open(f"{root}/record.json", "w"), indent=1)
    return rec

if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("spec"); ap.add_argument("--model", required=True)
    ap.add_argument("--repairs", type=int, default=0, help="max repair calls"); ap.add_argument("--rep", type=int, default=1); ap.add_argument("--effort"); ap.add_argument("--out", default="build/verda/runs")
    ap.add_argument("--feedback", choices=("none", "counterexample"), default="counterexample")
    ap.add_argument("--tag", help="write run artifacts under out/verda-ablation/TAG")
    a = ap.parse_args(); rec = run(a.spec, a.model, a.repairs, a.out, a.effort, a.rep, a.feedback, a.tag)
    print(json.dumps({"part": rec["part"], "model": rec["model"], "effort": rec["effort"], **rec["summary"]}))
