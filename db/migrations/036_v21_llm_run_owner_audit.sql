-- Permit audit records for owner requests. Ledger and approval triggers stay in force.
DROP TRIGGER IF EXISTS deny_boss_record;
