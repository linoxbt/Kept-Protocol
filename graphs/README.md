# Kept on SERV Graph Sharding

Kept reads a project's own promises (token locks, vesting, burns) and turns them into checks that
code runs onchain. Its three reading steps now run as SERV Graph Sharding graphs:

| Step | Graph prompt | Env var | Split |
|---|---|---|---|
| Locate the promises in a document | `1-locate.prompt.md` | `SERV_GRAPH_LOCATE_ID` | code splits and quotes verbatim, one decision picks the category |
| Turn one promise into fields | `2-extract.prompt.md` | `SERV_GRAPH_EXTRACT_ID` | code pulls numbers, dates and addresses, decisions pick enums, one agent writes the summary |
| Pick how it can be verified | `3-classify.prompt.md` | `SERV_GRAPH_CLASSIFY_ID` | one decision applies the R1–R10 policy matrix |

Every graph answer still goes through Kept's own checks before anything is used: the strict schema,
the exact-substring check on every quote, grounding of every number and address against the source,
the rule-based classifier, and two classify runs that must agree. A graph is a better reader, never
the judge.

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
extract, the JSON draft for classify. If a graph rejects the strict JSON format, the call is
sent once more. If a graph run fails, that one call falls back to the direct SERV Reasoning route,
is charged as a retry, and is stored as "fell back" so it never counts as a graph answer.
A step with no graph id configured calls SERV Reasoning directly, exactly as before.
