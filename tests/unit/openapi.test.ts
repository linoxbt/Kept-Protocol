import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { openapi } from "@/lib/openapi";

const API = join(__dirname, "../../src/app/api/v1");

function routes(dir: string): { path: string; methods: string[] }[] {
  const out: { path: string; methods: string[] }[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...routes(p));
    else if (name === "route.ts") {
      const src = readFileSync(p, "utf8");
      const methods = [...src.matchAll(/export (?:const|async function) (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1].toLowerCase());
      const path = `/api/v1/${relative(API, dir).split("\\").join("/")}`.replace(/\[([^\]]+)\]/g, "{$1}");
      out.push({ path, methods });
    }
  }
  return out;
}

describe("OpenAPI document (audit Missing 9)", () => {
  it("describes every public API route and method", () => {
    const doc = openapi("https://kept.test") as { paths: Record<string, Record<string, unknown>> };
    const missing: string[] = [];
    for (const r of routes(API)) {
      if (r.path === "/api/v1/openapi.json") continue;
      for (const m of r.methods) if (!doc.paths[r.path]?.[m]) missing.push(`${m.toUpperCase()} ${r.path}`);
    }
    expect(missing).toEqual([]);
  });

  it("documents try-it and Grifter as background jobs (202)", () => {
    const doc = openapi("https://kept.test") as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    expect(doc.paths["/api/v1/tryit"].post.responses).toHaveProperty("202");
    expect(doc.paths["/api/v1/grifter/runs"].post.responses).toHaveProperty("202");
    expect(doc.paths["/api/v1/grifter/runs"].post.responses).not.toHaveProperty("201");
  });
});
