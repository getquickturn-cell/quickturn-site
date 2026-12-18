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

-- Below `invoices` on purpose: the foreign keys here resolve at create time, so this block
-- cannot run before the table it points at exists. It used to sit above it, which worked on
-- the live database (where `invoices` was already there) and failed on an empty one.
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

-- ---------------------------------------------------------------------------
-- Bookkeeping for the two automation toggles (Settings > admin)
-- ---------------------------------------------------------------------------
--
-- Deliberately below the create table above, unlike the older `alter`s near the top of this
-- file, which sit above it and would fail on a database that does not have the table yet.
--
-- One pair of columns covers both toggles, because both need the same thing: a record that the
-- automation already looked at this batch, so the schedule does not act on it again every time
-- it fires. Without it, auto-ask texts the mechanic the same question every few minutes, and
-- autopilot re-runs a paid AI draft on the same job forever.
--
-- Why it is per message rather than per mechanic: a batch IS its messages. When the mechanic
-- texts the missing PO back, that reply arrives with auto_at null, which makes the batch's
-- newest message newer than its newest auto_at -- and that is exactly the signal to look again.
-- No grouping column, no window to expire, and a human marking messages used ends it outright.
alter table public.inbound_messages add column if not exists auto_at    timestamptz;
alter table public.inbound_messages add column if not exists auto_tries integer not null default 0;

-- What the automation last did, in the words the queue shows the team.
--
-- Not decoration. If a mechanic gets texted for a missing PO and the team cannot see that
-- happened, the team texts them about the same PO -- so the mechanic is asked twice by two
-- different senders and trusts neither.
alter table public.inbound_messages add column if not exists auto_note  text;

-- When QuickTurn last texted this mechanic a question about this job.
--
-- Separate from auto_at, and the difference matters. auto_at only says the automation looked at
-- the batch -- it is set even when it decided to leave the job alone. This is set only when a
-- question actually went out, which is the one case where the mechanic's next text is a reply
-- rather than a new job.
--
-- sms-inbound reads it to stop telling the team "new job from X" every time a mechanic answers
-- a question QuickTurn asked them. Without it the team gets an alert for a one-word PO reply,
-- and an alert that cries new job for a reply stops meaning anything.
alter table public.inbound_messages add column if not exists asked_at timestamptz;

-- How many questions QuickTurn has texted this mechanic about this job.
--
-- Counted apart from auto_tries because the two measure opposite things. auto_tries is a
-- give-up budget: it counts passes the automation could not finish, and spending it is how a
-- job stops being the robot's problem. An ask is the automation working -- the mechanic now has
-- the question, and the batch is waiting on them, not broken.
--
-- Sharing one budget broke the loop in a way the live data showed plainly: a draft that failed
-- on Dec 12 spent one try, the ask that followed spent the other, and the batch hit the cap
-- while the mechanic was still typing. Their reply had nowhere to land.
alter table public.inbound_messages add column if not exists ask_tries integer not null default 0;

create index if not exists inbound_auto_idx
  on public.inbound_messages (mechanic_id, received_at)
  where status = 'new' and mechanic_id is not null;

-- Which mechanics have a batch of texts that is finished arriving and not yet dealt with.
--
-- An RPC rather than a PostgREST query because the question is a GROUP BY with a HAVING over
-- it, and PostgREST cannot express that -- the alternative is pulling every waiting row into
-- the function and grouping in TypeScript, which gets slower exactly as the pilot succeeds.
--
-- `settle_minutes` is the quiet period that decides a burst is over. This is the opposite test
-- to the one sms-inbound uses to send its acknowledgement: that fires on the FIRST text of a
-- burst, because the mechanic is owed an answer immediately. Drafting has to wait for the LAST
-- one, because a mechanic describing a job sends four texts and a photo over two minutes, and
-- drafting from the first of them invoices a fraction of the job.
--
-- The `newest > auto_at` test is what makes a mechanic's reply re-open a batch while leaving a
-- batch nobody has answered alone.
--
-- Two separate budgets, because they ration two different things. `max_tries` is the give-up
-- count: passes the automation could not finish. `max_asks` is how many questions the mechanic
-- is willing to read. A job can be asked about twice and still be nobody's failure, and a job
-- that failed twice should not also get to ask.

-- The return type gains a column, and `create or replace` cannot widen one -- so drop the old
-- shape first. The new `max_asks` carries a default so that a two-argument call still resolves:
-- between running this file and deploying the function, the old code keeps working instead of
-- failing every tick. Dropping is also what stops the two-argument call going ambiguous.
drop function if exists public.auto_job_candidates(integer, integer);

create or replace function public.auto_job_candidates(
  settle_minutes integer,
  max_tries integer,
  max_asks integer default 2
)
returns table (mechanic_id text, newest timestamptz, tries integer, asks integer)
language sql
stable
security definer
set search_path = public
as $$
  select m.mechanic_id,
         max(m.received_at)                  as newest,
         coalesce(max(m.auto_tries), 0)      as tries,
         coalesce(max(m.ask_tries), 0)       as asks
  from public.inbound_messages m
  where m.status = 'new' and m.mechanic_id is not null
  group by m.mechanic_id
  having max(m.received_at) < now() - make_interval(mins => settle_minutes)
     -- Nothing new since the automation last acted, so there is nothing to act on.
     and max(m.received_at) > coalesce(max(m.auto_at), '-infinity'::timestamptz)
     -- Given up on. A job the automation could not finish is a job for a person.
     and coalesce(max(m.auto_tries), 0) < max_tries
     -- Asked enough. Being asked a third time by a machine is what makes a mechanic stop
     -- reading all of them.
     and coalesce(max(m.ask_tries), 0) < max_asks
  order by max(m.received_at) asc
$$;

-- Only the schedule calls this, and it calls it with the service role, which bypasses RLS and
-- every grant below. Granted to authenticated as well so the team can run it by hand to see
-- what the automation would pick up, which is the only way to check it without waiting.
grant execute on function public.auto_job_candidates(integer, integer, integer) to authenticated;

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

-- Every text QuickTurn sends a mechanic.
--
-- Until this existed the database held one side of every conversation. The review screen could
-- show what a mechanic sent and not what we asked them, which is the half that explains the
-- other half: a reply reading "koby, 34 each" is meaningless without the question above it, and
-- a person deciding whether to text a mechanic again needs to know what they were already sent.
--
-- A separate table rather than a direction column on inbound_messages, because that table is
-- load-bearing for the automation -- the candidate query, the settle window and both counters
-- all read `status = 'new'` rows as a batch of a mechanic's incoming texts. An outbound row
-- sitting in there would be picked up as a job to draft.
create table if not exists public.outbound_messages (
  id          bigint generated always as identity primary key,
  sent_at     timestamptz not null default now(),
  to_phone    text not null,
  mechanic_id text references public.mechanics(id) on delete set null,
  body        text,
  -- ask | invoice | ack | welcome | weekly. What the text was for, so the thread can show
  -- a conversation without anyone reading every word.
  kind        text not null default 'ask',
  invoice_id  text references public.invoices(id) on delete set null,
  twilio_sid  text
);
create index if not exists outbound_mechanic_idx
  on public.outbound_messages (mechanic_id, sent_at desc);

alter table public.outbound_messages enable row level security;
drop policy if exists "team read outbound" on public.outbound_messages;
create policy "team read outbound" on public.outbound_messages for select to authenticated using (true);
-- Inserts come only from the edge functions (service role bypasses RLS). Nothing in the app
-- writes here: a row claiming a text was sent when none was is worse than no row at all.

-- ---------------------------------------------------------------------------------------------
-- QuickBooks Online connection (Intuit OAuth 2.0)
--
-- Tokens are the keys to a mechanic's books, so these tables have RLS switched on and NO policy
-- for `authenticated`: the browser can never read or write them. Only the `quickbooks` edge
-- function (service role) touches them, and it hands the app non-secret status only.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.qbo_connections (
  mechanic_id        text primary key references public.mechanics(id) on delete cascade,
  realm_id           text not null,              -- the QuickBooks company id
  env                text not null default 'sandbox',  -- sandbox | production
  access_token       text not null,
  refresh_token      text not null,
  access_expires_at  timestamptz not null,
  refresh_expires_at timestamptz not null,
  company_name       text,
  needs_reconnect    boolean not null default false,  -- set when Intuit rejects the refresh token
  connected_at       timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
alter table public.qbo_connections enable row level security;

-- One-time "connect your QuickBooks" links. The team creates one for a mechanic; the mechanic
-- opens it and signs in to Intuit. `state` doubles as the CSRF token Intuit hands back.
create table if not exists public.qbo_oauth_states (
  state       text primary key,
  mechanic_id text not null references public.mechanics(id) on delete cascade,
  created_by  uuid,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  used_at     timestamptz
);
alter table public.qbo_oauth_states enable row level security;

-- Which QuickTurn invoice became which QuickBooks invoice, so a second push updates rather
-- than duplicates, and so a mismatch in totals (QuickBooks' own sales tax) is on record.
create table if not exists public.qbo_invoice_sync (
  invoice_id   text primary key references public.invoices(id) on delete cascade,
  mechanic_id  text references public.mechanics(id) on delete cascade,
  realm_id     text not null,
  qbo_id       text not null,
  qbo_doc      text,
  qbo_total    numeric(12,2),
  our_total    numeric(12,2),
  synced_at    timestamptz not null default now()
);
alter table public.qbo_invoice_sync enable row level security;
drop policy if exists "team read qbo sync" on public.qbo_invoice_sync;
create policy "team read qbo sync" on public.qbo_invoice_sync for select to authenticated using (true);

-- ---------------------------------------------------------------------------------------------
-- A copy of each connected mechanic's QuickBooks customer list (names and contact details only),
-- so drafts use the customer's name exactly as it is in their books. Written only by the
-- `quickbooks` edge function (service role); the team can read it. Replaced on each refresh and
-- deleted when the mechanic disconnects QuickBooks.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.qbo_customers (
  mechanic_id   text not null references public.mechanics(id) on delete cascade,
  qbo_id        text not null,
  display_name  text not null,
  company_name  text,
  email         text,
  phone         text,
  bill_address  text,
  updated_at    timestamptz not null default now(),
  primary key (mechanic_id, qbo_id)
);
alter table public.qbo_customers enable row level security;
drop policy if exists "team read qbo customers" on public.qbo_customers;
create policy "team read qbo customers" on public.qbo_customers for select to authenticated using (true);

alter table public.qbo_connections add column if not exists customers_synced_at timestamptz;
