#!/usr/bin/env python3 -I
"""Runs codegen.py for every spec x model (LLM calls in parallel, PlatformIO serialized by a lock) and writes build/verda/results.md.
  python3 -I scripts/verda/eval.py [--repairs 2] [--repeats 3] [--models glm-5-4,deepseek-4-1-flash-1017] [--parts SHT40,...] [--effort kimi-k3-1-pro=low]"""
import argparse, json, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
HERE = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser(); ap.add_argument("--repairs", type=int, default=0); ap.add_argument("--repeats", type=int, default=1)
ap.add_argument("--models", default="deepseek-4-1-flash-1017,glm-5-4,kimi-k3-1-pro"); ap.add_argument("--parts", default="SHT40,BME280,TMP117,VEML7700,INA219")
ap.add_argument("--effort", default="kimi-k3-1-pro=low", help="model=effort,model=effort"); ap.add_argument("--out", default="build/verda/runs"); ap.add_argument("--tag", default="results", help="report basename, or new directory under out/verda-ablation with explicit --feedback")
ap.add_argument("--feedback", choices=("none", "counterexample"), help="repair feedback (default: counterexample); enable tagged ablation output")
a = ap.parse_args(); eff = dict(x.split("=") for x in a.effort.split(",") if x)
if a.feedback is not None:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", a.tag):
        ap.error("--tag must contain only letters, digits, underscores or hyphens")
    report_dir = os.path.join("out", "verda-ablation", a.tag)
    try:
        os.makedirs(report_dir)
    except FileExistsError:
        ap.error(f"tag output already exists: {report_dir}")
else:
    report_dir = os.path.join(a.out, "..")
jobs = [(p, m, k) for k in range(1, a.repeats + 1) for m in a.models.split(",") for p in a.parts.split(",")]
if a.feedback is not None:
    jobs = list(dict.fromkeys(jobs))
def go(j):
    p, m, k = j; cmd = [sys.executable, "-I", f"{HERE}/codegen.py", f"{HERE}/specs/{p}.json", "--model", m, "--out", a.out] + (["--repairs", str(a.repairs), "--rep", str(k)]) + (["--effort", eff[m]] if m in eff else [])
    if a.feedback is not None: cmd += ["--feedback", a.feedback, "--tag", a.tag]
    r = subprocess.run(cmd, capture_output=True, text=True)
    try: return {**json.loads(r.stdout.strip().splitlines()[-1]), "rep": k, "effort": eff.get(m)}
    except Exception: return {"part": p, "model": m, "rep": k, "error": (r.stdout + r.stderr)[-400:]}
with ThreadPoolExecutor(4) as ex: rows = list(ex.map(go, jobs))
L = ["| model | sensor | run | compiled | host test | first try ok | repair | s | tokens in/out | USD |", "|---|---|---|---|---|---|---|---|---|---|"]
for r in rows:
    if "error" in r: L.append(f"| {r['model']} | {r['part']} | {r['rep']} | ERROR {r['error'][:80]!r} | | | | | | |"); continue
    L.append(f"| {r['model']} | {r['part']} | {r['rep']} | {'yes' if r['compiled'] else 'no'} | {r['host']} | {'yes' if r['first_try_ok'] else 'no'} | {'fixed' if r['repaired'] else ('tried ' + str(r['repair_calls']) if r['repair_used'] else '-')} | {r['seconds']} | {r['prompt_tokens']}/{r['completion_tokens']} | {r['usd']:.4f} |")
report_name = "results" if a.feedback is not None else a.tag
open(os.path.join(report_dir, report_name + ".md"), "w").write("\n".join(L) + "\n"); json.dump(rows, open(os.path.join(report_dir, report_name + ".json"), "w"), indent=1); print("\n".join(L))
