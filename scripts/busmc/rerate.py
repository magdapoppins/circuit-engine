#!/usr/bin/env python3
"""Compare adjacent E24 pull-up choices and identify a median fixture board."""

import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import socket
import time

import cupy as cp
import numpy as np

from sweep import INPUTS, LINES, RC, bounds, corner, corners, draw_boards, profile, sweep

CANDIDATES = (2200, 3900, 4300, 4700)


def main():
    start = time.perf_counter()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=100_000_000, help="paired board draws per resistance")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("samples must be positive")

    raw = INPUTS.read_bytes()
    config = json.loads(raw)
    scenario = next(s for s in config["scenarios"] if s["id"] == "order_fixture")
    p = profile(config, scenario)
    tolerance = config["pullup"]["tolerance_fraction"]
    seed, batch = 29203, 1_000_000
    cp.get_default_memory_pool().set_limit(size=512 * 1024**2)
    # Median of the per-board maximum rise time, with the physical line's inputs retained for SPICE.
    median_seed, median_draws = 29231, 1_000_001
    median_start = time.perf_counter()
    v, r, c = draw_boards(np, np.random.default_rng(median_seed), p, median_draws)
    rise = RC * r * c
    k = median_draws // 2
    board = int(np.argpartition(rise.max(axis=0), k)[k])
    line = int(rise[:, board].argmax())
    median = corner(p, float(r[line, board]), float(c[line, board]), float(v[board]))
    median_seconds = time.perf_counter() - median_start

    sweep(cp, cp.random.default_rng(seed + 100), p, 65536, 65536)
    results = []
    for resistance in CANDIDATES:
        variant = {**p, "r": bounds(resistance, tolerance)}
        candidate_start = time.perf_counter()
        counts = sweep(cp, cp.random.default_rng(seed), variant, args.samples, batch)
        results.append({"nominal_ohm": resistance, "board_draws": args.samples, "counts": counts,
                        "corners": corners(variant), "wall_seconds": time.perf_counter() - candidate_start})

    receipt = {"finished_at": datetime.now().astimezone().isoformat(), "node": socket.gethostname(),
               "slurm_job_id": os.getenv("SLURM_JOB_ID"), "cpu": Path("/proc/cpuinfo").read_text().split("model name", 1)[1].split(":", 1)[1].splitlines()[0].strip(),
               "cpu_affinity_count": len(os.sched_getaffinity(0)),
               "gpu": cp.cuda.runtime.getDeviceProperties(0)["name"].decode(), "numpy": np.__version__, "cupy": cp.__version__,
               "input_sha256": hashlib.sha256(raw).hexdigest(), "paired_seed": seed, "batch": batch,
               "wall_seconds": time.perf_counter() - start,
               "median": {"seed": median_seed, "board_draws": median_draws, "line": LINES[line],
                          "method": "median of the larger of SDA and SCL rise time per sampled board", "wall_seconds": median_seconds},
               "scenarios": [{"id": scenario["id"], "corners": {"sampled_board_median": median}}],
               "candidates": results}
    args.output.parent.mkdir(exist_ok=True, parents=True)
    args.output.write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n")
    print(f"rerate: {args.samples:,} paired draws per candidate, {receipt['wall_seconds']:.3f}s: {args.output}")


if __name__ == "__main__":
    main()
