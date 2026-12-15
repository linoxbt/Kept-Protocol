/**
 * Migrations against a real Postgres: idempotent, checksummed, and a changed shipped file only warns.
 * Uses its own database (<DATABASE_URL_TEST name>_migrate), so it never disturbs the lifecycle suite.
 */
import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { migrate } from "@/db/migrate";
import { assertDisposable, databaseReachable, recreateDatabase, TEST_DB_URL } from "./testdb";

const URL_M = TEST_DB_URL.replace(/\/([^/?]+)(\?.*)?$/, "/$1_migrate$2");
const FILES = readdirSync("src/db/migrations").filter((f) => f.endsWith(".sql")).sort();

describe("test database guard", () => {
  it("only drops local databases whose name contains test", () => {
    expect(() => assertDisposable("postgres://kept@127.0.0.1:5433/kept_test_x")).not.toThrow();
    expect(() => assertDisposable("postgres://kept:kept@postgres:5432/kept_test")).not.toThrow();
    expect(() => assertDisposable("postgres://kept@localhost/kept")).toThrow(/must contain "test"/);
    expect(() => assertDisposable("postgres://kept@db.example.com:5432/kept_test")).toThrow(/host db\.example\.com/);
    expect(() => assertDisposable("postgres://kept@127.0.0.1/kept_test;drop")).toThrow(/unexpected characters/);
  });
});

const DB_UP = await databaseReachable(URL_M, "migrate");
let sql: postgres.Sql;

beforeAll(async () => {
  if (!DB_UP) return;
  await recreateDatabase(URL_M);
  sql = postgres(URL_M, { max: 1, onnotice: () => {} });
});

afterAll(async () => {
  if (DB_UP) await sql.end({ timeout: 5 });
});

describe.skipIf(!DB_UP)("migrate", () => {
  it("applies every file once, recording a sha256 per file", async () => {
    const ran = await migrate(URL_M, () => {});
    expect(ran).toEqual(FILES);
    const rows = await sql<{ name: string; sha256: string }[]>`select name, sha256 from schema_migrations order by name`;
    expect(rows.map((r) => r.name)).toEqual(FILES);
    for (const r of rows) expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [hb] = await sql<{ n: number }[]>`select count(*)::int as n from information_schema.tables where table_name = 'kept_heartbeats'`;
    expect(hb.n).toBe(1);
  });

  it("is idempotent: a second run applies nothing", async () => {
    const logs: string[] = [];
    expect(await migrate(URL_M, (m) => logs.push(m))).toEqual([]);
    expect(logs).toEqual(["database is up to date"]);
  });

  it("backfills checksums on a database migrated before they were recorded", async () => {
    await sql`alter table schema_migrations drop column sha256`;
    const logs: string[] = [];
    expect(await migrate(URL_M, (m) => logs.push(m))).toEqual([]);
    expect(logs.some((l) => l.startsWith("warning"))).toBe(false);
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from schema_migrations where sha256 is null`;
    expect(r.n).toBe(0);
  });

  it("warns, without failing boot, when an applied file has changed", async () => {
    await sql`update schema_migrations set sha256 = ${"0".repeat(64)} where name = ${FILES[0]}`;
    const logs: string[] = [];
    expect(await migrate(URL_M, (m) => logs.push(m))).toEqual([]);
    const warnings = logs.filter((l) => l.startsWith("warning"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(FILES[0]);
  });
});
