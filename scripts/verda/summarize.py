#!/usr/bin/env python3 -I
"""Per-model aggregate from build/verda/results*.json (written by eval.py).  python3 -I scripts/verda/summarize.py build/verda/results.json [...]"""
import json, sys, collections
rows = [r for f in sys.argv[1:] for r in json.load(open(f))]
g = collections.defaultdict(list)
for r in rows: g[(r["model"] + ("@" + r["effort"] if r.get("effort") else ""))].append(r)
print("| model | runs | first try ok | ok after repair (<=2) | never ok | median s | mean USD/driver (incl. repairs) | mean out tokens |\n|---|---|---|---|---|---|---|---|")
for m, rs in g.items():
    rs = [r for r in rs if "error" not in r]; n = len(rs); f = sum(r["first_try_ok"] for r in rs); fixed = sum(r["repaired"] for r in rs)
    s = sorted(r["seconds"] for r in rs)
    print(f"| {m} | {n} | {f}/{n} | {f + fixed}/{n} | {n - f - fixed} | {s[n // 2]} | ${sum(r['usd'] for r in rs) / n:.4f} | {sum(r['completion_tokens'] for r in rs) // n} |")
print("\nBy sensor (first try ok / after repair), per model:")
for m, rs in g.items():
    c = collections.defaultdict(lambda: [0, 0, 0])
    for r in rs:
        if "error" in r: continue
        c[r["part"]][0] += 1; c[r["part"]][1] += r["first_try_ok"]; c[r["part"]][2] += r["first_try_ok"] or r["repaired"]
    print(m, {p: f"{v[1]}/{v[0]} -> {v[2]}/{v[0]}" for p, v in c.items()})
