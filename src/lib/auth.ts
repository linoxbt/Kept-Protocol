/**
 * Admin authentication. Writes (confirming drafts, running checks, versions, Hindcast jobs,
 * webhooks, disputes) need the admin: a Bearer key (KEPT_ADMIN_KEY, if set) or the admin
 * password, or the HMAC-signed, HttpOnly session cookie set at login. Everything evidential is
 * public to read.
 *
 * Brute force: every failed credential check counts against the caller's IP (10 per 15 min) and a
 * deployment-wide budget (300 per 15 min). Both are checked BEFORE the scrypt comparison, so
 * guessing is slow and cannot be used to burn CPU. Once the deployment-wide budget is spent, an
 * address with almost no failures of its own may still try, after a delay that grows with the
 * overage, so a distributed attack slows sign-in for everyone but cannot lock the owner out.
 * KEPT_ADMIN_KEY, when set, is a break-glass credential honoured even while every limit is hit.
 * Sessions carry an epoch; signing out bumps it and revokes every outstanding session. If the
 * epoch cannot be read, sessions are refused (fail closed).
 */
import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { db } from "@/db/client";
import { hit, unhit } from "@/services/ratelimit";
import { env } from "./env";
import { assertSameSite, clientIp, peerIdentity, PEER_LIMIT_FACTOR, Problem } from "./http";
import { openValue, verifyPassword } from "./secrets";

export const SESSION_COOKIE = "kept_session";
const SESSION_TTL_S = 12 * 3600;
const DEV_ADMIN_KEY = "dev-admin-key-change-me-0000000000";
const FAIL_WINDOW_S = 900;
const FAIL_PER_IP = 10;
// Deployment-wide ceiling on failed sign-ins; a 12+ character password is far out of reach at this
// rate. Past it, sign-in is slowed rather than closed (see verifyCredential). Sessions are unaffected.
const FAIL_GLOBAL = 300;
/** Past the deployment-wide budget, an address with at most this many failures may still try. */
const FAIL_PER_IP_UNDER_PRESSURE = 3;
const PRESSURE_DELAY_MAX_MS = 10_000;

/** Delay before a sign-in attempt once the deployment-wide budget is spent: 1 s, doubling every 100 failures over it, at most 10 s. */
export function pressureDelayMs(globalFailures: number): number {
  const over = globalFailures - FAIL_GLOBAL;
  if (over <= 0) return 0;
  return Math.min(PRESSURE_DELAY_MAX_MS, 1000 * 2 ** Math.floor((over - 1) / 100));
}

function devMode(): boolean {
  return env().NODE_ENV !== "production" || process.env.KEPT_ALLOW_DEV_KEYS === "1";
}

function secret(): string {
  const e = env();
  return e.KEPT_SESSION_SECRET ?? createHash("sha256").update(`session:${e.KEPT_ADMIN_KEY ?? DEV_ADMIN_KEY}`).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function adminPasswordHash(): Promise<string | null> {
  try {
    const [r] = await db()<{ value: string }[]>`select value from kept_secrets where name = 'ADMIN_PASSWORD_HASH'`;
    return r?.value ?? null;
  } catch {
    return null;
  }
}

/** True when no admin credential exists yet, so /admin/setup may create one. */
export async function adminSetupOpen(): Promise<boolean> {
  if (env().KEPT_ADMIN_KEY) return false;
  return (await adminPasswordHash()) === null;
}

/** Setup needs the one-time token from the server log (or any token in development). */
export function setupTokenValid(candidate: string): boolean {
  const t = process.env.ADMIN_SETUP_TOKEN;
  if (!t) return devMode();
  return safeEqual(candidate.trim(), t);
}

async function checkAdminKey(candidate: string): Promise<boolean> {
  if (!candidate) return false;
  const key = env().KEPT_ADMIN_KEY;
  if (key && safeEqual(candidate, key)) return true;
  const hash = await adminPasswordHash();
  if (hash && (await verifyPassword(candidate, hash))) return true;
  return devMode() && !key && !hash && safeEqual(candidate, DEV_ADMIN_KEY);
}

/**
 * Checks a credential with brute-force protection. Each attempt takes a unit from the per-IP and
 * deployment-wide counters BEFORE the password is checked (an atomic increment, so a burst of
 * parallel guesses cannot all slip past a read-then-check), and a successful attempt gives it back.
 * While the client IP comes from an unproven edge header, the connecting address is counted too
 * (PEER_LIMIT_FACTOR times the per-IP budget), so a spoofed header cannot mint fresh addresses.
 * Throws 429 once the caller has used up its budget. When only the deployment-wide budget is
 * spent, a caller with few failures of its own may still try after a growing delay.
 */
export async function verifyCredential(req: Request, candidate: string): Promise<boolean> {
  const ip = clientIp(req);
  const peer = peerIdentity(req);
  const keys = [`authfail:${ip}`, "authfail:*", ...(peer ? [`authfail:peer:${peer}`] : [])];
  const [mine, all, viaPeer] = await Promise.all([
    hit(keys[0], FAIL_PER_IP, FAIL_WINDOW_S),
    hit(keys[1], FAIL_GLOBAL, FAIL_WINDOW_S),
    peer ? hit(keys[2], FAIL_PER_IP * PEER_LIMIT_FACTOR, FAIL_WINDOW_S) : Promise.resolve(null),
  ]);
  const giveBack = () => Promise.all(keys.map((k) => unhit(k, FAIL_WINDOW_S)));
  // Break-glass: the API key is checked in constant time without scrypt, so honour it even when
  // every budget is spent (a burst of parallel requests with it holds units only transiently).
  const key = env().KEPT_ADMIN_KEY;
  const breakGlass = !!key && !!candidate && safeEqual(candidate, key);
  const refuse = (reset: Date) =>
    new Problem(429, "Too many requests", "too many failed sign-in attempts; try again later", {
      "retry-after": String(Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000))),
    });
  if (!mine.allowed || (viaPeer && !viaPeer.allowed)) {
    if (breakGlass) {
      await giveBack();
      return true;
    }
    throw refuse(!mine.allowed ? mine.resetAt : viaPeer!.resetAt);
  }
  if (!all.allowed) {
    if (breakGlass) {
      await giveBack();
      return true;
    }
    // The deployment is under a distributed attack. An address that has barely failed (the owner)
    // may still try, slowed down; everyone else waits for the window.
    if (mine.count > FAIL_PER_IP_UNDER_PRESSURE) throw refuse(mine.resetAt);
    await new Promise((r) => setTimeout(r, pressureDelayMs(all.count)));
  }
  if (await checkAdminKey(candidate)) {
    await giveBack();
    return true;
  }
  // Uniform delay so a failure costs the guesser time, not the server CPU.
  await new Promise((r) => setTimeout(r, 200 + randomInt(200)));
  return false;
}

let epochCache: { value: number; at: number } | null = null;

/**
 * The current session epoch, or null when it cannot be read. A missing row is epoch 0; a database
 * or decryption error is not, because treating it as 0 would revalidate sessions revoked since.
 */
async function sessionEpoch(): Promise<number | null> {
  if (epochCache && Date.now() - epochCache.at < 5_000) return epochCache.value;
  try {
    const [r] = await db()<{ value: string }[]>`select value from kept_secrets where name = 'SESSION_EPOCH'`;
    const value = Number(r ? openValue(r.value) : 0);
    if (!Number.isFinite(value)) return null;
    epochCache = { value, at: Date.now() };
    return value;
  } catch (e) {
    console.error("[kept] session epoch unavailable; refusing sessions", e);
    return null;
  }
}

/** Revokes every outstanding admin session. */
export async function revokeSessions(): Promise<void> {
  epochCache = null;
  const epoch = await sessionEpoch();
  if (epoch === null) throw new Problem(503, "Service unavailable", "the session store could not be read; try again");
  await db()`insert into kept_secrets (name, value) values ('SESSION_EPOCH', ${String(epoch + 1)})
             on conflict (name) do update set value = excluded.value`;
  epochCache = null;
}

/** Test hook: forget the cached epoch. */
export function resetSessionEpochCache(): void {
  epochCache = null;
}

function mac(epoch: number, exp: number): string {
  return createHmac("sha256", secret()).update(`admin.${epoch}.${exp}`).digest("hex");
}

export async function createSession(now = Math.floor(Date.now() / 1000)): Promise<{ value: string; maxAge: number }> {
  const exp = now + SESSION_TTL_S;
  const epoch = await sessionEpoch();
  if (epoch === null) throw new Problem(503, "Service unavailable", "the session store could not be read; try again");
  return { value: `${exp}.${mac(epoch, exp)}`, maxAge: SESSION_TTL_S };
}

export async function validSession(value: string | undefined | null, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!value) return false;
  const [expStr, given] = value.split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < now || !given) return false;
  const epoch = await sessionEpoch();
  if (epoch === null) return false;
  return safeEqual(given, mac(epoch, exp));
}

export function sessionCookieHeader(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
}

export function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      try {
        return decodeURIComponent(v.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function isAdminRequest(req: Request): Promise<boolean> {
  if (await validSession(cookieValue(req, SESSION_COOKIE))) {
    // A session cookie rides along on any request the browser makes; writes must come from Kept's own pages.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) assertSameSite(req);
    return true;
  }
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return false;
  return verifyCredential(req, auth.slice(7).trim());
}

export async function requireAdmin(req: Request): Promise<void> {
  if (!(await isAdminRequest(req))) {
    throw new Problem(401, "Unauthorized", "this action needs the admin (Authorization: Bearer <admin key>) or an admin session", {
      "www-authenticate": 'Bearer realm="kept"',
    });
  }
}

export function reviewerName(req: Request): string {
  return (req.headers.get("x-kept-reviewer") ?? "admin").slice(0, 80);
}
