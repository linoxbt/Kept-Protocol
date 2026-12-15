/**
 * Audit fixes (Dec 2026), chain stream, against a real Postgres (DATABASE_URL_TEST) and fixture
 * chains: the second-provider recount, stale verdicts, check leases, cursor merges, window starts,
 * incidents, check-failure receipts, Hindcast receipts, retention and the 015/016 migrations.
 * Scan and recount budgets are lowered (vi.hoisted) so backfills and recounts span several checks.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.KEPT_MAX_SCAN_BLOCKS = "20000";
  process.env.KEPT_MAX_CONFIRM_BLOCKS = "20000";
});

import postgres from "postgres";
import { setChainProviders } from "@/chain";
import { FixtureChain } from "@/chain/fixture";
import type { BlockRef } from "@/chain/adapter";
import { closeDb, db } from "@/db/client";
import { resetEnvCache } from "@/lib/env";
import { newId } from "@/lib/ids";
import { verifyChain, type ReceiptBody } from "@/receipts/receipt";
import { collectEvidence, saveCursor } from "@/services/evidence";
import { runHindcastFor } from "@/services/hindcast";
import { listIncidents } from "@/services/incidents";
import { confirmViolation, runCheck } from "@/services/verify";
import { pruneDeliveredEvents } from "@/services/webhooks";
import { runMethod } from "@/core/methods";
import type { CommitmentSpec } from "@/core/types";
import { migrate } from "../../scripts/migrate";
import { bootstrapSecrets, resetBootstrapForTests, signerKeySource } from "@/lib/secrets";

const URL = process.env.DATABASE_URL_TEST ?? "postgres://kept@127.0.0.1:5433/kept_test";
const GENESIS = 1_735_689_600; // 2025-01-01T00:00:00Z
const E18 = 10n ** 18n;
const BUYER = "0x4444444444444444444444444444444444444444" as const;
const addr = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;

/** A fixture chain that can run a hook (once) or fail when a check reads its finalized head. */
class HookChain extends FixtureChain {
  hook: (() => Promise<void>) | null = null;
  fail = false;
  async finalizedBlock(): Promise<BlockRef> {
    if (this.fail) throw new Error("RPC down: https://rpc.example.invalid/v2/SECRETKEY123");
    const h = this.hook;
    this.hook = null;
    if (h) await h();
    return super.finalizedBlock();
  }
}

const primary = new HookChain(8453, GENESIS, 600, "fixture primary");
const confirm = new HookChain(8453, GENESIS, 600, "fixture confirmation");
const both = [primary, confirm];
const setNow = (iso: string) => both.forEach((c) => c.setNow(iso));
let txn = 0;
function outflow(token: `0x${string}`, from: `0x${string}`, at: string, amount: bigint) {
  txn++;
  const txHash = `0x${txn.toString(16).padStart(64, "0")}` as `0x${string}`;
  for (const c of both) c.add({ txHash, token, from, to: BUYER, amount, at });
}
const hours = (iso: string, h: number) => new Date(Date.parse(iso) + h * 3_600_000).toISOString();

function spec(token: `0x${string}`, team: `0x${string}`, over: Partial<CommitmentSpec> = {}): CommitmentSpec {
  return {
    schema_version: 1,
    category: "token_lock",
    method_id: "erc20_outflow_v1",
    chain_id: 8453,
    token: { address: token, symbol: "TKN", decimals: 18 },
    subjects: [{ address: team, role: "holder", label: "team", attribution: { level: "declared_by_project", evidence: "docs", confirmed_by: null } }],
    comparator: "lte",
    threshold: "1000",
    threshold_base_units: (1000n * E18).toString(),
    window: { start: "2025-03-01T00:00:00.000Z", end: "2026-03-01T00:00:00.000Z" },
    vesting: null,
    burn: null,
    internal_addresses: [],
    responsible_entity: "Test Labs",
    condition_summary: "At most 1,000 TKN leave the team wallet.",
    excerpt: "At most 1,000 TKN leave the team wallet.",
    derived: [],
    ambiguity_flags: [],
    ...over,
  };
}

let sql: postgres.Sql;

async function makeCommitment(s: CommitmentSpec): Promise<{ id: string; versionId: string; snapshotId: string; projectId: string }> {
  const projectId = newId("kp");
  const snapshotId = newId("kn");
  const id = newId("kc");
  const versionId = newId("kv");
  await sql`insert into projects (id, slug, name, chain_id) values (${projectId}, ${projectId.toLowerCase()}, 'Test Labs', 8453)`;
  await sql`insert into source_snapshots (id, content_sha256, text) values (${snapshotId}, 'ab', ${s.excerpt})`;
  await sql.begin(async (tx) => {
    await tx`insert into commitments (id, project_id, current_version_id) values (${id}, ${projectId}, ${versionId})`;
    await tx`insert into commitment_versions (id, commitment_id, version, snapshot_id, spec, change_kind, confirmed_by, published_at)
             values (${versionId}, ${id}, 1, ${snapshotId}, ${tx.json(s as never)}, 'initial', 'test', '2025-01-15T00:00:00Z')`;
  });
  return { id, versionId, snapshotId, projectId };
}

async function receiptsOf(commitmentId: string) {
  const rows = await sql<{ canonical: string; sha256: string; signature: string }[]>`select canonical, sha256, signature from receipts where commitment_id = ${commitmentId} order by created_at, id`;
  return rows.map((r) => ({ body: JSON.parse(r.canonical) as ReceiptBody, sha256: r.sha256, signature: r.signature as `0x${string}` }));
}

async function reachable(): Promise<boolean> {
  const probe = postgres(URL.replace(/\/[^/]+$/, "/postgres"), { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await probe`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}
const DB_UP = await reachable();
if (!DB_UP) console.warn("[chain-fixes] skipped: no Postgres");

beforeAll(async () => {
  if (!DB_UP) return;
  const dbName = URL.split("/").pop()!;
  if (!/^kept_test/.test(dbName)) throw new Error(`refusing to drop ${dbName}: not a test database`);
  const admin = postgres(URL.replace(/\/[^/]+$/, "/postgres"), { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.unsafe(`create database ${dbName}`);
  await admin.end();
  await migrate(URL, () => {});
  process.env.DATABASE_URL = URL;
  resetEnvCache();
  await closeDb();
  sql = db();
  setChainProviders(8453, { primary, confirm });
});

afterAll(async () => {
  if (!DB_UP) return;
  setChainProviders(8453, null);
  await closeDb();
});

describe.skipIf(!DB_UP)("chain fixes", () => {
  it("confirms a breach found during backfill over exactly its range, and records that range on the check (Bugs 4, 18)", async () => {
    const token = addr("a1");
    const team = addr("a2");
    for (let i = 0; i < 120; i++) outflow(token, team, hours("2025-03-02T00:00:00Z", i), 10n * E18);
    for (let i = 0; i < 30; i++) outflow(token, team, hours("2025-09-01T00:00:00Z", i), 10n * E18);
    setNow("2025-12-01T00:00:00Z");
    const c = await makeCommitment(spec(token, team));
    const r = await runCheck(c.id, { sql });
    expect(r.decision).toMatchObject({ status: "breached", final: true });
    expect(r.receipt.body.limitations.join(" ")).toMatch(/Breach found during backfill/);
    const crossing = r.receipt.body.evidence[0];
    expect(r.receipt.body.chain.to_block).toBe(crossing.block_number);
    const [check] = await sql<{ to_block: string }[]>`select to_block::text from checks where id = ${r.checkId}`;
    expect(check.to_block).toBe(r.receipt.body.chain.to_block);
    expect(r.receipt.body.providers.find((p) => p.role === "confirmation")?.result).toMatch(/^confirmed: outflow recounted/);
  });

  it("reaches Breached on an open window that keeps receiving outflows while the recount runs (Bug 4)", async () => {
    const token = addr("b1");
    const team = addr("b2");
    for (let i = 0; i < 120; i++) outflow(token, team, hours("2025-10-01T00:00:00Z", i), 10n * E18);
    setNow("2025-12-01T00:00:00Z");
    const c = await makeCommitment(spec(token, team, { window: { start: "2025-03-01T00:00:00.000Z", end: "2026-06-01T00:00:00.000Z" } }));
    const first = await runCheck(c.id, { sql });
    expect(first.decision.status).toBe("awaiting_evidence");
    const second = await runCheck(c.id, { sql });
    expect(second.decision.status).toBe("at_risk");
    expect(second.receipt.body.providers.find((p) => p.role === "confirmation")?.result).toMatch(/recount .* in progress/);
    // More outflows land and the head moves on before the recount finishes.
    for (let i = 0; i < 10; i++) outflow(token, team, hours("2025-12-05T00:00:00Z", i), 10n * E18);
    setNow("2025-12-10T00:00:00Z");
    let last = second;
    for (let i = 0; i < 4 && last.decision.status !== "breached"; i++) last = await runCheck(c.id, { sql });
    expect(last.decision).toMatchObject({ status: "breached", final: true });
    expect(await listIncidents({ commitmentId: c.id }, sql)).toHaveLength(0);
  });

  it("stops a recount at its time budget and resumes it later (Bug 7)", async () => {
    const token = addr("b1");
    const team = addr("b2");
    const s = spec(token, team, { window: { start: "2025-03-01T00:00:00.000Z", end: "2026-07-01T00:00:00.000Z" } });
    const collected = await collectEvidence(s, { sql, adapter: primary, budgetBlocks: 10_000_000n });
    const result = runMethod(s, collected.evidence);
    expect(result.outcome).toBe("violated");
    const late = await confirmViolation(s, result, collected, confirm, sql, 20_000n, { deadline: Date.now() - 1 });
    expect(late).toMatchObject({ confirmation: "unavailable", inProgress: true });
    expect(late.detail).toMatch(/0% of the period/);
  });

  it("does not finalize a verdict when the version changes during the check (Bug 5)", async () => {
    const token = addr("c1");
    const team = addr("c2");
    setNow("2025-12-01T00:00:00Z");
    const s = spec(token, team, { threshold: "0", threshold_base_units: "0", window: { start: "2025-03-01T00:00:00.000Z", end: "2025-06-01T00:00:00.000Z" } });
    const c = await makeCommitment(s);
    primary.hook = async () => {
      const v2 = newId("kv");
      await sql.begin(async (tx) => {
        await tx`insert into commitment_versions (id, commitment_id, version, parent_version_id, snapshot_id, spec, change_kind, confirmed_by, published_at)
                 values (${v2}, ${c.id}, 2, ${c.versionId}, ${c.snapshotId}, ${tx.json({ ...s, threshold: "5", threshold_base_units: (5n * E18).toString() } as never)}, 'correction', 'test', now())`;
        await tx`update commitments set current_version_id = ${v2} where id = ${c.id}`;
      });
    };
    const r = await runCheck(c.id, { sql });
    // The receipt records what was read; the record keeps its status (no change, no notices) until the recheck.
    expect(r.decision).toMatchObject({ status: "pending", final: false });
    expect(r.changed).toBe(false);
    expect(r.receipt.body.result).toMatchObject({ status: "verified", final: false });
    expect(r.receipt.body.limitations.join(" ")).toMatch(/changed while this check ran/);
    const [row] = await sql<{ final: boolean; due: boolean }[]>`select final, next_check_at <= now() as due from commitments where id = ${c.id}`;
    expect(row).toEqual({ final: false, due: true });
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from outbox where commitment_id = ${c.id}`;
    expect(n).toBe(0);
    // The next check, on the new version, settles it.
    expect((await runCheck(c.id, { sql })).decision).toMatchObject({ status: "verified", final: true });
  });

  it("does not finalize a verdict when a dispute is accepted during the check (Bug 5)", async () => {
    const s = spec(addr("c3"), addr("c4"), { threshold: "0", threshold_base_units: "0", window: { start: "2025-03-01T00:00:00.000Z", end: "2025-06-01T00:00:00.000Z" } });
    const c = await makeCommitment(s);
    primary.hook = async () => {
      await sql`insert into disputes (id, commitment_id, reason, status, decided_at) values (${newId("kd")}, ${c.id}, 'accepted while a check ran, for the test', 'accepted', now())`;
    };
    const r = await runCheck(c.id, { sql });
    expect(r.decision.final).toBe(false);
    const [row] = await sql<{ due: boolean }[]>`select next_check_at <= now() as due from commitments where id = ${c.id}`;
    expect(row.due).toBe(true);
    expect((await runCheck(c.id, { sql })).decision.status).toBe("disputed");
  });

  it("writes nothing when another process took the lease over, and releases its own lease (Bug 7)", async () => {
    const c = await makeCommitment(spec(addr("d1"), addr("d2"), { threshold: "0", threshold_base_units: "0", window: { start: "2025-03-01T00:00:00.000Z", end: "2025-06-01T00:00:00.000Z" } }));
    const before = (await receiptsOf(c.id)).length;
    primary.hook = async () => {
      await sql`update commitments set checking_since = now() + interval '1 minute' where id = ${c.id}`;
    };
    await expect(runCheck(c.id, { sql })).rejects.toThrow(/lease/);
    expect((await receiptsOf(c.id)).length).toBe(before);
    const [held] = await sql<{ other: boolean }[]>`select checking_since > now() as other from commitments where id = ${c.id}`;
    expect(held.other).toBe(true);
    await sql`update commitments set checking_since = null where id = ${c.id}`;
    await runCheck(c.id, { sql });
    const [free] = await sql<{ checking_since: Date | null }[]>`select checking_since from commitments where id = ${c.id}`;
    expect(free.checking_since).toBeNull();
  });

  it("signs one check-failure receipt per failure streak, without the provider's error text, and keeps the chain whole (Missing 7)", async () => {
    setNow("2025-12-01T00:00:00Z");
    const c = await makeCommitment(spec(addr("e1"), addr("e2"), { threshold: "0", threshold_base_units: "0", window: { start: "2025-08-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" } }));
    const ok1 = await runCheck(c.id, { sql });
    expect(ok1.decision).toMatchObject({ status: "verified", final: false });
    primary.fail = true;
    try {
      await expect(runCheck(c.id, { sql })).rejects.toThrow(/RPC down/);
      await expect(runCheck(c.id, { sql })).rejects.toThrow(/RPC down/);
    } finally {
      primary.fail = false;
    }
    const mid = await receiptsOf(c.id);
    const errors = mid.filter((r) => r.body.result.outcome === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].body.result).toMatchObject({ status: "verified", final: false });
    expect(errors[0].body.result.reason).toMatch(/^Check failed: a chain provider request failed/);
    expect(JSON.stringify(errors[0].body)).not.toMatch(/SECRETKEY/);
    expect(errors[0].body.prev_sha256).toBe(ok1.receipt.sha256);
    const checks = await sql<{ error: string | null; receipt_id: string | null }[]>`select error, receipt_id from checks where commitment_id = ${c.id} and error is not null`;
    expect(checks).toHaveLength(2);
    expect(checks.filter((x) => x.receipt_id)).toHaveLength(1);
    const [row] = await sql<{ checking_since: Date | null; later: boolean }[]>`select checking_since, next_check_at > now() + interval '4 minutes' as later from commitments where id = ${c.id}`;
    expect(row).toEqual({ checking_since: null, later: true });
    const ok2 = await runCheck(c.id, { sql });
    expect(ok2.receipt.body.prev_sha256).toBe(errors[0].sha256);
    const walk = await verifyChain(await receiptsOf(c.id));
    expect(walk).toMatchObject({ ok: true });
    expect(walk.order).toHaveLength(3);
  });

  it("opens one incident on a true disagreement, none on an outage, and closes it when the providers agree (Missing 5)", async () => {
    const token = addr("f1");
    const team = addr("f2");
    outflow(token, team, "2025-09-01T00:00:00Z", 5n * E18);
    const key = `0x${txn.toString(16).padStart(64, "0")}:0`;
    setNow("2025-12-01T00:00:00Z");
    const c = await makeCommitment(spec(token, team, { threshold: "0", threshold_base_units: "0", window: { start: "2025-08-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" } }));
    confirm.failConfirm = true;
    try {
      const outage = await runCheck(c.id, { sql });
      expect(outage.decision.reason).toMatch(/awaiting confirmation from a second evidence provider/);
    } finally {
      confirm.failConfirm = false;
    }
    expect(await listIncidents({ commitmentId: c.id }, sql)).toHaveLength(0);
    confirm.hidden.add(key);
    try {
      const d1 = await runCheck(c.id, { sql });
      expect(d1.decision).toMatchObject({ status: "at_risk", final: false });
      expect(d1.decision.reason).toMatch(/recorded as an incident for review/);
      await runCheck(c.id, { sql });
      const open = await listIncidents({ commitmentId: c.id, open: true }, sql);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ kind: "provider_disagreement", receipt_id: d1.receipt.id });
    } finally {
      confirm.hidden.delete(key);
    }
    const agreed = await runCheck(c.id, { sql });
    expect(agreed.decision).toMatchObject({ status: "breached", final: true });
    expect(await listIncidents({ commitmentId: c.id, open: true }, sql)).toHaveLength(0);
    expect((await listIncidents({ commitmentId: c.id }, sql))[0].close_reason).toMatch(/providers agree/);

    // Hindcast of the same commitment: the replay never signs Breached, and records the replayed range (Bugs 17).
    const run = await runHindcastFor(c.id, { refresh: false }, sql);
    const [receipt] = (await receiptsOf(c.id)).filter((r) => r.body.receipt_id === run.receiptId);
    expect(receipt.body.result.status).not.toBe("breached");
    expect(run.result.lanes[0].firstBreachedAt).not.toBeNull();
    const [h] = await sql<{ params: { from: number; to: number } }[]>`select params from hindcast_runs where id = ${run.id}`;
    expect(receipt.body.chain.from_block).toBe(primary.blockAt(h.params.from).toString());
    expect(receipt.body.chain.to_block).toBe(primary.blockAt(h.params.to).toString());
  });

  it("starts a window at the block stamped exactly at its start (Bug 9)", async () => {
    const token = addr("91");
    const team = addr("92");
    outflow(token, team, "2025-08-01T00:00:00Z", 7n);
    setNow("2025-12-01T00:00:00Z");
    const s = spec(token, team, { threshold: "0", threshold_base_units: "0", window: { start: "2025-08-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" } });
    const got = await collectEvidence(s, { sql, adapter: primary });
    expect(got.windowFromBlock).toBe(primary.blockAt(Date.parse("2025-08-01T00:00:00Z") / 1000));
    expect(got.evidence.transfers.map((t) => t.amount)).toEqual([7n]);
    expect(runMethod(s, got.evidence).outcome).toBe("violated");
  });

  it("never merges scan cursors that leave a hole (Bug 6)", async () => {
    const a = addr("61");
    const t = addr("62");
    expect(await saveCursor(sql, 8453, t, a, 500n, 750n)).toBe(true);
    expect(await saveCursor(sql, 8453, t, a, 100n, 350n)).toBe(false);
    const [c1] = await sql<{ f: string; t: string }[]>`select scanned_from::text as f, scanned_to::text as t from scan_cursors where token = ${t} and from_addr = ${a}`;
    expect(c1).toEqual({ f: "500", t: "750" });
    expect(await saveCursor(sql, 8453, t, a, 100n, 499n)).toBe(true); // touches: merges
    expect(await saveCursor(sql, 8453, t, a, 700n, 900n)).toBe(true); // overlaps: merges
    const [c2] = await sql<{ f: string; t: string }[]>`select scanned_from::text as f, scanned_to::text as t from scan_cursors where token = ${t} and from_addr = ${a}`;
    expect(c2).toEqual({ f: "100", t: "900" });
  });

  it("prunes settled webhook deliveries and delivered events older than 30 days, nothing else (Perf 5)", async () => {
    const hook = newId("kw");
    await sql`insert into webhooks (id, url, secret, events) values (${hook}, 'https://example.org/h', 's', ${["commitment.status_changed"]})`;
    const [old] = await sql<{ id: string }[]>`insert into outbox (event_type, payload, dedupe_key, created_at, delivered_at) values ('x', '{}', 'old-1', now() - interval '40 days', now() - interval '40 days') returning id::text`;
    const [oldPending] = await sql<{ id: string }[]>`insert into outbox (event_type, payload, dedupe_key, created_at, delivered_at) values ('x', '{}', 'old-2', now() - interval '40 days', now() - interval '40 days') returning id::text`;
    const [fresh] = await sql<{ id: string }[]>`insert into outbox (event_type, payload, dedupe_key, delivered_at) values ('x', '{}', 'new-1', now()) returning id::text`;
    await sql`insert into webhook_deliveries (webhook_id, outbox_id, status) values (${hook}, ${old.id}, 'delivered'), (${hook}, ${oldPending.id}, 'pending'), (${hook}, ${fresh.id}, 'delivered')`;
    const r = await pruneDeliveredEvents(sql);
    expect(r.deliveries).toBe(1);
    const left = (await sql<{ dedupe_key: string }[]>`select dedupe_key from outbox where dedupe_key in ('old-1', 'old-2', 'new-1') order by dedupe_key`).map((x) => x.dedupe_key);
    expect(left).toEqual(["new-1", "old-2"]);
  });

  it("refuses a plaintext database signer key in production and accepts the encrypted live setup (Security 5)", async () => {
    const saved = { ...process.env };
    try {
      await sql`delete from kept_secrets where name = 'KEPT_SIGNER_PRIVATE_KEY'`;
      for (const k of ["KEPT_SIGNER_PRIVATE_KEY", "KEPT_SECRETS_KEK", "KEPT_ALLOW_DEV_KEYS"]) delete process.env[k];
      (process.env as Record<string, string>).NODE_ENV = "production";
      resetBootstrapForTests();
      await expect(bootstrapSecrets()).rejects.toThrow(/refusing to start/);
      const [none] = await sql<{ n: number }[]>`select count(*)::int as n from kept_secrets where name = 'KEPT_SIGNER_PRIVATE_KEY'`;
      expect(none.n).toBe(0); // nothing generated in plaintext

      // A plaintext key left in the database from before: refused without a KEK...
      await sql`insert into kept_secrets (name, value) values ('KEPT_SIGNER_PRIVATE_KEY', ${`0x${"5a".repeat(32)}`})`;
      resetBootstrapForTests();
      await expect(bootstrapSecrets()).rejects.toThrow(/refusing to start/);
      // ...and encrypted at rest, then accepted, once the KEK is set (the live configuration).
      delete process.env.KEPT_SIGNER_PRIVATE_KEY;
      process.env.KEPT_SECRETS_KEK = "44".repeat(32);
      resetBootstrapForTests();
      await bootstrapSecrets();
      expect(signerKeySource()).toBe("database-encrypted");
      const [row] = await sql<{ value: string }[]>`select value from kept_secrets where name = 'KEPT_SIGNER_PRIVATE_KEY'`;
      expect(row.value.startsWith("enc:v1:")).toBe(true);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      resetBootstrapForTests();
      resetEnvCache();
    }
  });

  it("refuses a receipt chain fork in the database, and keeps 008's guarantee where a duplicate blocks its index (Missing 6, Bugs 18)", async () => {
    const [r] = await sql<{ commitment_id: string; prev_sha256: string; id: string }[]>`select commitment_id, prev_sha256, id from receipts where prev_sha256 is not null limit 1`;
    await expect(
      sql`insert into receipts (id, kind, commitment_id, version, body, canonical, sha256, prev_sha256, signature, signer)
          values ('kr_FORK', 'verification', ${r.commitment_id}, 1, '{}', '{}', 'fork-sha', ${r.prev_sha256}, '0x', '0x')`,
    ).rejects.toThrow(/receipts_one_successor/);

    // A database where a draft already became two versions: 016 keeps them and refuses a third.
    const sixteen = readFileSync(join(process.cwd(), "src/db/migrations/016_chain_integrity.sql"), "utf8");
    const fifteen = readFileSync(join(process.cwd(), "src/db/migrations/015_incidents_indexes.sql"), "utf8");
    await sql.unsafe(fifteen); // idempotent
    await sql`drop index commitment_versions_one_per_draft`;
    const a = await makeCommitment(spec(addr("71"), addr("72")));
    const b = await makeCommitment(spec(addr("73"), addr("74")));
    const ex = newId("kx");
    await sql`insert into extractions (id, snapshot_id, content_sha256, status) values (${ex}, ${a.snapshotId}, 'ab', 'done')`;
    const addVersion = (c: typeof a, v: number) =>
      sql`insert into commitment_versions (id, commitment_id, version, snapshot_id, extraction_id, draft_index, spec, change_kind, confirmed_by, published_at)
          select ${newId("kv")}, ${c.id}, ${v}, snapshot_id, ${ex}, 0, spec, 'policy_change', 'test', now() from commitment_versions where id = ${c.versionId}`;
    await addVersion(a, 2);
    await addVersion(b, 2);
    await sql.unsafe(sixteen);
    await sql.unsafe(sixteen); // idempotent
    const [idx] = await sql<{ n: number }[]>`select count(*)::int as n from pg_indexes where indexname = 'commitment_versions_one_per_draft'`;
    expect(idx.n).toBe(0);
    await expect(addVersion(a, 3)).rejects.toThrow(/already a commitment version/);
    const [kept] = await sql<{ n: number }[]>`select count(*)::int as n from commitment_versions where extraction_id = ${ex}`;
    expect(kept.n).toBe(2);
  });
});
