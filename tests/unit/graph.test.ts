import { describe, expect, it } from "vitest";
import { FixtureServClient, ServError, type ServRequest } from "@/serv/client";
import { GraphRoutingClient, graphIdsFromEnv, graphInput, graphRequestBody, parseGraphResponse, unfence } from "@/serv/graph";
import { LOCATE_PROMPT } from "@/serv/prompts";
import { LOCATE_JSON_SCHEMA } from "@/serv/schemas";
import { modelIdFor, routeOf } from "@/services/serv";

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
});
