/**
 * SERV Graph Sharding route.
 *
 * A graph is built once in the OpenServ console from a plain-language prompt (graphs/*.prompt.md)
 * and gets a `gr_` id. Calling it is a normal /v1/responses request with the graph id as the
 * model. Kept sends each call site to its own graph when an id is configured:
 *
 *   SERV_GRAPH_LOCATE_ID    locate   (find the promises in a document)
 *   SERV_GRAPH_EXTRACT_ID   extract  (turn one promise into checkable fields)
 *   SERV_GRAPH_CLASSIFY_ID  classify (apply the verification policy matrix)
 *
 * The graph's answer goes through exactly the same Zod schema, substring and grounding checks as
 * the direct route: a graph is a better reader, never a judge. A graph run carries no serv_* tools:
 * prompt guard and Shadow Agent run only on the direct route, so a graph answer is recorded with
 * zero tools and is not charged the tools multiplier. Kept's own injection detection, redaction
 * and grounding checks apply on both routes.
 *
 * If a graph run fails (a beta graph can return 502 "Graph run failed"), it is retried once; a 429
 * is retried once after a backoff (Retry-After capped at 30 s); other failures, and a graph answer
 * that fails Kept's schema (see the pipeline's forceDirect retry), fall back to the direct SERV
 * Reasoning route, and the response says so with the reason, so metering and the status page show
 * which route answered and why.
 */
import { backoffMs, ServError, type CallSite, type ServClient, type ServRequest, type ServResponse } from "./client";
import { graphPromptFor } from "./graph-prompts";

export type GraphIds = Partial<Record<CallSite, string>>;

const GRAPH_ID = /^gr_[A-Za-z0-9_-]+$/;

export function isGraphId(id: string | undefined | null): id is string {
  return !!id && GRAPH_ID.test(id);
}

/** Reads the three SERV_GRAPH_*_ID variables. Anything that is not a `gr_` id is ignored. */
export function graphIdsFromEnv(source: Record<string, string | undefined> = process.env): GraphIds {
  const ids: GraphIds = {};
  const pairs: [CallSite, string | undefined][] = [
    ["locate", source.SERV_GRAPH_LOCATE_ID],
    ["extract", source.SERV_GRAPH_EXTRACT_ID],
    ["classify", source.SERV_GRAPH_CLASSIFY_ID],
  ];
  for (const [site, id] of pairs) if (isGraphId(id?.trim())) ids[site] = id!.trim();
  return ids;
}

/**
 * The graph's input. A Graph Sharding graph reads its input from the `instructions` field (or the
 * first system message) as text or a JSON object, and its script nodes look fields up by name. Kept
 * fences untrusted text as <<<NAME ... NAME>>> for the direct route; for a graph the same parts
 * become one JSON object keyed by those names ({"EXCERPT": ..., "CONTEXT": ..., "PROJECT": {...}}),
 * which the graph prompts in graphs/*.prompt.md name exactly. Only PROJECT, which Kept writes itself,
 * is passed as an object; every other part is source text and stays a string even when it looks like
 * JSON. Input with no fences (classify already sends a JSON draft) is passed as is. Kept's own prompt
 * is not sent: the graph was built from it.
 */
export function graphInput(user: string): string {
  const parts: Record<string, unknown> = {};
  for (const m of user.matchAll(/<<<([A-Z]+)\n([\s\S]*?)\n\1>>>/g)) {
    const [, name, body] = m;
    let value: unknown = body;
    if (name === "PROJECT") {
      try {
        value = JSON.parse(body);
      } catch {
        value = body;
      }
    }
    parts[name] = value;
  }
  return Object.keys(parts).length ? JSON.stringify(parts) : user;
}

/**
 * Wire body for POST /v1/responses with a graph id as the model. With `strictFormat` the JSON schema
 * also rides in `text.format`; without it (for a graph that rejects text.format) it is left out and
 * the graph's own output schema applies. Either way Kept validates the answer against its schema.
 */
export function graphRequestBody(graphId: string, req: ServRequest, strictFormat = true): object {
  return {
    model: graphId,
    instructions: graphInput(req.user),
    max_output_tokens: req.maxTokens,
    stream: false,
    ...(strictFormat
      ? { text: { format: { type: "json_schema", name: req.jsonSchema.name, strict: req.jsonSchema.strict, schema: req.jsonSchema.schema } } }
      : {}),
  };
}

interface ResponsesBody {
  model?: string;
  status?: string;
  output_text?: string;
  output?: { type?: string; content?: { type?: string; text?: string; refusal?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number };
  incomplete_details?: { reason?: string } | null;
}

/** Strips a ```json fence some graphs wrap their answer in. Exported for tests. */
export function unfence(text: string): string {
  const m = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1] : text.trim();
}

/** Turns a /v1/responses body into Kept's ServResponse. Exported for tests. */
export function parseGraphResponse(graphId: string, json: ResponsesBody, latencyMs: number): ServResponse {
  const parts = json.output?.flatMap((o) => o.content ?? []) ?? [];
  const refused = parts.some((p) => p.type === "refusal" || p.refusal);
  const text = json.output_text ?? parts.filter((p) => p.type === "output_text" && typeof p.text === "string").map((p) => p.text).join("");
  const truncated = json.status === "incomplete" && json.incomplete_details?.reason === "max_output_tokens";
  return {
    content: refused || !text ? null : unfence(text),
    finishReason: truncated ? "length" : (json.status ?? "completed"),
    model: graphId,
    usage: json.usage ? { input_tokens: json.usage.input_tokens ?? 0, output_tokens: json.usage.output_tokens ?? 0 } : null,
    latencyMs,
    retries: 0,
    route: "graph",
    graphId,
  };
}

/**
 * Sends a call site to its graph, and falls back to the direct client when the graph run fails.
 * A 401 is not retried on the direct route: the same key would be refused there too.
 */
export class GraphRoutingClient implements ServClient {
  readonly live: boolean;

  constructor(
    private readonly direct: ServClient,
    private readonly graphs: GraphIds,
    private readonly apiKey: string,
    private readonly baseUrl = "https://inference-api.openserv.ai/v1",
    private readonly timeoutMs = 180_000,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryDelayMs = 1500,
  ) {
    this.live = direct.live;
  }

  graphFor(callSite: CallSite): string | undefined {
    return this.graphs[callSite];
  }

  async complete(req: ServRequest): Promise<ServResponse> {
    const graphId = this.graphFor(req.callSite);
    if (!graphId) return { ...(await this.direct.complete(req)), route: "direct", servTools: req.servTools.length };
    if (req.forceDirect) return this.fallBack(req, graphId, req.forceDirect.graphError, 0);
    let graphError = "";
    let failedRuns = 0;
    // A beta graph run can fail transiently ("Graph run failed. Please retry."), so an upstream
    // failure gets one more try, and a 429 one more try after a backoff, before the step falls back.
    // Other failures (not found, bad request, timeout) fall back at once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const logged = await req.attempts?.begin("graph", graphId);
      try {
        const res = await this.runGraph(graphId, req);
        if (logged) logged.ok = true;
        const prompt = graphPromptFor(req.callSite, graphId);
        return { ...res, retries: res.retries + failedRuns, servTools: 0, graphPrompt: { version: prompt.version, sha256: prompt.sha256 } };
      } catch (e) {
        const err = e instanceof ServError ? e : new ServError(String(e), "upstream");
        if (logged) {
          logged.error = err.message;
          if (err.kind === "rate_limited") logged.billed = false;
        }
        if (err.kind === "auth" || err.kind === "budget") throw this.tag(err, req, graphId, graphError || err.message, "graph");
        graphError = err.message;
        failedRuns++;
        const retryable = err.kind === "upstream" || err.kind === "rate_limited";
        if (!retryable || attempt === 1) break;
        await sleep(err.kind === "rate_limited" ? backoffMs(0, err instanceof GraphRateLimited ? err.retryAfter : null) : this.retryDelayMs);
      }
    }
    return this.fallBack(req, graphId, graphError, failedRuns);
  }

  /** The direct route answers for a graph that failed; the response keeps the graph id and reason. */
  private async fallBack(req: ServRequest, graphId: string, graphError: string, failedRuns: number): Promise<ServResponse> {
    try {
      const res = await this.direct.complete(req);
      // Failed graph runs may still have been billed, so each counts as one more retry.
      return { ...res, retries: res.retries + failedRuns, route: "direct", graphId, graphError, servTools: req.servTools.length };
    } catch (e) {
      const err = e instanceof ServError ? e : new ServError(String(e), "upstream");
      throw this.tag(err, req, graphId, graphError, "direct");
    }
  }

  private tag(err: ServError, req: ServRequest, graphId: string, graphError: string, route: "graph" | "direct"): ServError {
    err.route = route;
    err.graphId = graphId;
    err.graphError = graphError;
    err.attempts = req.attempts?.attempts ?? err.attempts;
    return err;
  }

  private async post(body: object): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ServError(`graph request failed: ${e instanceof Error ? e.message : e}`, "timeout");
    }
  }

  async runGraph(graphId: string, req: ServRequest): Promise<ServResponse> {
    const t0 = Date.now();
    let res = await this.post(graphRequestBody(graphId, req, true));
    // Some graphs do not accept text.format; retry once without it (the graph's own output schema applies).
    if (res.status === 400) res = await this.post(graphRequestBody(graphId, req, false));
    if (res.status === 401 || res.status === 403) throw new ServError("SERV rejected the API key", "auth", res.status);
    if (res.status === 429) throw new GraphRateLimited(`graph ${graphId} 429: rate limited`, res.headers.get("retry-after"));
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new ServError(`graph ${graphId} ${res.status}: ${detail.slice(0, 200)}`, res.status >= 500 ? "upstream" : "bad_request", res.status);
    }
    const json = (await res.json()) as ResponsesBody;
    if (json.status === "failed") throw new ServError(`graph ${graphId} run failed`, "upstream");
    return parseGraphResponse(graphId, json, Date.now() - t0);
  }
}

/** A 429 from a graph: rate limited (backed off and retried), never a bad request. */
export class GraphRateLimited extends ServError {
  constructor(
    message: string,
    readonly retryAfter: string | null,
  ) {
    super(message, "rate_limited", 429);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
