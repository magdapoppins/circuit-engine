import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { noteApiKit } from "@/lib/api-events";
import { kitLedger, kitOwner, releasedJob, sweepStaleKitJobs, withoutProviderCost } from "@/lib/kit/billing";
import { markKitJobDelivered, readKitJob } from "@/lib/kit/job";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The kit job: running (progress lines, the gate parts decided so far), done (proven true/false and the kit), or
 * error. `ledger` is this run's debit and, when it was not proven, its reversal. The driver files and the atopile
 * source are whole when the debit stayed (`files_released`); a run that was not proven carries the facts, the
 * reason and a short excerpt of the failing draft.
 */
export const GET = (request: Request, context: { params: Promise<{ id: string }> }) =>
  observeApi("GET /api/v1/kit/{id}", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { id } = await context.params;
    await sweepStaleKitJobs();
    const job = readKitJob(id);
    if (!job || kitOwner(id) !== customer.id) return apiError(404, "not_found", "No kit job with this id.");
    if (job.status !== "running") markKitJobDelivered(id);
    const { job: view, files_released } = releasedJob(job, customer.id);
    const ledger = kitLedger(id);
    noteApiKit(job.id, job.status, job.proven, ledger.reversed);
    return Response.json({ job: withoutProviderCost(view), ledger, files_released });
  });
