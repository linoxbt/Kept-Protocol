/**
 * Incidents: things a reviewer must look at that the mechanical checks cannot settle on their own.
 * Today one kind exists: the two evidence providers truly disagree about a violation (the second
 * provider positively shows something different, not an outage or lag). The record stays At risk,
 * the check opens an incident here, and the next check that finds the providers in agreement closes
 * it. One open incident per commitment and kind (unique partial index in 015_incidents_indexes.sql).
 */
import { db, type Q, type Sql } from "@/db/client";
import { ulid } from "@/lib/ids";

export type IncidentKind = "provider_disagreement";

export interface IncidentRow {
  id: string;
  commitment_id: string;
  receipt_id: string | null;
  kind: IncidentKind;
  detail: string;
  opened_at: Date;
  closed_at: Date | null;
  close_reason: string | null;
}

/** Opens an incident unless one of the same kind is already open. Returns the open incident's id. */
export async function openIncident(tx: Q, input: { commitmentId: string; receiptId: string | null; kind: IncidentKind; detail: string }): Promise<{ id: string; opened: boolean }> {
  const id = `ki_${ulid()}`; // "ki" is not in IdPrefix (src/lib/ids.ts belongs to another stream)
  const ins = await tx<{ id: string }[]>`
    insert into incidents (id, commitment_id, receipt_id, kind, detail)
    values (${id}, ${input.commitmentId}, ${input.receiptId}, ${input.kind}, ${input.detail.slice(0, 2000)})
    on conflict (commitment_id, kind) where closed_at is null do nothing
    returning id`;
  if (ins.length) {
    await tx`insert into admin_log (action, target, detail) values ('incident_opened', ${input.commitmentId}, ${tx.json({ incident_id: id, kind: input.kind, receipt_id: input.receiptId })})`;
    return { id, opened: true };
  }
  const [open] = await tx<{ id: string }[]>`select id from incidents where commitment_id = ${input.commitmentId} and kind = ${input.kind} and closed_at is null`;
  return { id: open?.id ?? id, opened: false };
}

/** Closes the open incident of this kind, if any. */
export async function closeIncidents(tx: Q, commitmentId: string, kind: IncidentKind, reason: string): Promise<number> {
  const r = await tx`update incidents set closed_at = now(), close_reason = ${reason.slice(0, 500)} where commitment_id = ${commitmentId} and kind = ${kind} and closed_at is null`;
  return r.count;
}

export async function listIncidents(opts: { commitmentId?: string; open?: boolean } = {}, sql: Sql = db()): Promise<IncidentRow[]> {
  return sql<IncidentRow[]>`
    select id, commitment_id, receipt_id, kind, detail, opened_at, closed_at, close_reason from incidents
    where true
      ${opts.commitmentId ? sql`and commitment_id = ${opts.commitmentId}` : sql``}
      ${opts.open ? sql`and closed_at is null` : sql``}
    order by opened_at desc
    limit 200`;
}
