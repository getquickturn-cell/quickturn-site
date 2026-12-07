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

-- To turn it off:
--   select cron.unschedule('quickturn-waiting-alert');

-- To make it fire right now without waiting for the schedule, run the net.http_post block above
-- on its own. Nothing is sent if no job is overdue, and nothing is alerted on twice.
