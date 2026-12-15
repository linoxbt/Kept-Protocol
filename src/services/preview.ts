/**
 * Try-it mode. Anyone can paste a URL or text and see what Kept extracts and what the chain
 * shows, without an account. Guard rails:
 *  - every draft and result is an "Unconfirmed preview": never reviewed, never in the commitments feed;
 *  - every subject is `unconfirmed`, so the worst status a preview can show is At risk;
 *  - previews of public URLs are listed on /previews for 30 days (noindex); pasted text is reachable
 *    only through its own link and expires after 24 hours;
 *  - per-requester hourly limit, a deployment-wide hourly cap (TRYIT_GLOBAL_PER_HOUR) and the shared
 *    daily SERV budget, all checked BEFORE the source is fetched, so no URL is captured once the
 *    budget is gone;
 *  - a chain check run with values the page does not state (another token, a supplied wallet or
 *    date) is kept as a visitor check with its provenance and never replaces the page's own check.
 */
import { db, type Sql } from "@/db/client";
import { captureText, fetchSource } from "@/extraction/capture";
import { env } from "@/lib/env";
import type { MethodId } from "@/core/types";
import {
  getExtraction,
  prepareSpec,
  runAndStoreExtraction,
  type ExtractionRow,
} from "./extractions";
import { hit } from "./ratelimit";
import { assertBudget, servAvailable, spentTodayUsd } from "./serv";

/** Share of the daily SERV budget anonymous previews may use; the remainder is reserved for reviewers. */
export const ANON_BUDGET_SHARE = 0.8;
import { ServError } from "@/serv/client";
import { Invalid } from "./sources";
import { evaluate } from "./verify";

export const PREVIEW_SCAN_BLOCKS = 600_000n;

export class RateLimited extends Error {
  constructor(
    readonly resetAt: Date,
    message = "too many previews from this address; try again later",
  ) {
    super(message);
  }
}

/** Default deployment-wide cap on anonymous previews per hour. */
export const TRYIT_GLOBAL_PER_HOUR_DEFAULT = 60;

/** TRYIT_GLOBAL_PER_HOUR: a positive integer; unset, empty or invalid means the default. */
export function tryitGlobalPerHour(): number {
  const raw = process.env.TRYIT_GLOBAL_PER_HOUR?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : TRYIT_GLOBAL_PER_HOUR_DEFAULT;
}

export async function startPreview(
  input: { url?: string | null; text?: string | null; requester: string },
  sql: Sql = db(),
  defer?: (work: () => Promise<void>) => void,
): Promise<ExtractionRow> {
  const limit = await hit(
    `tryit:${input.requester}`,
    env().TRYIT_PER_HOUR,
    3600,
    sql,
  );
  if (!limit.allowed) throw new RateLimited(limit.resetAt);
  // One actor rotating addresses (an IPv6 /48 holds 65k /64s) is still capped deployment-wide.
  const global = await hit("tryit:*", tryitGlobalPerHour(), 3600, sql);
  if (!global.allowed) throw new RateLimited(global.resetAt, "previews are busy right now; try again later");
  // Refuse before capture: fetching a page (up to 10 MB, several hops) is wasted once SERV is off or the budget is gone.
  if (!servAvailable()) throw new ServError("SERV is not configured (SERV_API_KEY); new extractions are paused, monitoring is unaffected", "not_configured");
  await assertBudget(sql);
  // Anonymous previews may use at most 80% of the day's SERV budget; the rest is kept for reviewers.
  const spent = await spentTodayUsd(sql);
  if (spent >= env().SERV_DAILY_BUDGET_USD * ANON_BUDGET_SHARE)
    throw new ServError(`today's preview budget is used up ($${spent.toFixed(2)}); try again tomorrow`, "budget");
  const cap = input.url
    ? await fetchSource(input.url)
    : input.text
      ? captureText(input.text)
      : null;
  if (!cap) throw new Invalid("send a url or a text");
  return runAndStoreExtraction(
    {
      project: null,
      sourceId: null,
      snapshot: null,
      preview: {
        text: cap.text,
        url: input.url ?? null,
        sha256: cap.sha256,
        requesterHash: input.requester,
      },
    },
    sql,
    { defer },
  );
}

export interface PreviewCheck {
  label: "Unconfirmed preview";
  status: string;
  final: boolean;
  reason: string;
  computed_value: string;
  threshold_base_units: string;
  decimals: number;
  symbol: string | null;
  evidence_count: number;
  as_of_block: string;
  complete: boolean;
  checked_at: string;
  /** Values the visitor supplied because the page did not state them (including a token other than the page's). */
  visitor_supplied?: Record<string, unknown>;
  /** Provenance, on checks run since the visitor-token fix: the draft, the token scanned and who supplied the inputs. */
  draft_index?: number;
  token_address?: string;
  /** "page": every input came from the page. "visitor": a visitor supplied at least one value. */
  inputs?: "page" | "visitor";
  run_by?: "visitor";
}

/** True when a check's token is not the one the page states (or the page states none). */
export function isVisitorToken(pageToken: string | null | undefined, given: string | null | undefined): boolean {
  const g = given?.trim().toLowerCase();
  if (!g) return false;
  return !pageToken || pageToken.trim().toLowerCase() !== g;
}

/** Visitor checks kept per preview (oldest dropped first). */
export const MAX_VISITOR_CHECKS = 50;

/** Gaps a visitor may fill for an unconfirmed check. Everything else must come from the page. */
export interface SuppliedValues {
  window_start?: string | null;
  window_end?: string | null;
  duration_months?: number | null;
  amount?: string | null;
  subject_address?: string | null;
}

type PreviewInput = {
  extractionId: string;
  draftIndex: number;
  tokenAddress?: string | null;
  methodId?: MethodId;
  requester: string;
  supplied?: SuppliedValues;
};

export async function previewCheck(
  input: PreviewInput,
  sql: Sql = db(),
): Promise<PreviewCheck> {
  return (await preparePreviewCheck(input, sql))();
}

/** Validates and rate-limits a preview check now; the returned function does the chain scan. */
export async function preparePreviewCheck(
  input: PreviewInput,
  sql: Sql = db(),
): Promise<() => Promise<PreviewCheck>> {
  const limit = await hit(
    `tryit-check:${input.requester}`,
    env().TRYIT_PER_HOUR * 4,
    3600,
    sql,
  );
  if (!limit.allowed) throw new RateLimited(limit.resetAt);
  const ex = await getExtraction(input.extractionId, sql);
  if (!ex?.preview) throw new Invalid("not a preview");
  const supplied = Object.fromEntries(Object.entries(input.supplied ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "")) as SuppliedValues;
  // A token other than the one the page states (or any token when the page states none) is the
  // visitor's, not the project's: it is labelled, and the check never replaces the page's own.
  const visitorToken = isVisitorToken(ex.result?.drafts[input.draftIndex]?.fields?.token_address ?? null, input.tokenAddress);
  let edits: Record<string, unknown> | undefined;
  if (Object.keys(supplied).length) {
    const draft = ex.result?.drafts[input.draftIndex];
    if (!draft?.fields) throw new Invalid("that commitment has no structured fields");
    edits = { ...supplied };
    delete edits.subject_address;
    if (supplied.subject_address) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(supplied.subject_address)) throw new Invalid("the wallet address is not a valid address");
      const others = draft.fields.subjects.filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s.address));
      edits.subjects = [{ address: supplied.subject_address, role: draft.fields.category === "burn" ? "executor" : draft.fields.category === "vesting" ? "vesting" : "holder", label: "supplied by a visitor" }, ...others];
      if (draft.fields.category === "vesting") edits.vesting_contract = supplied.subject_address;
    }
    if (supplied.amount !== undefined && !/^\d+(\.\d+)?$/.test(String(supplied.amount))) throw new Invalid("the amount must be a plain number");
  }
  const { spec } = await prepareSpec(
    {
      extractionId: input.extractionId,
      draftIndex: input.draftIndex,
      tokenAddress: input.tokenAddress,
      methodId: input.methodId,
      reviewer: "preview",
      edits,
    },
    sql,
    { previewAttribution: true, visitorSupplied: !!edits },
  );
  return async () => {
    const { decision, result, collected } = await evaluate(spec, sql, {
      budgetBlocks: PREVIEW_SCAN_BLOCKS,
      confirm: false,
    });
    const provenance: Record<string, unknown> = { ...supplied, ...(visitorToken ? { token_address: spec.token.address } : {}) };
    const byVisitor = Object.keys(provenance).length > 0;
    const out: PreviewCheck = {
      label: "Unconfirmed preview",
      status: decision.status,
      final: decision.final,
      reason: collected.complete
        ? decision.reason
        : `${decision.reason} Previews scan at most ${PREVIEW_SCAN_BLOCKS.toLocaleString("en-US")} blocks.`,
      computed_value: result.computed_value,
      threshold_base_units: result.threshold_base_units,
      decimals: spec.token.decimals,
      symbol: spec.token.symbol,
      evidence_count: result.counted.length,
      as_of_block: collected.evidence.finalizedBlock.toString(),
      complete: collected.complete,
      checked_at: new Date().toISOString(),
      draft_index: input.draftIndex,
      token_address: spec.token.address,
      inputs: byVisitor ? "visitor" : "page",
      run_by: "visitor",
      ...(byVisitor ? { visitor_supplied: provenance } : {}),
    };
    await storePreviewCheck(input.extractionId, out, sql);
    return out;
  };
}

/**
 * Keeps a check with its provenance. Every check is appended to result.preview_checks (the last
 * MAX_VISITOR_CHECKS); only a check whose every input came from the page becomes the draft's
 * shown result (result.previews[i]), so a visitor's token or values never overwrite it.
 */
export async function storePreviewCheck(extractionId: string, out: PreviewCheck, sql: Sql = db()): Promise<void> {
  const entry = sql.json(out as never);
  // jsonb_set never creates a missing parent, so the objects are merged explicitly (before this,
  // a first check on a preview without a "previews" key was silently not stored).
  await sql`update extractions set result = coalesce(result, '{}'::jsonb)
              || jsonb_build_object('preview_checks',
                   (case when jsonb_array_length(coalesce(result->'preview_checks', '[]'::jsonb)) >= ${MAX_VISITOR_CHECKS}
                         then coalesce(result->'preview_checks', '[]'::jsonb) - 0 else coalesce(result->'preview_checks', '[]'::jsonb) end)
                   || jsonb_build_array(${entry}::jsonb))
              || (case when ${out.inputs === "page"} then jsonb_build_object('previews', coalesce(result->'previews', '{}'::jsonb) || jsonb_build_object(${String(out.draft_index)}::text, ${entry}::jsonb))
                       else '{}'::jsonb end)
            where id = ${extractionId}`;
}

export async function purgeExpiredPreviews(sql: Sql = db()): Promise<number> {
  const r =
    await sql`delete from extractions where preview and expires_at < now()`;
  return r.count;
}
