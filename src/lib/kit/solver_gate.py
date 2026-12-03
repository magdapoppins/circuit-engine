"""Runs atopile's own open-source build stages up to 'Verify electrical design', then its symbolic
constraint solver locally (the step that `ato build` only reaches inside the sign-in-gated part picker).
Run with atopile's interpreter: <uv tool dir>/atopile/bin/python solver_gate.py PROJECT_DIR ENTRY(file.ato:Module)
Prints one JSON line. Credit: atopile (MIT)."""
import sys, json, os, time, logging
proj, entry = sys.argv[1], sys.argv[2]
os.chdir(proj)
logging.disable(logging.CRITICAL)
out = {"entry": entry, "stages": [], "solver": None, "error": None}
t = time.time()
try:
    from atopile.config import config
    from atopile.build_steps import muster, BuildStepContext
    config.apply_options(entry=entry, working_dir=proj)
    with config.select_build("default"):
        ctx = BuildStepContext(build=None, app=None)
        for target in muster.select({"post-instantiation-design-check"}):
            target(ctx); out["stages"].append(target.name)
        app = ctx.require_app()
        try:
            import faebryk.library._F as F
            params = F.Parameters.is_parameter.bind_typegraph(app.tg).get_instances(g=app.g)
            import faebryk.core.node as fabll, re
            def nm(p):
                try: return fabll.Traits(p).get_obj_raw().get_full_name()
                except BaseException as e: return "?" + type(e).__name__
            # only the quantities the generator constrains; solving every library parameter trips on unbounded max_power sums
            params = [p for p in params if re.search(r"\.(voltage|capacitance|resistance|inductance)$", nm(p))]
            out["parameters"] = len(params)
            ctx.require_solver().simplify_for(*params)
            out["solver"] = "ok"
        except BaseException as e:
            out["solver"] = "contradiction"; out["error"] = (type(e).__name__ + ": " + str(e))[:600]
except BaseException as e:
    out["error"] = (type(e).__name__ + ": " + str(e))[:600]
out["seconds"] = round(time.time() - t, 2)
logging.disable(logging.NOTSET)
print("GATE " + json.dumps(out))
