#!/usr/bin/env python3
"""Bounded-batch I²C RC Monte Carlo. One draw = both lines of one hypothetical board."""

import argparse
from datetime import datetime
import hashlib
import json
from math import log
import os
from pathlib import Path
import platform
import socket
import time

RC = log(0.7 / 0.3) / 1000  # ohm × pF -> ns
LINES = ("SDA", "SCL")
INPUTS = Path(__file__).with_name("inputs.json")


def bounds(nominal, tolerance):
    return [nominal * (1 - tolerance), nominal * (1 + tolerance)]


def mean(interval):
    return sum(interval) / 2


def variance(interval):
    return (interval[1] - interval[0]) ** 2 / 12


def profile(config, scenario):
    pullup, rail, trace = (config[key] for key in ("pullup", "rail", "trace"))
    return {
        "r": bounds(pullup["nominal_ohm"], pullup["tolerance_fraction"]),
        "v": bounds(rail["nominal_v"], rail["tolerance_fraction"]),
        "length": trace["length_cm_range"],
        "density": trace["pf_per_cm_range"],
        "pins": {part: [config["parts"][part]["cap_typ_pf"] * scale
                         for scale in trace["pin_typical_range_multiplier"]] for part in scenario["parts"]},
        "devices": {part: config["parts"][part] for part in scenario["parts"]},
        "i2c": config["i2c"],
    }


def thresholds(p):
    # All endpoints share VDD, so a released line tends to VDD in this ideal model.
    return (min(part["vil_max_vdd"] for part in p["devices"].values()),
            max(part["vih_min_vdd"] for part in p["devices"].values()))


def cap(p, offset):
    return p["length"][offset] * p["density"][offset] + sum(x[offset] for x in p["pins"].values())


def corner(p, r, c, v):
    vil, vih = thresholds(p)
    loads = {name: 1000 * (v - part["sink"]["vol_v"]) / r for name, part in p["devices"].items()}
    return {
        "resistance_ohm": r, "capacitance_pf": c, "rail_v": v,
        "rise_ns": RC * r * c,
        "receiver_threshold_window_ns": log((1 - vil) / (1 - vih)) * r * c / 1000,
        "receiver_vil_max_v": vil * v, "receiver_vih_min_v": vih * v,
        "load_ma_at_0_4_v": 1000 * (v - p["i2c"]["vol_v"]) / r,
        "load_ma_at_device_test_vol": loads,
    }


def corners(p):
    r_min, r_max = p["r"]
    v_min, v_max = p["v"]
    c_nominal = mean(p["length"]) * mean(p["density"]) + sum(map(mean, p["pins"].values()))
    # Extremes are exact for the bounded monotone model, not sample extrema.
    return {
        "min_rise": corner(p, r_min, cap(p, 0), v_min),
        "nominal": corner(p, mean(p["r"]), c_nominal, mean(p["v"])),
        "max_rise": corner(p, r_max, cap(p, 1), v_max),
        "max_sink_load": corner(p, r_min, c_nominal, v_max),
    }


def sensitivity(p):
    """Exact first-order variance shares of the single-line independent-input R*C model."""
    r, length, density = (p[key] for key in ("r", "length", "density"))
    mu_c = mean(length) * mean(density) + sum(map(mean, p["pins"].values()))
    interaction_cap = variance(length) * variance(density)
    cap_terms = {
        "trace_length": mean(density) ** 2 * variance(length),
        "trace_capacitance_per_cm": mean(length) ** 2 * variance(density),
        **{f"{name}_pin": variance(v) for name, v in p["pins"].items()},
    }
    var_c = sum(cap_terms.values()) + interaction_cap
    terms = {"pullup_resistance": variance(r) * mu_c ** 2,
             **{k: mean(r) ** 2 * v for k, v in cap_terms.items()}, "rail_voltage": 0.0,
             "interactions": mean(r) ** 2 * interaction_cap + variance(r) * var_c}
    total = sum(terms.values())
    return {k: v / total for k, v in terms.items()}


def draw_boards(xp, rng, p, n):
    def draw(interval, shape):
        lo, hi = interval
        return lo + (hi - lo) * rng.random(shape, dtype=xp.float32)

    # First dimension is the physical line; each draw corresponds to the same board index.
    v = draw(p["v"], n)
    density = draw(p["density"], n)
    r = draw(p["r"], (2, n))
    c = draw(p["length"], (2, n)) * density
    for pin in p["pins"].values():
        c += draw(pin, (2, n))
    return v, r, c


def sweep(xp, rng, p, samples, batch):
    modes = p["i2c"]["modes"]
    names = [name for mode in modes for name in (f"{mode['id']}_rise", f"{mode['id']}_rise_and_load")]
    names += [f"{name}_load_at_test_point" for name in p["devices"]]
    totals = xp.zeros(len(names), dtype=xp.int64)
    vil, vih = thresholds(p)

    for start in range(0, samples, batch):
        n = min(batch, samples - start)
        v, r, c = draw_boards(xp, rng, p, n)
        rise = RC * r * c
        i_spec = 1000 * (v - p["i2c"]["vol_v"]) / r
        # Check each driver's own load at its stated test point, and level compatibility
        # at that VOL. The MCU check is typical at a different VOL, NOT a loaded VOL bound.
        device_ok = xp.ones(n, dtype=bool)
        device_counts = []
        for part in p["devices"].values():
            sink = part["sink"]
            r_driver = r if sink["lines"] == list(LINES) else r[LINES.index(sink["lines"][0])]
            load = 1000 * (v - sink["vol_v"]) / r_driver
            ok = (load <= sink["ma"]) & (sink["vol_v"] <= vil * v) & (v >= vih * v)
            if load.ndim == 2:
                ok = ok.all(axis=0)
            device_ok &= ok
            device_counts.append(xp.count_nonzero(ok))

        counts = []
        for mode in modes:
            edge_ok = ((rise >= mode["rise_min_ns"]) & (rise <= mode["rise_max_ns"])).all(axis=0)
            load_ok = ((i_spec <= mode["sink_ma_at_spec_vol"]) & (c <= mode["line_cap_max_pf"])).all(axis=0)
            counts.extend([xp.count_nonzero(edge_ok), xp.count_nonzero(edge_ok & load_ok & device_ok)])
        totals += xp.stack(counts + device_counts)
    return dict(zip(names, totals.tolist(), strict=True))


def main():
    started = time.perf_counter()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=("numpy", "cupy"), required=True)
    parser.add_argument("--samples", type=int, default=100_000_000, help="board draws per scenario")
    parser.add_argument("--batch", type=int, default=1_000_000)
    parser.add_argument("--seed", type=int, default=29203)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.samples < 1 or not 1 <= args.batch <= 2_000_000 or args.seed < 0:
        parser.error("samples must be positive, batch in [1, 2000000], and seed non-negative")
    module_load_start = time.perf_counter()
    gpu = None
    if args.backend == "cupy":
        import cupy as xp

        xp.get_default_memory_pool().set_limit(size=512 * 1024**2)
        hardware = xp.cuda.runtime.getDeviceProperties(0)
        gpu = {"name": hardware["name"].decode(), "vram_bytes": hardware["totalGlobalMem"],
               "cuda_driver": xp.cuda.runtime.driverGetVersion(), "cuda_runtime": xp.cuda.runtime.runtimeGetVersion(),
               "pool_limit_bytes": xp.get_default_memory_pool().get_limit()}
    else:
        import numpy as xp

    module_seconds = time.perf_counter() - module_load_start
    data = INPUTS.read_bytes()
    config = json.loads(data)
    cpu = next((line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines()
                if line.startswith("model name")), platform.processor())
    runs = []
    for i, scenario in enumerate(config["scenarios"]):
        p = profile(config, scenario)
        warmup = min(65536, args.samples, args.batch)
        warm_start = time.perf_counter()
        sweep(xp, xp.random.default_rng(args.seed + 100 + i), p, warmup, warmup)
        warmup_seconds = time.perf_counter() - warm_start
        start = time.perf_counter()
        seed = args.seed + i
        counts = sweep(xp, xp.random.default_rng(seed), p, args.samples, args.batch)
        wall_seconds = time.perf_counter() - start  # GPU synchronized by totals.tolist()
        pins = sum(map(mean, p["pins"].values()))
        runs.append({"id": scenario["id"], "board_draws": args.samples, "warmup_board_draws": warmup,
                     "warmup_seconds": warmup_seconds, "wall_seconds": wall_seconds, "seed": seed,
                     "counts": counts, "corners": corners(p), "rise_variance_shares": sensitivity(p),
                     "fixed_route_ns_at_nominal_parts": {str(cm): RC * mean(p["r"]) * (pins + cm * mean(p["density"]))
                                                         for cm in (5, 15, 30)}})
    receipt = {"version": 1, "finished_at": datetime.now().astimezone().isoformat(), "node": socket.gethostname(),
               "cpu": cpu, "cpu_affinity_count": len(os.sched_getaffinity(0)), "gpu": gpu,
               "slurm_job_id": os.getenv("SLURM_JOB_ID"), "python": platform.python_version(),
               "backend": args.backend, "backend_version": xp.__version__, "dtype": "float32",
               "rng": "CuPy default_rng (XORWOW)" if gpu else "NumPy default_rng (PCG64)",
               "batch": args.batch, "input_sha256": hashlib.sha256(data).hexdigest(),
               "batch_pool_reserved_bytes": xp.get_default_memory_pool().total_bytes() if gpu else None,
               "module_seconds": module_seconds, "wall_seconds": time.perf_counter() - started, "scenarios": runs}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n")
    print(f"{args.backend}: {args.samples:,} board draws per scenario, {receipt['wall_seconds']:.3f}s: {args.output}")


if __name__ == "__main__":
    main()
