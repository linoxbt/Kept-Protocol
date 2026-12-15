/**
 * Provenance of the SERV Graph Sharding graphs: the version and SHA-256 of each graphs/*.prompt.md
 * file a graph is built from. The files are not shipped in the Next.js standalone build, so the
 * values are embedded here; tests/unit/graph-prompts.test.ts fails (and prints the new hash) when a
 * file changes without this table changing with it. Bump the version whenever a file changes, then
 * rebuild that graph in the OpenServ console and set its new id.
 *
 * Metering stores these on every row a graph answered, instead of the direct route's prompt, so a
 * graph answer is never credited to a prompt it did not run.
 */
import type { CallSite } from "./client";

export interface GraphPromptRef {
  file: string;
  version: string;
  sha256: string;
}

/** The prompt files as they are in this commit. */
export const GRAPH_PROMPTS: Record<CallSite, GraphPromptRef> = {
  locate: { file: "graphs/1-locate.prompt.md", version: "graph-locate-v1", sha256: "ea3fab27c452685972a081af03dd64ff74d9ceb39b5efc2c040913eb4bd0bb52" },
  extract: { file: "graphs/2-extract.prompt.md", version: "graph-extract-v2", sha256: "cd5755b2b8b41b31a7e8488f27a1755185c7fad174b45056c3f592ee3f9e199c" },
  classify: { file: "graphs/3-classify.prompt.md", version: "graph-classify-v1", sha256: "5d446318041d51291739fda42a4589ae05b3e6dfbc1c98230c485234ff423ae3" },
};

/**
 * Graphs already built in the console from an earlier version of their prompt file. A graph id
 * listed here is recorded with the prompt it was actually built from; any other id is assumed to be
 * built from the current file.
 */
export const BUILT_FROM: Record<string, GraphPromptRef> = {
  // kept-extract, built from the extract prompt before percentages and CONTEXT-only values were addressed.
  gr_71070871c9bf0b7e: { file: "graphs/2-extract.prompt.md", version: "graph-extract-v1", sha256: "4e6c28932aadb96ca14822648fbd5085d7bb46647329d546e020d01d8e30c358" },
};

export function graphPromptFor(callSite: CallSite, graphId: string): GraphPromptRef {
  return BUILT_FROM[graphId] ?? GRAPH_PROMPTS[callSite];
}
