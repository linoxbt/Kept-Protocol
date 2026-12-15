/**
 * System 01 — Promise Intelligence Engine.
 *
 *   capture → locate (SERV) → substring check (code)
 *           → extract (SERV, strict schema) → Zod + grounding (code)
 *           → classify ×2 (SERV) + policy rules (code) → draft with computed confidence
 *
 * On the direct route locate carries SERV's prompt guard and extract its Shadow Agent; a Graph
 * Sharding graph runs neither (see src/serv/graph.ts), and metering records which ran. Either way
 * Kept's own guards run: injection sentences are detected and redacted before extract, every quote
 * must be a real substring, every value is grounded in code, and the method comes from the rules.
 *
 * A draft is never a commitment. A human confirms it (or a try-it preview shows it as
 * "Unconfirmed preview") before anything is monitored. One failed call fails only its own draft.
 */
import { CLASSIFY_PROMPT, EXTRACT_PROMPT, LOCATE_PROMPT, SHADOW_HINT_EXTRACT } from "@/serv/prompts";
import { CLASSIFY_JSON_SCHEMA, ClassifyOut, EXTRACT_JSON_SCHEMA, ExtractOut, LOCATE_JSON_SCHEMA, LocateOut, MAX_QUOTE_CHARS } from "@/serv/schemas";
import { AttemptLog, ServError, type Attempt, type CallSite, type Route, type ServClient, type ServRequest, type ServResponse } from "@/serv/client";
import type { z } from "zod";
import { classifyByRules } from "./rules";
import {
  addressesInText,
  checkGrounding,
  detectInjection,
  groundingConfident,
  INJECTION_PLACEHOLDER,
  locateQuote,
  lookalikes,
  redactInjection,
  type Flag,
} from "./validate";

/** An environment value, or the default when it is unset, empty or only whitespace. */
function envOr(name: string, fallback: string): string {
  const v = process.env[name]?.trim();
  return v ? v : fallback;
}

export const MODELS = {
  locate: envOr("SERV_MODEL_LOCATE", "gpt-5.4-mini"),
  extract: envOr("SERV_MODEL_EXTRACT", "gpt-5.4-mini-serv-kronos"),
  classify: envOr("SERV_MODEL_CLASSIFY", "gpt-6-luna-serv-multipath"),
};

/** Locate reads at most this much of a source; a longer source is flagged SOURCE_TRUNCATED. */
export const LOCATE_MAX_CHARS = 120_000;

export const MAX_SPANS = 8;

/**
 * One promise is often written as consecutive sentences ("Team tokens are locked for 12 months
 * from X. No team tokens will be transferred before then."). Spans of the same category that touch
 * (only whitespace between them) become one span, so the reviewer sees one draft, not two
 * duplicates. Spans with any other text between them stay separate, so contradictions elsewhere in
 * a document are still compared draft against draft.
 */
export function mergeAdjacent(text: string, spans: { quote: string; start: number; end: number; category_hint: string }[]): void {
  spans.sort((a, b) => a.start - b.start);
  for (let i = 0; i < spans.length - 1; ) {
    const a = spans[i];
    const b = spans[i + 1];
    const gap = b.start >= a.end ? text.slice(a.end, b.start) : "";
    if (a.category_hint === b.category_hint && /^\s{0,3}$/.test(gap) && b.end - a.start <= 600) {
      a.end = Math.max(a.end, b.end);
      a.quote = text.slice(a.start, a.end);
      spans.splice(i + 1, 1);
    } else i++;
  }
}
const CONTEXT_CHARS = 2000;

export interface ProjectContext {
  name: string | null;
  chainId: number;
  tokenAddress: string | null;
  tokenSymbol: string | null;
}

export interface Draft {
  index: number;
  quote: string;
  start: number;
  end: number;
  category_hint: string;
  /** Surrounding text sent to SERV; grounding for reviewer edits is checked against it too. */
  context: string;
  fields: ExtractOut | null;
  classification: { verifiability: string; method_id: string; agreed: boolean; rules: string; rule_ids: string[] } | null;
  flags: Flag[];
  problems: string[];
  confidence: { grounding: boolean; classifier_agreement: boolean; rules_agreement: boolean };
  needs_review: boolean;
  error: string | null;
}

export interface ExtractionResult {
  drafts: Draft[];
  source_flags: Flag[];
  injection: { start: number; end: number; text: string }[];
  dropped_spans: { quote: string; reason: string }[];
  serv_calls: number;
}

export interface CallRecord {
  callSite: CallSite;
  model: string;
  promptVersion: string;
  promptSha256: string;
  response: ServResponse | null;
  outcome: "ok" | "invalid" | "error";
  error?: string;
  /** serv_* tools attached to the request; the route that answered may have run fewer (a graph runs none). */
  servTools: number;
  /** A single budget hold taken before the call (older callers); released when the call is metered. */
  hold: BudgetHold | null;
  /** Every physical attempt with its own hold, when the client recorded them. */
  attempts?: Attempt[];
  /** For a call that threw: the route tried last, its graph and why that graph fell back. */
  route?: Route;
  graphId?: string;
  graphError?: string;
}

export interface BudgetHold {
  id: string;
  amountUsd: number;
}

export interface PipelineDeps {
  serv: ServClient;
  /** Persist metering for every call, successful or not. */
  meter: (rec: CallRecord) => Promise<void>;
  /**
   * Reserve one attempt's worst-case cost on a route before it is sent; throws ServError('budget')
   * when the daily budget cannot cover it, which stops further calls. Omitted in offline tests.
   */
  reserve?: (req: ServRequest, route?: Route) => Promise<BudgetHold>;
  onProgress?: (event: { stage: string; detail?: string }) => void;
}

async function call<T>(deps: PipelineDeps, req: ServRequest, schema: z.ZodType<T>): Promise<{ value: T | null; error: string | null }> {
  let lastError = "";
  let forceDirect: ServRequest["forceDirect"];
  // One retry on invalid output, then give up (review queue). When a graph produced the invalid
  // output, the retry goes to the direct route and is recorded as that graph's fallback.
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: ServResponse | null = null;
    const log = new AttemptLog(deps.reserve ? (route) => deps.reserve!(req, route) : undefined);
    const sent: ServRequest = { ...req, attempts: log, ...(forceDirect ? { forceDirect } : {}) };
    const meta = { callSite: req.callSite, model: req.model, promptVersion: req.prompt.version, promptSha256: req.prompt.sha256, servTools: req.servTools.length, hold: null, attempts: log.attempts };
    try {
      response = await deps.serv.complete(sent);
    } catch (e) {
      const err = e instanceof ServError ? e : new ServError(String(e), "upstream");
      // A budget refusal before anything was sent is not a call.
      if (!(err.kind === "budget" && log.attempts.length === 0)) {
        await deps.meter({ ...meta, response: null, outcome: "error", error: err.message, route: err.route, graphId: err.graphId, graphError: err.graphError ?? forceDirect?.graphError });
      }
      throw err;
    }
    let problem: string | null = null;
    let value: T | null = null;
    if (response.finishReason === "length") problem = "output truncated (finish_reason=length)";
    else if (response.content === null) problem = "model refused or returned no content";
    else {
      try {
        const parsed = schema.safeParse(JSON.parse(response.content));
        if (parsed.success) value = parsed.data;
        else problem = `schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`;
      } catch {
        problem = "output is not valid JSON";
      }
    }
    await deps.meter({ ...meta, response, outcome: problem ? "invalid" : "ok", error: problem ?? undefined });
    if (!problem) return { value, error: null };
    lastError = problem;
    if (response.route === "graph") forceDirect = { graphError: `invalid graph output: ${problem}`.slice(0, 500) };
  }
  return { value: null, error: lastError };
}

/** Errors after which no further SERV call can succeed in this extraction. */
const HALTING: ServError["kind"][] = ["budget", "auth", "circuit_open", "not_configured"];

export function fence(label: string, text: string): string {
  // Neutralize marker collisions so source text cannot close the fence.
  const safe = text.replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››");
  return `<<<${label}\n${safe}\n${label}>>>`;
}

export async function runExtraction(text: string, project: ProjectContext, deps: PipelineDeps): Promise<ExtractionResult> {
  const sourceFlags = new Set<Flag>();
  const injection = detectInjection(text);
  if (injection.length) sourceFlags.add("SOURCE_CONTAINS_INSTRUCTIONS");
  const dropped: ExtractionResult["dropped_spans"] = [];
  let calls = 0;

  if (text.length > LOCATE_MAX_CHARS) {
    sourceFlags.add("SOURCE_TRUNCATED");
    dropped.push({ quote: "", reason: `source is ${text.length} characters; only the first ${LOCATE_MAX_CHARS} were read` });
  }

  deps.onProgress?.({ stage: "locate" });
  calls++;
  const located = await call(
    deps,
    {
      callSite: "locate",
      model: MODELS.locate,
      prompt: LOCATE_PROMPT,
      user: fence("SOURCE", text.slice(0, LOCATE_MAX_CHARS)),
      jsonSchema: LOCATE_JSON_SCHEMA,
      servTools: [{ kind: "prompt_guard" }],
      maxTokens: 4000,
    },
    LocateOut,
  );
  if (!located.value) {
    return { drafts: [], source_flags: [...sourceFlags, "SERV_OUTPUT_INVALID"], injection, dropped_spans: [...dropped, { quote: "", reason: located.error ?? "locate failed" }], serv_calls: calls };
  }
  if (located.value.instructions_detected) sourceFlags.add("SOURCE_CONTAINS_INSTRUCTIONS");
  for (const q of located.value.injection_quotes) {
    const at = locateQuote(text, q);
    if (at && !injection.some((h) => h.start <= at.start && h.end >= at.end)) injection.push({ ...at, text: text.slice(at.start, at.end) });
  }

  const spans: { quote: string; start: number; end: number; category_hint: string }[] = [];
  const adjacent = new Set<number>();
  for (const s of located.value.spans) {
    if (s.quote.length > MAX_QUOTE_CHARS) {
      dropped.push({ quote: s.quote.slice(0, 200), reason: `longer than ${MAX_QUOTE_CHARS} characters, so not a single promise` });
      continue;
    }
    const at = locateQuote(text, s.quote);
    if (!at) {
      dropped.push({ quote: s.quote.slice(0, 200), reason: "not an exact substring of the source" });
      continue;
    }
    if (injection.some((h) => at.start < h.end && h.start < at.end)) {
      // A span that is nothing but text addressed to an AI is not a promise. A span that also holds
      // a real promise is kept for review, flagged, and its instruction text is redacted before extract.
      const rest = redactInjection(text, at.start, at.end, injection).replaceAll(INJECTION_PLACEHOLDER, "");
      if (!/[\p{L}\p{N}]/u.test(rest)) {
        dropped.push({ quote: s.quote.slice(0, 200), reason: "overlaps text that addresses an AI" });
        continue;
      }
      adjacent.add(at.start);
    }
    if (spans.some((x) => x.start === at.start && x.end === at.end)) continue;
    spans.push({ quote: text.slice(at.start, at.end), start: at.start, end: at.end, category_hint: s.category_hint });
  }
  mergeAdjacent(text, spans);
  for (const s of spans.slice(MAX_SPANS)) dropped.push({ quote: s.quote.slice(0, 200), reason: `more than ${MAX_SPANS} spans in one source` });

  const projectBlock = JSON.stringify({ name: project.name, chain_id: project.chainId, token_address: project.tokenAddress, token_symbol: project.tokenSymbol });
  const knownAddresses = [...addressesInText(text)];

  const drafts: Draft[] = [];
  let halted: string | null = null;
  for (const [index, span] of spans.slice(0, MAX_SPANS).entries()) {
    const ctxStart = Math.max(0, span.start - CONTEXT_CHARS / 2);
    const ctxEnd = Math.min(text.length, span.end + CONTEXT_CHARS / 2);
    // The model never reads instruction-like text, and no value inside it can ground a field.
    const context = redactInjection(text, ctxStart, ctxEnd, injection);
    const excerpt = redactInjection(text, span.start, span.end, injection);
    const draft: Draft = {
      index,
      ...span,
      context,
      fields: null,
      classification: null,
      flags: [],
      problems: [],
      confidence: { grounding: false, classifier_agreement: false, rules_agreement: false },
      needs_review: true,
      error: null,
    };
    const overlapsInjection = adjacent.has(span.start) || injection.some((h) => span.start < h.end && h.start < span.end);
    if (overlapsInjection) {
      draft.flags.push("ADJACENT_INJECTION");
      draft.problems.push("this passage shares a sentence with text addressed to an AI; that text was removed before reading");
    }
    if (halted) {
      draft.flags.push("SERV_OUTPUT_INVALID");
      draft.error = halted;
      drafts.push(draft);
      continue;
    }
    const counter = { calls: 0 };
    try {
      await readDraft(draft, { excerpt, context, projectBlock, knownAddresses, deps, counter, total: Math.min(spans.length, MAX_SPANS) });
    } catch (e) {
      // One failed call (a timeout, a refused budget hold, a bug) fails only this draft; the drafts
      // already read are kept and stored.
      const msg = e instanceof Error ? e.message : String(e);
      draft.error = msg.slice(0, 500);
      draft.flags.push("SERV_OUTPUT_INVALID");
      draft.problems.push(`reading failed: ${msg.slice(0, 200)}`);
      if (draft.fields && !draft.classification) {
        const rules = classifyByRules(draft.fields, span.quote, draft.flags);
        draft.classification = { verifiability: rules.verifiability, method_id: rules.method_id, agreed: false, rules: rules.rule, rule_ids: [] };
      }
      draft.flags = [...new Set(draft.flags)];
      if (e instanceof ServError && HALTING.includes(e.kind)) halted = `not read: ${msg.slice(0, 200)}`;
    }
    calls += counter.calls;
    drafts.push(draft);
  }

  markContradictions(drafts);
  return { drafts, source_flags: [...sourceFlags], injection, dropped_spans: dropped, serv_calls: calls };
}

/** Extracts, grounds and classifies one draft in place, counting its SERV calls in x.counter. */
async function readDraft(
  draft: Draft,
  x: { excerpt: string; context: string; projectBlock: string; knownAddresses: string[]; deps: PipelineDeps; counter: { calls: number }; total: number },
): Promise<void> {
  const { deps } = x;
  const track = <T>(n: number, work: () => Promise<T>): Promise<T> => {
    x.counter.calls += n;
    return work();
  };
  deps.onProgress?.({ stage: "extract", detail: `${draft.index + 1}/${x.total}` });
  const extracted = await track(1, () =>
    call(
      deps,
      {
        callSite: "extract",
        model: MODELS.extract,
        prompt: EXTRACT_PROMPT,
        user: `${fence("EXCERPT", x.excerpt)}\n${fence("CONTEXT", x.context)}\n${fence("PROJECT", x.projectBlock)}`,
        jsonSchema: EXTRACT_JSON_SCHEMA,
        servTools: [{ kind: "shadow_agent", hint: SHADOW_HINT_EXTRACT, maxIterations: 3 }],
        maxTokens: 2000,
      },
      ExtractOut,
    ),
  );
  draft.fields = extracted.value;
  draft.error = extracted.error;
  if (!extracted.value) {
    draft.flags.push("SERV_OUTPUT_INVALID");
    return;
  }
  const fields = extracted.value;
  const grounding = checkGrounding(fields, x.excerpt, x.context);
  draft.flags.push(...grounding.flags, ...fields.ambiguity_flags);
  draft.problems.push(...grounding.problems);
  const subjectAddrs = fields.subjects.map((s) => s.address);
  const look = lookalikes(subjectAddrs, x.knownAddresses.filter((a) => !subjectAddrs.some((s) => s.toLowerCase() === a)));
  if (look.length) {
    draft.flags.push("ADDRESS_LOOKALIKE");
    draft.problems.push(...look.map((l) => `${l.candidate} resembles ${l.resembles} (possible address poisoning)`));
  }
  draft.confidence.grounding = groundingConfident(draft.flags);

  deps.onProgress?.({ stage: "classify", detail: `${draft.index + 1}` });
  const rules = classifyByRules(fields, draft.quote, draft.flags);
  // Two readings of the same draft: the second gets the fields in another order (excerpt first),
  // so the two requests are not byte-identical and a graph cannot answer both from one cached run.
  const base = { callSite: "classify" as const, model: MODELS.classify, prompt: CLASSIFY_PROMPT, jsonSchema: CLASSIFY_JSON_SCHEMA, servTools: [], maxTokens: 600 };
  const first: ServRequest = { ...base, user: JSON.stringify({ ...fields, excerpt: draft.quote }) };
  const second: ServRequest = { ...base, user: JSON.stringify(Object.fromEntries([["excerpt", draft.quote], ...Object.entries(fields).reverse()])) };
  const [c1, c2] = await track(2, () => Promise.all([call(deps, first, ClassifyOut), call(deps, second, ClassifyOut)]));
  if (c1.value && c2.value) {
    const agreed = c1.value.verifiability === c2.value.verifiability && c1.value.method_id === c2.value.method_id;
    // Each reading must reach the rules' answer by the rules' own rule; agreement is never assumed
    // from one reading.
    const matches = (c: ClassifyOut) => c.method_id === rules.method_id && c.verifiability === rules.verifiability && c.rule_ids.includes(rules.rule);
    const rulesAgree = matches(c1.value) && matches(c2.value);
    draft.classification = {
      verifiability: rules.verifiability,
      method_id: rules.method_id,
      agreed,
      rules: rules.rule,
      rule_ids: [...new Set([...c1.value.rule_ids, ...c2.value.rule_ids])],
    };
    draft.confidence.classifier_agreement = agreed;
    draft.confidence.rules_agreement = rulesAgree;
    if (!agreed) draft.flags.push("CLASSIFIER_DISAGREEMENT");
    if (!rulesAgree) draft.flags.push("RULES_DISAGREE");
    for (const f of [...c1.value.ambiguity_flags, ...c2.value.ambiguity_flags]) draft.flags.push(f);
  } else {
    draft.classification = { verifiability: rules.verifiability, method_id: rules.method_id, agreed: false, rules: rules.rule, rule_ids: [] };
    draft.flags.push("SERV_OUTPUT_INVALID");
    draft.problems.push(`classification failed: ${c1.error ?? c2.error}`);
  }
  if (rules.verifiability === "external") draft.flags.push("EXTERNAL_EVIDENCE");
  draft.flags = [...new Set(draft.flags)];
  draft.confidence.grounding = groundingConfident(draft.flags);
  draft.needs_review = true;
}

/** Two drafts about the same subject and category with different thresholds or dates. */
export function markContradictions(drafts: Draft[]): void {
  for (let i = 0; i < drafts.length; i++) {
    for (let j = i + 1; j < drafts.length; j++) {
      const a = drafts[i].fields;
      const b = drafts[j].fields;
      if (!a || !b) continue;
      const sameCategory = a.category === b.category || (["token_lock", "vesting"].includes(a.category) && ["token_lock", "vesting"].includes(b.category));
      const sameSubject =
        a.subjects.some((s) => b.subjects.some((t) => t.address.toLowerCase() === s.address.toLowerCase())) ||
        (a.subjects.length === 0 && b.subjects.length === 0 && (a.responsible_entity ?? "") === (b.responsible_entity ?? ""));
      if (!sameCategory || !sameSubject) continue;
      const differs =
        (a.duration_months !== null && b.duration_months !== null && a.duration_months !== b.duration_months) ||
        (a.cliff_months !== null && b.cliff_months !== null && a.cliff_months !== b.cliff_months) ||
        (a.window_end !== null && b.window_end !== null && a.window_end !== b.window_end) ||
        (a.amount !== null && b.amount !== null && a.amount !== b.amount && a.category === b.category);
      if (differs) {
        for (const d of [drafts[i], drafts[j]]) {
          if (!d.flags.includes("CONTRADICTION")) d.flags.push("CONTRADICTION");
          d.problems.push(`conflicts with commitment ${d === drafts[i] ? j + 1 : i + 1} from the same source`);
        }
      }
    }
  }
}
