/**
 * Self-bootstrapping secrets. On first start a deployment generates its own receipt-signing key,
 * operator (anchoring) key, session secret, cron secret and one-time admin setup token with a
 * CSPRNG and stores them in its own database, so no secret is ever copied by hand or passed
 * through a dashboard. Every process sharing the database (web and worker) loads the same values.
 * An environment variable, when set, always wins.
 *
 * At rest: when KEPT_SECRETS_KEK (64 hex chars) is set, every stored value is encrypted with
 * AES-256-GCM under that key, and plaintext rows left from before are re-encrypted in place on
 * the next start. A database dump alone then reveals no signing key.
 *
 * The admin credential is never generated: /admin/setup sets a password (scrypt hash) and needs
 * the setup token printed in the server log, so a stranger cannot claim a fresh deployment.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual, type BinaryLike } from "node:crypto";
import postgres from "postgres";
import { resetEnvCache } from "./env";

const GENERATED: Record<string, () => string> = {
  KEPT_SIGNER_PRIVATE_KEY: () => `0x${randomBytes(32).toString("hex")}`,
  ANCHOR_PRIVATE_KEY: () => `0x${randomBytes(32).toString("hex")}`,
  KEPT_SESSION_SECRET: () => randomBytes(32).toString("hex"),
  CRON_SECRET: () => randomBytes(24).toString("hex"),
  ADMIN_SETUP_TOKEN: () => randomBytes(12).toString("hex"),
};

const ENC_PREFIX = "enc:v1:";

/** Rows in kept_secrets that hold plain state, not secrets: never encrypted (and repaired if they were). */
const PLAIN_STATE = new Set(["ADMIN_PASSWORD_HASH", "SESSION_EPOCH", "DEMO_STATE"]);

function kek(): Buffer | null {
  const k = process.env.KEPT_SECRETS_KEK;
  if (!k) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(k)) throw new Error("KEPT_SECRETS_KEK must be 64 hex characters");
  return Buffer.from(k, "hex");
}

export function secretsEncrypted(): boolean {
  try {
    return kek() !== null;
  } catch {
    return false;
  }
}

/** Encrypts a value for storage when a KEK is configured; otherwise returns it unchanged. */
export function sealValue(plain: string): string {
  const key = kek();
  if (!key) return plain;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `${ENC_PREFIX}${iv.toString("hex")}:${c.getAuthTag().toString("hex")}:${ct.toString("hex")}`;
}

/** Reverses sealValue. Plaintext values (stored before a KEK existed) pass through. */
export function openValue(stored: string): string {
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  const key = kek();
  if (!key) throw new Error("a stored secret is encrypted but KEPT_SECRETS_KEK is not set");
  const [ivHex, tagHex, ctHex] = stored.slice(ENC_PREFIX.length).split(":");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  d.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([d.update(Buffer.from(ctHex, "hex")), d.final()]).toString("utf8");
}

let loaded = false;

/** Where the receipt signer key came from on this start. */
export type SignerSource = "env" | "database-encrypted" | "database-plaintext" | "none";
let signerSource: SignerSource = "none";

/** For health and assertProductionEnv: env (injected), database-encrypted (under the KEK), database-plaintext, none. */
export function signerKeySource(): SignerSource {
  return signerSource;
}

/**
 * Production rule for the receipt-signing key: it is injected through the environment, or, if the
 * deployment bootstrapped it into its own database, it is stored encrypted under KEPT_SECRETS_KEK.
 * A database-generated key stored in plaintext (anyone with a dump could forge receipts) refuses
 * to start. KEPT_ALLOW_DEV_KEYS=1 is the same escape hatch assertProductionEnv honours.
 */
export function assertSignerKeyPolicy(source: SignerSource = signerSource, e: NodeJS.ProcessEnv = process.env): void {
  if (e.NODE_ENV !== "production" || e.KEPT_ALLOW_DEV_KEYS === "1") return;
  if (source === "database-plaintext") {
    throw new Error("refusing to start: the receipt signing key was generated into the database and is stored unencrypted. Set KEPT_SECRETS_KEK (64 hex chars) so it is encrypted at rest, or inject KEPT_SIGNER_PRIVATE_KEY.");
  }
}

/** Tests only: lets bootstrapSecrets run again in the same process. */
export function resetBootstrapForTests(): void {
  loaded = false;
}

/** Loads (and if needed creates) bootstrapped secrets into process.env. Idempotent and race-safe. */
export async function bootstrapSecrets(): Promise<void> {
  if (loaded) return;
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const missing = Object.keys(GENERATED).filter((k) => !process.env[k]);
  const signerFromEnv = !!process.env.KEPT_SIGNER_PRIVATE_KEY;
  const production = process.env.NODE_ENV === "production" && process.env.KEPT_ALLOW_DEV_KEYS !== "1";
  // Never generate a signing key in production that would be stored in plaintext.
  if (production && !signerFromEnv && !secretsEncrypted()) {
    throw new Error("refusing to start: no KEPT_SIGNER_PRIVATE_KEY and no KEPT_SECRETS_KEK. In production the receipt signing key must be injected, or bootstrapped into the database encrypted under KEPT_SECRETS_KEK.");
  }
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15 });
  try {
    await sql`create table if not exists kept_secrets (name text primary key, value text not null, created_at timestamptz not null default now())`;
    for (const name of missing) {
      await sql`insert into kept_secrets (name, value) values (${name}, ${sealValue(GENERATED[name]())}) on conflict (name) do nothing`;
    }
    const rows = await sql<{ name: string; value: string }[]>`select name, value from kept_secrets`;
    for (const r of rows) {
      if (PLAIN_STATE.has(r.name)) {
        // Plain state must stay readable; undo an earlier release that encrypted it by mistake.
        if (r.value.startsWith(ENC_PREFIX) && kek()) {
          await sql`update kept_secrets set value = ${openValue(r.value)} where name = ${r.name} and value = ${r.value}`;
        }
        continue;
      }
      // Re-encrypt generated secrets stored in plaintext before a KEK was configured.
      if (r.name in GENERATED && kek() && !r.value.startsWith(ENC_PREFIX)) {
        await sql`update kept_secrets set value = ${sealValue(r.value)} where name = ${r.name} and value = ${r.value}`;
      }
      if (missing.includes(r.name)) process.env[r.name] = openValue(r.value);
      if (r.name === "KEPT_SIGNER_PRIVATE_KEY" && !signerFromEnv) {
        // Re-read: the row was re-encrypted just above when a KEK is configured.
        const [now] = await sql<{ value: string }[]>`select value from kept_secrets where name = 'KEPT_SIGNER_PRIVATE_KEY'`;
        signerSource = now?.value.startsWith(ENC_PREFIX) ? "database-encrypted" : "database-plaintext";
      }
    }
    if (signerFromEnv) signerSource = "env";
    assertSignerKeyPolicy(signerSource);
    resetEnvCache();
    loaded = true;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Async scrypt: the work runs on the thread pool, so guesses cannot stall the event loop. */
function scryptAsync(password: BinaryLike, salt: BinaryLike, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, keylen, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const got = await scryptAsync(password, Buffer.from(saltHex, "hex"), expected.length);
  return got.length === expected.length && timingSafeEqual(got, expected);
}
