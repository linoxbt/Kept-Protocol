/** OpenAPI 3.1 description of Kept's public API. Served at /api/v1/openapi.json. */
export function openapi(base: string) {
  const problem = { $ref: "#/components/schemas/Problem" };
  const errors = { "4XX": { description: "Problem details (RFC 9457)", content: { "application/problem+json": { schema: problem } } } };
  const id = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });
  const admin = [{ bearer: [] }];
  const body = (properties: Record<string, unknown>, required: string[] = []) => ({
    required: true,
    content: { "application/json": { schema: { type: "object", properties, required } } },
  });
  const str = { type: "string" };
  const ok = (description: string, properties?: Record<string, unknown>) => ({
    description,
    ...(properties ? { content: { "application/json": { schema: { type: "object", properties } } } } : {}),
  });
  return {
    openapi: "3.1.0",
    info: {
      title: "Kept Protocol API",
      version: "1.0.0",
      description:
        "Commitment verification. Public reads are signed: Kept-Signature is an EIP-191 signature over the SHA-256 of the response body by Kept-Signer. POSTs accept Idempotency-Key. Errors are RFC 9457 problem details.",
    },
    servers: [{ url: base }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Admin key" } },
      schemas: {
        Problem: { type: "object", properties: { type: { type: "string" }, title: { type: "string" }, status: { type: "integer" }, detail: { type: "string" }, instance: { type: "string" } } },
        Status: { type: "string", enum: ["pending", "awaiting_evidence", "verified", "at_risk", "breached", "unverifiable", "disputed"] },
      },
    },
    paths: {
      "/api/v1/health": { get: { summary: "Health, signer address and SERV state", responses: { 200: { description: "OK" } } } },
      "/api/v1/projects": {
        get: { summary: "List projects with status counts", responses: { 200: { description: "Projects" } } },
        post: { summary: "Create a project", security: admin, responses: { 201: { description: "Created" }, ...errors } },
      },
      "/api/v1/projects/{id}": { get: { summary: "Project with commitments and sources", parameters: [id("id")], responses: { 200: { description: "Project" }, ...errors } } },
      "/api/v1/sources": { post: { summary: "Capture a URL or text for a project and start extraction", security: admin, responses: { 201: { description: "Snapshot and extraction" }, ...errors } } },
      "/api/v1/sources/{id}/recapture": { post: { summary: "Re-capture a source; classifies the change (Precedent)", security: admin, parameters: [id("id")], responses: { 200: { description: "Watch result" }, ...errors } } },
      "/api/v1/extractions/{id}": { get: { summary: "Extraction drafts (previews are public)", parameters: [id("id")], responses: { 200: { description: "Extraction" }, ...errors } } },
      "/api/v1/extractions/manual": { post: { summary: "Reviewer-written draft, grounded against a snapshot", security: admin, responses: { 201: { description: "Extraction" }, ...errors } } },
      "/api/v1/commitments": { get: { summary: "List monitored commitments (?status=&kind=&project=&page=, 25 per page), signed", responses: { 200: { description: "Page of commitments" } } }, post: { summary: "Confirm a draft as version 1 and start monitoring", security: admin, responses: { 201: { description: "Commitment" }, ...errors } } },
      "/api/v1/commitments/{id}": { get: { summary: "Commitment with current status", parameters: [id("id")], responses: { 200: { description: "Commitment" }, ...errors } } },
      "/api/v1/commitments/{id}/verify": { post: { summary: "Run a check now, in the background", security: admin, parameters: [id("id")], responses: { 202: { description: "Job to poll at /api/v1/jobs/{id}" }, 409: { description: "A check is already running" }, ...errors } } },
      "/api/v1/commitments/{id}/disputes": {
        get: { summary: "Disputes filed against a commitment and their decisions", parameters: [id("id")], responses: { 200: { description: "Disputes" } } },
        post: { summary: "Dispute a record (public, 3 per requester per day)", parameters: [id("id")], responses: { 201: { description: "Dispute" }, ...errors } },
      },
      "/api/v1/disputes/{id}": { post: { summary: "Accept, reject or resolve a dispute", security: admin, parameters: [id("id")], responses: { 200: { description: "Dispute" }, ...errors } } },
      "/api/v1/jobs/{id}": { get: { summary: "A background job: running, done (with result) or failed", parameters: [id("id")], responses: { 200: { description: "Job" }, ...errors } } },
      "/api/v1/commitments/{id}/versions": {
        get: { summary: "Version history", parameters: [id("id")], responses: { 200: { description: "Versions" } } },
        post: { summary: "Confirm a policy change as the next version", security: admin, parameters: [id("id")], responses: { 201: { description: "Version" }, ...errors } },
      },
      "/api/v1/commitments/{id}/diff": {
        get: {
          summary: "Field diff, word diff and retroactive-revision flags between two versions",
          parameters: [id("id"), { name: "from", in: "query", schema: { type: "integer" } }, { name: "to", in: "query", schema: { type: "integer" } }],
          responses: { 200: { description: "Diff" }, ...errors },
        },
      },
      "/api/v1/hindcast": { post: { summary: "Replay versions over historical evidence, in the background", security: admin, responses: { 202: { description: "Job to poll; its result names the run and receipt" }, ...errors } } },
      "/api/v1/hindcast/{id}": { get: { summary: "A replay run", parameters: [id("id")], responses: { 200: { description: "Run" }, ...errors } } },
      "/api/v1/receipts/{id}": { get: { summary: "Receipt JSON as hashed and signed, with inclusion proof once anchored", parameters: [id("id")], responses: { 200: { description: "Receipt" }, ...errors } } },
      "/api/v1/anchors/pending": { get: { summary: "Merkle root of receipts awaiting anchoring", responses: { 200: { description: "Root" } } } },
      "/api/v1/anchors/{id}": { get: { summary: "An anchor: Merkle root, EAS UID, transaction", parameters: [id("id")], responses: { 200: { description: "Anchor" }, ...errors } } },
      "/api/v1/feed": { get: { summary: "Recent status changes", responses: { 200: { description: "Feed" } } } },
      "/api/v1/webhooks": {
        get: {
          summary: "Admin: every webhook (including public follows) with delivery counts; secrets are never returned",
          security: admin,
          responses: { 200: ok("Webhooks", { data: { type: "array", items: { type: "object", properties: { id: str, url: str, events: { type: "array", items: str }, project_id: { type: ["string", "null"] }, commitment_id: { type: ["string", "null"] }, follower: { type: "boolean" }, active: { type: "boolean" }, created_at: str, delivered: { type: "integer" }, pending: { type: "integer" }, failed: { type: "integer" }, last_error: { type: ["string", "null"] } } } } }), ...errors },
        },
        post: {
          summary: "Register a signed webhook; the secret is returned once",
          security: admin,
          requestBody: body({ url: str, events: { type: "array", items: str, minItems: 1 }, project_id: { type: ["string", "null"] } }, ["url", "events"]),
          responses: { 201: { description: "Webhook" }, ...errors },
        },
      },
      "/api/v1/webhooks/{id}": {
        post: {
          summary: "Admin: send a signed test event, or deactivate / activate a webhook",
          security: admin,
          parameters: [id("id")],
          requestBody: body({ action: { type: "string", enum: ["test", "deactivate", "activate"] } }, ["action"]),
          responses: { 200: ok("test: {ok, status, error}; activate/deactivate: {id, active}", { ok: { type: "boolean" }, status: { type: ["integer", "null"] }, error: { type: ["string", "null"] }, id: str, active: { type: "boolean" } }), ...errors },
        },
      },
      "/api/v1/chain/head": {
        get: {
          summary: "Live Base head: latest and finalized block and the finality lag (cached 10 s)",
          responses: { 200: ok("Chain head", { chain_id: { type: "integer" }, latest: str, finalized: str, finality_lag_s: { type: "integer" }, latest_time: { type: "integer" } }), ...errors },
        },
      },
      "/api/v1/extractions/{id}/drafts/{index}/reject": {
        post: {
          summary: "Admin: record that a draft will not be confirmed, with the reason",
          security: admin,
          parameters: [id("id"), { name: "index", in: "path", required: true, schema: { type: "integer", minimum: 0 } }],
          requestBody: body({ reason: { type: "string", minLength: 5, maxLength: 2000 } }, ["reason"]),
          responses: { 200: ok("Rejected", { extraction_id: str, draft_index: { type: "integer" }, rejected: { type: "boolean" } }), ...errors },
        },
      },
      "/api/v1/monitoring-requests/{id}": {
        post: {
          summary: "Admin: promote a monitoring request into a project source (its extraction goes to review), or decline it",
          security: admin,
          parameters: [id("id")],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { type: "object", properties: { action: { const: "decline" }, reason: { type: "string", minLength: 5, maxLength: 2000 } }, required: ["action", "reason"] },
                    { type: "object", properties: { action: { const: "promote" }, project_slug: { type: ["string", "null"] }, name: { type: ["string", "null"] }, token_address: { type: ["string", "null"] }, chain_id: { type: "integer" } }, required: ["action"] },
                  ],
                },
              },
            },
          },
          responses: { 200: ok("decline: the request row; promote: {request, extractionId, projectSlug, review}"), ...errors },
        },
      },
      "/api/v1/contact/{id}": {
        post: { summary: "Admin: mark a contact or pilot request as handled", security: admin, parameters: [id("id")], responses: { 200: ok("Handled", { id: str, handled: { type: "boolean" } }), ...errors } },
      },
      "/api/v1/declarations/{id}": {
        post: {
          summary: "Admin: accept or reject a wallet declaration",
          security: admin,
          parameters: [id("id")],
          requestBody: body({ action: { type: "string", enum: ["accept", "reject"] }, note: { type: "string", minLength: 3, maxLength: 2000 } }, ["action", "note"]),
          responses: { 200: ok("Decision", { id: str, status: str }), ...errors },
        },
      },
      "/api/v1/demo-pages/{slug}": {
        put: {
          summary: "Admin: create or replace a demo promise page (how the Precedent demo changes a promise)",
          security: admin,
          parameters: [id("slug")],
          requestBody: body({ title: { type: "string", minLength: 2, maxLength: 200 }, body: { type: "string", minLength: 20, maxLength: 50000 } }, ["title", "body"]),
          responses: { 200: ok("Saved", { slug: str, updated: { type: "boolean" } }), ...errors },
        },
      },
      "/api/v1/previews/{id}/requests": { post: { summary: "Ask Kept to monitor a URL preview (public, 5 per requester per day; a reviewer decides)", responses: { 201: { description: "Request recorded" }, 200: { description: "Already requested" }, ...errors } } },
      "/api/v1/commitments/{id}/follow": { post: { summary: "Follow one commitment with a signed HTTPS webhook; a one-time code is sent to the endpoint and must be submitted back", responses: { 201: { description: "Follow created (inactive until verified); secret and manage token shown once" }, ...errors } } },
      "/api/v1/follows/{id}": {
        post: {
          summary: "Manage a follow with its token: verify (with the code), resend (a new code while unverified), status, or stop",
          parameters: [id("id")],
          requestBody: body({ action: { type: "string", enum: ["verify", "resend", "status", "stop"] }, token: str, code: { type: "string", description: "verify only" } }, ["action", "token"]),
          responses: { 200: { description: "Follow state" }, ...errors },
        },
      },
      "/api/v1/declarations": { post: { summary: "Declare a wallet: a message signed by the address itself (EOA or ERC-1271), verified, then reviewed", responses: { 201: { description: "Declaration recorded" }, ...errors } } },
      "/api/v1/contact": { post: { summary: "Pilot or contact request (public, 3 per requester per day)", responses: { 201: { description: "Request recorded" }, ...errors } } },
      "/api/v1/tryit": {
        post: {
          summary: "Try-it preview extraction (public, rate-limited per address and deployment-wide; URL previews are listed on /previews as unconfirmed previews)",
          requestBody: body({ url: { type: "string", format: "uri" }, text: { type: "string", minLength: 20, maxLength: 50000 } }),
          responses: {
            202: ok("Extraction started in the background; poll GET /api/v1/extractions/{id} (the `poll` field)", { id: str, label: { const: "Unconfirmed preview" }, status: { const: "running" }, result: { type: "null" }, expires_at: str, poll: str }),
            201: ok("Extraction already finished (status done or failed)", { id: str, label: { const: "Unconfirmed preview" }, status: str, result: { type: ["object", "null"] }, expires_at: str, poll: str }),
            429: { description: "Too many previews from this address, or deployment-wide" },
            503: { description: "SERV paused or its daily budget is spent; nothing was fetched" },
            ...errors,
          },
        },
      },
      "/api/v1/tryit/{id}/check": {
        post: {
          summary: "Run a preview check on one draft; attribution stays unconfirmed. A token other than the page's, or supplied values, make it a visitor check, kept with its provenance and never shown as the page's result",
          parameters: [id("id")],
          requestBody: body({ draft_index: { type: "integer", minimum: 0 }, token_address: { type: ["string", "null"] }, method_id: str, supplied: { type: "object" } }, ["draft_index"]),
          responses: { 202: ok("Job to poll; its result is the unconfirmed preview check", { job_id: str, poll: str, status: { const: "running" }, label: { const: "Unconfirmed preview" } }), ...errors },
        },
      },
      "/api/v1/agent/commitments": {
        get: {
          summary: "Agent lookup by token, paid per query over x402",
          parameters: [
            { name: "chain_id", in: "query", schema: { type: "integer", enum: [8453, 84532] } },
            { name: "token", in: "query", required: true, schema: { type: "string" } },
          ],
          responses: { 200: { description: "Signed records with coverage none|partial|full" }, 402: { description: "Payment required (x402)" }, ...errors },
        },
      },
      "/api/v1/grifter/runs": {
        get: { summary: "Recent Grifter runs", responses: { 200: { description: "Runs" } } },
        post: { summary: "Run the adversarial suite in the background (?live=1 sends every case to SERV)", security: admin, responses: { 202: ok("Job to poll; its result names the stored run", { job_id: str, poll: str, status: { const: "running" } }), ...errors } },
      },
      "/.well-known/agent-card.json": { get: { summary: "ERC-8004-style agent registration file with Kept's signer address", responses: { 200: { description: "Agent card" } } } },
    },
  };
}
