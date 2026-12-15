import { describe, expect, it } from "vitest";
import { AttemptLog, featureMultiplier, FixtureServClient, requestBody, ServError, worstCaseCostUsd, type ServRequest } from "@/serv/client";
import { GraphRoutingClient, graphIdsFromEnv, graphInput, graphRequestBody, parseGraphResponse, unfence } from "@/serv/graph";
import { BUILT_FROM, GRAPH_PROMPTS } from "@/serv/graph-prompts";
import { EXTRACT_PROMPT, LOCATE_PROMPT } from "@/serv/prompts";
import { LOCATE_JSON_SCHEMA } from "@/serv/schemas";
import { meterRow, modelIdFor, routeOf } from "@/services/serv";

const req: ServRequest = {
  callSite: "locate",
  model: "gpt-5.4-mini",
  prompt: LOCATE_PROMPT,
  user: "<<<SOURCE\nTeam tokens are locked for 12 months.\nSOURCE>>>",
  jsonSchema: LOCATE_JSON_SCHEMA,
  servTools: [{ kind: "prompt_guard" }],
  maxTokens: 4000,
};

const answer = { instructions_detected: false, injection_quotes: [], spans: [{ quote: "Team tokens are locked for 12 months.", category_hint: "token_lock" }] };

const direct = new FixtureServClient(() => ({ ...answer, from: "direct" }));

function fakeFetch(responses: (Response | Error)[], seen: object[] = []): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
}

const ok = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("SERV Graph Sharding route", () => {
  it("reads only gr_ ids from the environment", () => {
    expect(graphIdsFromEnv({ SERV_GRAPH_LOCATE_ID: "gr_3d039bd8de63381a", SERV_GRAPH_EXTRACT_ID: "gpt-5.4-mini", SERV_GRAPH_CLASSIFY_ID: "" })).toEqual({ locate: "gr_3d039bd8de63381a" });
  });

  it("sends the graph id as the model and the graph input in instructions", () => {
    const body = graphRequestBody("gr_abc", req) as Record<string, unknown>;
    expect(body.model).toBe("gr_abc");
    // A graph reads its input from `instructions`; Kept's prompt is not sent (the graph was built from it).
    expect(JSON.parse(String(body.instructions))).toEqual({ SOURCE: "Team tokens are locked for 12 months." });
    expect(body).not.toHaveProperty("input");
    expect(String(body.instructions)).not.toContain(LOCATE_PROMPT.text.slice(0, 40));
    expect(body).toHaveProperty("text.format.type", "json_schema");
    const loose = graphRequestBody("gr_abc", req, false) as Record<string, unknown>;
    expect(loose).not.toHaveProperty("text");
    expect(loose.instructions).toBe(body.instructions);
  });

  it("turns the fenced parts into one JSON object keyed by name, with JSON parts as objects", () => {
    const user = '<<<EXCERPT\nLocked 12 months.\nEXCERPT>>>\n<<<CONTEXT\nTeam tokens.\nCONTEXT>>>\n<<<PROJECT\n{"name":"K","chain_id":8453}\nPROJECT>>>';
    expect(JSON.parse(graphInput(user))).toEqual({ EXCERPT: "Locked 12 months.", CONTEXT: "Team tokens.", PROJECT: { name: "K", chain_id: 8453 } });
  });

  it("passes input with no fences (a classify draft) through unchanged", () => {
    const draft = JSON.stringify({ category: "token_lock", excerpt: "Locked." });
    expect(graphInput(draft)).toBe(draft);
  });

  it("keeps a part that only looks like JSON as text", () => {
    expect(JSON.parse(graphInput("<<<CONTEXT\n{not json\nCONTEXT>>>"))).toEqual({ CONTEXT: "{not json" });
  });

  it("parses only PROJECT as JSON; source text that is valid JSON stays a string (Bugs 16)", () => {
    const user = '<<<EXCERPT\n{"amount":"999"}\nEXCERPT>>>\n<<<CONTEXT\n[1]\nCONTEXT>>>\n<<<PROJECT\n{"name":"K"}\nPROJECT>>>';
    expect(JSON.parse(graphInput(user))).toEqual({ EXCERPT: '{"amount":"999"}', CONTEXT: "[1]", PROJECT: { name: "K" } });
    expect(JSON.parse(graphInput("<<<SOURCE\n[1, 2]\nSOURCE>>>"))).toEqual({ SOURCE: "[1, 2]" });
  });

  it("parses output items, strips a code fence and maps truncation to finish_reason length", () => {
    const r = parseGraphResponse("gr_abc", { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "```json\n{\"a\":1}\n```" }] }], usage: { input_tokens: 10, output_tokens: 5 } }, 12);
    expect(r).toMatchObject({ content: '{"a":1}', route: "graph", graphId: "gr_abc", model: "gr_abc", usage: { input_tokens: 10, output_tokens: 5 } });
    expect(unfence(" plain ")).toBe("plain");
    const cut = parseGraphResponse("gr_abc", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "{" }, 1);
    expect(cut.finishReason).toBe("length");
    const refused = parseGraphResponse("gr_abc", { output: [{ content: [{ type: "refusal", refusal: "no" }] }] }, 1);
    expect(refused.content).toBeNull();
  });

  it("answers from the graph when one is configured for the call site", async () => {
    const seen: object[] = [];
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([ok({ status: "completed", output_text: JSON.stringify(answer), usage: { input_tokens: 1, output_tokens: 1 } })], seen));
    const r = await client.complete(req);
    expect(r.route).toBe("graph");
    expect(JSON.parse(r.content!)).toEqual(answer);
    expect(seen[0]).toHaveProperty("model", "gr_abc");
    expect(modelIdFor({ model: req.model, response: r })).toBe("gr_abc");
  });

  it("goes straight to the direct route for a call site without a graph", async () => {
    const client = new GraphRoutingClient(direct, { extract: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([]));
    const r = await client.complete(req);
    expect(r.route).toBe("direct");
    expect(r.graphId).toBeUndefined();
    expect(modelIdFor({ model: req.model, response: r })).toBe("gpt-5.4-mini");
  });

  it("retries once without text.format when the graph rejects it", async () => {
    const seen: object[] = [];
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("bad format", { status: 400 }), ok({ output_text: JSON.stringify(answer) })], seen));
    const r = await client.complete(req);
    expect(r.route).toBe("graph");
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toHaveProperty("text");
  });

  it("retries a failed graph run once and keeps the graph answer when the retry succeeds", async () => {
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("Graph run failed", { status: 502 }), ok({ status: "completed", output_text: JSON.stringify(answer) })]), 0);
    const r = await client.complete(req);
    expect(r.route).toBe("graph");
    expect(r.retries).toBe(1);
    expect(modelIdFor({ model: req.model, response: r })).toBe("gr_abc");
  });

  it("does not retry a graph that is not found; it falls back at once", async () => {
    const seen: object[] = [];
    const client = new GraphRoutingClient(direct, { extract: "gr_gone" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("Graph not found.", { status: 404 })], seen), 0);
    const r = await client.complete({ ...req, callSite: "extract" });
    expect(seen).toHaveLength(1);
    expect(r.route).toBe("direct");
    expect(r.graphError).toMatch(/404/);
  });

  it("falls back to the direct route when the graph run fails twice, and charges both failed runs", async () => {
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("Graph run failed", { status: 502 }), new Response("Graph run failed", { status: 502 })]), 0);
    const r = await client.complete(req);
    expect(r.route).toBe("direct");
    expect(r.graphId).toBe("gr_abc");
    expect(r.graphError).toMatch(/502/);
    expect(r.retries).toBe(2);
    expect(JSON.parse(r.content!).from).toBe("direct");
    expect(modelIdFor({ model: req.model, response: r })).toBe("gpt-5.4-mini (graph gr_abc fell back)");
  });

  it("does not fall back on a rejected key", async () => {
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("", { status: 401 })]));
    await expect(client.complete(req)).rejects.toBeInstanceOf(ServError);
  });

  it("reads the route back from a stored model_id, for the public preview page", () => {
    const fell = modelIdFor({ model: "gpt-5.4-mini", response: { route: "direct", graphId: "gr_abc" } as never });
    expect(routeOf({ call_site: "locate", model_id: fell, calls: 2 })).toEqual({ call_site: "locate", route: "fallback", graph_id: "gr_abc", model: "gpt-5.4-mini", calls: 2 });
    expect(routeOf({ call_site: "extract", model_id: "gr_f93e", calls: 1 })).toMatchObject({ route: "graph", graph_id: "gr_f93e" });
    expect(routeOf({ call_site: "classify", model_id: "gpt-5.4-mini", calls: 2 })).toMatchObject({ route: "direct", graph_id: null });
  });

  it("treats a graph 429 as rate limited: backs off, retries once, then falls back (Missing 3, Perf 1)", async () => {
    const seen: object[] = [];
    const limited = () => new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } });
    const log = new AttemptLog();
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([limited(), limited()], seen), 0);
    const r = await client.complete({ ...req, attempts: log });
    expect(seen).toHaveLength(2);
    expect(r.route).toBe("direct");
    expect(r.graphError).toMatch(/429/);
    expect(r.graphError).not.toMatch(/bad_request|400/);
    expect(log.attempts.map((a) => [a.route, a.billed, a.ok])).toEqual([["graph", false, false], ["graph", false, false], ["direct", true, true]]);
  });

  it("falls back at once on a graph timeout, without retrying the graph", async () => {
    const seen: object[] = [];
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([timeout], seen), 0);
    const r = await client.complete(req);
    expect(seen).toHaveLength(1);
    expect(r.route).toBe("direct");
    expect(r.graphError).toMatch(/graph request failed/);
  });

  it("runs no serv_* tools on the graph route and records that; metering skips the tools multiplier (Missing 2, Perf 2)", async () => {
    const seen: object[] = [];
    const extractReq: ServRequest = { ...req, callSite: "extract", model: "gpt-5.4-mini-serv-kronos", prompt: EXTRACT_PROMPT, servTools: [{ kind: "shadow_agent", hint: "h", maxIterations: 3 }] };
    expect(requestBody(extractReq)).toHaveProperty("tools");
    const client = new GraphRoutingClient(direct, { extract: "gr_new" }, "k", "https://x.test/v1", 1000, fakeFetch([ok({ status: "completed", output_text: "{}", usage: { input_tokens: 1000, output_tokens: 1000 } })], seen));
    const r = await client.complete(extractReq);
    expect(seen[0]).not.toHaveProperty("tools");
    expect(r).toMatchObject({ route: "graph", servTools: 0 });
    const m = meterRow({ callSite: "extract", model: extractReq.model, promptVersion: EXTRACT_PROMPT.version, promptSha256: EXTRACT_PROMPT.sha256, response: r, outcome: "ok", servTools: 1, hold: null });
    expect(m.servTools).toBe(0);
    expect(m.route).toBe("graph");
    // Graph price: base model x GRAPH_MULTIPLIER (3), not x3 (serv variant) x2 (tools).
    expect(featureMultiplier(extractReq.model, 1, "graph")).toBe(3);
    expect(featureMultiplier(extractReq.model, 1, "direct")).toBe(6);
    expect(m.cost).toBeCloseTo(((1000 * 1.0 + 1000 * 6.0) / 1e6) * 3, 9);
    expect(worstCaseCostUsd(extractReq, "graph")!).toBeCloseTo(worstCaseCostUsd(extractReq, "direct")! / 2, 9);
  });

  it("stores the graph prompt's own version and sha256 on a graph row, not the direct prompt's (Missing 3)", async () => {
    const client = new GraphRoutingClient(direct, { locate: "gr_abc", extract: "gr_71070871c9bf0b7e" }, "k", "https://x.test/v1", 1000, fakeFetch([ok({ output_text: JSON.stringify(answer) }), ok({ output_text: "{}" })]));
    const r = await client.complete(req);
    expect(r.graphPrompt).toEqual({ version: GRAPH_PROMPTS.locate.version, sha256: GRAPH_PROMPTS.locate.sha256 });
    const m = meterRow({ callSite: "locate", model: req.model, promptVersion: LOCATE_PROMPT.version, promptSha256: LOCATE_PROMPT.sha256, response: r, outcome: "ok", servTools: 1, hold: null });
    expect(m).toMatchObject({ promptVersion: "graph-locate-v1", promptSha256: GRAPH_PROMPTS.locate.sha256, graphId: "gr_abc" });
    // The live extract graph was built from the earlier extract prompt; its rows say so.
    const old = await client.complete({ ...req, callSite: "extract" });
    expect(old.graphPrompt?.version).toBe(BUILT_FROM.gr_71070871c9bf0b7e.version);
  });

  it("records why a graph fell back, and a forced direct retry after invalid graph output (Bugs 15)", async () => {
    const seen: object[] = [];
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([], seen));
    const r = await client.complete({ ...req, forceDirect: { graphError: "invalid graph output: schema: spans Required" } });
    expect(seen).toHaveLength(0);
    expect(r).toMatchObject({ route: "direct", graphId: "gr_abc", graphError: "invalid graph output: schema: spans Required" });
    const m = meterRow({ callSite: "locate", model: req.model, promptVersion: "v", promptSha256: "s", response: r, outcome: "ok", servTools: 1, hold: null });
    expect(m).toMatchObject({ route: "direct", graphError: "invalid graph output: schema: spans Required", modelId: "gpt-5.4-mini (graph gr_abc fell back)", promptVersion: "v" });
  });

  it("meters the attempts actually made when the call throws (Perf 1)", async () => {
    const failing = new FixtureServClient(() => new ServError("SERV upstream error 502", "upstream", 502));
    const log = new AttemptLog(async (route) => ({ id: `h_${route}_${Math.random()}`, amountUsd: route === "graph" ? 0.1 : 0.2 }));
    const client = new GraphRoutingClient(failing, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("Graph run failed", { status: 502 }), new Response("Graph run failed", { status: 502 })]), 0);
    const err = (await client.complete({ ...req, attempts: log }).catch((e) => e)) as ServError;
    expect(err).toBeInstanceOf(ServError);
    expect(err).toMatchObject({ route: "direct", graphId: "gr_abc" });
    expect(err.graphError).toMatch(/502/);
    expect(err.attempts).toHaveLength(3);
    const m = meterRow({ callSite: "locate", model: req.model, promptVersion: "v", promptSha256: "s", response: null, outcome: "error", error: err.message, servTools: 1, hold: null, attempts: log.attempts, route: err.route, graphId: err.graphId, graphError: err.graphError });
    expect(m.cost).toBeCloseTo(0.1 + 0.1 + 0.2, 9);
    expect(m.holdIds).toHaveLength(3);
    expect(m).toMatchObject({ attempts: 3, route: "direct", graphId: "gr_abc", modelId: "gpt-5.4-mini (graph gr_abc fell back)" });
  });

  it("does not fall back when a budget hold is refused mid-call", async () => {
    let n = 0;
    const log = new AttemptLog(async () => {
      if (n++ > 0) throw new ServError("daily SERV budget reached", "budget");
      return { id: "h1", amountUsd: 0.1 };
    });
    const client = new GraphRoutingClient(direct, { locate: "gr_abc" }, "k", "https://x.test/v1", 1000, fakeFetch([new Response("Graph not found.", { status: 404 })]), 0);
    await expect(client.complete({ ...req, attempts: log })).rejects.toMatchObject({ kind: "budget" });
    expect(log.attempts).toHaveLength(1);
  });
});
