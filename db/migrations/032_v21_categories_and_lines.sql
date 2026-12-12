ALTER TABLE category ADD COLUMN is_cost_category INTEGER NOT NULL DEFAULT 1 CHECK (is_cost_category IN (0, 1));

WITH defaults(name, is_cost) AS (VALUES
  ('小料', 1), ('广告', 1), ('人工', 1), ('机械', 1), ('工具', 1),
  ('防水费用', 1), ('防水辅助材料', 1), ('项目部其他', 1), ('其他杂费', 1),
  ('备用金', 0), ('保证金', 0)
)
INSERT INTO category(project_id, code, name, is_cost_category)
SELECT p.id, d.name, d.name, d.is_cost
FROM project p CROSS JOIN defaults d
WHERE NOT EXISTS (
  SELECT 1 FROM category c WHERE c.project_id = p.id AND (c.code = d.name OR c.name = d.name)
);
UPDATE category SET is_cost_category = 0 WHERE name IN ('备用金', '保证金') OR code IN ('备用金', '保证金');

ALTER TABLE item_line ADD COLUMN category_id INTEGER REFERENCES category(id);
ALTER TABLE item_line ADD COLUMN buy_unit_milli INTEGER CHECK (buy_unit_milli IS NULL OR buy_unit_milli >= 0);
ALTER TABLE item_line ADD COLUMN settle_unit_milli INTEGER CHECK (settle_unit_milli IS NULL OR settle_unit_milli >= 0);
ALTER TABLE item_line ADD COLUMN work_part TEXT;
ALTER TABLE item_line ADD COLUMN shift_note TEXT;
ALTER TABLE item_line ADD COLUMN is_zero_memo INTEGER NOT NULL DEFAULT 0 CHECK (is_zero_memo IN (0, 1));

ALTER TABLE v2_draft ADD COLUMN category_name TEXT;
ALTER TABLE v2_draft ADD COLUMN category_source TEXT;
ALTER TABLE v2_draft ADD COLUMN llm_run_id INTEGER REFERENCES llm_run(id);
ALTER TABLE v2_draft ADD COLUMN parse_source TEXT;

-- applyMigrations wraps this migration in one write transaction. Only this backfill
-- has permission to populate the new columns on already posted rows.
DROP TRIGGER lock_item_line_UPDATE;

WITH unique_cost_category AS MATERIALIZED (
  SELECT a.event_id, MIN(l.category_id) AS category_id
  FROM allocation a JOIN allocation_line l ON l.group_id = a.id
  WHERE a.basis = 'cost'
  GROUP BY a.event_id
  HAVING COUNT(DISTINCT l.category_id) = 1
)
UPDATE item_line
SET category_id = (SELECT c.category_id FROM unique_cost_category c WHERE c.event_id = item_line.event_id),
    buy_unit_milli = CASE WHEN buy_unit_cent BETWEEN 0 AND 90071992547409 THEN buy_unit_cent * 100 END,
    settle_unit_milli = CASE WHEN settle_unit_cent BETWEEN 0 AND 90071992547409 THEN settle_unit_cent * 100 END;

CREATE TRIGGER lock_item_line_UPDATE BEFORE UPDATE ON item_line
WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted')
   OR EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted')
BEGIN
  SELECT RAISE(ABORT,'posted lines immutable');
END;

CREATE TRIGGER item_line_category_scope BEFORE INSERT ON item_line
WHEN NEW.category_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM category c JOIN ledger_event e ON e.project_id = c.project_id
  WHERE c.id = NEW.category_id AND e.id = NEW.event_id AND c.is_cost_category = 1
)
BEGIN
  SELECT RAISE(ABORT, 'invalid item cost category');
END;

CREATE TRIGGER item_line_category_scope_update BEFORE UPDATE OF category_id, event_id ON item_line
WHEN NEW.category_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM category c JOIN ledger_event e ON e.project_id = c.project_id
  WHERE c.id = NEW.category_id AND e.id = NEW.event_id AND c.is_cost_category = 1
)
BEGIN
  SELECT RAISE(ABORT, 'invalid item cost category');
END;

CREATE INDEX item_line_event_category ON item_line(event_id, category_id);

-- Historical items are authoritative only when every line is assigned and sums
-- reconcile with the posted event. Otherwise preserve the original distribution.
CREATE VIEW v_v2_cost_by_category AS
WITH line_totals AS (
  SELECT event_id, SUM(line_cost_cent) AS total_cent
  FROM item_line
  GROUP BY event_id
  HAVING COUNT(*) = COUNT(category_id) AND COUNT(*) = COUNT(line_cost_cent)
), posted_totals AS (
  SELECT event_id, SUM(amount_cent) AS total_cent
  FROM posted_allocation WHERE basis = 'cost' GROUP BY event_id
), ready_events AS (
  SELECT l.event_id
  FROM line_totals l JOIN posted_totals p ON p.event_id = l.event_id AND p.total_cent = l.total_cent
), line_events AS (
  SELECT e.id, e.project_id, e.doc_id, e.business_date,
         CASE WHEN e.kind = 'reverse' THEN e.reverses ELSE e.id END AS line_event_id,
         CASE WHEN e.kind = 'reverse' THEN -1 ELSE 1 END AS direction
  FROM ledger_event e JOIN posted_totals p ON p.event_id = e.id
  WHERE e.state = 'posted'
), authoritative_events AS (
  SELECT e.* FROM line_events e JOIN ready_events r ON r.event_id = e.line_event_id
)
SELECT e.id AS event_id, e.project_id, e.doc_id, e.business_date, i.category_id,
       i.id AS item_line_id, i.item_name, i.spec, i.line_cost_cent * e.direction AS amount_cent
FROM authoritative_events e JOIN item_line i ON i.event_id = e.line_event_id
UNION ALL
SELECT p.event_id, p.project_id, p.doc_id, p.business_date, p.category_id,
       NULL, NULL, NULL, p.amount_cent
FROM posted_allocation p
WHERE p.basis = 'cost' AND NOT EXISTS (SELECT 1 FROM authoritative_events e WHERE e.id = p.event_id);

-- Verify the materialized allocation before a categorized event can become immutable.
CREATE TRIGGER check_categorized_cost_post BEFORE UPDATE OF state ON ledger_event
WHEN NEW.state='posted' AND OLD.state<>'posted'
 AND EXISTS(SELECT 1 FROM item_line WHERE event_id=NEW.id AND category_id IS NOT NULL)
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM item_line i WHERE i.event_id=NEW.id AND (
      i.category_id IS NULL OR i.line_cost_cent IS NULL OR
      i.is_zero_memo <> (i.line_cost_cent=0 OR COALESCE(i.line_settle_cent=0,0))
    )
  ) THEN RAISE(ABORT,'incomplete categorized cost line') END;
  SELECT CASE WHEN EXISTS (
    SELECT category_id,SUM(line_cost_cent) FROM item_line WHERE event_id=NEW.id GROUP BY category_id
    EXCEPT
    SELECT l.category_id,SUM(l.amount_cent) FROM allocation a JOIN allocation_line l ON l.group_id=a.id
    WHERE a.event_id=NEW.id AND a.basis='cost' GROUP BY l.category_id
  ) OR EXISTS (
    SELECT l.category_id,SUM(l.amount_cent) FROM allocation a JOIN allocation_line l ON l.group_id=a.id
    WHERE a.event_id=NEW.id AND a.basis='cost' GROUP BY l.category_id
    EXCEPT
    SELECT category_id,SUM(line_cost_cent) FROM item_line WHERE event_id=NEW.id GROUP BY category_id
  ) THEN RAISE(ABORT,'categorized cost allocation mismatch') END;
END;
