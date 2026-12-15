-- Audit fixes (Dec 2026), chain stream.
--
-- Incidents: when the two evidence providers truly disagree about a violation, the check opens an
-- incident here (one open incident per commitment and kind) and closes it once the providers agree
-- again. The status reason says "recorded as an incident for review", which this row makes true.
create table if not exists incidents (
  id text primary key,
  commitment_id text not null references commitments(id),
  receipt_id text references receipts(id),
  kind text not null,
  detail text not null,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  close_reason text
);
create unique index if not exists incidents_one_open on incidents (commitment_id, kind) where closed_at is null;
create index if not exists incidents_recent on incidents (opened_at desc);

-- Lookups that were sequential scans.
create index if not exists status_changes_by_receipt on status_changes (receipt_id);
create index if not exists status_changes_by_commitment on status_changes (commitment_id, at);
create index if not exists hindcast_runs_by_commitment on hindcast_runs (commitment_id, created_at desc);
create index if not exists sources_by_project on sources (project_id);
create index if not exists webhook_deliveries_due on webhook_deliveries (status, next_attempt_at);
-- Retention deletes delivered outbox rows by age.
create index if not exists outbox_delivered on outbox (delivered_at) where delivered_at is not null;
