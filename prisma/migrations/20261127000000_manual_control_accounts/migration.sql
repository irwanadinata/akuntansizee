-- Allow active, approved control accounts in explicit manual journals.
-- Automatic journals still require their matching subledger. Opening-balance,
-- period, balance, usage, edit-audit and history guards remain in force.
-- No existing COA metadata, journal rows or balances are changed.
CREATE OR REPLACE FUNCTION "journal_line_guard"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE parent "JournalEntry"%ROWTYPE; acc "Account"%ROWTYPE; fiscal "FiscalYear"%ROWTYPE; target UUID; authorized BOOLEAN;
BEGIN
  IF TG_OP='UPDATE' AND (NEW."entryId"<>OLD."entryId" OR NEW."id"<>OLD."id") THEN
    RAISE EXCEPTION 'Identitas baris jurnal tetap.' USING ERRCODE='23514';
  END IF;
  target:=CASE WHEN TG_OP='DELETE' THEN OLD."entryId" ELSE NEW."entryId" END;
  SELECT * INTO parent FROM "JournalEntry" WHERE "id"=target FOR UPDATE;
  IF NOT FOUND AND TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF parent."postingStatus"='POSTED' AND NOT "journal_edit_in_transaction"(parent."id") THEN RAISE EXCEPTION 'Perubahan baris jurnal memerlukan audit yang sesuai.' USING ERRCODE='23514'; END IF;
  SELECT * INTO fiscal FROM "FiscalYear" WHERE "id"=parent."fiscalYearId" FOR SHARE;
  IF fiscal."status"<>'OPEN' THEN RAISE EXCEPTION 'Periode terkunci.' USING ERRCODE='23514'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  SELECT * INTO acc FROM "Account" WHERE "id"=NEW."accountId" FOR UPDATE;
  IF acc."isControlAccount" AND parent."sourceType"<>'MANUAL' THEN
    SELECT
      (acc."code"='1122.1' AND (
        (parent."sourceType"='LOAN' AND EXISTS(SELECT 1 FROM "Loan" l WHERE l."journalEntryId"=parent."id" AND l."controlAccountId"=acc."id")) OR
        (parent."sourceType"='LOAN_PAYMENT' AND EXISTS(SELECT 1 FROM "LoanPayment" p JOIN "Loan" l ON l."id"=p."loanId" WHERE p."journalEntryId"=parent."id" AND l."controlAccountId"=acc."id")) OR
        (parent."sourceType"='REVERSAL' AND (
          EXISTS(SELECT 1 FROM "Loan" l WHERE l."journalEntryId"=parent."reverseOfId" AND l."controlAccountId"=acc."id") OR
          EXISTS(SELECT 1 FROM "LoanPayment" p JOIN "Loan" l ON l."id"=p."loanId" WHERE p."journalEntryId"=parent."reverseOfId" AND l."controlAccountId"=acc."id")
        ))
      )) OR
      (acc."code" IN ('1121.1','2110.1') AND (
        (parent."sourceType"='TRADE_DOCUMENT' AND EXISTS(
          SELECT 1 FROM "TradeDocument" d WHERE d."journalEntryId"=parent."id" AND d."controlAccountId"=acc."id"
            AND ((d."kind"='RECEIVABLE' AND acc."code"='1121.1') OR (d."kind"='PAYABLE' AND acc."code"='2110.1'))
        )) OR
        (parent."sourceType"='TRADE_PAYMENT' AND EXISTS(
          SELECT 1 FROM "TradePayment" p JOIN "TradeDocument" d ON d."id"=p."documentId"
          WHERE p."journalEntryId"=parent."id" AND d."controlAccountId"=acc."id"
            AND ((d."kind"='RECEIVABLE' AND acc."code"='1121.1') OR (d."kind"='PAYABLE' AND acc."code"='2110.1'))
        )) OR
        (parent."sourceType"='REVERSAL' AND (
          EXISTS(SELECT 1 FROM "TradeDocument" d WHERE d."journalEntryId"=parent."reverseOfId" AND d."controlAccountId"=acc."id"
            AND ((d."kind"='RECEIVABLE' AND acc."code"='1121.1') OR (d."kind"='PAYABLE' AND acc."code"='2110.1'))) OR
          EXISTS(SELECT 1 FROM "TradePayment" p JOIN "TradeDocument" d ON d."id"=p."documentId"
            WHERE p."journalEntryId"=parent."reverseOfId" AND d."controlAccountId"=acc."id"
              AND ((d."kind"='RECEIVABLE' AND acc."code"='1121.1') OR (d."kind"='PAYABLE' AND acc."code"='2110.1')))
        ))
      )) INTO authorized;
    IF NOT COALESCE(authorized,FALSE) THEN
      RAISE EXCEPTION 'Akun kontrol jurnal otomatis wajib memiliki subledger yang sesuai.' USING ERRCODE='23514';
    END IF;
  END IF;
  IF parent."sourceType"<>'REVERSAL' AND (NOT acc."isActive" OR (acc."requiresReview" AND acc."reviewedAt" IS NULL)) THEN
    RAISE EXCEPTION 'Akun nonaktif/belum direview.' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
