-- How accurate is QuickTurn's AI, by field?
--
-- Run these in the Supabase SQL editor. They read `draft_reviews`, which is written once per
-- invoice at the moment it is texted -- see `recordCorrections` in app/js/store.js.
--
-- Two things to know before reading the numbers:
--
--  * A "correction" excludes trivial edits. Tidying "mountain freight" to "Mountain Freight" is
--    recorded but does not count against the AI, because it is not a misunderstanding of the job.
--  * Parts are matched by position. Inserting a part in the middle of the list therefore reads as
--    several changed rows rather than one insertion, so parts numbers are a little pessimistic.


-- 1. The headline: accuracy per field, worst first. This is the "what do we fix next" query.
--
-- Part and extra-charge indexes are collapsed (parts[0].cost and parts[1].cost become
-- parts[].cost) so the rate is per kind of field rather than per position in one invoice.
select
  regexp_replace(f ->> 'field', '\[\d+\]', '[]')        as field,
  min(f ->> 'label')                                    as example_label,
  count(*)                                              as times_drafted,
  count(*) filter (
    where (f ->> 'changed')::boolean and not (f ->> 'trivial')::boolean
  )                                                     as times_corrected,
  round(100.0 * count(*) filter (
    where not ((f ->> 'changed')::boolean and not (f ->> 'trivial')::boolean)
  ) / count(*), 1)                                      as accuracy_pct
from public.draft_reviews r, jsonb_array_elements(r.fields) f
group by 1
having count(*) > 0
order by accuracy_pct asc, times_drafted desc;


-- 2. Invoice-level: how often does a draft go out untouched?
--
-- The number to quote to a mechanic. "Right first time" is what they care about, not per-field
-- rates -- one wrong field still means they had to read the whole thing.
select
  count(*)                                        as invoices,
  count(*) filter (where changed = 0)             as clean_drafts,
  round(100.0 * count(*) filter (where changed = 0) / nullif(count(*), 0), 1) as clean_pct,
  round(avg(changed), 2)                          as avg_corrections_per_invoice
from public.draft_reviews;


-- 3. Does it do worse on voice memos than on typed text?
--
-- The MVP 7 question. If `texts` is much worse than `typed`, the problem is transcription rather
-- than the model reading the job.
select
  coalesce(source, 'unknown')                     as source,
  count(*)                                        as invoices,
  count(*) filter (where changed = 0)             as clean_drafts,
  round(100.0 * count(*) filter (where changed = 0) / nullif(count(*), 0), 1) as clean_pct,
  round(avg(changed), 2)                          as avg_corrections_per_invoice
from public.draft_reviews
group by 1
order by invoices desc;


-- 4. Is it getting better or worse over the pilot?
select
  date_trunc('day', created_at)::date             as day,
  count(*)                                        as invoices,
  round(100.0 * count(*) filter (where changed = 0) / nullif(count(*), 0), 1) as clean_pct,
  round(avg(changed), 2)                          as avg_corrections_per_invoice
from public.draft_reviews
group by 1
order by 1;


-- 5. The worst drafts, to read by hand.
--
-- A rate tells you where to look; this tells you what actually happened. `heard` is what the AI
-- was given, which is where a voice-memo problem shows up as mangled words rather than bad
-- reasoning.
select
  r.created_at,
  i.number                                        as invoice_number,
  r.source,
  r.changed,
  r.total_fields,
  r.heard,
  (
    select jsonb_agg(jsonb_build_object('field', f ->> 'field', 'ai', f -> 'ai', 'human', f -> 'human'))
    from jsonb_array_elements(r.fields) f
    where (f ->> 'changed')::boolean and not (f ->> 'trivial')::boolean
  )                                               as corrections
from public.draft_reviews r
left join public.invoices i on i.id = r.invoice_id
order by r.changed desc, r.created_at desc
limit 20;
