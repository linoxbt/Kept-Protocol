import { db, type Sql } from "@/db/client";
import { env } from "@/lib/env";
import { newId } from "@/lib/ids";
import type { BudgetHold, CallRecord } from "@/extraction/pipeline";
import { graphIdsFromEnv, GraphRoutingClient } from "@/serv/graph";
import { estimateCostUsd, featureMultiplier, OpenServClient, ServError, worstCaseCostUsd, type Route, type ServClient, type ServRequest } from "@/serv/client";
import { graphPromptFor } from "@/serv/graph-prompts";

/** Serialises budget reservations across every web and worker process. */
const BUDGET_LOCK = 0x4b45505442; // "KEPTB"
/** A hold older than this belongs to a crashed process and no longer counts. */
const HOLD_TTL_MINUTES = 15;

let override: ServClient | null = null;
let live: ServClient | null = null;

/** Tests and the Grifter offline mode inject a recorded client. */
export function setServClient(client: ServClient | null): void {
  override = client;
}

export function servClient(): ServClient | null {
  if (override) return override;
  const key = env().SERV_API_KEY;
  if (!key) return null;
  if (!live) {
    const direct = new OpenServClient(key, env().SERV_BASE_URL);
    const graphs = graphIdsFromEnv();
    live = Object.keys(graphs).length ? new GraphRoutingClient(direct, graphs, key, env().SERV_BASE_URL) : direct;
  }
  return live;
}

export function servAvailable(): boolean {
  return servClient() !== null;
}

export async function spentTodayUsd(sql: Sql = db()): Promise<number> {
  const [r] = await sql<{ total: string | null }[]>`select sum(est_cost_usd)::text as total from serv_calls where created_at >= date_trunc('day', now())`;
  return Number(r?.total ?? 0);
}

function budgetError(committed: number): ServError {
  return new ServError(`daily SERV budget reached ($${committed.toFixed(2)} of $${env().SERV_DAILY_BUDGET_USD})`, "budget");
}

/** Cheap early refusal before an extraction starts; reserveServCall is the real guard. */
export async function assertBudget(sql: Sql = db()): Promise<void> {
  const spent = await spentTodayUsd(sql);
  if (spent >= env().SERV_DAILY_BUDGET_USD) throw budgetError(spent);
}

/**
 * Reserves one attempt's worst-case cost on a route before it is sent. Every physical attempt (a
 * graph run, its retry, the direct fallback, a transport retry) takes its own hold, so a call that
 * retries or falls back cannot spend more than it held. Under one advisory lock shared by every
 * process, today's metered spend plus live holds plus this attempt must fit the daily budget, so
 * concurrent extractions cannot overshoot it together. Unpriced models are refused outright.
 */
export async function reserveServCall(req: ServRequest, sql: Sql = db(), route: Route = "direct"): Promise<BudgetHold> {
  const amountUsd = worstCaseCostUsd(req, route);
  if (amountUsd === null) throw new ServError(`no price is configured for model ${req.model}; Kept will not call a model it cannot budget for`, "not_configured");
  const id = newId("ksh");
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${BUDGET_LOCK})`;
    await tx`delete from serv_budget_holds where created_at < now() - make_interval(mins => ${HOLD_TTL_MINUTES})`;
    const [r] = await tx<{ committed: string }[]>`
      select (coalesce((select sum(est_cost_usd) from serv_calls where created_at >= date_trunc('day', now())), 0)
            + coalesce((select sum(amount_usd) from serv_budget_holds), 0))::text as committed`;
    const committed = Number(r.committed);
    if (committed + amountUsd > env().SERV_DAILY_BUDGET_USD) throw budgetError(committed);
    await tx`insert into serv_budget_holds (id, amount_usd) values (${id}, ${amountUsd})`;
  });
  return { id, amountUsd };
}

/** What one metered call costs and where it ran. Pure; exported for tests. */
export interface MeterRow {
  cost: number;
  modelId: string;
  promptVersion: string;
  promptSha256: string;
  route: Route | null;
  graphId: string | null;
  graphError: string | null;
  /** serv_* tools that actually ran on the route that answered (a graph runs none). */
  servTools: number;
  attempts: number;
  retries: number;
  holdIds: string[];
}

/**
 * Charges each physical attempt. The attempt that answered is charged its usage at its route's
 * rate (a graph: no tools multiplier); every other attempt that SERV may have billed (it failed or
 * timed out after being sent) is charged the worst case held for it; a 429 is charged nothing.
 * Callers that do not record attempts fall back to one hold plus retries charged at the worst case.
 */
export function meterRow(rec: CallRecord): MeterRow {
  const r = rec.response;
  const route: Route | null = r?.route ?? rec.route ?? null;
  const graphId = r?.graphId ?? rec.graphId ?? null;
  const graphError = r?.graphError ?? rec.graphError ?? null;
  const servTools = r?.servTools ?? (route === "graph" ? 0 : rec.servTools);
  const usageCost = (usage: NonNullable<typeof r>["usage"]) => estimateCostUsd(rec.model, usage, featureMultiplier(rec.model, servTools, route ?? "direct"));
  const attempts = rec.attempts ?? [];
  let cost: number;
  if (attempts.length) {
    const answered = r ? attempts.findLastIndex((a) => a.ok) : -1;
    cost = attempts.reduce((sum, a, i) => {
      if (i === answered && r?.usage) return sum + usageCost(r.usage);
      return sum + (a.billed ? (a.hold?.amountUsd ?? 0) : 0);
    }, 0);
  } else {
    const worst = rec.hold?.amountUsd ?? 0;
    const retries = r?.retries ?? 0;
    cost = r?.usage ? usageCost(r.usage) + worst * retries : worst * (1 + retries);
  }
  const graphAnswered = route === "graph" && graphId;
  const prompt = graphAnswered ? (r?.graphPrompt ?? graphPromptFor(rec.callSite, graphId)) : { version: rec.promptVersion, sha256: rec.promptSha256 };
  return {
    cost,
    modelId: modelIdFor({ model: rec.model, response: r, route: route ?? undefined, graphId: graphId ?? undefined }),
    promptVersion: prompt.version,
    promptSha256: prompt.sha256,
    route,
    graphId,
    graphError: graphError ? graphError.slice(0, 1000) : null,
    servTools,
    attempts: attempts.length || 1 + (r?.retries ?? 0),
    retries: r?.retries ?? Math.max(0, attempts.length - 1),
    holdIds: [rec.hold?.id, ...attempts.map((a) => a.hold?.id)].filter((id): id is string => !!id),
  };
}

/**
 * Records one call and releases its holds in the same statement. A call that failed or timed out
 * may still have been billed, so each attempt that may have run is charged its reserved worst case
 * rather than $0.
 */
export function meterFor(extractionId: string | null, sql: Sql = db()) {
  return async (rec: CallRecord) => {
    const m = meterRow(rec);
    await sql`
      with released as (delete from serv_budget_holds where id = any(${m.holdIds}::text[]))
      insert into serv_calls (id, extraction_id, call_site, model_id, prompt_version, prompt_sha256, input_tokens, output_tokens, latency_ms, retries, outcome, error, est_cost_usd,
                              route, graph_id, graph_error, serv_tools, attempts)
      values (${newId("ksv")}, ${extractionId}, ${rec.callSite}, ${m.modelId}, ${m.promptVersion}, ${m.promptSha256},
              ${rec.response?.usage?.input_tokens ?? null}, ${rec.response?.usage?.output_tokens ?? null}, ${rec.response?.latencyMs ?? null},
              ${m.retries}, ${rec.outcome}, ${rec.error ?? null}, ${m.cost},
              ${m.route}, ${m.graphId}, ${m.graphError}, ${m.servTools}, ${m.attempts})`;
  };
}

/**
 * The model_id stored for a call. A graph answer is stored under its `gr_` id, and a call whose
 * graph failed is stored as "<model> (graph gr_… fell back)", so the status page can count how
 * many calls Graph Sharding actually served. The graph's own prompt version and the fallback reason
 * are stored in their own columns (migration 014).
 */
export function modelIdFor(rec: Pick<CallRecord, "model" | "response"> & { route?: Route; graphId?: string }): string {
  const route = rec.response?.route ?? rec.route;
  const graphId = rec.response?.graphId ?? rec.graphId;
  if (rec.response && route === "graph" && graphId) return graphId;
  if (graphId) return `${rec.model} (graph ${graphId} fell back)`;
  return rec.model;
}

/** Pipeline dependencies that meter every call and enforce the daily budget per call. */
export function budgetedDeps(extractionId: string | null, sql: Sql = db()) {
  return { meter: meterFor(extractionId, sql), reserve: (req: ServRequest, route?: Route) => reserveServCall(req, sql, route) };
}

export interface ServRoute {
  call_site: string;
  /** "graph" when a SERV Graph Sharding graph answered, "fallback" when its run failed, "direct" otherwise. */
  route: "graph" | "fallback" | "direct";
  /** The graph id that answered or failed, when there is one. */
  graph_id: string | null;
  model: string;
  calls: number;
}

/** Which SERV route answered each step of one extraction, read from its metered calls. */
export async function servRoutesFor(extractionId: string, sql: Sql = db()): Promise<ServRoute[]> {
  const rows = await sql<{ call_site: string; model_id: string; calls: number }[]>`
    select call_site, model_id, count(*)::int as calls from serv_calls where extraction_id = ${extractionId}
    group by call_site, model_id order by min(created_at)`;
  return rows.map(routeOf);
}

/** Reads the route back out of a stored model_id (see modelIdFor). Exported for tests. */
export function routeOf(r: { call_site: string; model_id: string; calls: number }): ServRoute {
  if (r.model_id.startsWith("gr_")) return { call_site: r.call_site, route: "graph", graph_id: r.model_id, model: r.model_id, calls: r.calls };
  const m = r.model_id.match(/^(.*) \(graph (gr_[A-Za-z0-9_-]+) fell back\)$/);
  if (m) return { call_site: r.call_site, route: "fallback", graph_id: m[2], model: m[1], calls: r.calls };
  return { call_site: r.call_site, route: "direct", graph_id: null, model: r.model_id, calls: r.calls };
}


export interface ServStats {
  calls: number;
  commitments: number;
  perCommitment: number;
  costUsd: number;
  byCallSite: { call_site: string; calls: number }[];
  /** Calls answered by a SERV Graph Sharding graph, per graph id. */
  byGraph: { graph_id: string; call_site: string; calls: number }[];
}

export async function servStats(sql: Sql = db()): Promise<ServStats> {
  const [[t], [c], sites, graphs] = await Promise.all([
    sql<{ calls: number; cost: string | null }[]>`select count(*)::int as calls, sum(est_cost_usd)::text as cost from serv_calls`,
    sql<{ n: number }[]>`select count(*)::int as n from commitments`,
    sql<{ call_site: string; calls: number }[]>`select call_site, count(*)::int as calls from serv_calls group by call_site order by call_site`,
    sql<{ graph_id: string; call_site: string; calls: number }[]>`select model_id as graph_id, call_site, count(*)::int as calls from serv_calls where left(model_id, 3) = 'gr_' group by model_id, call_site order by call_site`,
  ]);
  return {
    calls: t.calls,
    commitments: c.n,
    perCommitment: c.n ? Math.round((t.calls / c.n) * 10) / 10 : 0,
    costUsd: Number(t.cost ?? 0),
    byCallSite: sites,
    byGraph: graphs,
  };
}
