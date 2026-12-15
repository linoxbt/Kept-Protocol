-- Audit fixes (Dec 2026), chain stream: integrity guarantees the database itself enforces.
-- Every statement is idempotent, and nothing here updates or deletes a row: receipts,
-- commitment_versions and status_changes are append-only (triggers in 001_init.sql).

-- 1. Receipt hash chain: one successor per receipt and one genesis per commitment, so a fork in a
--    commitment's prev_sha256 chain cannot be written. insertReceipt already chains under a row
--    lock; this makes the database refuse a fork too. A database that already holds a fork keeps
--    migrating (the fork stays visible to `kept-verify --chain`) and logs a NOTICE instead.
do $$
begin
  if exists (
    select 1 from receipts where prev_sha256 is not null
    group by commitment_id, prev_sha256 having count(*) > 1
  ) then
    raise notice 'receipts: a prev_sha256 fork exists; receipts_one_successor not created (run kept-verify --chain to find it)';
  else
    create unique index if not exists receipts_one_successor on receipts (commitment_id, prev_sha256) where prev_sha256 is not null;
  end if;
  if exists (
    select 1 from receipts where prev_sha256 is null and commitment_id is not null
    group by commitment_id having count(*) > 1
  ) then
    raise notice 'receipts: a commitment has two genesis receipts; receipts_one_genesis not created';
  else
    create unique index if not exists receipts_one_genesis on receipts (commitment_id) where prev_sha256 is null and commitment_id is not null;
  end if;
end $$;

-- 2. One draft becomes at most one commitment version (008 skipped its unique index silently when a
--    duplicate already existed). Versions are append-only and carry their own receipts, so existing
--    duplicates are kept as history, never deleted. Where the index can be built, build it; where a
--    duplicate blocks it, a trigger gives the same guarantee for every new version.
create or replace function kept_one_version_per_draft() returns trigger language plpgsql as $$
begin
  if NEW.extraction_id is not null and NEW.draft_index is not null then
    perform pg_advisory_xact_lock(hashtext(NEW.extraction_id), NEW.draft_index);
    if exists (select 1 from commitment_versions where extraction_id = NEW.extraction_id and draft_index = NEW.draft_index) then
      raise exception 'draft % of extraction % is already a commitment version', NEW.draft_index, NEW.extraction_id using errcode = '23505';
    end if;
  end if;
  return NEW;
end $$;

do $$
declare dupes integer;
begin
  select count(*) into dupes from (
    select 1 from commitment_versions where extraction_id is not null and draft_index is not null
    group by extraction_id, draft_index having count(*) > 1
  ) d;
  if dupes = 0 then
    create unique index if not exists commitment_versions_one_per_draft
      on commitment_versions (extraction_id, draft_index) where extraction_id is not null and draft_index is not null;
    drop trigger if exists commitment_versions_one_per_draft on commitment_versions;
  else
    raise notice 'commitment_versions: % draft(s) already hold two versions; kept as history, new duplicates refused by trigger', dupes;
    drop trigger if exists commitment_versions_one_per_draft on commitment_versions;
    create trigger commitment_versions_one_per_draft before insert on commitment_versions
      for each row execute function kept_one_version_per_draft();
  end if;
end $$;
