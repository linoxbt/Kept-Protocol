/**
 * Fineprint receipts. A receipt is canonicalized with RFC 8785 (JCS), hashed with SHA-256,
 * chained to the previous receipt of the same commitment, and signed with EIP-191 by Kept's
 * published key. Anyone can recompute the hash and recover the signer without trusting Kept.
 */
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import { recoverMessageAddress, type Hex } from "viem";
import type { CommitmentSpec, Comparator, Outcome, Status, Warning } from "@/core/types";

export const RECEIPT_VERSION = 1;

export interface ReceiptEvidence {
  tx_hash: string;
  log_index: number;
  block_number: string;
  block_time: number;
  from: string;
  to: string;
  amount: string;
}

/**
 * A receipt's outcome: the method's outcome, or "error" for a check that failed before it could
 * evaluate anything (the status is then the last one that stood, and there is no result to rerun).
 */
export type ReceiptOutcome = Outcome | "error";

export interface ReceiptBody {
  receipt_version: number;
  receipt_id: string;
  kind: "verification" | "hindcast" | "extraction";
  commitment_id: string;
  commitment_version: number;
  issued_at: string;
  statement: { url: string | null; excerpt: string; content_sha256: string; captured_at: string };
  spec: CommitmentSpec;
  method: { id: string; version: number; code_commit: string };
  chain: {
    chain_id: number;
    token: string;
    subjects: string[];
    from_block: string;
    to_block: string;
    to_block_finalized: boolean;
    to_block_time: number;
  };
  evidence: ReceiptEvidence[];
  result: {
    status: Status;
    final: boolean;
    outcome: ReceiptOutcome;
    computed_value: string;
    threshold_base_units: string;
    comparator: Comparator;
    reason: string;
    warnings: Warning[];
  };
  attribution: { address: string; level: string; evidence: string | null }[];
  providers: { name: string; role: "primary" | "confirmation"; result: string }[];
  limitations: string[];
  /** Hindcast receipts carry the replay; live checks leave it null. */
  replay: unknown | null;
  prev_sha256: string | null;
  signer: string;
}

export interface SignedReceipt {
  body: ReceiptBody;
  sha256: string;
  signature: Hex;
}

export function canonicalJson(value: unknown): string {
  const out = canonicalize(value);
  if (out === undefined) throw new Error("value cannot be canonicalized");
  return out;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function receiptHash(body: ReceiptBody): string {
  return sha256Hex(canonicalJson(body));
}

export interface ReceiptSigner {
  address: `0x${string}`;
  signHash(hashHex: string): Promise<Hex>;
}

export async function signReceipt(body: Omit<ReceiptBody, "signer">, signer: ReceiptSigner): Promise<SignedReceipt> {
  const full: ReceiptBody = { ...body, signer: signer.address };
  const sha256 = receiptHash(full);
  const signature = await signer.signHash(sha256);
  return { body: full, sha256, signature };
}

export interface ReceiptCheck {
  hashMatches: boolean;
  recomputedSha256: string;
  signatureValid: boolean;
  recoveredSigner: string | null;
}

/** Recompute the hash and recover the signer. Used by kept-verify and the receipt page. */
export async function checkReceipt(receipt: SignedReceipt): Promise<ReceiptCheck> {
  const recomputed = receiptHash(receipt.body);
  let recovered: string | null = null;
  try {
    recovered = await recoverMessageAddress({ message: { raw: `0x${recomputed}` }, signature: receipt.signature });
  } catch {
    recovered = null;
  }
  return {
    hashMatches: recomputed === receipt.sha256,
    recomputedSha256: recomputed,
    signatureValid: recovered !== null && recovered.toLowerCase() === receipt.body.signer.toLowerCase(),
    recoveredSigner: recovered,
  };
}

export interface ChainItem {
  body: ReceiptBody;
  sha256: string;
  signature: Hex;
}

export interface ChainWalk {
  ok: boolean;
  /** Receipts on the walked chain, genesis first. */
  order: string[];
  problems: string[];
}

/**
 * Walks one commitment's receipt chain: exactly one genesis (prev_sha256 null), every other receipt
 * pointing at a receipt in the set, no receipt with two successors (a fork), every hash recomputed
 * and every signature valid, and all receipts reachable from the genesis. With `expectedSigner`,
 * every receipt must also be signed by it.
 */
export async function verifyChain(items: ChainItem[], opts: { expectedSigner?: string } = {}): Promise<ChainWalk> {
  const problems: string[] = [];
  const bySha = new Map<string, ChainItem>();
  const ids = new Set(items.map((i) => i.body.commitment_id));
  if (ids.size > 1) problems.push(`receipts from ${ids.size} commitments; walk one commitment at a time`);
  for (const it of items) {
    const c = await checkReceipt(it);
    if (!c.hashMatches) problems.push(`${it.body.receipt_id}: stored sha256 ${it.sha256} but the body hashes to ${c.recomputedSha256}`);
    if (!c.signatureValid) problems.push(`${it.body.receipt_id}: signature does not recover to the receipt's signer`);
    if (opts.expectedSigner && c.recoveredSigner?.toLowerCase() !== opts.expectedSigner.toLowerCase()) problems.push(`${it.body.receipt_id}: signed by ${c.recoveredSigner}, expected ${opts.expectedSigner}`);
    if (bySha.has(c.recomputedSha256)) problems.push(`${it.body.receipt_id}: duplicate of ${bySha.get(c.recomputedSha256)!.body.receipt_id}`);
    bySha.set(c.recomputedSha256, it);
  }
  const successors = new Map<string, ChainItem[]>();
  const genesis: ChainItem[] = [];
  for (const it of items) {
    const prev = it.body.prev_sha256;
    if (prev === null) {
      genesis.push(it);
      continue;
    }
    if (!bySha.has(prev)) problems.push(`${it.body.receipt_id}: predecessor ${prev} is not in the set (a gap, or a receipt that was removed)`);
    successors.set(prev, [...(successors.get(prev) ?? []), it]);
  }
  if (genesis.length !== 1) problems.push(genesis.length === 0 ? "no genesis receipt (prev_sha256 null)" : `fork at the start: ${genesis.length} genesis receipts (${genesis.map((g) => g.body.receipt_id).join(", ")})`);
  for (const [prev, list] of successors) {
    if (list.length > 1) problems.push(`fork: ${list.length} receipts (${list.map((x) => x.body.receipt_id).join(", ")}) all follow ${prev}`);
  }
  const order: string[] = [];
  let cur = genesis[0];
  const visited = new Set<string>();
  while (cur && !visited.has(cur.sha256)) {
    visited.add(cur.sha256);
    order.push(cur.body.receipt_id);
    cur = (successors.get(cur.sha256) ?? [])[0];
  }
  if (genesis.length && order.length !== items.length) problems.push(`${items.length - order.length} receipt(s) are not reachable from the genesis receipt`);
  return { ok: problems.length === 0, order, problems };
}
