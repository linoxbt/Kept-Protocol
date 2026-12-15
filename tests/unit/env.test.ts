/** env() itself: a typo or blank in one variable must never take the app down or turn into 0. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeCommit, env, resetEnvCache } from "@/lib/env";
import { demoChainId, demoEnabled, OPERATOR_KEY_LOCK } from "@/services/demo";

const KEYS = [
  "SERV_GRAPH_LOCATE_ID",
  "SERV_GRAPH_EXTRACT_ID",
  "SERV_GRAPH_CLASSIFY_ID",
  "SERV_MODEL_LOCATE",
  "SERV_MODEL_EXTRACT",
  "SERV_MODEL_CLASSIFY",
  "ANCHOR_CHAIN_ID",
  "ANCHOR_INTERVAL_S",
  "KEPT_SCAN_TIME_BUDGET_MS",
  "KEPT_SCAN_STEP_BLOCKS",
  "KEPT_MAX_SCAN_BLOCKS",
  "KEPT_MAX_CONFIRM_BLOCKS",
  "DB_POOL_MAX",
  "KEPT_TICK_SECONDS",
  "KEPT_DEMO_AUTO",
  "DEMO_CHAIN_ID",
  "DEMO_BREACH_DELAY_S",
  "KEPT_CODE_COMMIT",
  "VERCEL_GIT_COMMIT_SHA",
  "RAILWAY_GIT_COMMIT_SHA",
  "COMMIT_REF",
];

let saved: Record<string, string | undefined>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetEnvCache();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  warn.mockRestore();
  resetEnvCache();
});

describe("env() graph ids", () => {
  it("ignores an invalid graph id with a warning instead of throwing", () => {
    process.env.SERV_GRAPH_LOCATE_ID = "gpt-5.4-mini";
    process.env.SERV_GRAPH_EXTRACT_ID = "gr_ok123";
    expect(() => env()).not.toThrow();
    expect(env().SERV_GRAPH_LOCATE_ID).toBeUndefined();
    expect(env().SERV_GRAPH_EXTRACT_ID).toBe("gr_ok123");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("SERV_GRAPH_LOCATE_ID");
  });

  it("trims a trailing space from a graph id", () => {
    process.env.SERV_GRAPH_CLASSIFY_ID = " gr_3d039bd8de63381a \n";
    expect(env().SERV_GRAPH_CLASSIFY_ID).toBe("gr_3d039bd8de63381a");
    expect(warn).not.toHaveBeenCalled();
  });

  it("treats a blank graph id as unset, silently", () => {
    process.env.SERV_GRAPH_EXTRACT_ID = "   ";
    expect(env().SERV_GRAPH_EXTRACT_ID).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("env() numbers and strings", () => {
  it("uses the defaults when numeric variables are empty or blank (not 0)", () => {
    for (const k of ["ANCHOR_INTERVAL_S", "KEPT_SCAN_TIME_BUDGET_MS", "KEPT_SCAN_STEP_BLOCKS", "DB_POOL_MAX", "KEPT_TICK_SECONDS", "DEMO_BREACH_DELAY_S", "ANCHOR_CHAIN_ID"]) process.env[k] = "";
    process.env.KEPT_MAX_SCAN_BLOCKS = "  ";
    const e = env();
    expect(e.ANCHOR_INTERVAL_S).toBe(21_600);
    expect(e.KEPT_SCAN_TIME_BUDGET_MS).toBe(45_000);
    expect(e.KEPT_SCAN_STEP_BLOCKS).toBe(250_000);
    expect(e.KEPT_MAX_SCAN_BLOCKS).toBe(3_000_000);
    expect(e.DB_POOL_MAX).toBe(5);
    expect(e.KEPT_TICK_SECONDS).toBe(60);
    expect(e.DEMO_BREACH_DELAY_S).toBe(1800);
    expect(e.ANCHOR_CHAIN_ID).toBe(8453);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads valid numbers, trimming space", () => {
    process.env.ANCHOR_INTERVAL_S = " 3600 ";
    process.env.DB_POOL_MAX = "12";
    process.env.DEMO_BREACH_DELAY_S = "0";
    const e = env();
    expect(e.ANCHOR_INTERVAL_S).toBe(3600);
    expect(e.DB_POOL_MAX).toBe(12);
    expect(e.DEMO_BREACH_DELAY_S).toBe(0);
  });

  it("falls back to the default, with a warning, for zero, negative, fractional or non-numeric values", () => {
    process.env.ANCHOR_INTERVAL_S = "0";
    process.env.KEPT_SCAN_TIME_BUDGET_MS = "-5";
    process.env.DB_POOL_MAX = "2.5";
    process.env.KEPT_TICK_SECONDS = "sixty";
    const e = env();
    expect(e.ANCHOR_INTERVAL_S).toBe(21_600);
    expect(e.KEPT_SCAN_TIME_BUDGET_MS).toBe(45_000);
    expect(e.DB_POOL_MAX).toBe(5);
    expect(e.KEPT_TICK_SECONDS).toBe(60);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it("uses the default SERV model when a model variable is blank", () => {
    process.env.SERV_MODEL_EXTRACT = "  ";
    process.env.SERV_MODEL_LOCATE = " gpt-5.4 ";
    const e = env();
    expect(e.SERV_MODEL_EXTRACT).toBe("gpt-5.4-mini-serv-kronos");
    expect(e.SERV_MODEL_LOCATE).toBe("gpt-5.4");
    expect(e.SERV_MODEL_CLASSIFY).toBe("gpt-6-luna-serv-multipath");
  });

  it("no longer reads the stale VERCEL_GIT_COMMIT_SHA", () => {
    process.env.VERCEL_GIT_COMMIT_SHA = "vercel";
    process.env.RAILWAY_GIT_COMMIT_SHA = "railway";
    expect(codeCommit()).toBe("railway");
    process.env.KEPT_CODE_COMMIT = "pinned";
    resetEnvCache();
    expect(codeCommit()).toBe("pinned");
  });
});

describe("live demo opt-in", () => {
  it("is off unless KEPT_DEMO_AUTO is exactly 1", () => {
    expect(demoEnabled()).toBe(false);
    for (const v of ["", "0", "true", "yes"]) {
      process.env.KEPT_DEMO_AUTO = v;
      resetEnvCache();
      expect(demoEnabled()).toBe(false);
    }
    process.env.KEPT_DEMO_AUTO = "1";
    resetEnvCache();
    expect(demoEnabled()).toBe(true);
  });

  it("defaults to Base Sepolia (as npm run demo does), and an empty DEMO_CHAIN_ID is not chain 0", async () => {
    process.env.ANCHOR_CHAIN_ID = "8453";
    process.env.DEMO_CHAIN_ID = "";
    expect(demoChainId()).toBe(84532);
    const script = (await import("node:fs")).readFileSync("scripts/demo.ts", "utf8");
    expect(script).toMatch(/DEMO_CHAIN_ID\?\.trim\(\) \|\| 84532/);
    process.env.DEMO_CHAIN_ID = "8453";
    resetEnvCache();
    expect(demoChainId()).toBe(8453);
  });

  it("shares the anchoring lock id, so demo and anchoring never send from the operator key at once", async () => {
    const src = (await import("node:fs")).readFileSync("src/services/anchor.ts", "utf8");
    const m = src.match(/const ANCHOR_LOCK = ([\d_]+)/) ?? src.match(/ANCHOR_LOCK\s*=\s*([\d_]+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1].replace(/_/g, ""))).toBe(OPERATOR_KEY_LOCK);
  });
});
