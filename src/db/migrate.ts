/**
 * Applies SQL migrations in order, each in its own transaction, recording them in
 * schema_migrations. Both the web service (at boot, before it serves) and the worker run it, so
 * neither ever runs against a schema older than its code. A session advisory lock on a dedicated
 * connection makes concurrent boots safe: the second waits, then finds nothing left to apply.
 *
 * Each applied file's sha256 is recorded. A shipped migration must never change; if one does, boot
 * logs a warning (and carries on, since the database already has that file's effect).
 *
 * The bootstrap also keeps `kept_heartbeats`, where long-running processes (the worker) record when
 * they last finished a tick, for /api/v1/health.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const MIGRATE_LOCK = 0x4b4550544d; // "KEPTM"

export async function migrate(url: string, log: (m: string) => void = console.log): Promise<string[]> {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    // Wait for another process's migration, but not forever (a stuck holder must not hang boot).
    const deadline = Date.now() + 120_000;
    for (;;) {
      const [l] = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${MIGRATE_LOCK}) as ok`;
      if (l.ok) break;
      if (Date.now() > deadline) throw new Error("another process has held the migration lock for 2 minutes; refusing to start");
      await new Promise((r) => setTimeout(r, 1000));
    }
    await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    await sql`alter table schema_migrations add column if not exists sha256 text`;
    await sql`create table if not exists kept_heartbeats (name text primary key, at timestamptz not null default now(), detail jsonb not null default '{}'::jsonb)`;
    const dir = join(process.cwd(), "src/db/migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const applied = new Map((await sql<{ name: string; sha256: string | null }[]>`select name, sha256 from schema_migrations`).map((r) => [r.name, r.sha256]));
    const ran: string[] = [];
    for (const f of files) {
      const body = readFileSync(join(dir, f), "utf8");
      const sha = createHash("sha256").update(body).digest("hex");
      if (applied.has(f)) {
        const stored = applied.get(f);
        // Rows applied before checksums were recorded take the current file's hash once.
        if (stored == null) await sql`update schema_migrations set sha256 = ${sha} where name = ${f} and sha256 is null`;
        else if (stored !== sha) log(`warning: ${f} has changed since it was applied (sha256 ${stored.slice(0, 12)}… now ${sha.slice(0, 12)}…); shipped migrations must not be edited`);
        continue;
      }
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`insert into schema_migrations (name, sha256) values (${f}, ${sha})`;
      });
      log(`applied ${f}`);
      ran.push(f);
    }
    if (!ran.length) log("database is up to date");
    return ran;
  } finally {
    // Ending the only connection releases the session lock.
    await sql.end();
  }
}
