import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalJson, checkReceipt, receiptHash, signReceipt, verifyChain, type ReceiptBody, type SignedReceipt } from "@/receipts/receipt";
import { assertSignerKeyPolicy } from "@/lib/secrets";
import { merkleProof, merkleRoot, verifyProof } from "@/receipts/merkle";
import { DEV_SIGNER_KEY } from "@/receipts/signer";
import { lockSpec } from "../fixtures";

const account = privateKeyToAccount(DEV_SIGNER_KEY);
const signer = { address: account.address, signHash: (h: string) => account.signMessage({ message: { raw: `0x${h}` } }) };

function body(): Omit<ReceiptBody, "signer"> {
  return {
    receipt_version: 1,
    receipt_id: "kr_TEST",
    kind: "verification",
    commitment_id: "kc_TEST",
    commitment_version: 1,
    issued_at: "2026-11-12T10:00:00.000Z",
    statement: { url: "https://example.com", excerpt: "x", content_sha256: "ab", captured_at: "2026-11-12T10:00:00.000Z" },
    spec: lockSpec(),
    method: { id: "erc20_outflow_v1", version: 1, code_commit: "abc" },
    chain: { chain_id: 8453, token: "0x1", subjects: ["0x2"], from_block: "1", to_block: "2", to_block_finalized: true, to_block_time: 1 },
    evidence: [],
    result: { status: "verified", final: false, outcome: "in_progress", computed_value: "0", threshold_base_units: "0", comparator: "lte", reason: "ok", warnings: [] },
    attribution: [],
    providers: [],
    limitations: [],
    replay: null,
    prev_sha256: null,
  };
}

describe("receipts", () => {
  it("canonicalizes key order (RFC 8785)", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  });

  it("signs, recovers the signer, and detects tampering", async () => {
    const r = await signReceipt(body(), signer);
    expect(r.sha256).toBe(receiptHash(r.body));
    const ok = await checkReceipt(r);
    expect(ok).toMatchObject({ hashMatches: true, signatureValid: true });
    const tampered = { ...r, body: { ...r.body, result: { ...r.body.result, status: "breached" as const } } };
    const bad = await checkReceipt(tampered);
    expect(bad.hashMatches).toBe(false);
    expect(bad.signatureValid).toBe(false);
  });
});

describe("merkle", () => {
  const leaves = Array.from({ length: 7 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  it("produces proofs that verify for every leaf, including the odd one", () => {
    const root = merkleRoot(leaves);
    leaves.forEach((leaf, i) => expect(verifyProof(leaf, merkleProof(leaves, i), root)).toBe(true));
    expect(verifyProof("ff".repeat(32), merkleProof(leaves, 0), root)).toBe(false);
  });
  it("handles a single leaf", () => {
    expect(merkleRoot([leaves[0]])).toBe(leaves[0]);
    expect(verifyProof(leaves[0], [], leaves[0])).toBe(true);
  });
});

describe("hash chain walk (audit Missing 6)", () => {
  async function chain(n: number): Promise<SignedReceipt[]> {
    const out: SignedReceipt[] = [];
    for (let i = 0; i < n; i++) out.push(await signReceipt({ ...body(), receipt_id: `kr_${i}`, prev_sha256: out[i - 1]?.sha256 ?? null }, signer));
    return out;
  }

  it("accepts a linear chain in any order and records it genesis first", async () => {
    const c = await chain(4);
    const r = await verifyChain([c[2], c[0], c[3], c[1]], { expectedSigner: signer.address });
    expect(r).toMatchObject({ ok: true, order: ["kr_0", "kr_1", "kr_2", "kr_3"] });
  });

  it("finds a fork, a gap, a second genesis, a tampered receipt and a wrong signer", async () => {
    const c = await chain(3);
    const fork = await signReceipt({ ...body(), receipt_id: "kr_fork", prev_sha256: c[0].sha256 }, signer);
    expect((await verifyChain([...c, fork])).problems.join("\n")).toMatch(/fork: 2 receipts/);
    expect((await verifyChain([c[0], c[2]])).problems.join("\n")).toMatch(/not in the set/);
    const g2 = await signReceipt({ ...body(), receipt_id: "kr_g2" }, signer);
    expect((await verifyChain([...c, g2])).problems.join("\n")).toMatch(/2 genesis receipts/);
    const tampered = { ...c[1], body: { ...c[1].body, result: { ...c[1].body.result, status: "breached" as const } } };
    expect((await verifyChain([c[0], tampered, c[2]])).ok).toBe(false);
    expect((await verifyChain(c, { expectedSigner: "0x0000000000000000000000000000000000000001" })).problems.join("\n")).toMatch(/expected 0x0000/);
  });

  it("signs and verifies a check-failure receipt (outcome error) like any other", async () => {
    const r = await signReceipt({ ...body(), result: { ...body().result, outcome: "error", reason: "Check failed: a chain provider request failed." } }, signer);
    expect(await checkReceipt(r)).toMatchObject({ hashMatches: true, signatureValid: true });
  });
});

describe("signer key policy in production (audit Security 5)", () => {
  it("refuses a database-generated signer stored in plaintext, and allows the live setup", () => {
    const prod = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    expect(() => assertSignerKeyPolicy("database-plaintext", prod)).toThrow(/stored unencrypted/);
    expect(() => assertSignerKeyPolicy("database-encrypted", prod)).not.toThrow();
    expect(() => assertSignerKeyPolicy("env", prod)).not.toThrow();
    expect(() => assertSignerKeyPolicy("database-plaintext", { NODE_ENV: "development" } as NodeJS.ProcessEnv)).not.toThrow();
    expect(() => assertSignerKeyPolicy("database-plaintext", { NODE_ENV: "production", KEPT_ALLOW_DEV_KEYS: "1" } as NodeJS.ProcessEnv)).not.toThrow();
  });
});
