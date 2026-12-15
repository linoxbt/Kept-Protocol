# Kept Protocol

**Promises made. Evidence tracked. Commitments verified.**

Kept turns public crypto promises into structured commitments, checks them with deterministic code against Base chain data, and keeps a cited, versioned, replayable record of every result. Three SERV Graph Sharding graphs read the promises. Code decides the facts. No AI output is ever the final word on what happened onchain.

The feature that matters most: **projects quietly rewrite their promises after breaking them, and Kept catches it.** Every version of a promise is kept. When a revision excuses a transfer that already happened, Kept flags it: *condition relaxed after the event*.

Built for SERV Hackathon Edition 02 (Open Track), and rebuilt on SERV Graph Sharding for the Hackathon 02 Expansion Round.

---

## What it does

| Capability | What you get |
|---|---|
| **Extraction** (SERV Graph Sharding) | Paste a docs URL or text. Three SERV graphs locate the promises, extract structured fields and classify how each can be verified. Every number, date and address must appear in the quote or be declared as derived, or the draft goes to review. |
| **Verification** (code) | Pure, versioned functions check each condition against finalized Base blocks: locks (`erc20_outflow_v1`), vesting schedules (`vesting_schedule_v1`) and burns (`burn_v1`). |
| **Fineprint receipts** | Every check produces a receipt: RFC 8785 canonical JSON, SHA-256, hash-chained per commitment, EIP-191-signed, and batched into a Merkle root attested on Base through EAS (every 6 hours, or sooner at 500 pending receipts, once the anchoring operator holds gas). Anyone can verify the signature and hash chain without trusting Kept. |
| **Precedent** | Sources are re-captured and diffed. Wording-only changes attach a snapshot; policy changes become a new version only after review. Old versions are frozen at the database level. The retroactive-revision flag shows when a revision excuses an earlier transfer. |
| **Hindcast** | Replays every version over the same historical evidence and shows where the outcomes diverge, with a signed replay receipt. |
| **Grifter** | A 23-case adversarial suite against Kept's own pipeline: injection, ambiguous quantifiers, contradictions, unit and date traps, wallet poisoning, satisfied-looking-but-not, evidence spoofing, finality and provider disagreement. |
| **Try-it mode** | Anyone can test any URL without an account. Each preview opens a detail page and is labelled *Unconfirmed preview*. Previews of public URLs are listed on `/previews` for 30 days (never in the commitments feed); pasted text stays private to its link and expires in 24 h. A preview can never show *Breached*. |
| **Disputes** | Anyone can dispute a record with evidence. A reviewer accepts it (the commitment shows *Disputed*, with the mechanical result still in the reason), rejects it, or resolves it; every decision is kept and shown. |
| **Agent API** (x402) | `GET /api/v1/agent/commitments?token=…` is paid per query over x402 and returns signed records with `coverage: none | partial | full`, so "no record" is never read as "clean". |

### Status rules

- Statuses: *Pending*, *Awaiting evidence* (history still being scanned, or a shortfall being recounted), *Verified*, *At risk*, *Breached*, *Unverifiable*, *Disputed*.
- **Breached** requires a violation at a *finalized* block, by an *attributed* address, confirmed by a *second, independent* RPC provider. Anything less is **At risk**. A shortfall (a burn below target) is confirmed by recounting the whole period on the second provider; long periods are recounted a few million blocks per check until done.
- **Verified to date** and **Verified, final** are different claims; the UI never blurs them.
- An address suggested by a model or a user is `unconfirmed` and can never produce a breach.
- Kept never says "fraud", "scam", "rug" or "lied". A breach is a mechanical fact about a stated condition.

---

### Public pages

| Page | What it is for |
|---|---|
| `/projects`, `/projects/{slug}` | Monitored projects and their commitments |
| `/commitments` | Every monitored commitment, filterable by status and kind, paginated |
| `/commitments/{id}` | One commitment: status, evidence, history, versions, Hindcast, disputes, and Follow (signed webhook) |
| `/receipts/{id}` | A signed receipt, with in-browser verification |
| `/activity` | Every status change, filterable, each with its receipt |
| `/try` → `/previews/{id}` | Check any public page; the preview page follows the extraction live and lets anyone request monitoring |
| `/previews` | Every unconfirmed preview of a public URL (30 days) |
| `/search` | Look up a project, ticker, token or any wallet named in a commitment ("no record" is not "clean") |
| `/methodology` | How Kept works: every status, attribution, finality, methods, versions, receipts |
| `/status` | Live health, the signing key, and every anchor on Base |
| `/for-projects` | Declare a wallet (signed message, reviewed), respond to a record, pilot pricing |

Records get page titles and share cards (Open Graph images) generated from their live status.

## How Kept uses SERV: Graph Sharding first, Reasoning as the fallback

SERV is called only on the language side, at three steps. It is never asked whether something happened onchain, so if SERV is down, monitoring keeps running.

Each step is its own **SERV Graph Sharding** graph, built in the OpenServ console from a plain-language prompt in [`graphs/`](graphs/README.md). Inside every graph the work is split by what each part is good at: code does the exact work (splitting text, copying quotes verbatim, pulling numbers, dates and addresses), small **decision** nodes pick from fixed lists, and an **agent** node only writes where writing is needed.

| # | Step | Graph | Code nodes | Decision nodes | Agent nodes | Kept's own checks after the graph |
|---|---|---|---|---|---|---|
| 1 | Locate commitments | `SERV_GRAPH_LOCATE_ID` | split sentences, flag text addressed to an AI, keep candidates, join and quote verbatim | category per candidate (or *not a commitment*) | none | every quote must be an exact substring of the snapshot and must not overlap injected text |
| 2 | Extract fields | `SERV_GRAPH_EXTRACT_ID` | pull numbers, dates, durations and 0x addresses; normalise units; compute dates only from written ones | category, comparator, amount unit, address roles | one plain-sentence summary | strict schema, then grounding: every number, date and address must appear in the excerpt or be listed in `derived`; checksums and look-alike (poisoning) detection |
| 3 | Classify verifiability ×2 | `SERV_GRAPH_CLASSIFY_ID` | read the fields, assemble the answer | the numbered R1–R10 policy matrix | none | two runs must agree, and must match the same matrix implemented in code (`src/extraction/rules.ts`) |

How a graph is called (`src/serv/graph.ts`): a normal `POST /v1/responses` with the graph's `gr_` id as the model and the graph's input in `instructions`, which is where a Graph Sharding graph reads it. The input is one JSON object keyed by part (`{"SOURCE": ...}` for locate, `{"EXCERPT": ..., "CONTEXT": ..., "PROJECT": {...}}` for extract, the JSON draft for classify); the graph was built from Kept's prompt, so the prompt is not resent. If a graph rejects the strict JSON format, the call is sent once more without it. **A graph is a better reader, never a judge**: its answer goes through exactly the same validation as before.

**What guards which route.** On the graph route, Kept's own code guards apply in full: untrusted text is fenced, quotes must be exact substrings that don't overlap text addressed to an AI, and every number, date and address is grounded. SERV's own tools (the `serv_prompt_guard` prompt guard and Shadow Agent) are not sent to graphs, so they run **only on the direct fallback route**.

**Fallback.** A step with no graph id calls SERV Reasoning directly. A step whose graph run fails (a beta graph can return 502) retries the graph once, then falls back to SERV Reasoning for that one call, with the direct-route models and features: `gpt-5.4-mini` with `serv_prompt_guard` to locate, `gpt-5.4-mini-serv-kronos` with **Kronos** and **Shadow Agent** to extract, and `gpt-6-luna-serv-multipath` with **Multipath** to classify. A failed graph run is charged as a retry and stored as *fell back*, so it never counts as a graph answer. `/api/v1/health` reports which steps are configured for a graph (`serv_graphs`) and the share of graph calls that fell back in the last 24 hours (`graph_fallback_rate`), so a wrong or deleted graph id shows up instead of falling back silently.

The sentence the UI shows as *what exactly is checked* is written by code from the spec (`src/core/describe.ts`), never taken from the model: in live testing SERV's own summary inverted a lock's direction while its structured fields were right.

Confidence is computed, never asked for: grounding passed, the two classify runs agree, and the code rules agree. Every call is metered (`serv_calls`: the graph id or model, prompt version and SHA-256, tokens, latency, estimated cost), with a daily budget that every call reserves against before it is sent (so concurrent extractions cannot overspend it). The admin console shows how many calls each graph served.

Transport policy: 429 → exponential backoff honouring `Retry-After`; 5xx and Shadow Agent 502 → two retries, then review; 60 s timeout (180 s for extraction and for graph runs); 400 → no retry; 401 → halt; five consecutive failures open the circuit for five minutes. A refused, truncated or invalid response is a failure, never data.

---

## Architecture

```
            ┌──────── System 01: Promise Intelligence (SERV graphs) ────────┐
 URL/text → │ capture (SSRF-safe) → locate → extract → classify ×2 → grounding │ → draft
            │   (each step: a SERV Graph Sharding graph, Reasoning fallback)   │
            └──────────────────────────────────────────────────────────────────┘
                                         │ human review / try-it preview
                                         ▼
            ┌──────────── System 02: Deterministic Verification (code) ───────┐
 Base RPC → │ evidence cache → method (pure fn) → 2nd-provider confirmation →  │
 (2 providers) status engine (attribution + finality rules)                  │
            └──────────────────────────────────────────────────────────────────┘
                                         ▼
            ┌──────────── System 03: Evidence & Monitoring ─────────────────────┐
            │ signed hash-chained receipts · append-only tables · outbox → webhooks │
            │ Precedent versions · Hindcast · Merkle root → EAS on Base           │
            └──────────────────────────────────────────────────────────────────────┘
```

- **One Next.js 16 app** (App Router, Cache Components) serves the UI and the REST API. A worker process or any HTTP cron drives monitoring.
- **Postgres** is the only store. Five evidential tables are append-only, enforced by triggers: snapshots, versions, evidence, receipts and status changes. Receipts allow exactly one change, the one-time anchor assignment.
- `src/core`, `src/receipts` and `src/chain` may not import SERV or service code. This is an ESLint rule: verification cannot depend on AI.

```
src/core         pure verification methods, status engine, Precedent, Hindcast
src/receipts     canonical JSON, hashing, EIP-191 signing, Merkle proofs
src/chain        viem adapter (adaptive log chunking, finality, confirmation), fixture chain
src/serv         SERV client, Graph Sharding route, versioned prompts, strict schemas
graphs           the three Graph Sharding prompts pasted into the OpenServ console
src/extraction   capture, pipeline, grounding and adversarial checks, policy rules, spec builder
src/services     evidence cache, checks, extraction/confirmation, versions, replay, webhooks, anchoring
src/grifter      adversarial golden suite and runner
src/app          UI pages and /api/v1 routes
scripts          migrate, worker, grifter, anchor, kept-verify, demo
```

---

## Run it

Requirements: Node 22.19+, Postgres 14+.

```bash
npm ci
cp .env.example .env.local          # fill in DATABASE_URL at least
npm run db:migrate
npm run dev:seed                    # optional: a labelled demo project on a fixture chain (local databases only)
npm run dev                         # http://localhost:3000
```

Every environment variable, and which service (web, worker or both) reads it, is listed in [`.env.example`](.env.example).

Set `SERV_GRAPH_LOCATE_ID`, `SERV_GRAPH_EXTRACT_ID` and `SERV_GRAPH_CLASSIFY_ID` to the graphs' `gr_` ids to run extraction on Graph Sharding ([setup](graphs/README.md)). Without `SERV_API_KEY`, new extractions pause; monitoring, receipts, Precedent and Hindcast all work, and reviewers can write grounded manual drafts from the admin console.

Secrets bootstrap themselves: on first start with a database, Kept generates its receipt-signing key, anchoring operator key, session secret, cron secret and a one-time admin setup token, and stores them in its own database (AES-256-GCM encrypted when `KEPT_SECRETS_KEK` is set). An environment variable always wins. The first admin opens `/admin/setup` with the setup token printed in the server log and sets a password.

| Script | Does |
|---|---|
| `npm test` | 228 tests: 158 unit, 60 integration and 10 end-to-end HTTP checks. Integration tests need Postgres at `DATABASE_URL_TEST` (they drop and recreate it, so its name must contain `test` and its host must be local); without one they are skipped locally and **fail** in CI. The end-to-end checks run only with `KEPT_E2E_URL=…` (read-only against a deployment; writes need `KEPT_E2E_ADMIN_KEY`). |
| `npm run dev:seed` | Fills a **local** dev database with a labelled demo project on the fixture chain and recorded SERV answers, so every page can be viewed without keys or gas. Refuses non-local databases. |
| `npm run grifter` | Runs the adversarial suite offline. `-- --live` sends every source to SERV; `--save` stores the run. |
| `npm run worker` | Long-running monitor: due checks, source watching, deadline alerts, webhooks, and automatic EAS anchoring once the operator key is funded. |
| `npm run anchor` | Attests the pending Merkle root on Base through EAS by hand. `-- --register-schema` runs once. |
| `npm run verify-receipt -- <file or URL>` | Independently verifies a receipt (see below). |
| `npm run demo -- deploy \| seed \| breach \| rewrite` | The live-breach demo on Kept's own labelled token (Base Sepolia unless `DEMO_CHAIN_ID=8453`). |

### Deploy

The reference deployment:

- **Web and API:** Railway runs `next start` (no function time limits; long work runs as background jobs that the UI polls).
- **SERV graphs:** set the three `SERV_GRAPH_*_ID` variables on both the web and the worker service.
- **Worker:** Railway runs `Dockerfile.worker`, which migrates the database and then ticks every 60 s (`KEPT_TICK_SECONDS`), recording a heartbeat after each tick; `/api/v1/health` shows the last tick and flags it as stale. Any HTTP cron can also call `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET`; deliveries and anchoring are locked, so two schedulers never double-send.
- **Database:** Railway Postgres on the private network only (no public TCP proxy). Each applied migration's SHA-256 is recorded; if a shipped migration file changes, boot logs a warning.
- **Public domain:** Netlify proxies `/*` to the Railway web service (`netlify.toml`), adding an `x-kept-edge` header with a secret token so the app can trust Netlify's client-IP header for rate limits. See *Edge token* below.
- **Anchoring:** `/api/v1/health` shows the operator address and whether it is funded. Once it holds a little ETH on Base, the worker anchors pending receipts in one batch every 6 hours (`ANCHOR_INTERVAL_S`), or sooner once 500 are pending. **The live deployment's operator is not funded yet**, so its receipts are signed and hash-chained but not yet anchored; funding it is an owner step.
- **Live demo:** the worker can run the live-breach demo by itself, but it deploys a token and sends transactions with the operator key, so it is **off unless `KEPT_DEMO_AUTO=1`**, and it defaults to Base Sepolia (`DEMO_CHAIN_ID`). It shares the anchoring lock, so the two never race for the operator key's nonce. The other background jobs (`KEPT_CURATED_AUTO`, `KEPT_SHOWCASE_AUTO`, `KEPT_REPLAY_AUTO`) only write to the database and read the chain; set any of them to `0` to stop it.

### Edge token (owner steps)

Rate limits are keyed on the client IP that Netlify reports. The app trusts that header only when the request also carries the secret edge token, so callers who reach the Railway origin directly cannot pick their own IP.

1. Generate a token once (e.g. `openssl rand -hex 32`, at least 32 lowercase hex characters) and keep it out of the repository.
2. Netlify (build environment): set `KEPT_EDGE_TOKEN` to the token and redeploy. The build command runs `scripts/netlify-edge-config.mjs --if-token --out netlify.toml`, which adds the `X-Kept-Edge` header for you. To run it by hand, use `--out`; never redirect its output onto `netlify.toml` with `>`, because the shell empties the file before the script reads it.
3. Railway web service: set `KEPT_EDGE_TOKEN_SHA256` to the token's SHA-256 (the script prints it). Do not set `KEPT_EDGE_STRICT` yet.
4. Check `/api/v1/health`: `client_ip_source` must read `edge`. Only then set `KEPT_EDGE_STRICT=1` on Railway web. Setting STRICT before the header arrives would put every visitor in Netlify's shared egress bucket.
5. Until then the app is not open: while the client IP is unverified, every per-IP limit also counts the connecting address at 20 times the limit, so a caller who spoofs the header is still capped.
6. Break-glass: set `KEPT_ADMIN_KEY` (24+ characters, from a password manager) on Railway web. It signs in even when the sign-in limits are hit.

### The live demo (never against a real team)

```bash
DEMO_CHAIN_ID=84532 DEMO_DEPLOYER_KEY=0x… npm run demo -- deploy   # KDEMO + a demo team wallet
DEMO_TOKEN_ADDRESS=… DEMO_TEAM_KEY=… npm run demo -- seed          # promise page, project, commitment
npm run demo -- breach    # team wallet sends 4,000,000 KDEMO: At risk now, Breached after finality
npm run demo -- rewrite   # the page raises the allowance after the fact
# Admin console → Re-capture the source → confirm v2 → retroactive-revision flag + Hindcast
```

Measured on Base on 12 Nov 2026: blocks every 0.2 s, and `finalized` trails `latest` by about 20–25 minutes. The demo shows *At risk* the moment the transfer lands and *Breached* once it is final.

---

## Verify a receipt yourself

```bash
curl -s https://<kept>/api/v1/receipts/kr_… > receipt.json
npm run verify-receipt -- receipt.json --signer 0x98Eb4A5Db492b28AAb5225Cb2FfaEa941EDBC9E2 --rpc https://base-rpc.publicnode.com
```

`kept-verify` recomputes the SHA-256 of the canonical JSON and recovers the EIP-191 signer, which must equal the signer you pass with `--signer` (or, when verifying by URL without it, the one published in the deployment's `/.well-known/agent-card.json`); the public development key is always rejected. Once a receipt is anchored it checks that the Merkle leaf is this receipt, that the proof reaches the root, and that this root is the one attested in the EAS attestation **read from your RPC on Base**. Then it re-fetches every Transfer log in the receipt's block range from *your* RPC, reruns the named method version, and confirms the same result. Each receipt page also has a **Verify in this browser** button, which compares the recovered signer with the published one.

---

## API

OpenAPI 3.1 at `/api/v1/openapi.json`; human docs at `/docs`. Commitment, project, feed, version and agent responses carry `Kept-Signature`, an EIP-191 signature over the SHA-256 of the body (receipts are signed in their own body). Errors are RFC 9457 problem details. POSTs accept `Idempotency-Key`. Webhooks are HMAC-signed (`Kept-Webhook-Signature: t=…,v1=…`) and delivered from a transactional outbox.

---

## Limitations, stated plainly

- The agent card is an ERC-8004-style registration file; Kept is not yet registered in an onchain ERC-8004 identity registry.
- x402 payments settle in USDC on Base mainnet through PayAI's public facilitator; the facilitator is a third party that relays each signed payment onchain. Without configuration the code defaults to Base Sepolia (x402.org) for testing.
- Base only in this release; methods read ERC-20 `Transfer` logs. Treasury, governance and fee-distribution promises are recognised and classified in drafts, but they have no verification method in this release, so they cannot be confirmed as monitored commitments.
- History: free public endpoints serve recent blocks only. When the primary refuses a historical request, Kept retries it on an archive-capable fallback (`BASE_RPC_URL_ARCHIVE`, default Tenderly's public Base gateway, 1,000 blocks per log query), so old windows are checked, about 150,000 blocks per check. A paid archive RPC as `BASE_RPC_URL` makes backfill much faster.
- A database is not immutable, and Kept never claims it is. Integrity comes from the hash chain, the signatures and the onchain anchors, which third parties can check. Anchors exist only once the operator is funded (see *Deploy*).
- On the graph route, SERV's prompt guard and Shadow Agent do not run (see *What guards which route*); Kept's own fences and grounding do.
- `docs/kept-film.mp4` and `docs/kept-trailer.mp4` (about 48 MB together) are committed because the submission links them.
- Prices on the landing page are hypotheses to test with the first launchpad pilot, not market data.

Not investment advice. MIT licensed.
