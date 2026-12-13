-- Scheduled check for jobs nobody has picked up.
--
-- Why this exists: every mechanic who texts is told their invoice is coming shortly. The queue
-- shows how long each job has been waiting, but only to somebody who already has it open -- so a
-- job that lands at four o'clock on a Friday reaches nobody until somebody happens to look. This
-- is what makes that promise mean something when the app is closed.
--
-- Run this once in the Supabase SQL editor. Before you do, set three Edge Function secrets
-- (Supabase > Edge Functions > Secrets):
--
--   CRON_SECRET          any long random string. It is what proves the scheduler is us.
--                        Generate one with:  openssl rand -hex 32
--   ALERT_EMAIL          who gets told. Comma-separated for more than one person.
--   ALERT_AFTER_MINUTES  optional, defaults to 120. How long a job may wait before it counts.
--
-- Then replace PASTE_YOUR_CRON_SECRET_HERE below with the same value as CRON_SECRET.
--
-- A note on that secret: it ends up stored in the cron job definition inside the database, which
-- is why the alert has its own credential instead of using the service role key. Both are visible
-- to anyone who can read `cron.job`, but if this one leaked it would only let somebody trigger an
-- alert email, where the service role key is the entire database.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Safe to re-run: drop the old schedule before adding it again.
select cron.unschedule('quickturn-waiting-alert')
where exists (select 1 from cron.job where jobname = 'quickturn-waiting-alert');

-- Every 30 minutes. The function decides what counts as overdue, so changing
-- ALERT_AFTER_MINUTES does not need this schedule touched. Times are UTC.
select cron.schedule(
  'quickturn-waiting-alert',
  '*/30 * * * *',
  $$
  select net.http_post(
    url := 'https://updrhpwrbjtmqjoniwum.supabase.co/functions/v1/draft-invoice',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-quickturn-cron', 'PASTE_YOUR_CRON_SECRET_HERE'
    ),
    body := jsonb_build_object('action', 'waiting-alert'),
    -- pg_net defaults to 5 seconds, and this call reads the queue and then waits on Resend.
    -- A timeout here does not stop the alert -- the request was already made, so the email
    -- still goes -- but every run would be logged as failed, which is how a working alert
    -- gets switched off by somebody reading the logs.
    timeout_milliseconds := 30000
  );
  $$
);


-- ---------------------------------------------------------------------------
-- The two automation toggles (Settings > "Let QuickTurn work on its own")
-- ---------------------------------------------------------------------------
--
-- Run this the same way, after supabase/schema.sql has been run for the auto_* columns and the
-- auto_job_candidates function. Same CRON_SECRET as above -- paste the same value in again.
--
-- This schedule is safe to install while both toggles are off, and that is the recommended
-- order: install it, watch cron.job_run_details stay green for a day, then turn a toggle on. The
-- function reads the toggles on every run and does nothing when both are off, at the cost of one
-- small query -- so an installed schedule is not a committed decision.
--
-- Every two minutes rather than every thirty. A mechanic who has just texted a job and left out
-- the PO is still sitting in the truck; an answer half an hour later arrives after they have
-- driven off. Two minutes on top of the three-minute settle puts the ask inside five.
--
-- Checking this often is close to free. A tick with nothing to do is two small queries; only a
-- tick that finds a settled batch costs an AI draft, and it still takes at most one batch and
-- gives up after two tries. The expensive thing is drafting, not looking.
--
-- Each run handles at most ONE mechanic's batch, which is what makes a bad day cheap: a stuck
-- job costs one draft per five minutes and stops entirely after two tries, rather than racing
-- through the whole queue.

select cron.unschedule('quickturn-auto-process')
where exists (select 1 from cron.job where jobname = 'quickturn-auto-process');

select cron.schedule(
  'quickturn-auto-process',
  '*/2 * * * *',
  $$
  select net.http_post(
    url := 'https://updrhpwrbjtmqjoniwum.supabase.co/functions/v1/draft-invoice',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-quickturn-cron', 'PASTE_YOUR_CRON_SECRET_HERE'
    ),
    body := jsonb_build_object('action', 'auto-process'),
    -- Generous because autopilot's slowest path is a real sequence of network calls:
    -- transcribe a voice memo, draft, check the draft, draw the image, upload it, text it,
    -- email the CSV. The waiting alert's 30 seconds would log every autopilot run as failed.
    timeout_milliseconds := 120000
  );
  $$
);


-- ---------------------------------------------------------------------------
-- The Friday text
-- ---------------------------------------------------------------------------
--
-- What a mechanic invoiced this week, texted once on Friday afternoon. The only message
-- QuickTurn sends that is not asking them for something.
--
-- 23:00 UTC on Friday is 4pm Mountain in December: late enough to count the day's work, early
-- enough that they are still holding the phone. Note this is fixed UTC, so it drifts to 5pm
-- local when daylight saving starts in March -- worth moving to '0 22 * * 5' then.
--
-- Anybody who invoiced nothing gets nothing. A cheerful "0 jobs, $0.00" on a bad week is worse
-- than silence, and a text that does not apply is how the ones that do start getting ignored.
-- The function also refuses to send twice in three days, so a retry or a hand-run is safe.
select cron.schedule(
  'quickturn-weekly-recap',
  '0 23 * * 5',
  $$
  select net.http_post(
    url := 'https://updrhpwrbjtmqjoniwum.supabase.co/functions/v1/draft-invoice',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-quickturn-cron', 'PASTE_YOUR_CRON_SECRET_HERE'
    ),
    body := jsonb_build_object('action', 'weekly-recap'),
    -- One text per mechanic, sent one after another. Five mechanics is quick; the headroom is
    -- for a pilot that grows, since a timeout here would log a working job as failed.
    timeout_milliseconds := 120000
  );
  $$
);


-- ---------------------------------------------------------------------------
-- Checking on it
-- ---------------------------------------------------------------------------

-- Is it scheduled?
select jobid, jobname, schedule, active from cron.job where jobname = 'quickturn-waiting-alert';

-- Did the last few runs succeed? `status` is about the scheduler firing, not about the email --
-- a run can succeed here and still have failed to send, which shows in the function's logs.
select start_time, status, return_message
from cron.job_run_details
where jobid = (select jobid from cron.job where jobname = 'quickturn-waiting-alert')
order by start_time desc
limit 10;

-- What has been alerted on, and what is still waiting unannounced.
select id, from_phone, received_at, alerted_at,
       round(extract(epoch from (now() - received_at)) / 3600, 1) as hours_waiting
from public.inbound_messages
where status = 'new'
order by received_at asc;

-- What the automation has been doing, and what it decided to leave alone.
select id, from_phone, received_at, auto_at, auto_tries, ask_tries, asked_at, auto_note, status
from public.inbound_messages
where auto_at is not null
order by auto_at desc
limit 30;

-- What the next run would pick up. Takes the same arguments the function passes, so this is the
-- only way to see the automation's own view of the queue without waiting for a tick.
select * from public.auto_job_candidates(4, 2);

-- To turn it off:
--   select cron.unschedule('quickturn-waiting-alert');
--   select cron.unschedule('quickturn-auto-process');
-- Turning the toggles off in Settings stops the work without touching the schedule.

-- To make it fire right now without waiting for the schedule, run the net.http_post block above
-- on its own. Nothing is sent if no job is overdue, and nothing is alerted on twice.
