# Kept on SERV Graph Sharding

Kept reads a project's own promises (token locks, vesting, burns) and turns them into checks that
code runs onchain. Its three reading steps now run as SERV Graph Sharding graphs:

| Step | Graph prompt | Env var | Split |
|---|---|---|---|
| Locate the promises in a document | `1-locate.prompt.md` | `SERV_GRAPH_LOCATE_ID` | code splits and quotes verbatim, one decision picks the category |
| Turn one promise into fields | `2-extract.prompt.md` | `SERV_GRAPH_EXTRACT_ID` | code pulls numbers, dates and addresses, decisions pick enums, one agent writes the summary |
| Pick how it can be verified | `3-classify.prompt.md` | `SERV_GRAPH_CLASSIFY_ID` | one decision applies the R1–R10 policy matrix |

Every graph answer still goes through Kept's own checks before anything is used: the strict schema,
the exact-substring check on every quote, grounding of every number and address against the source
(the amount and the wallets against the promise itself), the rule-based classifier, and two
differently shaped classify runs that must each match the rules. A graph is a better reader, never
the judge.

A graph run carries no SERV tools: prompt guard (locate) and Shadow Agent (extract) run only on the
direct route. Kept records this on every metered call (`serv_tools` = 0 on graph rows) and budgets a
graph run at the call site's base model price × 3, without the tools multiplier. Kept's own injection
detection and redaction run on both routes.

## Provenance

Each graph row in `serv_calls` stores the version and sha256 of the prompt file the graph was built
from (`src/serv/graph-prompts.ts`), not the direct prompt's, and `graph_error` says why a call fell
back. `tests/unit/graph-prompts.test.ts` fails when a prompt file changes without its entry there.
When you change a prompt file: bump its version in `src/serv/graph-prompts.ts`, rebuild that graph in
the console from the new file, and set the new `gr_` id. A live graph built from an older file is
listed in `BUILT_FROM` so its rows keep the version it really ran.

## Set up the graphs (console)

1. Sign in at console.openserv.ai (Graph Sharding is already enabled for Hackathon 02 builders).
2. Create a graph, paste the whole of `1-locate.prompt.md`, and let the console build it. Copy its `gr_…` id.
3. Do the same for `2-extract.prompt.md` and `3-classify.prompt.md`.
4. Set the ids where Kept runs (web and worker):

```
SERV_GRAPH_LOCATE_ID=gr_...
SERV_GRAPH_EXTRACT_ID=gr_...
SERV_GRAPH_CLASSIFY_ID=gr_...
```

5. Redeploy, then run one document through Try it. The admin page shows how many calls each graph served.

## How it is called

`src/serv/graph.ts` sends each step to its graph as a normal `POST /v1/responses` call with the
`gr_` id as the model and the graph's input as one JSON object in `instructions` (a graph reads its
input there, not from `input`): `{"SOURCE": ...}` for locate, `{"EXCERPT", "CONTEXT", "PROJECT"}` for
extract, the JSON draft for classify. Only PROJECT is sent as an object; source text always stays a
string. Text addressed to an AI is replaced with `[removed: instruction-like text]` before extract.

- If a graph rejects the strict JSON format, the call is sent once more without it.
- A failed graph run (5xx) is retried once; a 429 is retried once after a backoff (Retry-After
  capped at 30 s). Anything else (not found, bad request, timeout) falls back at once.
- A graph answer that fails Kept's schema is retried on the direct route, not on the same graph.
- A fallback is answered by SERV Reasoning directly, stored as "fell back" with its reason in
  `graph_error`, and never counts as a graph answer. Every attempt takes its own budget hold.

A step with no graph id configured calls SERV Reasoning directly, exactly as before.
