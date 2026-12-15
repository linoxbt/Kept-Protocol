/**
 * Signed webhooks. Header: Kept-Webhook-Signature: t=<unix>,v1=<hex hmac_sha256(secret, t + "." + body)>.
 * Receivers reject timestamps older than 5 minutes. Delivery is driven from the transactional
 * outbox, so an event is never lost between a status change and its notification. Retries back
 * off for 24 hours. Webhook URLs go through the same SSRF guard as source capture.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { db, type Sql } from "@/db/client";
import { fetch as undiciFetch } from "undici";
import { checkUrl, safeDispatcher } from "@/extraction/capture";
import { newId } from "@/lib/ids";
import { openValue, sealValue } from "@/lib/secrets";

export const EVENT_TYPES = [
  "commitment.status_changed",
  "commitment.condition_failed",
  "commitment.satisfied",
  "commitment.deadline_approaching",
  "commitment.version_created",
  "commitment.disputed",
  "source.changed",
  "transfer.detected",
] as const;

export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

export function verifyWebhook(secret: string, body: string, header: string, now = Math.floor(Date.now() / 1000)): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now - t) > 300 || !parts.v1) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function registerWebhook(input: { url: string; events: string[]; projectId?: string | null }, sql: Sql = db()) {
  checkUrl(input.url);
  const events = input.events.filter((e) => (EVENT_TYPES as readonly string[]).includes(e));
  if (!events.length) throw new Error("no valid event types");
  const secret = `whsec_${randomBytes(24).toString("hex")}`;
  const id = newId("kw");
  await sql`insert into webhooks (id, url, secret, events, project_id) values (${id}, ${input.url}, ${sealValue(secret)}, ${events}, ${input.projectId ?? null})`;
  return { id, url: input.url, events, secret };
}

interface OutboxRow {
  id: string;
  event_type: string;
  commitment_id: string | null;
  payload: object;
  created_at: Date;
}

/** Fans pending outbox events out to webhook subscriptions, then delivers due attempts. */
export async function deliverOutbox(limit = 50, sql: Sql = db()): Promise<{ queued: number; delivered: number; failed: number }> {
  const events = await sql<OutboxRow[]>`select id::text, event_type, commitment_id, payload, created_at from outbox where delivered_at is null order by id limit ${limit}`;
  let queued = 0;
  for (const e of events) {
    const hooks = await sql<{ id: string }[]>`
      select w.id from webhooks w
      left join commitments c on c.id = ${e.commitment_id}
      where w.active and ${e.event_type} = any(w.events) and (w.project_id is null or w.project_id = c.project_id)
        and (w.commitment_id is null or w.commitment_id = ${e.commitment_id})`;
    for (const h of hooks) {
      await sql`insert into webhook_deliveries (webhook_id, outbox_id, status) values (${h.id}, ${e.id}, 'pending') on conflict do nothing`;
      queued++;
    }
    await sql`update outbox set delivered_at = now() where id = ${e.id}`;
  }

  // Claim due deliveries atomically (SKIP LOCKED + a 2-minute lease), so two schedulers running
  // at once (worker and HTTP cron) never send the same event twice.
  const due = await sql<{ webhook_id: string; outbox_id: string; attempts: number; url: string; secret: string; event_type: string; payload: object; created_at: Date }[]>`
    with claimed as (
      update webhook_deliveries d set next_attempt_at = now() + interval '2 minutes'
      where (d.webhook_id, d.outbox_id) in (
        select webhook_id, outbox_id from webhook_deliveries
        where status = 'pending' and next_attempt_at <= now()
        order by next_attempt_at limit ${limit}
        for update skip locked)
      returning d.webhook_id, d.outbox_id, d.attempts)
    select c.webhook_id, c.outbox_id::text, c.attempts, w.url, w.secret, o.event_type, o.payload, o.created_at
    from claimed c join webhooks w on w.id = c.webhook_id join outbox o on o.id = c.outbox_id`;
  let delivered = 0;
  let failed = 0;
  for (const d of due) {
    const body = JSON.stringify({ id: `evt_${d.outbox_id}`, type: d.event_type, created_at: d.created_at.toISOString(), data: d.payload });
    let code: number | null = null;
    let err: string | null = null;
    try {
      checkUrl(d.url);
      // The safe dispatcher re-checks every resolved address, so DNS rebinding cannot reach internal hosts.
      const res = await undiciFetch(d.url, {
        method: "POST",
        headers: { "content-type": "application/json", "kept-webhook-signature": signWebhook(openValue(d.secret), body), "user-agent": "Kept-Webhooks/1.0" },
        body,
        redirect: "manual",
        dispatcher: safeDispatcher,
        signal: AbortSignal.timeout(10_000),
      });
      code = res.status;
      if (!res.ok) err = `HTTP ${res.status}`;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    const attempts = d.attempts + 1;
    if (!err) {
      delivered++;
      await sql`update webhook_deliveries set status = 'delivered', attempts = ${attempts}, response_code = ${code}, last_error = null where webhook_id = ${d.webhook_id} and outbox_id = ${d.outbox_id}`;
    } else {
      const giveUp = Date.now() - d.created_at.getTime() > 24 * 3600_000;
      if (giveUp) failed++;
      const backoff = Math.min(3600, 30 * 2 ** Math.min(attempts, 7));
      await sql`update webhook_deliveries set status = ${giveUp ? "failed" : "pending"}, attempts = ${attempts}, response_code = ${code}, last_error = ${err.slice(0, 500)},
                  next_attempt_at = now() + make_interval(secs => ${backoff})
                where webhook_id = ${d.webhook_id} and outbox_id = ${d.outbox_id}`;
    }
  }
  return { queued, delivered, failed };
}

/** Admin: every webhook with its delivery counts and last error. */
export async function listWebhooks(sql: Sql = db()) {
  return sql<{ id: string; url: string; events: string[]; project_id: string | null; commitment_id: string | null; follower: boolean; active: boolean; created_at: Date; delivered: number; pending: number; failed: number; last_error: string | null }[]>`
    select w.id, w.url, w.events, w.project_id, w.commitment_id, w.follower, w.active, w.created_at,
      count(*) filter (where d.status = 'delivered')::int as delivered,
      count(*) filter (where d.status = 'pending')::int as pending,
      count(*) filter (where d.status = 'failed')::int as failed,
      (select last_error from webhook_deliveries x where x.webhook_id = w.id and x.last_error is not null order by x.next_attempt_at desc limit 1) as last_error
    from webhooks w left join webhook_deliveries d on d.webhook_id = w.id
    group by w.id order by w.created_at desc limit 100`;
}

export async function setWebhookActive(id: string, active: boolean, sql: Sql = db()) {
  const r = await sql`update webhooks set active = ${active} where id = ${id}`;
  if (!r.count) throw new Error("no such webhook");
}

/** Admin: send a signed test event now and report the endpoint's answer. */
export async function testWebhook(id: string, sql: Sql = db()): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const [w] = await sql<{ url: string; secret: string }[]>`select url, secret from webhooks where id = ${id}`;
  if (!w) throw new Error("no such webhook");
  const body = JSON.stringify({ id: `evt_test_${Date.now()}`, type: "kept.test", created_at: new Date().toISOString(), data: { webhook_id: id } });
  try {
    checkUrl(w.url);
    const res = await undiciFetch(w.url, {
      method: "POST",
      headers: { "content-type": "application/json", "kept-webhook-signature": signWebhook(openValue(w.secret), body), "user-agent": "Kept-Webhooks/1.0" },
      body,
      redirect: "manual",
      dispatcher: safeDispatcher,
      signal: AbortSignal.timeout(10_000),
    });
    return { ok: res.ok, status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Retention for the event tables, which otherwise grow forever. Deletes, in batches:
 *   - webhook_deliveries that are settled (delivered or failed) for events older than `days`;
 *   - outbox events delivered (fanned out) more than `days` ago that no delivery row still needs.
 * Pending deliveries and undelivered events are never touched. Safe to run on every tick; each call
 * deletes at most `batch` rows per table. Note: a deleted event's dedupe key can be enqueued again.
 */
export async function pruneDeliveredEvents(sql: Sql = db(), opts: { days?: number; batch?: number } = {}): Promise<{ deliveries: number; outbox: number }> {
  const days = opts.days && opts.days > 0 ? opts.days : 30;
  const batch = opts.batch && opts.batch > 0 ? opts.batch : 5_000;
  const d = await sql`
    delete from webhook_deliveries where (webhook_id, outbox_id) in (
      select d.webhook_id, d.outbox_id from webhook_deliveries d join outbox o on o.id = d.outbox_id
      where d.status in ('delivered', 'failed') and o.created_at < now() - make_interval(days => ${days})
      limit ${batch})`;
  const o = await sql`
    delete from outbox where id in (
      select o.id from outbox o
      where o.delivered_at is not null and o.delivered_at < now() - make_interval(days => ${days})
        and not exists (select 1 from webhook_deliveries d where d.outbox_id = o.id)
      limit ${batch})`;
  return { deliveries: d.count, outbox: o.count };
}
