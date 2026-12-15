import { z } from "zod";

/** A SERV Graph Sharding graph id. Kept in step with `isGraphId` in src/serv/graph.ts. */
const GRAPH_ID = /^gr_[A-Za-z0-9_-]+$/;

function warn(name: string, value: unknown, using: string): void {
  console.warn(`[kept] ignoring invalid ${name}=${JSON.stringify(value)}; using ${using}`);
}

/**
 * An optional graph id. Surrounding space is trimmed; anything that is not a `gr_` id is ignored with
 * a warning (that step then calls SERV Reasoning directly), so a typo never takes the app down.
 */
function graphId(name: string) {
  return z
    .unknown()
    .optional()
    .transform((v): string | undefined => {
      const s = typeof v === "string" ? v.trim() : undefined;
      if (!s) return undefined;
      if (!GRAPH_ID.test(s)) {
        warn(name, v, "the direct SERV route");
        return undefined;
      }
      return s;
    });
}

/**
 * A numeric setting. Unset, empty or blank means the default (Number("") would be 0). A value that is
 * not a number, not above `min`, or not whole when `int` is set is ignored with a warning, so a typo
 * falls back to the safe default instead of, say, anchoring on every tick.
 */
function num(name: string, def: number, opts: { int?: boolean; min?: number; allowZero?: boolean } = {}) {
  return z.unknown().optional().transform((v): number => {
    const s = typeof v === "string" ? v.trim() : v;
    if (s === undefined || s === null || s === "") return def;
    const n = Number(s);
    const tooSmall = opts.allowZero ? n < 0 : n <= 0;
    if (!Number.isFinite(n) || tooSmall || (opts.min !== undefined && n < opts.min) || (opts.int && !Number.isInteger(n))) {
      warn(name, v, Number.isNaN(def) ? "the default" : String(def));
      return def;
    }
    return n;
  });
}

/** A string setting where unset, empty or blank means the default. */
function str(def: string) {
  return z.unknown().optional().transform((v): string => (typeof v === "string" && v.trim() ? v.trim() : def));
}

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url().optional(),
  /** Hex private key for receipt and response signatures. Required in production. */
  KEPT_SIGNER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  /** Admin key for write operations (review, confirm, verify, versions). Required in production. */
  KEPT_ADMIN_KEY: z.string().min(24).optional(),
  /** HMAC secret for admin session cookies. Defaults to a hash of the admin key. */
  KEPT_SESSION_SECRET: z.string().min(24).optional(),
  SERV_API_KEY: z.string().optional(),
  SERV_BASE_URL: z.string().url().default("https://inference-api.openserv.ai/v1"),
  SERV_DAILY_BUDGET_USD: z.coerce.number().positive().default(5),
  /** SERV Graph Sharding graph ids (gr_…) per call site. Unset: that step calls SERV Reasoning directly. */
  SERV_GRAPH_LOCATE_ID: graphId("SERV_GRAPH_LOCATE_ID"),
  SERV_GRAPH_EXTRACT_ID: graphId("SERV_GRAPH_EXTRACT_ID"),
  SERV_GRAPH_CLASSIFY_ID: graphId("SERV_GRAPH_CLASSIFY_ID"),
  /** SERV Reasoning models for the direct route, per call site. */
  SERV_MODEL_LOCATE: str("gpt-5.4-mini"),
  SERV_MODEL_EXTRACT: str("gpt-5.4-mini-serv-kronos"),
  SERV_MODEL_CLASSIFY: str("gpt-6-luna-serv-multipath"),
  BASE_RPC_URL: z.string().url().default("https://base-rpc.publicnode.com"),
  /** An independent RPC used to confirm breach evidence (two-provider rule). */
  BASE_RPC_URL_CONFIRM: z.string().url().default("https://mainnet.base.org"),
  /** Max blocks per eth_getLogs call for the primary RPC. Learned downward automatically. */
  BASE_RPC_MAX_RANGE: z.coerce.number().int().positive().default(50_000),
  /** Archive-capable RPC used when the primary refuses a historical request. "none" disables it. */
  BASE_RPC_URL_ARCHIVE: z.string().default("https://base.gateway.tenderly.co"),
  BASE_SEPOLIA_RPC_URL: z.string().url().default("https://base-sepolia-rpc.publicnode.com"),
  BASE_SEPOLIA_RPC_URL_CONFIRM: z.string().url().default("https://sepolia.base.org"),
  X402_PAY_TO: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  X402_NETWORK: z.string().default("eip155:84532"),
  X402_FACILITATOR_URL: z.string().url().default("https://x402.org/facilitator"),
  X402_PRICE: z.string().default("$0.01"),
  CRON_SECRET: z.string().min(16).optional(),
  KEPT_CODE_COMMIT: z.string().optional(),
  PUBLIC_BASE_URL: z.string().url().optional(),
  TRYIT_PER_HOUR: z.coerce.number().int().positive().default(5),
  ANCHOR_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  EAS_SCHEMA_UID: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  /** Chain the receipts are anchored on (8453 Base, 84532 Base Sepolia). */
  ANCHOR_CHAIN_ID: num("ANCHOR_CHAIN_ID", 8453, { int: true }),
  /** Seconds between anchoring batches (a batch also goes out early at 500 pending receipts). */
  ANCHOR_INTERVAL_S: num("ANCHOR_INTERVAL_S", 6 * 3600, { int: true }),
  /** Wall-clock budget for one evidence scan inside a check. */
  KEPT_SCAN_TIME_BUDGET_MS: num("KEPT_SCAN_TIME_BUDGET_MS", 45_000, { int: true }),
  /** Blocks scanned per step of an evidence scan. */
  KEPT_SCAN_STEP_BLOCKS: num("KEPT_SCAN_STEP_BLOCKS", 250_000, { int: true }),
  /** Most blocks one check scans (primary provider) / recounts (confirm provider). */
  KEPT_MAX_SCAN_BLOCKS: num("KEPT_MAX_SCAN_BLOCKS", 3_000_000, { int: true }),
  KEPT_MAX_CONFIRM_BLOCKS: num("KEPT_MAX_CONFIRM_BLOCKS", 3_000_000, { int: true }),
  /** Postgres connections per process. */
  DB_POOL_MAX: num("DB_POOL_MAX", 5, { int: true }),
  /** Worker tick interval. */
  KEPT_TICK_SECONDS: num("KEPT_TICK_SECONDS", 60, { int: true }),
  /** The live demo (spends the operator's gas): runs only when KEPT_DEMO_AUTO=1. */
  KEPT_DEMO_AUTO: z.unknown().optional().transform((v) => typeof v === "string" && v.trim() === "1"),
  /** Chain for the live demo; defaults to ANCHOR_CHAIN_ID. */
  DEMO_CHAIN_ID: num("DEMO_CHAIN_ID", Number.NaN, { int: true }).transform((n) => (Number.isNaN(n) ? undefined : n)),
  /** Seconds the live demo waits after seeding before its staged breach. */
  DEMO_BREACH_DELAY_S: num("DEMO_BREACH_DELAY_S", 1800, { int: true, allowZero: true }),
});

export type EnvT = z.infer<typeof Env>;

let cached: EnvT | null = null;

export function env(): EnvT {
  if (cached) return cached;
  // Empty strings (e.g. an unresolved platform variable reference) count as unset.
  const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = Env.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  cached = parsed.data;
  return cached;
}

/** Fail fast on misconfiguration in production. Called from instrumentation at server start. */
export function assertProductionEnv(): void {
  const e = env();
  if (e.NODE_ENV !== "production" || process.env.KEPT_ALLOW_DEV_KEYS === "1") return;
  const missing = (["DATABASE_URL", "KEPT_SIGNER_PRIVATE_KEY"] as const).filter((k) => !e[k]);
  if (missing.length) throw new Error(`Missing required production environment variables: ${missing.join(", ")}`);
}

export function codeCommit(): string {
  const e = env();
  return e.KEPT_CODE_COMMIT ?? process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.COMMIT_REF ?? "dev";
}

export function resetEnvCache(): void {
  cached = null;
}
