#!/usr/bin/env bash
# Deploy QuickTurn's edge functions to the hosted Supabase project.
#
# Why this script exists: the functions used to be updated by pasting code into the Supabase
# dashboard. That left no history, no diff and no undo on the code that drafts every invoice — and
# it silently dropped the per-function flags below, which are not optional.
#
# First time on a machine:
#   npx supabase login                              # or export SUPABASE_ACCESS_TOKEN
#   npx supabase link --project-ref <project-ref>    # the ref from the Supabase dashboard URL
#
# Then, from the repo root:
#   bash supabase/deploy.sh
#
# Secrets are NOT set by this script. They live in Supabase > Edge Functions > Secrets:
#   ANTHROPIC_API_KEY, ANTHROPIC_MODEL, DEEPGRAM_API_KEY,
#   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, ALLOWED_EMAILS,
#   RESEND_API_KEY, INVOICE_FROM_EMAIL
#
# And for the scheduled waiting alert (see supabase/cron.sql):
#   CRON_SECRET, ALERT_EMAIL, ALERT_AFTER_MINUTES (optional, defaults to 120)
#
# And for the rep dialer (sales-dialer; the full list is in its header):
#   NOTION_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON, SALES_ALERT_PHONES and/or SALES_ALERT_EMAILS
set -euo pipefail

cd "$(dirname "$0")/.."

# --no-verify-jwt on BOTH functions, for different reasons:
#
#   sms-inbound   Twilio calls this directly and cannot send a Supabase login token. Security comes
#                 from verifying Twilio's request signature inside the function instead. Deploying
#                 this one *with* JWT verification silently breaks every incoming text.
#
#   draft-invoice The browser calls this. It checks the caller itself — it reads the Authorization
#                 header, asks Supabase who the user is, and refuses anyone outside ALLOWED_EMAILS.
#                 It also answers CORS preflight (OPTIONS), which platform-level JWT verification
#                 would reject before the function ever runs.
#
#   sales-dialer  Same as draft-invoice: the browser calls it, it checks the caller against
#                 sales_reps itself, and it has to answer the CORS preflight.
#
# --use-api bundles server-side, so a machine without Docker can still deploy.
FLAGS=(--no-verify-jwt --use-api)

echo "Deploying sms-inbound..."
npx --yes supabase functions deploy sms-inbound "${FLAGS[@]}"

echo "Deploying draft-invoice..."
npx --yes supabase functions deploy draft-invoice "${FLAGS[@]}"

echo "Deploying sales-dialer..."
npx --yes supabase functions deploy sales-dialer "${FLAGS[@]}"

echo
echo "Done. Verify with a real text to (385) 438-8995 — a draft should appear in the app Inbox."
