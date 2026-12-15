import { describe, expect, it } from "vitest";
import { FixtureChain } from "@/chain/fixture";
import { ArchiveFallbackAdapter } from "@/chain/fallback";
import { ArchiveRequired } from "@/chain/evm";

const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const TEAM = "0x2222222222222222222222222222222222222222" as const;

/** A primary that serves only recent blocks, like a free public RPC. */
class PrunedChain extends FixtureChain {
  constructor(readonly oldestServed: bigint) {
    super(8453, 1_735_689_600, 600, "pruned");
  }
  async getTransfers(q: Parameters<FixtureChain["getTransfers"]>[0]) {
    if (q.fromBlock < this.oldestServed) throw new ArchiveRequired("no archive");
    return super.getTransfers(q);
  }
}

describe("archive fallback", () => {
  it("serves recent ranges from the primary and old ranges from the archive", async () => {
    const primary = new PrunedChain(500n);
    const archive = new FixtureChain(8453, 1_735_689_600, 600, "archive");
    for (const c of [primary, archive]) {
      c.add({ txHash: `0x${"aa".repeat(32)}`, token: TOKEN, from: TEAM, to: TEAM, amount: 1n, at: "2025-01-02T00:00:00Z" });
      c.add({ txHash: `0x${"bb".repeat(32)}`, token: TOKEN, from: TEAM, to: TEAM, amount: 2n, at: "2025-01-10T00:00:00Z" });
      c.setNow("2025-02-01T00:00:00Z");
    }
    const a = new ArchiveFallbackAdapter(primary, archive);
    expect(a.name).toMatch(/archive fallback/);
    const all = await a.getTransfers({ token: TOKEN, from: [TEAM], fromBlock: 0n, toBlock: primary.finalized });
    expect(all.map((t) => t.amount)).toEqual([1n, 2n]);
    const recent = await a.getTransfers({ token: TOKEN, from: [TEAM], fromBlock: 600n, toBlock: primary.finalized });
    expect(recent.map((t) => t.amount)).toEqual([2n]);
  });

  it("does not hide ordinary failures", async () => {
    const broken = new FixtureChain(8453, 1_735_689_600, 600, "broken");
    broken.getTransfers = async () => {
      throw new Error("rate limited");
    };
    const a = new ArchiveFallbackAdapter(broken, new FixtureChain());
    await expect(a.getTransfers({ token: TOKEN, from: [TEAM], fromBlock: 0n, toBlock: 1n })).rejects.toThrow(/rate limited/);
  });
});

describe("provider confirmation is tri-state (audit Bugs 8, 10)", () => {
  it("treats lag and outages as unavailable, and only a real difference as a mismatch", async () => {
    const { cliffRelative, matchReceiptLog, TRANSFER_TOPIC } = await import("@/chain/evm");
    const { confirmViolation } = await import("@/services/verify");
    const { erc20OutflowV1 } = await import("@/core/methods");
    const { lockSpec } = await import("../fixtures");
    const c = new FixtureChain(8453, 1_735_689_600, 600, "confirm");
    const tr = c.add({ txHash: `0x${"cc".repeat(32)}`, token: TOKEN, from: TEAM, to: `0x${"44".repeat(20)}`, amount: 5n, at: "2025-02-01T00:00:00Z" });
    c.setNow("2025-02-01T00:30:00Z", 3600); // head past the transfer, finalized head behind it
    expect(await c.confirmTransfer(tr)).toBe("unavailable");
    c.setNow("2025-02-02T00:00:00Z");
    expect(await c.confirmTransfer(tr)).toBe("confirmed");
    c.failConfirm = true;
    expect(await c.confirmTransfer(tr)).toBe("unavailable");
    c.failConfirm = false;
    c.hidden.add(`${tr.txHash}:${tr.logIndex}`);
    expect(await c.confirmTransfer(tr)).toBe("mismatch");

    // Through confirmViolation: an outage keeps "awaiting confirmation", a mismatch is a disagreement.
    const spec = lockSpec({ window: { start: "2025-01-01T00:00:00.000Z", end: "2026-01-01T00:00:00.000Z" } });
    const ev = { finalizedBlock: c.finalized, finalizedTime: c.timeOf(c.finalized), latestBlock: c.latest, fromBlock: 0n, transfers: [tr], unfinalizedTransfers: [], vesting: null, asOf: c.timeOf(c.finalized) };
    const result = erc20OutflowV1(spec, ev);
    const collected = { evidence: ev, complete: true, scannedTo: c.finalized, partialTransfers: [], windowFromBlock: 0n, providerName: "p" };
    expect((await confirmViolation(spec, result, collected, c)).confirmation).toBe("disagreed");
    c.hidden.clear();
    c.failConfirm = true;
    expect((await confirmViolation(spec, result, collected, c)).confirmation).toBe("unavailable");
    c.failConfirm = false;
    expect((await confirmViolation(spec, result, collected, c)).confirmation).toBe("confirmed");

    // matchReceiptLog: a receipt above the finalized head is lag; a moved block is a mismatch.
    const data = `0x${(5).toString(16).padStart(64, "0")}` as `0x${string}`;
    const topics = [TRANSFER_TOPIC, `0x${TEAM.slice(2).padStart(64, "0")}`, `0x${"44".repeat(20).padStart(64, "0")}`] as `0x${string}`[];
    const receipt = { status: "success", blockNumber: tr.blockNumber, logs: [{ logIndex: 0, address: TOKEN, topics, data }] };
    expect(matchReceiptLog(receipt, tr, tr.blockNumber)).toBe("confirmed");
    expect(matchReceiptLog(receipt, tr, tr.blockNumber - 1n)).toBe("unavailable");
    expect(matchReceiptLog({ ...receipt, blockNumber: tr.blockNumber + 1n }, tr, tr.blockNumber + 5n)).toBe("mismatch");
    expect(matchReceiptLog({ ...receipt, status: "reverted" }, tr, tr.blockNumber)).toBe("mismatch");
    expect(matchReceiptLog(receipt, { ...tr, amount: 6n }, tr.blockNumber)).toBe("mismatch");

    // VestingWalletCliff: cliff() == start is a zero cliff, not `start` seconds.
    expect(cliffRelative(1_700_000_000n, 1_700_000_000n)).toBe(0);
    expect(cliffRelative(1_700_086_400n, 1_700_000_000n)).toBe(86_400);
    expect(cliffRelative(86_400n, 1_700_000_000n)).toBe(86_400);
  });

  it("finds the first block of a window that starts exactly on a block's timestamp (audit Bugs 9)", async () => {
    const { firstBlockAtOrAfter } = await import("@/services/evidence");
    const c = new FixtureChain(8453, 1_735_689_600, 600, "even");
    c.setNow("2025-06-01T00:00:00Z");
    const start = Math.floor(Date.parse("2025-03-01T00:00:00Z") / 1000);
    const n = await firstBlockAtOrAfter(c, start);
    expect(c.timeOf(n)).toBe(start);
    expect(c.timeOf(await firstBlockAtOrAfter(c, start + 1))).toBe(start + 600);
  });

  it("reads numeric env vars without ever turning empty or junk into 0", async () => {
    const { positiveIntEnv } = await import("@/services/evidence");
    const { anchorIntervalMs, DEFAULT_ANCHOR_INTERVAL_S } = await import("@/services/anchor");
    const saved = process.env.ANCHOR_INTERVAL_S;
    try {
      for (const v of ["", " ", "abc", "0", "-5", "NaN"]) {
        process.env.ANCHOR_INTERVAL_S = v;
        expect(anchorIntervalMs()).toBe(DEFAULT_ANCHOR_INTERVAL_S * 1000);
        expect(positiveIntEnv("ANCHOR_INTERVAL_S", 7)).toBe(7);
      }
      process.env.ANCHOR_INTERVAL_S = "3600";
      expect(anchorIntervalMs()).toBe(3_600_000);
    } finally {
      if (saved === undefined) delete process.env.ANCHOR_INTERVAL_S;
      else process.env.ANCHOR_INTERVAL_S = saved;
    }
  });
});
