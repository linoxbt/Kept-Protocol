/**
 * System 02 + 03: run a deterministic check for one commitment and record the result.
 * SERV is never called here; if SERV is down, monitoring is unaffected.
 */
import type { ChainAdapter } from "@/chain/adapter";
import { getChain } from "@/chain";
import { METHOD_VERSIONS, runMethod } from "@/core/methods";
import { BREACH_CAPABLE, breachProof, MAX_PROOF_TRANSFERS, deriveStatus, type ProviderConfirmation, type StatusDecision } from "@/core/status";
import type { CommitmentSpec, MethodResult, Status, Transfer } from "@/core/types";
import { ArchiveRequired } from "@/chain/evm";
import { db, type Q, type Sql } from "@/db/client";
import { codeCommit } from "@/lib/env";
import { newId } from "@/lib/ids";
import { isDevSigner, getSigner } from "@/receipts/signer";
import { canonicalJson, sha256Hex, type ReceiptBody } from "@/receipts/receipt";
import { listVersions, loadCommitment } from "./commitments";
import { activeDispute } from "./disputes";
import { startJob, type Defer } from "./jobs";
import { NotFound } from "./sources";
import { cachedTransfers, collectEvidence, firstBlockAtOrAfter, positiveIntEnv, watchedAddresses, type CollectedEvidence } from "./evidence";
import { insertReceipt, type StoredReceipt } from "./receipts";
import { closeIncidents, openIncident } from "./incidents";

export const METHOD_LIMITATIONS: Record<string, string[]> = {
  erc20_outflow_v1: [
    "Counts ERC-20 Transfer logs only; tokens held by addresses not in the subject list are not covered.",
    "Bridged, wrapped or rebasing representations of the token are not covered.",
    "Moves between addresses the reviewer confirmed as the same entity are not counted.",
    "Tokens burned from a locked address (sent to the zero or 0x…dEaD address) are destroyed, not moved, and are not counted as leaving the lock.",
  ],
  vesting_schedule_v1: [
    "Releases are measured as Transfer logs out of the vesting contract.",
    "A contract schedule faster than stated is an early warning; it becomes a breach only when tokens actually leave early.",
    "Releases are compared with the stated schedule allowing the larger of 1 day and 0.5% of its duration (calendar months vs. contract seconds, start-time offsets).",
  ],
  burn_v1: [
    "Only burns sent by the attributed executor to the zero or 0x…dEaD address count.",
    "A custom burn function that emits no Transfer log is not detected in this method version.",
  ],
};

/** Blocks the confirmation provider recounts per check; long periods resume on the next check. */
export const MAX_CONFIRM_BLOCKS_PER_CHECK = BigInt(positiveIntEnv("KEPT_MAX_CONFIRM_BLOCKS", 3_000_000));
/** Each recount step covers at most this many blocks; progress is saved after every step. */
const CONFIRM_STEP_BLOCKS = BigInt(positiveIntEnv("KEPT_CONFIRM_STEP_BLOCKS", 250_000));
/**
 * Wall-clock budget per check for the recount. Through the archive fallback one step can take
 * hundreds of RPC calls; without a budget a check could outlive its lease and run twice.
 */
export const CONFIRM_TIME_BUDGET_MS = positiveIntEnv("KEPT_CONFIRM_TIME_BUDGET_MS", 90_000);

export interface Confirmation {
  confirmation: ProviderConfirmation;
  detail: string;
  /** True while a resumable recount is still running: check again soon. */
  inProgress?: boolean;
}

/** The block range a result was computed over, when it is not the evidence's finalized head. */
export interface ResultRange {
  toBlock: bigint;
  toTime: number;
}

interface StoredTransfer {
  txHash: string;
  logIndex: number | string;
  blockNumber: string;
  blockTime: number | string;
  token: string;
  from: string;
  to: string;
  amount: string;
}

const toStored = (t: Transfer): StoredTransfer => ({ txHash: t.txHash, logIndex: t.logIndex, blockNumber: t.blockNumber.toString(), blockTime: t.blockTime, token: t.token, from: t.from, to: t.to, amount: t.amount.toString() });
const fromStored = (t: StoredTransfer): Transfer => ({
  txHash: t.txHash as `0x${string}`,
  logIndex: Number(t.logIndex),
  blockNumber: BigInt(t.blockNumber),
  blockTime: Number(t.blockTime),
  token: t.token as `0x${string}`,
  from: t.from as `0x${string}`,
  to: t.to as `0x${string}`,
  amount: BigInt(t.amount),
});

type Recounted = { done: true; transfers: Transfer[]; from: bigint; to: bigint } | { done: false; confirmation: Confirmation };

/**
 * Recounts every transfer the method reads over EXACTLY [from, to] on the confirmation provider.
 * Progress is stored per spec and only ever extended: a later check with a higher head scans just
 * the new blocks, and a result over a shorter range (a breach found during backfill) filters the
 * stored recount down to its own range. So the recount always covers the range the result used.
 */
async function recountRange(spec: CommitmentSpec, from: bigint, to: bigint, confirm: ChainAdapter, sql: Sql | undefined, budget: bigint, deadline: number): Promise<Recounted> {
  const executor = (spec.burn?.executor ?? "").toLowerCase();
  const burnSet = new Set((spec.burn?.burn_addresses ?? []).map((a) => a.toLowerCase()));
  const keep = (t: Transfer) => !burnSet.size || burnSet.has(t.to.toLowerCase());
  const query = (a: bigint, b: bigint) => confirm.getTransfers({ token: spec.token.address as `0x${string}`, from: executor ? [executor as `0x${string}`] : watchedAddresses(spec), fromBlock: a, toBlock: b });
  if (!sql) {
    // No database (offline Grifter, unit tests): recount the whole range in one go.
    return { done: true, transfers: (await query(from, to)).filter(keep), from, to };
  }
  const key = sha256Hex(canonicalJson(spec));
  await sql`insert into confirm_recounts (spec_sha256, chain_id, from_block, to_block, scanned_to)
            values (${key}, ${spec.chain_id}, ${from.toString()}, ${to.toString()}, ${(from - 1n).toString()})
            on conflict (spec_sha256) do nothing`;
  type Row = { from_block: string; to_block: string; scanned_to: string; transfers: StoredTransfer[] };
  const read = async () => (await sql<Row[]>`select from_block::text, to_block::text, scanned_to::text, transfers from confirm_recounts where spec_sha256 = ${key}`)[0];
  let row = await read();
  if (BigInt(row.from_block) !== from) {
    // Stored under an older window-start rule: restart at the block the result starts from.
    await sql`update confirm_recounts set from_block = ${from.toString()}, to_block = ${to.toString()}, scanned_to = ${(from - 1n).toString()}, transfers = '[]'::jsonb, updated_at = now()
              where spec_sha256 = ${key} and from_block = ${row.from_block}`;
    row = await read();
    if (BigInt(row.from_block) !== from) return { done: false, confirmation: { confirmation: "unavailable", detail: "another check is recounting this period on the confirmation provider", inProgress: true } };
  }
  if (BigInt(row.to_block) < to) await sql`update confirm_recounts set to_block = greatest(to_block, ${to.toString()}) where spec_sha256 = ${key}`;
  let scanned = BigInt(row.scanned_to);
  const found = row.transfers.map(fromStored);
  let remaining = budget;
  while (scanned < to && remaining > 0n && Date.now() < deadline) {
    const step = remaining < CONFIRM_STEP_BLOCKS ? remaining : CONFIRM_STEP_BLOCKS;
    const end = scanned + step < to ? scanned + step : to;
    const chunk = (await query(scanned + 1n, end)).filter(keep);
    // Append only the new chunk, and only if nobody else advanced the recount meanwhile.
    const moved = await sql`update confirm_recounts set scanned_to = ${end.toString()}, transfers = transfers || ${sql.json(chunk.map(toStored) as never)}::jsonb, updated_at = now()
              where spec_sha256 = ${key} and scanned_to = ${scanned.toString()} returning 1`;
    if (!moved.length) return { done: false, confirmation: { confirmation: "unavailable", detail: "another check is recounting this period on the confirmation provider", inProgress: true } };
    found.push(...chunk);
    remaining -= end - scanned;
    scanned = end;
  }
  if (scanned < to) {
    const pct = Number(((scanned - from + 1n) * 100n) / (to - from + 1n));
    return { done: false, confirmation: { confirmation: "unavailable", detail: `independent recount on the confirmation provider in progress: ${Math.max(0, Math.min(99, pct))}% of the period`, inProgress: true } };
  }
  const seen = new Set<string>();
  const transfers = found.filter((t) => {
    const k = `${t.txHash.toLowerCase()}:${t.logIndex}`;
    if (seen.has(k) || t.blockNumber < from || t.blockNumber > to) return false;
    seen.add(k);
    return true;
  });
  return { done: true, transfers, from, to };
}

const sumOf = (list: Transfer[]) => list.reduce((a, t) => a + t.amount, 0n);

/**
 * Recounts on the second provider instead of confirming transfers one by one: a shortfall (burns)
 * or a violation resting on too many transfers. The recount covers the same blocks as the result
 * and is evaluated "as of" the result's own end block.
 */
async function recountShortfall(
  spec: CommitmentSpec,
  result: MethodResult,
  collected: CollectedEvidence,
  confirm: ChainAdapter,
  sql: Sql | undefined,
  budget: bigint,
  opts: { range?: ResultRange; deadline: number },
): Promise<Confirmation> {
  const toBlock = opts.range?.toBlock ?? collected.evidence.finalizedBlock;
  const toTime = opts.range?.toTime ?? collected.evidence.asOf;
  const r = await recountRange(spec, collected.windowFromBlock, toBlock, confirm, sql, budget, opts.deadline);
  if (!r.done) return r.confirmation;
  const again = runMethod(spec, { ...collected.evidence, transfers: r.transfers, unfinalizedTransfers: [], finalizedBlock: toBlock, finalizedTime: toTime, asOf: toTime });
  const over = `blocks ${r.from}–${r.to}`;
  if (spec.method_id === "burn_v1") {
    return again.computed_value === result.computed_value
      ? { confirmation: "confirmed", detail: `shortfall recounted independently over ${over}` }
      : { confirmation: "disagreed", detail: `over ${over} the confirmation provider counted ${again.computed_value} burned, the primary ${result.computed_value}` };
  }
  const proof = breachProof(spec, result);
  if (!proof) return { confirmation: "unavailable", detail: "no outflow from an address with confirmed attribution exceeds the limit on its own" };
  const proofSum = sumOf(proof.transfers);
  if (spec.method_id === "erc20_outflow_v1") {
    // The breach-capable subjects' recounted outflow over the same blocks must reach the proof.
    const capable = new Set(spec.subjects.filter((s) => BREACH_CAPABLE.has(s.attribution.level)).map((s) => s.address.toLowerCase()));
    const recounted = sumOf(again.counted.filter((t) => capable.has(t.from.toLowerCase())));
    return recounted >= proofSum
      ? { confirmation: "confirmed", detail: `outflow recounted independently over ${over}: ${recounted} from addresses with confirmed attribution, at least the ${proofSum} the violation rests on` }
      : { confirmation: "disagreed", detail: `over ${over} the confirmation provider counted ${recounted} leaving addresses with confirmed attribution, less than the ${proofSum} the violation rests on` };
  }
  // Vesting: the recount must show a breach-capable violation of its own.
  const p2 = again.outcome === "violated" ? breachProof(spec, again) : null;
  return p2
    ? { confirmation: "confirmed", detail: `releases recounted independently over ${over}` }
    : { confirmation: "disagreed", detail: `over ${over} the confirmation provider's releases (${again.computed_value}) do not exceed the stated schedule` };
}

export async function confirmViolation(
  spec: CommitmentSpec,
  result: MethodResult,
  collected: CollectedEvidence,
  confirm: ChainAdapter,
  sql?: Sql,
  budget: bigint = MAX_CONFIRM_BLOCKS_PER_CHECK,
  opts: { range?: ResultRange; deadline?: number } = {},
): Promise<Confirmation> {
  if (result.outcome !== "violated") return { confirmation: "not_needed", detail: "no violation to confirm" };
  const deadline = opts.deadline ?? Date.now() + CONFIRM_TIME_BUDGET_MS;
  try {
    if (result.violating.length > 0) {
      // Confirm every transfer in the proof (the breach-capable transfers whose sum alone exceeds
      // the limit), not just the one that crossed it: the earlier ones built the total.
      const proof = breachProof(spec, result);
      if (!proof) return { confirmation: "unavailable", detail: "no outflow from an address with confirmed attribution exceeds the limit on its own" };
      // Too many to confirm one by one (many small sells, stream withdrawals): recount every transfer
      // from the watched addresses on the second provider instead (resumable across checks).
      if (proof.transfers.length > MAX_PROOF_TRANSFERS) return await recountShortfall(spec, result, collected, confirm, sql, budget, { range: opts.range, deadline });
      const answers = await Promise.all(proof.transfers.map((t) => confirm.confirmTransfer(t).catch(() => "unavailable" as const)));
      const mismatched = answers.filter((a) => a === "mismatch").length;
      const unavailable = answers.filter((a) => a === "unavailable").length;
      if (mismatched) return { confirmation: "disagreed", detail: `the confirmation provider shows ${mismatched} of ${answers.length} transfer(s) the violation rests on differently (missing, reverted or with other fields)` };
      if (unavailable) return { confirmation: "unavailable", detail: `the confirmation provider could not be read, or has not finalized the block yet, for ${unavailable} of ${answers.length} transfer(s)` };
      return { confirmation: "confirmed", detail: `${proof.transfers.length} transfer(s) proving the violation independently confirmed at finalized blocks` };
    }
    // A shortfall (absence of burns) is confirmed by a full, resumable recount on the second provider.
    return await recountShortfall(spec, result, collected, confirm, sql, budget, { range: opts.range, deadline });
  } catch (e) {
    return { confirmation: "unavailable", detail: `confirmation provider error: ${e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : e}` };
  }
}

export interface Evaluation {
  result: MethodResult;
  decision: StatusDecision;
  collected: CollectedEvidence;
  confirmation: Confirmation;
  /** Set when a breach was decided during backfill: the result covers blocks up to this transfer only. */
  range?: ResultRange;
}

/** Evidence + method + confirmation + status. No writes except the log cache. */
export async function evaluate(spec: CommitmentSpec, sql: Sql = db(), opts: { budgetBlocks?: bigint; confirm?: boolean } = {}): Promise<Evaluation> {
  const chain = getChain(spec.chain_id);
  const collected = await collectEvidence(spec, { sql, adapter: chain.primary, budgetBlocks: opts.budgetBlocks });
  let result = runMethod(spec, collected.evidence);
  let range: Evaluation["range"];
  if (!collected.complete) {
    // Outflows and releases only accumulate, so a violation in the scanned part is real.
    const partial = runMethod(spec, { ...collected.evidence, transfers: collected.partialTransfers });
    if (partial.outcome === "violated" && spec.method_id !== "burn_v1") {
      // Decide (and later prove) the breach over exactly the blocks up to the transfer that broke the
      // limit, so the receipt's block range is the one the result was computed from.
      const crossing = partial.violating[0];
      const upTo = collected.partialTransfers.filter((t) => t.blockNumber <= crossing.blockNumber);
      range = { toBlock: crossing.blockNumber, toTime: crossing.blockTime };
      result = runMethod(spec, { ...collected.evidence, transfers: upTo, finalizedBlock: crossing.blockNumber, finalizedTime: crossing.blockTime, asOf: crossing.blockTime });
    } else {
      const pct = scanProgress(collected);
      return {
        result,
        collected,
        confirmation: { confirmation: "not_needed", detail: "backfill in progress", inProgress: true },
        decision: { status: "awaiting_evidence", final: false, reason: `Backfilling chain evidence: ${pct}% of the window scanned (to block ${collected.scannedTo}).` },
      };
    }
  }
  // Previews never confirm: their attribution is unconfirmed, so they can never be a breach anyway.
  const confirmation: Confirmation =
    opts.confirm === false
      ? { confirmation: "unavailable", detail: "previews are not independently confirmed" }
      : await confirmViolation(spec, result, collected, chain.confirm, sql, opts.budgetBlocks ?? MAX_CONFIRM_BLOCKS_PER_CHECK, { range });
  const decision = deriveStatus(spec, result, confirmation.confirmation);
  return { result, decision, collected, confirmation, range };
}

function scanProgress(c: CollectedEvidence): number {
  const total = c.evidence.latestBlock - c.windowFromBlock;
  if (total <= 0n) return 100;
  const done = c.scannedTo - c.windowFromBlock;
  return Math.max(0, Math.min(99, Number((done * 100n) / total)));
}

const ev = (t: Transfer) => ({
  tx_hash: t.txHash,
  log_index: t.logIndex,
  block_number: t.blockNumber.toString(),
  block_time: t.blockTime,
  from: t.from,
  to: t.to,
  amount: t.amount.toString(),
});

export interface CheckOutcome {
  checkId: string;
  receipt: StoredReceipt;
  decision: StatusDecision;
  changed: boolean;
}

/** How often a running check renews its lease (claimDue treats a lease older than 10 minutes as dead). */
const LEASE_HEARTBEAT_MS = 60_000;

/** The check lost its lease (another process claimed the commitment): it writes nothing. */
export class LeaseLost extends Error {
  constructor(commitmentId: string) {
    super(`check lease on ${commitmentId} was taken over by another process; this run recorded nothing`);
  }
}

/**
 * Holds the commitment's check lease (checking_since) for the duration of a check: adopts the lease
 * the caller claimed (claimDue / claimForCheck) or takes a free one, renews it while the check runs,
 * and notices when another process has taken it over.
 */
async function holdLease(commitmentId: string, sql: Sql) {
  const [cur] = await sql<{ lease: string | null }[]>`select checking_since::text as lease from commitments where id = ${commitmentId}`;
  let lease = cur?.lease ?? null;
  if (!lease) {
    const [t] = await sql<{ lease: string }[]>`update commitments set checking_since = clock_timestamp() where id = ${commitmentId} and checking_since is null returning checking_since::text as lease`;
    lease = t?.lease ?? (await sql<{ lease: string | null }[]>`select checking_since::text as lease from commitments where id = ${commitmentId}`)[0]?.lease ?? null;
  }
  const state: { lease: string | null; lost: boolean } = { lease, lost: false };
  let inflight: Promise<unknown> = Promise.resolve();
  const beat = setInterval(() => {
    inflight = sql<{ lease: string }[]>`update commitments set checking_since = clock_timestamp() where id = ${commitmentId} and checking_since::text = ${state.lease} returning checking_since::text as lease`
      .then((rows) => {
        if (rows.length) state.lease = rows[0].lease;
        else state.lost = true;
      })
      .catch(() => {});
  }, LEASE_HEARTBEAT_MS);
  beat.unref?.();
  return {
    state,
    /** Stops renewing; waits for a renewal in flight so it cannot race the final transaction. */
    async stop() {
      clearInterval(beat);
      await inflight;
    },
    /** Releases the lease if this run still holds it (any exit path). */
    async release() {
      clearInterval(beat);
      await inflight;
      if (state.lease) await sql`update commitments set checking_since = null where id = ${commitmentId} and checking_since::text = ${state.lease}`.catch(() => {});
    },
  };
}

/** Never put a provider's raw error text (it can carry an RPC URL with a key) into a signed receipt. */
function failureCategory(e: unknown): string {
  if (e instanceof ArchiveRequired) return "the chain provider has no archive access for this commitment's window";
  if (e instanceof LeaseLost) return "the check was taken over by another process";
  return "a chain provider request failed";
}

/**
 * A failed check is recorded in `checks` and, once per failure streak, as a signed receipt with
 * outcome "error" that keeps the last status: the hash chain shows the gap instead of hiding it.
 * Repeat failures (retries every 5 minutes) add `checks` rows only, so an outage does not flood the
 * chain or the anchoring queue.
 */
async function recordFailure(sql: Sql, ctx: { commitmentId: string; checkId: string; version: { id: string; version: number }; spec: CommitmentSpec; statement: ReceiptBody["statement"]; lease: string | null }, e: unknown): Promise<void> {
  const msg = e instanceof Error ? e.message : String(e);
  const { commitmentId, spec } = ctx;
  await sql.begin(async (tx) => {
    const [locked] = await tx<{ status: Status; final: boolean; lease: string | null }[]>`select status, final, checking_since::text as lease from commitments where id = ${commitmentId} for update`;
    const holder = !locked.lease || locked.lease === ctx.lease;
    let receiptId: string | null = null;
    const [last] = await tx<{ outcome: string | null; chain: ReceiptBody["chain"] | null }[]>`
      select body->'result'->>'outcome' as outcome, body->'chain' as chain from receipts where commitment_id = ${commitmentId} order by created_at desc, id desc limit 1`;
    if (holder && !(e instanceof LeaseLost) && last?.outcome !== "error") {
      const prevChain = last?.chain ?? null;
      const receipt = await insertReceipt(tx, {
        receipt_version: 1,
        kind: "verification",
        commitment_id: commitmentId,
        commitment_version: ctx.version.version,
        issued_at: new Date().toISOString(),
        statement: ctx.statement,
        spec,
        method: { id: spec.method_id, version: METHOD_VERSIONS[spec.method_id], code_commit: codeCommit() },
        chain: {
          chain_id: spec.chain_id,
          token: spec.token.address,
          subjects: spec.subjects.map((s) => s.address),
          from_block: prevChain?.from_block ?? "0",
          to_block: prevChain?.to_block ?? "0",
          to_block_finalized: false,
          to_block_time: prevChain?.to_block_time ?? 0,
        },
        evidence: [],
        result: {
          status: locked.status,
          final: locked.final,
          outcome: "error",
          computed_value: "0",
          threshold_base_units: spec.threshold_base_units,
          comparator: spec.comparator,
          reason: `Check failed: ${failureCategory(e)}. The last status stands; the check is retried in about 5 minutes.`,
          warnings: [],
        },
        attribution: spec.subjects.map((s) => ({ address: s.address, level: s.attribution.level, evidence: s.attribution.evidence })),
        providers: [{ name: getChain(spec.chain_id).primary.name, role: "primary", result: "error" }],
        limitations: [
          "This receipt records a failed check, not a verdict: no chain evidence was evaluated. The block range is the previous receipt's.",
          "Consecutive failures are recorded once; the next successful check issues a normal receipt.",
        ],
        replay: null,
      });
      receiptId = receipt.id;
    }
    await tx`insert into checks (id, commitment_id, commitment_version_id, method_id, method_version, error, receipt_id, finished_at)
             values (${ctx.checkId}, ${commitmentId}, ${ctx.version.id}, ${spec.method_id}, ${METHOD_VERSIONS[spec.method_id]}, ${msg.slice(0, 1000)}, ${receiptId}, now())`;
    if (holder) await tx`update commitments set checking_since = null, next_check_at = now() + interval '5 minutes' where id = ${commitmentId}`;
  });
}

export async function runCheck(commitmentId: string, opts: { sql?: Sql; trigger?: string } = {}): Promise<CheckOutcome> {
  const sql = opts.sql ?? db();
  const bundle = await loadCommitment(commitmentId, sql);
  if (!bundle) throw new Error(`commitment ${commitmentId} not found`);
  const { version, snapshot, source } = bundle;
  const spec = version.spec;
  const checkId = newId("kk");
  const statement: ReceiptBody["statement"] = { url: source?.url ?? null, excerpt: spec.excerpt, content_sha256: snapshot.content_sha256, captured_at: snapshot.captured_at.toISOString() };
  const lease = await holdLease(commitmentId, sql);
  try {
    // Read before the (possibly long) evaluation: if the dispute or the version changes while it
    // runs, the final transaction sees it and does not let this result settle the record.
    const dispute = await activeDispute(commitmentId, sql);
    let evaluation: Evaluation;
    try {
      evaluation = await evaluate(spec, sql);
      if (lease.state.lost) throw new LeaseLost(commitmentId);
    } catch (e) {
      // The chain read failed: keep the last good status, record the failure, retry soon.
      await lease.stop();
      await recordFailure(sql, { commitmentId, checkId, version, spec, statement, lease: lease.state.lease }, e).catch(async () => {
        await sql`update commitments set next_check_at = now() + interval '5 minutes' where id = ${commitmentId}`.catch(() => {});
      });
      throw e;
    }
    return await recordCheck(sql, { commitmentId, checkId, bundle, evaluation, lease, dispute });
  } finally {
    await lease.release();
  }
}

async function recordCheck(
  sql: Sql,
  ctx: {
    commitmentId: string;
    checkId: string;
    bundle: NonNullable<Awaited<ReturnType<typeof loadCommitment>>>;
    evaluation: Evaluation;
    lease: Awaited<ReturnType<typeof holdLease>>;
    dispute: Awaited<ReturnType<typeof activeDispute>>;
  },
): Promise<CheckOutcome> {
  const { commitmentId, checkId, bundle, evaluation, lease, dispute } = ctx;
  const { version, snapshot, source } = bundle;
  const spec = version.spec;
  const { result, collected, confirmation } = evaluation;
  // An accepted dispute overlays the status until it is resolved; the mechanical result stays in the reason.
  const stored = dispute ? null : await standingBreach(commitmentId, version, sql);
  // No recorded breach under an earlier version: check the evidence itself, so a violation that was
  // still At risk (awaiting finality or the second provider) when the promise was revised is not
  // erased by the revision.
  const earlier = dispute || stored ? null : await earlierVersionViolation(commitmentId, version, evaluation.collected, sql);
  const standing = stored ?? (earlier?.kind === "breach" ? earlier : null);
  const decision: StatusDecision = dispute
    ? { status: "disputed", final: false, reason: `Under review after a dispute (${dispute.id}). Mechanical result: ${evaluation.decision.reason}` }
    : standing
      ? {
          status: "breached",
          final: true,
          reason: `Breached under v${standing.version}: ${standing.reason.replace(/^Condition not met:\s*/, "")}. The promise was revised afterwards (v${version.version}); a later revision does not undo a breach. Under v${version.version} alone: ${evaluation.decision.reason}`,
        }
      : earlier?.kind === "pending"
        ? { status: "at_risk", final: false, reason: `${earlier.reason}. The promise was revised afterwards (v${version.version}); a later revision does not undo a breach. Under v${version.version} alone: ${evaluation.decision.reason}` }
        : evaluation.decision;
  const signer = getSigner();
  const limitations = [...(METHOD_LIMITATIONS[spec.method_id] ?? []), ...result.notes];
  if (!collected.complete) limitations.push(`Evidence backfill incomplete: scanned to block ${collected.scannedTo}.`);
  if (evaluation.range) limitations.push(`Breach found during backfill: the result covers blocks up to ${evaluation.range.toBlock}, the transfer that broke the limit. Addresses not yet scanned that far can only add to the outflow.`);
  if (isDevSigner(signer.address)) limitations.push("Signed with the public development key: this receipt proves nothing until re-issued with Kept's production key.");

  // The block range the result was computed over: the receipt and the checks row record the same one.
  const toBlock = evaluation.range?.toBlock ?? collected.evidence.finalizedBlock;
  const evidenceList = [...result.violating, ...result.counted.filter((t) => !result.violating.includes(t))].slice(0, 500);
  const receiptBody: Omit<ReceiptBody, "signer" | "prev_sha256" | "receipt_id"> = {
    receipt_version: 1,
    kind: "verification",
    commitment_id: commitmentId,
    commitment_version: version.version,
    issued_at: new Date().toISOString(),
    statement: { url: source?.url ?? null, excerpt: spec.excerpt, content_sha256: snapshot.content_sha256, captured_at: snapshot.captured_at.toISOString() },
    spec,
    method: { id: spec.method_id, version: METHOD_VERSIONS[spec.method_id], code_commit: codeCommit() },
    chain: {
      chain_id: spec.chain_id,
      token: spec.token.address,
      subjects: spec.subjects.map((s) => s.address),
      from_block: collected.windowFromBlock.toString(),
      to_block: toBlock.toString(),
      to_block_finalized: true,
      to_block_time: evaluation.range?.toTime ?? collected.evidence.finalizedTime,
    },
    evidence: evidenceList.map(ev),
    result: {
      status: decision.status,
      final: decision.final,
      outcome: result.outcome,
      computed_value: result.computed_value,
      threshold_base_units: result.threshold_base_units,
      comparator: result.comparator,
      reason: decision.reason,
      warnings: result.warnings,
    },
    attribution: spec.subjects.map((s) => ({ address: s.address, level: s.attribution.level, evidence: s.attribution.evidence })),
    providers: [
      { name: collected.providerName, role: "primary", result: collected.complete ? "complete" : "partial" },
      ...(confirmation.confirmation === "not_needed" ? [] : [{ name: getChain(spec.chain_id).confirm.name, role: "confirmation" as const, result: `${confirmation.confirmation}: ${confirmation.detail}` }]),
    ],
    limitations,
    replay: null,
  };

  await lease.stop();
  return sql.begin(async (tx) => {
    const [locked] = await tx<{ status: string; final: boolean; status_reason: string | null; lease: string | null; current_version_id: string | null }[]>`
      select status, final, status_reason, checking_since::text as lease, current_version_id from commitments where id = ${commitmentId} for update`;
    // Another process took the lease over (this run outlived it): write nothing, it has the newer read.
    // A released lease (null) while this run still held one also means another runner finished first.
    if (lease.state.lost || (lease.state.lease !== null && locked.lease !== lease.state.lease)) throw new LeaseLost(commitmentId);
    // The version or the dispute changed while this check ran: the receipt stands for what was read,
    // but it cannot settle the record. Not final, and checked again at once.
    const [nowDispute] = await tx<{ id: string }[]>`select id from disputes where commitment_id = ${commitmentId} and status = 'accepted' order by decided_at limit 1`;
    const stale = locked.current_version_id !== version.id || (nowDispute?.id ?? null) !== (dispute?.id ?? null);
    const final = stale ? false : decision.final;
    const body = stale
      ? {
          ...receiptBody,
          result: { ...receiptBody.result, final: false },
          limitations: [...receiptBody.limitations, "The promise's current version or its dispute changed while this check ran; this result is not final and a fresh check follows at once."],
        }
      : receiptBody;
    const receipt = await insertReceipt(tx, body);
    await tx`insert into checks (id, commitment_id, commitment_version_id, method_id, method_version, from_block, to_block, outcome, status, final, computed_value, providers, receipt_id, finished_at)
             values (${checkId}, ${commitmentId}, ${version.id}, ${spec.method_id}, ${result.method_version}, ${collected.windowFromBlock.toString()}, ${toBlock.toString()},
                     ${result.outcome}, ${decision.status}, ${final}, ${result.computed_value}, ${tx.json(receiptBody.providers)}, ${receipt.id}, now())`;
    if (evidenceList.length) {
      const violatingKeys = new Set(result.violating.map((t) => `${t.txHash}:${t.logIndex}`));
      const rows = evidenceList.map((t) => ({
        id: newId("ke"),
        check_id: checkId,
        chain_id: spec.chain_id,
        tx_hash: t.txHash.toLowerCase(),
        log_index: t.logIndex,
        block_number: t.blockNumber.toString(),
        block_time: new Date(t.blockTime * 1000),
        from_addr: t.from.toLowerCase(),
        to_addr: t.to.toLowerCase(),
        amount: t.amount.toString(),
        kind: violatingKeys.has(`${t.txHash}:${t.logIndex}`) ? "violating" : "counted",
      }));
      await tx`insert into evidence_events ${tx(rows)}`;
    }
    // A true provider disagreement is an incident for a reviewer; agreement closes it again.
    if (confirmation.confirmation === "disagreed") {
      await openIncident(tx, { commitmentId, receiptId: receipt.id, kind: "provider_disagreement", detail: confirmation.detail });
    } else if (confirmation.confirmation === "confirmed" || confirmation.confirmation === "not_needed") {
      await closeIncidents(tx, commitmentId, "provider_disagreement", `providers agree at check ${checkId} (receipt ${receipt.id})`);
    }
    // A stale result keeps the record's status as it was: no status change, no notices. The immediate
    // recheck reads the new version or dispute and moves the status if it should.
    const changed = !stale && (locked.status !== decision.status || locked.final !== final);
    if (changed) {
      await tx`insert into status_changes (id, commitment_id, from_status, to_status, final, receipt_id, reason)
               values (${newId("ksc")}, ${commitmentId}, ${locked.status}, ${decision.status}, ${final}, ${receipt.id}, ${decision.reason})`;
      const type = decision.status === "breached" ? "commitment.condition_failed" : decision.status === "verified" && final ? "commitment.satisfied" : "commitment.status_changed";
      await enqueue(tx, type, commitmentId, `${commitmentId}:${type}:${decision.status}:${final}:${collected.evidence.finalizedBlock}`, {
        commitment_id: commitmentId,
        from: locked.status,
        to: decision.status,
        final,
        reason: decision.reason,
        receipt_id: receipt.id,
      });
      if (type !== "commitment.status_changed") {
        await enqueue(tx, "commitment.status_changed", commitmentId, `${commitmentId}:status:${decision.status}:${final}:${collected.evidence.finalizedBlock}`, {
          commitment_id: commitmentId,
          from: locked.status,
          to: decision.status,
          final,
          reason: decision.reason,
          receipt_id: receipt.id,
        });
      }
    }
    for (const w of result.warnings.filter((x) => x.code === "UNFINALIZED_OUTFLOW")) {
      await enqueue(tx, "transfer.detected", commitmentId, `${commitmentId}:transfer:${w.txHash}`, { commitment_id: commitmentId, tx_hash: w.txHash, detail: w.detail });
    }
    const nextIn = stale ? 0 : final ? 86_400 * 365 : collected.complete && !confirmation.inProgress ? bundle.commitment.check_interval_s : 60;
    const keptStatus = stale ? locked.status : decision.status;
    const keptReason = stale ? locked.status_reason : decision.reason;
    await tx`update commitments set status = ${keptStatus}, final = ${final}, status_reason = ${keptReason},
               last_checked_at = now(), next_check_at = now() + make_interval(secs => ${nextIn}), checking_since = null
             where id = ${commitmentId}`;
    return { checkId, receipt, decision: stale ? { ...decision, status: keptStatus as typeof decision.status, reason: keptReason ?? decision.reason, final: false } : { ...decision, final }, changed };
  });
}

/**
 * A final breach under an earlier version stands: a project cannot clear it by rewriting its
 * promise afterwards. Only a reviewer correction (a version fixing Kept's own reading of the
 * statement) re-evaluates from scratch; disputes are the path for contesting a breach.
 */
export async function standingBreach(
  commitmentId: string,
  current: { version: number; change_kind: string },
  sql: Sql = db(),
): Promise<{ version: number; reason: string; receiptId: string | null } | null> {
  if (current.change_kind === "correction" || current.version <= 1) return null;
  const [b] = await sql<{ version: number; reason: string | null; receipt_id: string | null }[]>`
    select v.version, sc.reason, k.receipt_id
    from checks k
    join commitment_versions v on v.id = k.commitment_version_id
    left join status_changes sc on sc.receipt_id = k.receipt_id and sc.to_status = 'breached'
    where k.commitment_id = ${commitmentId} and k.status = 'breached' and k.final and v.version < ${current.version}
      and not exists (select 1 from commitment_versions c where c.commitment_id = ${commitmentId} and c.change_kind = 'correction' and c.version > v.version and c.version <= ${current.version})
    order by k.finished_at
    limit 1`;
  return b ? { version: b.version, reason: b.reason ?? "the condition was not met", receiptId: b.receipt_id } : null;
}

/**
 * Facts about earlier versions only change from "pending" to "breach", so a found breach is cached.
 * "Nothing found" is cached per finalized block (only for a complete scan), so the rechecks that run
 * every minute while a recount is in progress do not replay every older version each time.
 */
const earlierBreachCache = new Map<string, { kind: "breach"; version: number; reason: string; receiptId: null }>();
const earlierNoneCache = new Map<string, true>();

/**
 * Evaluates each earlier version (since the last correction) over the finalized evidence from
 * before the version that replaced it was published. A violation there that the attribution rules
 * allow to be a breach, confirmed on the second provider, stands whatever later versions say; one
 * not yet confirmed keeps the record At risk. Locks and vesting only (a burn shortfall is decided
 * at the window's end, which a revision before then cannot have hidden).
 */
export async function earlierVersionViolation(
  commitmentId: string,
  current: { version: number; change_kind: string },
  collected: CollectedEvidence,
  sql: Sql = db(),
): Promise<{ kind: "breach"; version: number; reason: string; receiptId: null } | { kind: "pending"; version: number; reason: string } | null> {
  if (current.change_kind === "correction" || current.version <= 1) return null;
  const cacheKey = `${commitmentId}:${current.version}`;
  const cached = earlierBreachCache.get(cacheKey);
  if (cached) return cached;
  const noneKey = `${cacheKey}:${collected.evidence.finalizedBlock}`;
  if (earlierNoneCache.has(noneKey)) return null;
  const versions = await listVersions(commitmentId, sql);
  const lastCorrection = Math.max(0, ...versions.filter((v) => v.change_kind === "correction" && v.version <= current.version).map((v) => v.version));
  for (const v of versions) {
    if (v.version >= current.version || v.version < lastCorrection) continue;
    if (v.spec.method_id === "burn_v1") continue;
    const next = versions.find((x) => x.version === v.version + 1);
    if (!next) continue;
    const until = Math.floor(next.published_at.getTime() / 1000);
    const vStart = Math.floor(Date.parse(v.spec.window.start) / 1000);
    // Bounded read: only this version's window, only before its replacement, only finalized blocks.
    const transfers = await cachedTransfers(sql, v.spec.chain_id, v.spec.token.address, watchedAddresses(v.spec), 0n, collected.evidence.finalizedBlock, { from: vStart, before: until });
    const r = runMethod(v.spec, { ...collected.evidence, transfers, unfinalizedTransfers: [], asOf: until });
    if (r.outcome !== "violated") continue;
    const ifConfirmed = deriveStatus(v.spec, r, "confirmed");
    if (ifConfirmed.status !== "breached") continue; // attribution cannot support a breach
    // Recount (if needed) over this version's own blocks: its window start up to the last block
    // before it was replaced (or the finalized head, if that is earlier).
    const chain = getChain(v.spec.chain_id);
    const vFrom = await firstBlockAtOrAfter(chain.primary, vStart);
    const beforeUntil = await chain.primary.blockAtOrBefore(until - 1);
    const vTo = beforeUntil < collected.evidence.finalizedBlock ? beforeUntil : collected.evidence.finalizedBlock;
    const vCollected: CollectedEvidence = { ...collected, windowFromBlock: vFrom };
    const conf = await confirmViolation(v.spec, r, vCollected, chain.confirm, sql, MAX_CONFIRM_BLOCKS_PER_CHECK, { range: { toBlock: vTo, toTime: until } });
    if (conf.confirmation === "confirmed") {
      const found = { kind: "breach" as const, version: v.version, reason: ifConfirmed.reason, receiptId: null };
      earlierBreachCache.set(cacheKey, found);
      return found;
    }
    return { kind: "pending", version: v.version, reason: `A violation under v${v.version} awaits confirmation: ${ifConfirmed.reason.replace(/^Condition not met:\s*/, "")}` };
  }
  if (collected.complete) {
    if (earlierNoneCache.size > 5_000) earlierNoneCache.clear();
    earlierNoneCache.set(noneKey, true);
  }
  return null;
}

/** Takes the commitment's check lease (the same one the worker uses), so a manual check never runs alongside a scheduled one. */
export async function claimForCheck(commitmentId: string, sql: Sql = db()): Promise<"claimed" | "busy" | "missing"> {
  const rows = await sql<{ id: string }[]>`
    update commitments set checking_since = now()
    where id = ${commitmentId} and (checking_since is null or checking_since < now() - interval '10 minutes')
    returning id`;
  if (rows.length) return "claimed";
  const [c] = await sql<{ id: string }[]>`select id from commitments where id = ${commitmentId}`;
  return c ? "busy" : "missing";
}

/** Starts a check as a background job. */
export async function startCheckJob(commitmentId: string, trigger: string, defer: Defer, sql: Sql = db()): Promise<{ id: string; poll: string } | null> {
  const claim = await claimForCheck(commitmentId, sql);
  if (claim === "missing") throw new NotFound("commitment not found");
  if (claim === "busy") return null;
  return startJob("check", commitmentId, async () => {
    const r = await runCheck(commitmentId, { sql, trigger });
    return { check_id: r.checkId, status: r.decision.status, final: r.decision.final, reason: r.decision.reason, changed: r.changed, receipt_id: r.receipt.id, receipt_sha256: r.receipt.sha256 };
  }, defer, sql);
}

export async function enqueue(tx: Q, type: string, commitmentId: string | null, dedupeKey: string, payload: object): Promise<void> {
  await tx`insert into outbox (event_type, commitment_id, payload, dedupe_key) values (${type}, ${commitmentId}, ${tx.json(payload as never)}, ${dedupeKey})
           on conflict (dedupe_key) do nothing`;
}
