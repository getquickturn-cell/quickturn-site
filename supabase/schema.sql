-- QuickTurn database (run once in Supabase > SQL Editor)
-- Team workspace: every invited, signed-in user (Aaron, Danny) shares the same data.
-- Public sign-ups are OFF, so "authenticated" = invited team members only.

create table if not exists public.mechanics (
  id          text primary key,
  data        jsonb not null,               -- profile: business name, rates, phone, etc.
  -- Up to three normalized +1XXXXXXXXXX numbers a mechanic may text from: their own, a
  -- spouse's, a helper's. Three columns rather than an array because the lookup in
  -- sms-inbound is then plain equality, and that function must never fail to match a sender.
  sms_phone   text,
  sms_phone2  text,
  sms_phone3  text,
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid()
);

-- Existing databases: the table above is `create table if not exists`, so the columns need
-- adding on their own. Safe to run repeatedly.
alter table public.mechanics add column if not exists sms_phone2 text;
alter table public.mechanics add column if not exists sms_phone3 text;

-- What a voice memo actually said, written back when it is transcribed. Kept so the queue can
-- show the words without drafting the invoice again, and so voice accuracy can be judged
-- against what was heard rather than guessed at.
alter table public.inbound_messages add column if not exists transcript text;

-- When the team was told this job was going cold.
--
-- Set by the scheduled waiting-alert, and the reason it does not nag: an overdue job is emailed
-- once, not every time the schedule fires. Null means nobody has been told yet, which is also
-- what makes a failed send retry on the next run rather than vanish.
alter table public.inbound_messages add column if not exists alerted_at timestamptz;
create index if not exists inbound_unalerted_idx
  on public.inbound_messages (received_at) where status = 'new' and alerted_at is null;

-- Hand out an invoice number that nobody else can be holding at the same time.
--
-- The app worked this out in the browser, from its own copy of the invoices plus a counter on the
-- profile. Two people saving a new invoice for the same mechanic at the same moment both read the
-- same highest number and both took the next one -- so one mechanic's customer and another's
-- received a different invoice carrying the same number, and importing both into QuickBooks is
-- then a problem that has to be untangled by hand.
--
-- "for update" on the mechanic row is what makes this safe: a second caller waits there until the
-- first has finished and committed, so it reads a counter that already includes the first's
-- number instead of the one it had a millisecond earlier.
--
-- `keep` is the number the invoice is already showing on screen. It is honoured when no other
-- invoice has taken it, because renumbering an invoice somebody is looking at -- or worse, has
-- already texted -- is its own kind of wrong. Only a genuine collision moves it.
create or replace function public.next_invoice_number(mech text, inv_id text, keep integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  taken boolean;
  n integer;
begin
  -- Serialises concurrent callers for this mechanic. Also the reason an unknown mechanic is an
  -- error rather than a silent 1001: that would be a number nothing else knows about.
  perform 1 from public.mechanics where id = mech for update;
  if not found then
    raise exception 'Unknown mechanic %', mech using errcode = 'no_data_found';
  end if;

  if keep is not null then
    select exists (
      select 1 from public.invoices
      where mechanic_id = mech and number = keep and id is distinct from inv_id
    ) into taken;
    if not taken then
      -- Keep it, but make sure the counter never hands it out again.
      update public.mechanics
      set data = jsonb_set(data, '{nextNumber}', to_jsonb(greatest(
        coalesce((data->>'nextNumber')::integer, 1001), keep + 1)))
      where id = mech;
      return keep;
    end if;
  end if;

  select greatest(
    coalesce((m.data->>'nextNumber')::integer, 1001),
    coalesce((select max(i.number) + 1 from public.invoices i where i.mechanic_id = mech), 1001)
  ) into n
  from public.mechanics m where m.id = mech;

  update public.mechanics
  set data = jsonb_set(data, '{nextNumber}', to_jsonb(n + 1))
  where id = mech;

  return n;
end
$$;

revoke all on function public.next_invoice_number(text, text, integer) from public;
grant execute on function public.next_invoice_number(text, text, integer) to authenticated;


-- What the AI drafted, against what a human signed off on.
--
-- The team hand-checks every invoice during the pilot, so each correction they make is a labelled
-- data point about where the AI is wrong. Recorded at send time, because that is when a human has
-- actually approved the invoice -- an earlier snapshot would be measuring a half-finished edit.
--
-- invoice_id is "on delete set null" rather than cascade: deleting an invoice should not destroy
-- the measurement, which is the one thing about it that cannot be recreated.
create table if not exists public.draft_reviews (
  id          bigint generated always as identity primary key,
  invoice_id  text references public.invoices(id) on delete set null,
  mechanic_id text references public.mechanics(id) on delete set null,
  created_at  timestamptz not null default now(),
  source      text,                                  -- texts | typed | mixed
  heard       jsonb not null default '[]'::jsonb,     -- what was read from the texts and memos
  ai_draft    jsonb not null default '{}'::jsonb,     -- the invoice as the AI produced it
  final       jsonb not null default '{}'::jsonb,     -- the invoice as it was sent
  fields      jsonb not null default '[]'::jsonb,     -- [{field, label, ai, human, changed, trivial}]
  changed     integer not null default 0,             -- real corrections, trivial edits excluded
  total_fields integer not null default 0,            -- the denominator, unrecoverable later
  updated_by  uuid default auth.uid()
);
create index if not exists draft_reviews_invoice_idx on public.draft_reviews (invoice_id);
create index if not exists draft_reviews_when_idx on public.draft_reviews (created_at desc);

alter table public.draft_reviews enable row level security;
drop policy if exists "team all draft reviews" on public.draft_reviews;
create policy "team all draft reviews" on public.draft_reviews for all to authenticated using (true) with check (true);

-- Settings that belong to the team, not to one mechanic -- today, just whether a new job texts
-- the team and which numbers it texts. One row (id = 'app') rather than one per user: it is a
-- single switch for everyone, not a preference anyone has their own copy of.
--
-- Read by sms-inbound with the service role on every text, so a toggle flipped in the app takes
-- effect on the very next job with no redeploy.
create table if not exists public.app_settings (
  id          text primary key default 'app',
  data        jsonb not null default '{}'::jsonb,   -- { notifyOnNewJob, notifyNumbers: [...] }
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid()
);

alter table public.app_settings enable row level security;
drop policy if exists "team all app_settings" on public.app_settings;
create policy "team all app_settings" on public.app_settings for all to authenticated using (true) with check (true);

-- One index per column; the lookup is an OR of three equalities.
create index if not exists mechanics_sms_phone_idx  on public.mechanics (sms_phone);
create index if not exists mechanics_sms_phone2_idx on public.mechanics (sms_phone2);
create index if not exists mechanics_sms_phone3_idx on public.mechanics (sms_phone3);

create table if not exists public.invoices (
  id          text primary key,
  mechanic_id text references public.mechanics(id) on delete cascade,
  number      integer,
  status      text not null default 'Draft',
  total       numeric(12,2) not null default 0,
  data        jsonb not null,               -- the job: customer, unit, hours, parts...
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid()
);
create index if not exists invoices_mechanic_idx on public.invoices (mechanic_id, number desc);

-- Texts that mechanics send to the QuickTurn number (written by the sms-inbound function).
create table if not exists public.inbound_messages (
  id          bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  from_phone  text not null,
  mechanic_id text references public.mechanics(id) on delete set null,
  body        text,
  media       jsonb not null default '[]'::jsonb,   -- [{url, content_type}]
  status      text not null default 'new',          -- new | used | ignored
  invoice_id  text references public.invoices(id) on delete set null,
  twilio_sid  text unique
);
create index if not exists inbound_recent_idx on public.inbound_messages (status, received_at desc);

alter table public.mechanics        enable row level security;
alter table public.invoices         enable row level security;
alter table public.inbound_messages enable row level security;

drop policy if exists "team all mechanics" on public.mechanics;
create policy "team all mechanics" on public.mechanics for all to authenticated using (true) with check (true);

drop policy if exists "team all invoices" on public.invoices;
create policy "team all invoices" on public.invoices for all to authenticated using (true) with check (true);

drop policy if exists "team read messages" on public.inbound_messages;
create policy "team read messages" on public.inbound_messages for select to authenticated using (true);
drop policy if exists "team update messages" on public.inbound_messages;
create policy "team update messages" on public.inbound_messages for update to authenticated using (true) with check (true);
-- Inserts come only from the sms-inbound function (service role bypasses RLS).
