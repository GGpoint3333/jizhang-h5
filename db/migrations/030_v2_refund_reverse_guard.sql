-- 030: V4-NEW-1 禁止在存在有效预付退款（refund_event_id 未冲销）时直接冲销源预付单

CREATE TRIGGER IF NOT EXISTS v2_reverse_prepay_refund_guard
BEFORE INSERT ON ledger_event
WHEN NEW.kind = 'reverse' AND NEW.reverses IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM cash_line c
    JOIN v2_prepay_refund pr ON pr.source_cash_line_id = c.id
    WHERE c.event_id = NEW.reverses
      AND NOT EXISTS (
        SELECT 1 FROM ledger_event r
        WHERE r.reverses = pr.refund_event_id AND r.state = 'posted'
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'REFUND_EXISTS: reverse active prepay refund before reversing source prepay');
END;
