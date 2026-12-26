-- Run against stock-checker.db in read-only mode. All times are UTC.
WITH polls AS (
  SELECT *, lag(observed_at) OVER (PARTITION BY substore ORDER BY id) AS prior
  FROM catalog_polls
)
SELECT substore, datetime(min(observed_at),'unixepoch') AS first_check,
       datetime(max(observed_at),'unixepoch') AS last_check,
       count(*) AS attempts, sum(returned = 0) AS failed,
       sum(returned - recorded) AS skipped_items,
       sum(CASE WHEN reported_total > returned AND returned > 0 THEN 1 ELSE 0 END) AS truncated,
       sum(CASE WHEN observed_at - prior > 90 OR observed_at/60 - prior/60 > 1 THEN 1 ELSE 0 END) AS gaps
FROM polls GROUP BY substore;

SELECT p.substore, count(distinct r.item_key) AS items, sum(samples) AS observations,
       sum(CASE WHEN available IS NULL THEN samples ELSE 0 END) AS unknown,
       count(CASE WHEN previous_available = 0 AND available = 1 THEN 1 END) AS restocks,
       count(CASE WHEN previous_available = 1 AND available = 0 THEN 1 END) AS stockouts
FROM inventory_ranges r JOIN catalog_polls p ON p.id = r.first_poll
GROUP BY p.substore;
