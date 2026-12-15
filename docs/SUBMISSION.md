# Kept Protocol: SERV Hackathon 02 submission

**Track:** Open Track
**Live app:** https://kept-protocol.netlify.app
**Demo video:** [`docs/kept-film.mp4`](kept-film.mp4) (3:16, narrated motion film)
**Repository:** https://github.com/linoxbt/Kept-Protocol (MIT)
**Main-round demo record (Base mainnet):** https://kept-web-production-0628f289.up.railway.app/commitments/kc_01M7APJDJ4CX04CKD65F9NYQGK
**Agent API (x402, Base mainnet USDC):** `GET https://kept-protocol.netlify.app/api/v1/agent/commitments?chain_id=8453&token=0x…`

Built from scratch during the hackathon (first commit 12 November 2026).

---

## Expansion Round: Kept on SERV Graph Sharding

Kept's three reading steps run as three SERV Graph Sharding graphs, each built in console.openserv.ai
from a plain-language prompt in [`graphs/`](../graphs) and called by id:

| Step | Graph | What runs where |
|---|---|---|
| Locate the promises in a page | kept-locate `gr_7c2ec3a0313b9161` | code splits sentences and quotes them verbatim; one decision picks the category |
| Turn one promise into fields | kept-extract `gr_f93e00d38f918acb` (9 nodes: 3 script, 4 decision, 2 agent) | code pulls numbers, dates and 0x addresses; decisions pick category, comparator, unit and address roles; one agent writes the one-sentence summary |
| Decide how it can be verified | kept-classify `gr_98e0f972b8c38c17` | one decision applies a fixed 10-rule policy (R1–R10) |

**The graphs read; Kept's code still judges.** Every graph answer goes through the same strict schema,
the exact-substring check on every quote, grounding of every number, date and address against the
source, the rule-based classifier, and two classify runs that must agree. Whether a promise was kept
is decided only by code on finalized Base blocks. If a graph run fails, Kept retries it once; if it
fails again, that one step falls back to SERV Reasoning and is recorded as a fallback, never counted
as a graph answer. `/api/v1/health` reports which steps run on a graph and the 24-hour fallback rate.

**What guards which route.** On the graph route Kept's own guards apply: untrusted text is fenced,
quotes must be exact and must not overlap text addressed to an AI, and every value is grounded. SERV's
own tools (the prompt guard and Shadow Agent) are not sent to graphs, so they run only when a step
falls back to the direct SERV Reasoning route.

**Proof on every page.** Each preview shows a "How SERV answered" panel, read from Kept's metering
of every SERV call: which graph answered each step, or that a graph failed and SERV Reasoning
answered instead. Live example:
https://kept-protocol.netlify.app/previews/kx_01M9XK0DS5Z9CD3JZ7SN0729BX (extract and classify
answered by their graphs: token lock, at most 15,000,000 KTT, 2026-03-01 to 2027-03-01, team wallet,
classified `direct` with `erc20_outflow_v1`).

How a graph is called: `src/serv/graph.ts`, a `POST /v1/responses` with the `gr_` id as the model and
the step's input as one JSON object in `instructions` (`{"SOURCE"}`, `{"EXCERPT", "CONTEXT", "PROJECT"}`,
or the JSON draft). Screenshot: [`docs/screens/graph-routes.png`](screens/graph-routes.png).

**Live app (Graph Sharding deployment):** https://kept-protocol.netlify.app

---

## Short write-up (for the submission form)

**What it does.** Crypto projects make public promises: "team tokens are locked for 12 months",
"we will burn 10% of supply by Q2", "vesting starts after a 6-month cliff". When those promises are
broken, projects often quietly edit the page afterwards. Kept turns public promises into
structured commitments, checks them against finalized Base chain data with deterministic code, and
keeps a signed, hash-chained receipt for every result, batched for anchoring on Base. Every version of a promise is
kept, so when a project relaxes its promise after the tokens moved, Kept flags it as a retroactive
revision, and the breach stands.

**How it uses SERV.** SERV reads the language; code decides the facts. Three call sites, each a
SERV Graph Sharding graph (the live path), with SERV Reasoning as the fallback:

1. **Locate** (graph `kept-locate`): finds every commitment in a document as a verbatim quote. Code
   then checks each quote is an exact substring of the captured source and drops anything overlapping
   text that addresses an AI.
2. **Extract** (graph `kept-extract`): turns a quote into structured fields (token, subjects,
   comparator, amount, window). Code grounds every number, date and address against the quote, checks
   EIP-55 checksums and look-alike addresses, and catches unit traps.
3. **Classify ×2** (graph `kept-classify`): decides which verification method applies. Both runs must
   agree with each other and with the same policy matrix implemented in code; any disagreement sends
   the draft to a human reviewer.

A graph run that fails is retried once, then that call goes to SERV Reasoning directly:
`gpt-5.4-mini` with `serv_prompt_guard` (locate), `gpt-5.4-mini-serv-kronos` with **Kronos** and
**Shadow Agent** (extract), `gpt-6-luna-serv-multipath` with **Multipath** (classify). Those SERV
tools run only on that fallback route; on the graph route Kept's own fences and grounding guard the
input.

SERV is never asked whether something happened onchain. Every call is metered (model, prompt
version, tokens, latency, cost) under a daily budget, and if SERV is down, monitoring continues.
Grifter, a 23-case adversarial suite (prompt injection, ambiguous quantifiers, wallet poisoning,
contradictions, finality traps), runs the pipeline against a deliberately fooled model and proves the
code catches what the model misses.

**Which track.** Open Track.

---

## Why it should win (judging: creativity, user readiness, revenue potential)

**Creativity.** Kept doesn't just check promises: it catches the rewrite. Precedent versions every
promise, and Hindcast replays all versions over the same chain history. A retroactive relaxation is
flagged with the transfer it excuses, and the breach under the earlier version stands. The receipt
format (RFC 8785 JSON, SHA-256 hash chain, EIP-191 signature, Merkle root attested on Base via EAS)
means nobody has to trust Kept: `npm run verify-receipt` re-fetches the logs from any RPC and reruns the
method. Anchoring batches receipts every 6 hours, or sooner at 500 pending, once the operator wallet
holds gas; the live operator is not funded yet, so today's receipts are signed and hash-chained but
not yet anchored.

**User readiness.** It's live on Base mainnet now, with no login needed to read:

- **Try it:** paste any docs URL or text and see SERV's extraction plus a chain check, labelled
  "Unconfirmed preview" and rate-limited. Each preview opens its own detail page, and previews of
  public URLs are listed on the Previews dashboard (never in the commitments feed).
- **Live demo on mainnet:** Kept's own labelled token, promise, breach and rewrite. It went
  Verified → At risk (unfinalized) → Breached (final, second-provider confirmed) → retroactive
  revision flagged, and its Hindcast replay shows both versions on one timeline: same evidence,
  v1 Breached, v2 Verified. One honest note: the append-only history also shows a one-minute
  Breached → Verified flip at 16:54 UTC on 13 November, recorded before the rule that a later
  revision cannot undo a breach shipped; the rule restored the breach at 19:59 and holds it now.
- **Real projects:** Degen's daily burn and Alien Base's migration locks (ALB and esALB) are
  monitored on mainnet. Coverage is deliberately small: Kept only adds a promise when the project's
  own page states it, the address is declared or independently attributed, and the check cannot
  produce a false breach. We screened about 90 Base projects for this release; most promises had no
  address, no amount, an unenforced lock, or burns routed through shared contracts, so they were not
  added. A false "Breached" against a real team is the one mistake Kept is designed never to make.
- **Disputes:** anyone can dispute a record; a reviewer decides, and every decision is public.
- **Reviewer console:** review queue, manual drafts, webhooks, Grifter runs.
- **Infrastructure:** security headers, rate limits on real client IPs, secrets encrypted at rest,
  background jobs, append-only database tables. 228 automated tests (158 unit, 60 integration
  against Postgres, 10 end-to-end HTTP checks), the 27-case Grifter suite, and CI on every push.

**Revenue potential.** One paid flow is live today; three more are priced for the first pilots:

- **Agents (live):** pay per query over x402: `exact` 0.01 USDC on Base mainnet. Responses are
  signed and report `coverage: none | partial | full`, so "no record" is never read as "clean".
- **Launchpads (pilot pricing):** $1,200 per launched project per year for public promise pages and alerts.
- **Pro users (pilot pricing):** $49 per month for watchlists, alerts, Hindcast and exports.
- **Data buyers (pilot pricing):** $2,000+ per month for bulk API and history.

Billing for the three pilot tiers is not built yet; the prices are the hypotheses the first
launchpad pilot will test.

---

## Demo video script (2–3 minutes)

1. **0:00. The problem.** Show a token page with a lock promise. "Projects make promises, break them,
   then edit the page. Nobody keeps the receipts."
2. **0:20. Try it.** On /try, paste a docs URL. Show SERV's drafts: the exact quote highlighted, the
   fields, computed confidence ("grounding passed, two classifier runs agree"). Run the chain check.
3. **0:50. The live demo on Base mainnet.** Open the Kept Demo Labs commitment. Walk the status
   history: Verified → At risk "in a block that is not yet finalized" → Breached "4,000,000 KDEMO
   left … on day 1" → the rewrite.
4. **1:30. The catch.** The retroactive-revision banner, "see how the promise changed" (word diff),
   the breach still standing, and the Hindcast lanes.
5. **1:55. Trust nothing.** Open a receipt, press "Verify in this browser", then run
   `npm run verify-receipt -- <receipt URL>` in a terminal: hash ✓, signer = published signer ✓, Merkle leaf and proof ✓, root attested in the EAS attestation read from your own RPC ✓, rerun ✓.
6. **2:20. Revenue.** `curl` the agent endpoint and show the 402 with USDC on Base mainnet. Close on
   the pricing section.

## X post draft

> Built Kept for #SERVHackathon (Open Track) on @openservai SERV Graph Sharding.
>
> Projects break token promises, then quietly edit the page. Kept reads the promise with three SERV
> graphs, checks it against finalized Base blocks with code, and signs a hash-chained receipt.
> Rewrites get flagged; the breach stands.
>
> Live on Base mainnet: https://kept-protocol.netlify.app

## Checklist (official requirements)

- [x] Uses SERV: three Graph Sharding graphs (locate, extract, classify) on the live path, with SERV
  Reasoning (prompt guard, Kronos and Shadow Agent, Multipath) as the per-call fallback
- [x] Public code repository (MIT)
- [x] Demo link: https://kept-protocol.netlify.app
- [x] Demo video: `docs/kept-film.mp4` (3:16, 1080p narrated motion film; upload it to YouTube or Loom for the form's link)
- [x] Short write-up (above)
- [ ] Post on X and put the post's link in the form
- [ ] Submit the form (https://openserv.typeform.com/submissions02)
