/**
 * Shared set-up for tests that need a real Postgres (DATABASE_URL_TEST).
 *
 * - On a laptop without Postgres the suites skip, with a warning.
 * - In CI (CI=true) an unreachable database is a failure, never a silent skip, so a broken service
 *   container cannot turn the integration suite green.
 * - The suites drop and recreate their database, so they refuse to touch any database whose name
 *   does not contain "test" or that is not on a local host (or the CI service container "postgres").
 */
import postgres from "postgres";

export const TEST_DB_URL = process.env.DATABASE_URL_TEST ?? "postgres://kept@127.0.0.1:5433/kept_test";

const SAFE_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "postgres"]);

/** Throws unless `url` names a disposable local test database. */
export function assertDisposable(url: string): { host: string; name: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("DATABASE_URL_TEST is not a valid URL");
  }
  const name = decodeURIComponent(u.pathname.replace(/^\//, ""));
  const host = u.hostname;
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`refusing to drop database "${name}": unexpected characters in its name`);
  if (!name.toLowerCase().includes("test")) throw new Error(`refusing to drop database "${name}": its name must contain "test"`);
  if (!SAFE_HOSTS.has(host)) throw new Error(`refusing to drop database "${name}" on host ${host}: only localhost, 127.0.0.1 or the CI service "postgres" are allowed`);
  return { host, name };
}

/** The URL of the server's maintenance database, used to drop and create the test database. */
function adminUrl(url: string): string {
  return url.replace(/\/[^/?]+(\?.*)?$/, "/postgres$1");
}

export function redact(url: string): string {
  return url.replace(/:[^:@/]*@/, ":***@");
}

/**
 * True when the database server answers. When it does not: false locally (the suite skips), but a
 * thrown error under CI=true, so the run fails instead of skipping.
 */
export async function databaseReachable(url: string = TEST_DB_URL, label = "integration"): Promise<boolean> {
  const probe = postgres(adminUrl(url), { max: 1, connect_timeout: 3, onnotice: () => {} });
  let ok = false;
  try {
    await probe`select 1`;
    ok = true;
  } catch {
    ok = false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
  if (!ok) {
    const msg = `[${label}] no Postgres at ${redact(url)}`;
    if (process.env.CI === "true" || process.env.CI === "1") throw new Error(`${msg}; integration tests must not be skipped in CI`);
    console.warn(`${msg}: skipped`);
  }
  return ok;
}

/** Drops and recreates the (guarded) test database. */
export async function recreateDatabase(url: string = TEST_DB_URL): Promise<void> {
  const { name } = assertDisposable(url);
  const admin = postgres(adminUrl(url), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.unsafe(`create database "${name}"`);
  } finally {
    await admin.end();
  }
}
