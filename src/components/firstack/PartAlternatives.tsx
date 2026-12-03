"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Alternative } from "@/lib/library/interchange";
import { PartStatusBadge } from "./PartStatusBadge";

interface AlternativesResponse {
  mpn: string;
  basis: string;
  alternatives: Alternative[];
}

export interface PartAlternativesProps {
  mpn: string;
  apiKey: string;
  /** Optional preloaded alternatives for static rendering or tests. */
  initial?: AlternativesResponse | null;
}

type LoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; data: AlternativesResponse }
  | { kind: "error"; message: string };

/** Surfaces stored datasheet-fact alternatives (GET /api/v1/parts/:mpn/alternatives, no external offers) on a library part page. */
export function PartAlternatives({ mpn, apiKey, initial = null }: PartAlternativesProps) {
  const [state, setState] = useState<LoadState>(initial ? { kind: "ready", data: initial } : { kind: "idle" });

  useEffect(() => {
    if (initial || !apiKey) return;
    const controller = new AbortController();
    const load = async () => {
      setState({ kind: "loading" });
      try {
        const response = await fetch(`/api/v1/parts/${encodeURIComponent(mpn)}/alternatives`, {
          headers: { "x-api-key": apiKey },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as AlternativesResponse;
        if (!controller.signal.aborted) setState({ kind: "ready", data });
      } catch (error) {
        if (!controller.signal.aborted) {
          setState({ kind: "error", message: error instanceof Error ? error.message : "Could not load alternatives" });
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [mpn, apiKey, initial]);

  return (
    <section id="alternatives" className="fa-alternatives">
      <h2>Compatible alternatives</h2>
      {!initial && !apiKey ? (
        <p className="fa-note">
          Enter your Circuit Engine API key above to compare stored datasheet-fact alternatives in this category (no credits charged).
        </p>
      ) : state.kind === "loading" ? (
        <p className="fa-note" role="status">Comparing stored datasheet facts…</p>
      ) : state.kind === "error" ? (
        <p className="fa-note" role="status">Could not load compatible alternatives ({state.message}).</p>
      ) : state.kind === "ready" ? (
        <>
          <p className="fa-note">{state.data.basis}</p>
          {state.data.alternatives.length === 0 ? (
            <p className="fa-empty">No other stored parts in this category share a compatible bus and measurement yet.</p>
          ) : (
            <table className="fa-runs fa-alt-table">
              <thead>
                <tr>
                  <th scope="col">Part</th>
                  <th scope="col">Fit level</th>
                  <th scope="col">Library status</th>
                  <th scope="col">Fact checks</th>
                </tr>
              </thead>
              <tbody>
                {state.data.alternatives.map((alt) => (
                  <tr key={alt.mpn}>
                    <th scope="row">
                      <Link href={`/library/${encodeURIComponent(alt.mpn)}`}>{alt.mpn}</Link>
                      {alt.maker ? <small>{alt.maker}</small> : null}
                    </th>
                    <td>
                      <span className="fa-alt-level" data-level={alt.level}>{alt.level}</span>
                    </td>
                    <td>
                      <PartStatusBadge status={alt.status} />
                    </td>
                    <td>
                      <ul className="fa-alt-checks">
                        {alt.checks.map((check) => (
                          <li key={check.name} data-result={check.result} title={check.detail}>
                            <b>{check.name}</b>: {check.result}
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}
    </section>
  );
}
