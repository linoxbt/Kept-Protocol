import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptLog, backoffMs, OpenServClient, RETRY_AFTER_CAP_MS, ServError, type ServRequest } from "@/serv/client";
import { EXTRACT_PROMPT, LOCATE_PROMPT } from "@/serv/prompts";
import { EXTRACT_JSON_SCHEMA, LOCATE_JSON_SCHEMA } from "@/serv/schemas";

const locateReq: ServRequest = { callSite: "locate", model: "gpt-5.4-mini", prompt: LOCATE_PROMPT, user: "<<<SOURCE\nx\nSOURCE>>>", jsonSchema: LOCATE_JSON_SCHEMA, servTools: [], maxTokens: 100 };
const extractReq: ServRequest = { ...locateReq, callSite: "extract", prompt: EXTRACT_PROMPT, jsonSchema: EXTRACT_JSON_SCHEMA };
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });

function fetchSeq(items: (Response | Error)[]) {
  const calls: number[] = [];
  const f = (async () => {
    calls.push(Date.now());
    const next = items.shift();
    if (!next) throw new Error("no more");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { f, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SERV transport policy (audit Perf 1)", () => {
  it("caps Retry-After at 30 s and backs off exponentially without it", () => {
    expect(backoffMs(0, "3600")).toBe(RETRY_AFTER_CAP_MS);
    expect(backoffMs(0, "2")).toBe(2000);
    expect(backoffMs(0, "Wed, 21 Oct 2026 07:28:00 GMT")).toBe(1000);
    expect([0, 1, 2, 10].map((n) => backoffMs(n))).toEqual([1000, 2000, 4000, 30_000]);
  });

  it("does not retry a client-side timeout on extract", async () => {
    const { f, calls } = fetchSeq([timeout(), ok()]);
    const log = new AttemptLog();
    const client = new OpenServClient("k", "https://x.test/v1", 1000, 1000, f);
    await expect(client.complete({ ...extractReq, attempts: log })).rejects.toMatchObject({ kind: "timeout", route: "direct" });
    expect(calls).toHaveLength(1);
    expect(log.attempts).toHaveLength(1);
  });

  it("retries a timeout on other call sites after a backoff, recording each attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { f, calls } = fetchSeq([timeout(), ok()]);
    const log = new AttemptLog();
    const client = new OpenServClient("k", "https://x.test/v1", 1000, 1000, f);
    const p = client.complete({ ...locateReq, attempts: log });
    await vi.advanceTimersByTimeAsync(900);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    const r = await p;
    expect(calls).toHaveLength(2);
    expect(r.retries).toBe(1);
    expect(log.attempts.map((a) => a.ok)).toEqual([false, true]);
  });

  it("waits at most 30 s on a huge Retry-After, and does not bill a 429", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { f, calls } = fetchSeq([new Response("", { status: 429, headers: { "retry-after": "86400" } }), ok()]);
    const log = new AttemptLog();
    const client = new OpenServClient("k", "https://x.test/v1", 1000, 1000, f);
    const p = client.complete({ ...locateReq, attempts: log });
    await vi.advanceTimersByTimeAsync(30_300);
    await p;
    expect(calls).toHaveLength(2);
    expect(log.attempts.map((a) => a.billed)).toEqual([false, true]);
  });

  it("attaches the attempts to the error it throws", async () => {
    const { f } = fetchSeq([new Response("nope", { status: 400 })]);
    const log = new AttemptLog();
    const err = (await new OpenServClient("k", "https://x.test/v1", 1000, 1000, f).complete({ ...locateReq, attempts: log }).catch((e) => e)) as ServError;
    expect(err.kind).toBe("bad_request");
    expect(err.attempts).toBe(log.attempts);
  });
});
