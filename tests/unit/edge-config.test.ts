import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(__dirname, "../../scripts/netlify-edge-config.mjs");
const run = (args: string[], env: Record<string, string> = {}) =>
  execFileSync("node", [script, ...args], { env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("netlify-edge-config", () => {
  it("writes the edge header in place without truncating, replaces an old value, and is a no-op without a token in --if-token mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "kept-edge-"));
    const file = join(dir, "netlify.toml");
    const template = readFileSync(join(__dirname, "../../netlify.toml"), "utf8");
    writeFileSync(file, template);
    run(["--if-token", "--in", file, "--out", file]);
    expect(readFileSync(file, "utf8")).toBe(template);
    run(["--in", file, "--out", file], { KEPT_EDGE_TOKEN: "a".repeat(40) });
    const once = readFileSync(file, "utf8");
    expect(once).toContain(`X-Kept-Edge = "${"a".repeat(40)}"`);
    expect(once).toContain("[build]");
    run(["--in", file, "--out", file], { KEPT_EDGE_TOKEN: "b".repeat(40) });
    const twice = readFileSync(file, "utf8");
    expect(twice.match(/X-Kept-Edge/g)).toHaveLength(1);
    expect(twice).toContain("b".repeat(40));
    expect(() => run(["--in", file, "--out", file], { KEPT_EDGE_TOKEN: "not hex" })).toThrow();
  });
});
