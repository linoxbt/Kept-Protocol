/**
 * SERV Reasoning client. SERV interprets language; it is never asked whether something happened
 * onchain. Transport policy (section 4 of the PRD):
 *  - 429: exponential backoff with jitter (1s, 2s, 4s), honouring Retry-After capped at 30 s.
 *  - 5xx: up to 2 retries with backoff, then the item goes to review.
 *  - Network error or client timeout: up to 2 retries with exponential backoff, except a timeout
 *    on extract, which is not retried (one extract may already have run for minutes).
 *  - 400: no retry (a code or prompt bug). 401: fatal, extraction halts.
 *  - 60 s timeout per call (180 s for extract).
 *  - 5 consecutive failures open the circuit for 5 minutes.
 * Every physical attempt is recorded in the request's AttemptLog, which reserves budget for it
 * before it is sent, so retries and fallbacks are held and metered one by one.
 */
import { createHash } from "node:crypto";
import type { PromptDef } from "./prompts";

export type CallSite = "locate" | "extract" | "classify";
export type Route = "graph" | "direct";

export interface HoldLike {
  id: string;
  amountUsd: number;
}

/** One physical request to SERV (a graph run or a direct call). */
export interface Attempt {
  route: Route;
  graphId?: string;
  /** The budget held for this attempt before it was sent. */
  hold: HoldLike | null;
  ok: boolean;
  /** False when SERV refused the request before running it (429), so nothing was billed. */
  billed: boolean;
  error?: string;
}

/**
 * Every billed attempt of one logical call. The pipeline creates one per call with a reserve
 * function; the clients call begin() before each request, so the first try, each retry and a graph
 * fallback each get their own budget hold, and metering charges what was actually attempted.
 */
export class AttemptLog {
  readonly attempts: Attempt[] = [];
  constructor(private readonly reserve?: (route: Route) => Promise<HoldLike | null>) {}

  async begin(route: Route, graphId?: string): Promise<Attempt> {
    const hold = this.reserve ? await this.reserve(route) : null;
    const a: Attempt = { route, ...(graphId ? { graphId } : {}), hold, ok: false, billed: true };
    this.attempts.push(a);
    return a;
  }
}

export interface ServRequest {
  callSite: CallSite;
  model: string;
  prompt: PromptDef;
  user: string;
  jsonSchema: { name: string; strict: boolean; schema: object };
  /** serv_* tools: prompt guard, shadow agent. Sent on the direct route only; a graph runs none. */
  servTools: ServTool[];
  maxTokens: number;
  /** Records (and reserves budget for) each physical attempt. Optional for tests and scripts. */
  attempts?: AttemptLog;
  /**
   * Skip the configured graph and call the direct route, recording this reason as the graph's
   * error (set after a graph returned output that failed Kept's schema).
   */
  forceDirect?: { graphError: string };
}

export type ServTool = { kind: "prompt_guard" } | { kind: "shadow_agent"; hint: string; maxIterations: number };

export interface ServResponse {
  content: string | null;
  finishReason: string | null;
  model: string;
  usage: { input_tokens: number; output_tokens: number } | null;
  latencyMs: number;
  /** Number of transport retries before this response. */
  retries: number;
  /** "graph" when a SERV Graph Sharding graph answered; "direct" for a plain SERV Reasoning call. */
  route?: "graph" | "direct";
  /** The graph configured for this call site, also set when its run failed and the call fell back. */
  graphId?: string;
  /** Why the graph run failed, when the call fell back to the direct route. */
  graphError?: string;
  /** serv_* tools that ran on the route that answered (always 0 for a graph). */
  servTools?: number;
  /** Version and SHA-256 of the graphs/*.prompt.md the answering graph was built from. */
  graphPrompt?: { version: string; sha256: string };
}

export interface ServClient {
  readonly live: boolean;
  complete(req: ServRequest): Promise<ServResponse>;
}

export class ServError extends Error {
  /** Set when a routed call fails: which route was tried last and why the graph fell back. */
  route?: Route;
  graphId?: string;
  graphError?: string;
  /** The physical attempts made before the call failed, so they can be metered. */
  attempts?: Attempt[];

  constructor(
    message: string,
    readonly kind: "auth" | "bad_request" | "rate_limited" | "upstream" | "timeout" | "circuit_open" | "not_configured" | "budget",
    readonly status?: number,
  ) {
    super(message);
  }
}

export const RETRY_AFTER_CAP_MS = 30_000;

/** Backoff before retry n (0-based): Retry-After when given, capped at 30 s, else 1 s, 2 s, 4 s… capped at 30 s. */
export function backoffMs(n: number, retryAfter?: string | null): number {
  const after = Number(retryAfter);
  if (retryAfter && Number.isFinite(after) && after > 0) return Math.min(RETRY_AFTER_CAP_MS, after * 1000);
  return Math.min(RETRY_AFTER_CAP_MS, 1000 * 2 ** n);
}

function isClientTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

export function toolDefs(tools: ServTool[]): object[] {
  return tools.map((t) =>
    t.kind === "prompt_guard"
      ? { type: "function", function: { name: "serv_prompt_guard" } }
      : {
          type: "function",
          function: {
            name: "serv_shadow_agent",
            description: "Enable SERV shadow-agent validation.",
            parameters: {
              type: "object",
              properties: {
                hint: { type: "string", default: t.hint },
                max_iterations: { type: "integer", default: t.maxIterations },
              },
            },
          },
        },
  );
}

/** Wire body for POST /v1/chat/completions. Exported for tests. */
export function requestBody(req: ServRequest): object {
  const tools = toolDefs(req.servTools);
  return {
    model: req.model,
    messages: [
      { role: "system", content: req.prompt.text },
      { role: "user", content: req.user },
    ],
    response_format: { type: "json_schema", json_schema: req.jsonSchema },
    max_completion_tokens: req.maxTokens,
    ...(tools.length ? { tools } : {}),
    stream: false,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OpenServClient implements ServClient {
  readonly live = true;
  private consecutiveFailures = 0;
  private openUntil = 0;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://inference-api.openserv.ai/v1",
    private readonly timeoutMs = 60_000,
    /** Kronos audits and Shadow Agent revisions make uncached extract calls slow (measured: ~116 s). */
    private readonly extractTimeoutMs = 180_000,
    /** Injected in tests. */
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async complete(req: ServRequest): Promise<ServResponse> {
    if (Date.now() < this.openUntil) throw new ServError("SERV circuit open after repeated failures", "circuit_open");
    let retries = 0;
    let rateLimitRetries = 0;
    const fail = (attempt: Attempt | undefined, err: ServError): ServError => {
      if (attempt) attempt.error = err.message;
      err.route = "direct";
      err.attempts = req.attempts?.attempts;
      return err;
    };
    for (;;) {
      const attempt = await req.attempts?.begin("direct");
      const t0 = Date.now();
      let res: Response;
      try {
        res = await (this.fetchImpl ?? fetch)(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify(requestBody(req)),
          signal: AbortSignal.timeout(req.callSite === "extract" ? this.extractTimeoutMs : this.timeoutMs),
        });
      } catch (e) {
        this.fail();
        const timedOut = isClientTimeout(e);
        // An extract that timed out on our side may still be running (and billed) at SERV; a second
        // one would double both the wait and the cost, so the draft goes to review instead.
        if (retries < 2 && !(timedOut && req.callSite === "extract")) {
          if (attempt) attempt.error = e instanceof Error ? e.message : String(e);
          await sleep(backoffMs(retries) + Math.random() * 250);
          retries++;
          continue;
        }
        throw fail(attempt, new ServError(`SERV request failed: ${e instanceof Error ? e.message : e}`, "timeout"));
      }
      if (res.status === 429) {
        if (attempt) {
          attempt.billed = false;
          attempt.error = "429";
        }
        if (rateLimitRetries >= 3) {
          this.fail();
          throw fail(attempt, new ServError("SERV rate limit persisted", "rate_limited", 429));
        }
        const backoff = backoffMs(rateLimitRetries, res.headers.get("retry-after"));
        rateLimitRetries++;
        await sleep(backoff + Math.random() * 250);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        this.fail();
        throw fail(attempt, new ServError("SERV rejected the API key", "auth", res.status));
      }
      if (res.status === 400 || res.status === 404) {
        const detail = await res.text().catch(() => "");
        throw fail(attempt, new ServError(`SERV ${res.status}: ${detail.slice(0, 300)}`, "bad_request", res.status));
      }
      if (res.status >= 500) {
        this.fail();
        if (retries < 2) {
          if (attempt) attempt.error = `upstream ${res.status}`;
          await sleep(backoffMs(retries) / 2 + Math.random() * 250);
          retries++;
          continue;
        }
        throw fail(attempt, new ServError(`SERV upstream error ${res.status}`, "upstream", res.status));
      }
      const json = (await res.json()) as {
        model?: string;
        choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      this.consecutiveFailures = 0;
      if (attempt) attempt.ok = true;
      const choice = json.choices?.[0];
      return {
        content: choice?.message?.refusal ? null : (choice?.message?.content ?? null),
        finishReason: choice?.finish_reason ?? null,
        model: json.model ?? req.model,
        usage: json.usage ? { input_tokens: json.usage.prompt_tokens ?? 0, output_tokens: json.usage.completion_tokens ?? 0 } : null,
        latencyMs: Date.now() - t0,
        retries,
        route: "direct",
        servTools: req.servTools.length,
      };
    }
  }

  private fail() {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= 5) {
      this.openUntil = Date.now() + 5 * 60_000;
      this.consecutiveFailures = 0;
    }
  }
}

/** Key for recorded responses: call site + model-independent hash of the user content. */
export function fixtureKey(callSite: CallSite, user: string): string {
  return `${callSite}:${createHash("sha256").update(user).digest("hex").slice(0, 16)}`;
}

/**
 * Replays recorded SERV outputs. Used by tests, CI and Grifter's offline mode. A fixture can also
 * hold a deliberately bad model output, to test that Kept's own validators catch it.
 */
export class FixtureServClient implements ServClient {
  readonly live = false;
  constructor(private readonly responses: Map<string, unknown> | ((req: ServRequest) => unknown)) {}

  async complete(req: ServRequest): Promise<ServResponse> {
    const attempt = await req.attempts?.begin("direct");
    const value =
      typeof this.responses === "function" ? this.responses(req) : this.responses.get(fixtureKey(req.callSite, req.user));
    if (value === undefined) throw new ServError(`no recorded SERV response for ${req.callSite}`, "not_configured");
    if (value instanceof ServError) {
      if (attempt) attempt.error = value.message;
      value.route ??= "direct";
      value.attempts ??= req.attempts?.attempts;
      throw value;
    }
    if (attempt) attempt.ok = true;
    return {
      content: typeof value === "string" ? value : JSON.stringify(value),
      finishReason: "stop",
      model: req.model,
      usage: { input_tokens: Math.ceil(req.user.length / 4), output_tokens: 200 },
      latencyMs: 0,
      retries: 0,
      route: "direct",
      servTools: req.servTools.length,
    };
  }
}

/** Catalog prices, USD per million tokens (docs.openserv.ai/serv-reasoning/models). */
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6-luna": { input: 0.13, output: 0.65 },
  "gpt-5.4-mini": { input: 1.0, output: 6.0 },
  "gpt-5.4-nano": { input: 0.25, output: 1.6 },
  "claude-sonnet-5.5": { input: 2.4, output: 12.0 },
};

export function baseModel(model: string): string {
  return model.replace(/-serv-(kronos-multipath|multipath-kronos|kronos|multipath)$/, "");
}

/**
 * SERV bills its features (reasoning-prompt generation, prompt guard, Kronos audit and repair,
 * Shadow Agent judges and revisions) on top of the base model. Kept does not know those rates
 * exactly, so it budgets conservatively: 3x for a -serv-* variant and 2x more when serv_* tools
 * are attached. Over-estimating only makes the daily budget stop earlier.
 *
 * A Graph Sharding run is priced separately: its nodes run models Kept does not choose, and it runs
 * no serv_* tools, so it is budgeted at the call site's base model price times GRAPH_MULTIPLIER,
 * with no tools multiplier.
 */
export const GRAPH_MULTIPLIER = 3;

export function featureMultiplier(model: string, servTools: number, route: Route = "direct"): number {
  if (route === "graph") return GRAPH_MULTIPLIER;
  return (model === baseModel(model) ? 1 : 3) * (servTools > 0 ? 2 : 1);
}

export function isPriced(model: string): boolean {
  return baseModel(model) in MODEL_PRICES;
}

export function estimateCostUsd(model: string, usage: { input_tokens: number; output_tokens: number } | null, multiplier = 1): number {
  const p = MODEL_PRICES[baseModel(model)];
  if (!p || !usage) return 0;
  return ((usage.input_tokens * p.input + usage.output_tokens * p.output) / 1_000_000) * multiplier;
}

/**
 * Upper bound for one attempt on a route: the whole prompt at about 3 characters per token
 * (tokenizers average closer to 4 for English) plus the full output allowance, with feature
 * charges. Null when the model has no known price: callers must refuse to call it rather than
 * count it as free.
 */
export function worstCaseCostUsd(req: Pick<ServRequest, "model" | "prompt" | "user" | "maxTokens" | "servTools">, route: Route = "direct"): number | null {
  if (!isPriced(req.model)) return null;
  const inputTokens = Math.ceil((req.prompt.text.length + req.user.length) / 3) + 500;
  return estimateCostUsd(req.model, { input_tokens: inputTokens, output_tokens: req.maxTokens }, featureMultiplier(req.model, req.servTools.length, route));
}
