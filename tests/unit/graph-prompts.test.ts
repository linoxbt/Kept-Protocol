import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRAPH_PROMPTS, graphPromptFor } from "@/serv/graph-prompts";

describe("graph prompt provenance (audit Missing 3)", () => {
  it("embeds the sha256 of every graphs/*.prompt.md exactly as it is in the repository", () => {
    for (const [site, ref] of Object.entries(GRAPH_PROMPTS)) {
      const sha = createHash("sha256").update(readFileSync(join(process.cwd(), ref.file))).digest("hex");
      // On failure: bump the version in src/serv/graph-prompts.ts, set this sha256, and rebuild the graph.
      expect({ site, sha256: sha }).toEqual({ site, sha256: ref.sha256 });
    }
  });

  it("records a known live graph with the prompt it was built from, and any other with the current file", () => {
    expect(graphPromptFor("extract", "gr_71070871c9bf0b7e").version).toBe("graph-extract-v1");
    expect(graphPromptFor("extract", "gr_rebuilt").version).toBe(GRAPH_PROMPTS.extract.version);
    expect(graphPromptFor("locate", "gr_7c2ec3a0313b9161")).toEqual(GRAPH_PROMPTS.locate);
  });
});
