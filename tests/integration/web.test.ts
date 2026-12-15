/**
 * Web-layer guards against a real Postgres (DATABASE_URL_TEST): per-IP limits that a spoofed edge
 * header cannot reset, sign-in under a distributed attack, sessions that fail closed, preview
 * checks kept with their provenance, and try-it refusals that happen before any page is fetched.
 * Uses its own rate-limit keys and rows, so it can share the lifecycle test's database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { closeDb, db } from "@/db/client";
import { resetEnvCache } from "@/lib/env";
import { createSession, isAdminRequest, resetSessionEpochCache, validSession, verifyCredential } from "@/lib/auth";
import { GET as getExtractionRoute } from "@/app/api/v1/extractions/[id]/route";
import { POST as loginRoute } from "@/app/api/admin/login/route";
import { limitPeer, PEER_LIMIT_FACTOR } from "@/lib/http";
import { FixtureServClient, ServError } from "@/serv/client";
import { MAX_VISITOR_CHECKS, RateLimited, startPreview, storePreviewCheck, type PreviewCheck } from "@/services/preview";
import { setServClient } from "@/services/serv";
import { followStatus, resendFollowCode } from "@/services/follow";
import { createHash } from "node:crypto";
import { migrate } from "../../scripts/migrate";

const URL = process.env.DATABASE_URL_TEST ?? "postgres://kept@127.0.0.1:5433/kept_test";

async function reachable(): Promise<boolean> {
  const probe = postgres(URL.replace(/\/[^/]+$/, "/postgres"), { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await probe`select 1`;
    const name = URL.split("/").pop()!;
    const [exists] = await probe`select 1 from pg_database where datname = ${name}`;
    if (!exists) await probe.unsafe(`create database ${name}`);
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}
const DB_UP = await reachable();
if (!DB_UP) console.warn("[web] skipped: no Postgres for DATABASE_URL_TEST");

let sql: postgres.Sql;
const run = Math.random().toString(36).slice(2, 8);

beforeAll(async () => {
  if (!DB_UP) return;
  await migrate(URL, () => {});
  process.env.DATABASE_URL = URL;
  resetEnvCache();
  await closeDb();
  sql = db();
});

afterAll(async () => {
  if (!DB_UP) return;
  setServClient(null);
  delete process.env.TRYIT_GLOBAL_PER_HOUR;
  await closeDb();
});

/** Sets a fixed-window counter as if `count` hits had already happened in the current window. */
async function preload(key: string, windowSeconds: number, count: number) {
  // Fill this window and the next, so a test that crosses a window boundary still sees the load.
  const start = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000;
  for (const windowStart of [new Date(start), new Date(start + windowSeconds * 1000)]) {
    await sql`insert into rate_limits (key, window_start, count) values (${key}, ${windowStart}, ${count})
              on conflict (key, window_start) do update set count = excluded.count`;
  }
}

const direct = (claimed: string, peer: string, extra: Record<string, string> = {}) =>
  new Request("https://kept.test/x", { method: "POST", headers: { "x-real-ip": peer, "x-nf-client-connection-ip": claimed, ...extra } });

describe.skipIf(!DB_UP)("web guards", () => {
  it("caps a caller who rotates a spoofed edge client IP by their connecting address (S1)", async () => {
    const scope = `t-peer-${run}`;
    for (let i = 0; i < PEER_LIMIT_FACTOR; i++) await limitPeer(direct(`203.0.113.${i}`, "198.51.100.77"), scope, 1, 3600);
    await expect(limitPeer(direct("203.0.113.250", "198.51.100.77"), scope, 1, 3600)).rejects.toBeInstanceOf(RateLimited);
    // Another connecting address (another Netlify egress) is unaffected.
    await limitPeer(direct("203.0.113.250", "198.51.100.78"), scope, 1, 3600);
    // A request whose client IP is the connecting address has no second bucket.
    for (let i = 0; i < 30; i++) await limitPeer(new Request("https://kept.test/x", { headers: { "x-real-ip": "198.51.100.77" } }), scope, 1, 3600);
  });

  it("counts spoofed sign-in failures against the connecting address (S1)", async () => {
    await preload("authfail:peer:198.51.100.90", 900, 10 * PEER_LIMIT_FACTOR);
    await expect(verifyCredential(direct("203.0.113.99", "198.51.100.90"), "wrong-password-x")).rejects.toThrow(/too many failed/);
  });

  it("lets a clean address sign in, slowly, when the deployment-wide budget is spent, and refuses a guesser (S2)", async () => {
    await preload("authfail:*", 900, 350);
    const owner = new Request("https://kept.test/x", { headers: { "x-real-ip": `192.0.2.${10 + Math.floor(Math.random() * 200)}` } });
    const t0 = Date.now();
    expect(await verifyCredential(owner, "dev-admin-key-change-me-0000000000")).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    const guesser = new Request("https://kept.test/x", { headers: { "x-real-ip": "192.0.2.250" } });
    await preload("authfail:192.0.2.250", 900, 3);
    await expect(verifyCredential(guesser, "wrong-password-y")).rejects.toThrow(/too many failed/);
    await sql`delete from rate_limits where key in ('authfail:*', 'authfail:192.0.2.250')`;
  }, 30_000);

  it("refuses sessions when the session epoch cannot be read (S7)", async () => {
    resetSessionEpochCache();
    const s = await createSession();
    expect(await validSession(s.value)).toBe(true);
    const [saved] = await sql<{ value: string }[]>`select value from kept_secrets where name = 'SESSION_EPOCH'`;
    await sql`insert into kept_secrets (name, value) values ('SESSION_EPOCH', 'enc:v1:unreadable') on conflict (name) do update set value = excluded.value`;
    resetSessionEpochCache();
    expect(await validSession(s.value)).toBe(false);
    await expect(createSession()).rejects.toMatchObject({ status: 503 });
    if (saved) await sql`update kept_secrets set value = ${saved.value} where name = 'SESSION_EPOCH'`;
    else await sql`delete from kept_secrets where name = 'SESSION_EPOCH'`;
    resetSessionEpochCache();
    expect(await validSession(s.value)).toBe(true);
  });

  it("keeps visitor checks with their provenance and never lets them replace the page's check (S3)", async () => {
    const id = `kx_web_${run}`;
    await sql`insert into extractions (id, content_sha256, preview, status, result, preview_url) values (${id}, 'x', true, 'done', ${sql.json({ drafts: [] })}, 'https://example.com/t')`;
    const base = { label: "Unconfirmed preview", final: false, reason: "r", computed_value: "0", threshold_base_units: "0", decimals: 18, symbol: null, evidence_count: 0, as_of_block: "1", complete: true, checked_at: new Date().toISOString(), draft_index: 0, run_by: "visitor" } as const;
    const page: PreviewCheck = { ...base, status: "verified_to_date", token_address: "0x1111111111111111111111111111111111111111", inputs: "page" };
    const visitor: PreviewCheck = { ...base, status: "at_risk", token_address: "0x9999999999999999999999999999999999999999", inputs: "visitor", visitor_supplied: { token_address: "0x9999999999999999999999999999999999999999" } };
    await storePreviewCheck(id, page, sql);
    await storePreviewCheck(id, visitor, sql);
    const [r] = await sql<{ result: { previews: Record<string, PreviewCheck>; preview_checks: PreviewCheck[] } }[]>`select result from extractions where id = ${id}`;
    expect(r.result.previews["0"].status).toBe("verified_to_date");
    expect(r.result.preview_checks.map((c) => c.inputs)).toEqual(["page", "visitor"]);
    expect(r.result.preview_checks[1].visitor_supplied).toEqual({ token_address: "0x9999999999999999999999999999999999999999" });
    for (let i = 0; i < MAX_VISITOR_CHECKS + 5; i++) await storePreviewCheck(id, visitor, sql);
    const [r2] = await sql<{ n: number }[]>`select jsonb_array_length(result->'preview_checks')::int as n from extractions where id = ${id}`;
    expect(r2.n).toBe(MAX_VISITOR_CHECKS);
    await sql`delete from extractions where id = ${id}`;
  });

  it("refuses a preview before fetching the page when SERV is off, the budget is spent or the global cap is hit (S4)", async () => {
    // A blocked address would fail capture with CaptureError; a ServError/RateLimited proves capture never ran.
    const url = "https://127.0.0.1/tokenomics";
    setServClient(null);
    await expect(startPreview({ url, requester: `r1-${run}` }, sql)).rejects.toMatchObject({ kind: "not_configured" });
    setServClient(new FixtureServClient(() => ({})));
    await sql`insert into serv_calls (id, call_site, model_id, prompt_version, prompt_sha256, outcome, est_cost_usd) values (${`ksv_web_${run}`}, 'extract', 'm', 'v', 'h', 'ok', 1000)`;
    const err = await startPreview({ url, requester: `r2-${run}` }, sql).catch((e) => e);
    expect(err).toBeInstanceOf(ServError);
    expect(err.kind).toBe("budget");
    await sql`delete from serv_calls where id = ${`ksv_web_${run}`}`;
    // Past 80% of the day's budget, anonymous previews stop; the rest is kept for reviewers.
    const { env } = await import("@/lib/env");
    const { spentTodayUsd } = await import("@/services/serv");
    const reserveCost = env().SERV_DAILY_BUDGET_USD * 0.85 - (await spentTodayUsd(sql));
    await sql`insert into serv_calls (id, call_site, model_id, prompt_version, prompt_sha256, outcome, est_cost_usd) values (${`ksv_web_r_${run}`}, 'extract', 'm', 'v', 'h', 'ok', ${reserveCost})`;
    await expect(startPreview({ url, requester: `r4-${run}` }, sql)).rejects.toThrow(/preview budget is used up/);
    await sql`delete from serv_calls where id = ${`ksv_web_r_${run}`}`;
    process.env.TRYIT_GLOBAL_PER_HOUR = "1";
    await preload("tryit:*", 3600, 1);
    await expect(startPreview({ url, requester: `r3-${run}` }, sql)).rejects.toThrow(/busy/);
    delete process.env.TRYIT_GLOBAL_PER_HOUR;
    await sql`delete from rate_limits where key = 'tryit:*'`;
  });

  it("refuses a cross-site write carried by the admin session cookie, but not reads or same-site writes (S7)", async () => {
    resetSessionEpochCache();
    const s = await createSession();
    const cookie = `kept_session=${s.value}`;
    await expect(isAdminRequest(new Request("https://k/api/v1/projects", { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } }))).rejects.toMatchObject({ status: 403 });
    expect(await isAdminRequest(new Request("https://k/api/v1/projects", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } }))).toBe(true);
    expect(await isAdminRequest(new Request("https://k/api/v1/extractions/x", { headers: { cookie, "sec-fetch-site": "cross-site" } }))).toBe(true);
  });

  it("does not publish requester_hash on a preview (S7)", async () => {
    const id = `kx_rh_${run}`;
    await sql`insert into extractions (id, content_sha256, preview, status, requester_hash) values (${id}, 'x', true, 'done', 'secret-requester-hash')`;
    const res = await getExtractionRoute(new Request(`https://k/api/v1/extractions/${id}`), { params: Promise.resolve({ id }) });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.id).toBe(id);
    expect(body).not.toHaveProperty("requester_hash");
    expect(JSON.stringify(body)).not.toContain("secret-requester-hash");
    await sql`delete from extractions where id = ${id}`;
  });

  it("lets an unverified follow get a new code with its manage token, and refuses once verified (Missing 8)", async () => {
    const id = `kw_web_${run}`;
    const token = `kmt_${run}_manage_token`;
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    await sql`insert into webhooks (id, url, secret, events, follower, active, manage_token_hash, verify_code_hash)
              values (${id}, 'https://10.0.0.1/hook', 'whsec_test', ${["commitment.status_changed"]}, true, false, ${sha(token)}, ${sha("123456")})`;
    const r = await resendFollowCode({ id, token }, sql);
    expect(r.verification_sent).toBe(false);
    expect(r.error).toMatch(/private address/);
    const [w] = await sql<{ verify_code_hash: string }[]>`select verify_code_hash from webhooks where id = ${id}`;
    expect(w.verify_code_hash).not.toBe(sha("123456"));
    await expect(resendFollowCode({ id, token: "kmt_wrong_token_xx" }, sql)).rejects.toThrow(/not found/);
    await sql`update webhooks set verified_at = now(), active = true where id = ${id}`;
    await expect(resendFollowCode({ id, token }, sql)).rejects.toThrow(/already verified/);
    expect((await followStatus({ id, token }, sql)).verified).toBe(true);
    await sql`delete from webhooks where id = ${id}`;
  });

  it("keeps the page to return to when a sign-in fails, and never an off-site one (C14)", async () => {
    const form = (next: string) =>
      new Request("https://k/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": `192.0.2.${100 + Math.floor(Math.random() * 100)}` },
        body: new URLSearchParams({ key: "definitely-wrong-key", next }).toString(),
      });
    const res = await loginRoute(form("/admin/extractions/kx_1"), undefined as never);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/admin/login?error=1&next=${encodeURIComponent("/admin/extractions/kx_1")}`);
    const evil = await loginRoute(form("//evil.example"), undefined as never);
    expect(evil.headers.get("location")).toBe(`/admin/login?error=1&next=${encodeURIComponent("/admin")}`);
  });
});
