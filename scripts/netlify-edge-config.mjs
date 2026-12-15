#!/usr/bin/env node
/**
 * Writes the netlify.toml to deploy, with the x-kept-edge header added to the proxy rule. The token
 * comes from KEPT_EDGE_TOKEN (or a file named by KEPT_EDGE_TOKEN_FILE) and is never committed: the
 * repository holds only its SHA-256 (src/lib/http.ts, or KEPT_EDGE_TOKEN_SHA256 on the web service).
 *
 *   KEPT_EDGE_TOKEN=… node scripts/netlify-edge-config.mjs --out netlify.toml
 *   node scripts/netlify-edge-config.mjs --if-token --out netlify.toml     (Netlify build command)
 *
 * --out writes atomically (temp file, then rename) after the template has been read, so writing
 * over netlify.toml itself is safe. Options:
 *   --in <path>   template (default: the repository's netlify.toml)
 *   --out <path>  output; without it the result goes to stdout
 *   --if-token    exit 0 without changing anything when no token is set (so a build without the
 *                 variable still deploys, with the header absent)
 * Running it again replaces an existing X-Kept-Edge value instead of adding a second one. If the
 * template is empty (the old `… > netlify.toml` form, where the shell truncates the file before the
 * script reads it), the committed netlify.toml is read from git HEAD instead.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const input = resolve(opt("--in") ?? resolve(root, "netlify.toml"));
const output = opt("--out") ? resolve(opt("--out")) : null;

const token = (process.env.KEPT_EDGE_TOKEN ?? (process.env.KEPT_EDGE_TOKEN_FILE ? readFileSync(process.env.KEPT_EDGE_TOKEN_FILE, "utf8") : "")).trim();
if (!token && args.includes("--if-token")) {
  console.error("netlify-edge-config: KEPT_EDGE_TOKEN is not set; netlify.toml left unchanged (no x-kept-edge header)");
  process.exit(0);
}
if (!/^[0-9a-f]{32,}$/.test(token)) {
  console.error("set KEPT_EDGE_TOKEN or KEPT_EDGE_TOKEN_FILE to the edge token (at least 32 lowercase hex characters)");
  process.exit(1);
}

const PROXY_HEADERS = /headers = \{[^}]*\}/;
let toml = "";
try {
  toml = readFileSync(input, "utf8");
} catch {
  // falls through to the committed copy
}
if (!PROXY_HEADERS.test(toml)) {
  try {
    toml = execFileSync("git", ["show", `HEAD:${relative(root, input).split("\\").join("/")}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    console.error(`netlify-edge-config: ${input} was empty or had no proxy headers line; using the committed copy from git HEAD`);
  } catch {
    toml = "";
  }
}
if (!PROXY_HEADERS.test(toml)) {
  console.error("the netlify.toml template has no proxy headers line to extend");
  process.exit(1);
}
const out = toml.replace(PROXY_HEADERS, `headers = { X-From = "netlify", X-Kept-Edge = "${token}" }`);
console.error(`edge token sha256 ${createHash("sha256").update(token).digest("hex")} (set this as KEPT_EDGE_TOKEN_SHA256 on the web service)`);
if (output) {
  const tmp = `${output}.tmp-${process.pid}`;
  writeFileSync(tmp, out);
  renameSync(tmp, output);
  console.error(`wrote ${output}`);
} else {
  process.stdout.write(out);
}
