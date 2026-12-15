import { db } from "@/db/client";
import { clientIpInfo, json } from "@/lib/http";
import { servAvailable } from "@/services/serv";
import { getSigner, isDevSigner } from "@/receipts/signer";
import { codeCommit, env } from "@/lib/env";
import { secretsEncrypted } from "@/lib/secrets";
import { anchorStatus } from "@/services/anchor";
import { demoStatus } from "@/services/demo";

const GRAPH_VARS = { locate: "SERV_GRAPH_LOCATE_ID", extract: "SERV_GRAPH_EXTRACT_ID", classify: "SERV_GRAPH_CLASSIFY_ID" } as const;
type Site = keyof typeof GRAPH_VARS;

/** Which call sites run on a SERV graph. Only a short prefix of each id is shown. */
function servGraphs(warnings: string[]) {
  const e = env();
  const out = {} as Record<Site, { configured: boolean; id_prefix: string | null }>;
  for (const site of Object.keys(GRAPH_VARS) as Site[]) {
    const name = GRAPH_VARS[site];
    const id = e[name];
    out[site] = { configured: Boolean(id), id_prefix: id ? `${id.slice(0, 7)}…` : null };
    if (!id && process.env[name]?.trim()) warnings.push(`${name} is set but is not a gr_ id; ${site} uses the direct SERV route`);
  }
  return out;
}

/** Share of graph-routed SERV calls in the last 24 h whose graph failed and fell back to the direct route. */
async function graphFallbackRate(warnings: string[]) {
  // serv_calls stores a graph answer under its gr_ id and a failed graph as "<model> (graph gr_… fell back)"
  // (modelIdFor in src/services/serv.ts). The created_at index bounds the scan to one day.
  const [r] = await db()<{ graph: number; fallback: number }[]>`
    select count(*) filter (where left(model_id, 3) = 'gr_')::int as graph,
           count(*) filter (where model_id like '% (graph gr_% fell back)')::int as fallback
    from serv_calls where created_at > now() - interval '24 hours'`;
  const total = r.graph + r.fallback;
  const rate = total ? Number((r.fallback / total).toFixed(3)) : null;
  if (rate !== null && rate >= 0.5) warnings.push(`${r.fallback} of ${total} graph calls fell back to the direct route in the last 24 h`);
  return { window_hours: 24, graph_calls: r.graph, fallbacks: r.fallback, rate };
}

/** The worker's last finished tick (scripts/worker.ts records it after every tick). */
async function workerStatus(warnings: string[]) {
  const [h] = await db()<{ at: Date; detail: { interval_s?: number; ok?: boolean } | null }[]>`select at, detail from kept_heartbeats where name = 'worker'`;
  if (!h) {
    warnings.push("no worker heartbeat recorded");
    return { last_tick_at: null, stale: true };
  }
  const given = Number(h.detail?.interval_s);
  const interval = given > 0 ? given : env().KEPT_TICK_SECONDS;
  const staleAfterS = Math.max(300, 3 * interval);
  const stale = Date.now() - h.at.getTime() > staleAfterS * 1000;
  if (stale) warnings.push(`the worker has not finished a tick for over ${staleAfterS} s`);
  if (h.detail?.ok === false) warnings.push("the worker's last tick failed");
  return { last_tick_at: h.at.toISOString(), stale, stale_after_s: staleAfterS, last_tick_ok: h.detail?.ok ?? null };
}

async function migrationStatus() {
  const [m] = await db()<{ name: string }[]>`select name from schema_migrations order by name desc limit 1`;
  return { latest: m?.name ?? null };
}

/**
 * Liveness and configuration. `status` stays "ok" (200) whenever the database answers, and
 * "degraded" (503) when it does not, so monitors keyed on it keep working; anything else worth a
 * look is listed in `warnings`.
 */
export async function GET(req: Request) {
  let database = "ok";
  try {
    await db()`select 1`;
  } catch {
    database = "unavailable";
  }
  const warnings: string[] = [];
  const signer = getSigner().address;
  const up = database === "ok";
  const [anchoring, demo, fallback, worker, migration] = up
    ? await Promise.all([
        anchorStatus().catch(() => null),
        demoStatus(),
        graphFallbackRate(warnings).catch(() => null),
        workerStatus(warnings).catch(() => ({ last_tick_at: null, stale: true })),
        migrationStatus().catch(() => ({ latest: null })),
      ])
    : [null, null, null, null, null];
  return json(
    {
      status: up ? "ok" : "degraded",
      database,
      serv: servAvailable() ? "configured" : "paused",
      serv_graphs: servGraphs(warnings),
      graph_fallback_rate: fallback,
      worker,
      migration,
      signer,
      dev_signer: isDevSigner(signer),
      secrets_encrypted_at_rest: secretsEncrypted(),
      anchoring,
      live_demo: demo ? { stage: demo.stage, chain_id: demo.chain_id, token: demo.token, commitment_id: demo.commitment_id ?? null } : { stage: "not started" },
      client_ip_source: clientIpInfo(req).source,
      commit: codeCommit(),
      warnings,
    },
    { status: up ? 200 : 503 },
  );
}
