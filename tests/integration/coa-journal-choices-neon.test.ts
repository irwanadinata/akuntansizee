import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { loadLocalEnv } from "../../scripts/load-env";
import { createAccountInTransaction, editAccountInTransaction, setAccountActiveInTransaction } from "../../src/lib/coa/mutations";
import { executeJournalCommand } from "../../src/lib/journal/engine";
import { journalChoices } from "../../src/lib/journal/queries";
import { ledgerReport } from "../../src/lib/ledger/report";
import { financialReport } from "../../src/lib/reports/engine";
import { executeTradeCommand } from "../../src/lib/trade/engine";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { isolatedNeon } from "./neon-schema";

loadLocalEnv();
const enabled = process.env.COA_TEST_CONFIRM === "CREATE_TEMP_SCHEMA" && Boolean(process.env.COA_TEST_DIRECT_URL || process.env.DIRECT_URL);

test("COA yang diedit termasuk Hutang Usaha dapat dipilih, diposting, diedit dan direkonsiliasi", {
  skip: enabled ? false : "Perlu target uji dan COA_TEST_CONFIRM=CREATE_TEMP_SCHEMA.", timeout: 180000,
}, async () => {
  const isolated = await isolatedNeon(process.env.COA_TEST_DIRECT_URL || process.env.DIRECT_URL!), { db } = isolated;
  try {
    const admin = await db.adminUser.create({ data: { email: "coa-journal-test@example.invalid", passwordHash: "disabled-test-only-" + randomUUID() } });
    const input = { code: "1112.1", name: "Bank Central Asia", description: "", mainType: "ASSET", reportGroup: "CASH_BANK",
      normalBalance: "DEBIT", isContra: false, isControlAccount: false, isActive: true, requiresReview: false, reviewConfirmed: false, reviewReason: "" } as const;
    const cash = await db.$transaction(tx => createAccountInTransaction(tx, admin.id, input));
    const edited = await db.$transaction(tx => editAccountInTransaction(tx, admin.id, cash.id, cash.version, { ...input, name: "Bank Central Asia 1" }));
    let choices = await journalChoices(db);
    const renamed = choices.find(account => account.id === cash.id);
    assert.equal(renamed?.name, "Bank Central Asia 1");
    assert.equal(renamed?.code, cash.code);
    assert.equal(renamed?.unavailableReason, undefined, "COA biasa tetap dapat dipilih tanpa tanggal review.");
    assert.equal(edited.isActive, true);
    assert.equal(edited.reviewedAt, null);

    const controlInput = { ...input, code: "2110.1", name: "Utang Usaha", mainType: "LIABILITY", reportGroup: "CURRENT_LIABILITY",
      normalBalance: "CREDIT", isControlAccount: true, requiresReview: true, reviewConfirmed: true } as const;
    const control = await db.$transaction(tx => createAccountInTransaction(tx, admin.id, controlInput));
    const updatedControl = await db.$transaction(tx => editAccountInTransaction(tx, admin.id, control.id, control.version, { ...controlInput, name: "Hutang Usaha" }));
    choices = await journalChoices(db);
    const renamedControl = choices.find(account => account.id === control.id);
    assert.equal(renamedControl?.name, "Hutang Usaha", "Akun kontrol yang diganti namanya harus tetap dapat ditemukan.");
    assert.equal(renamedControl?.unavailableReason, undefined, "Hutang Usaha harus dapat dipilih di jurnal manual.");
    assert.equal(updatedControl.isControlAccount, true);
    assert.equal(updatedControl.reviewedAt?.getTime(), control.reviewedAt?.getTime());

    await db.fiscalYear.create({ data: { year: 2037, startDate: new Date("2037-01-01T00:00:00Z"), endDate: new Date("2037-12-31T00:00:00Z") } });
    const payload = { journalNumber: "JU/CONTROL", date: "2037-01-01", description: "Hutang dicatat manual",
      lines: [{ accountId: cash.id, debit: "1", credit: "0" }, { accountId: control.id, debit: "0", credit: "1" }] };
    const posted = await executeJournalCommand(db, admin.id, "CREATE", { ...payload, requestKey: randomUUID() });
    assert.equal(posted.status, "POSTED");
    const revised = await executeJournalCommand(db, admin.id, "UPDATE", { ...payload, id: posted.id, version: posted.version,
      lines: [{ accountId: cash.id, debit: "2", credit: "0" }, { accountId: control.id, debit: "0", credit: "2" }], reason: "Koreksi nominal", requestKey: randomUUID() });
    assert.equal((await ledgerReport(db, { accountId: control.id, from: "2037-01-01", to: "2037-12-31" })).closing, "2");
    const report = () => financialReport(db, { year: 2037, from: "2037-01-01", to: "2037-12-31" });
    const manualReport = await report(), manualControl = manualReport.diagnostics.reconciliations.find(row => row.code === control.code)!;
    assert.deepEqual({ name: manualControl.name, control: manualControl.control, detail: manualControl.detail, manual: manualControl.manual, difference: manualControl.difference },
      { name: "Hutang Usaha", control: "2", detail: "0", manual: "2", difference: "0" });
    assert.equal(manualReport.balance.difference, "0");
    assert.equal(manualReport.diagnostics.canUse, true);

    const expense = await db.$transaction(tx => createAccountInTransaction(tx, admin.id, { ...input, code: "6000.1", name: "Beban operasional", mainType: "EXPENSE", reportGroup: "OPERATING_EXPENSE" }));
    await executeTradeCommand(db, admin.id, "PAYABLE", "CREATE_DOCUMENT", { partyName: "Supplier sintetis", date: "2037-01-02", amount: "10", counterAccountId: expense.id, requestKey: randomUUID() });
    const combined = await report(), combinedControl = combined.diagnostics.reconciliations.find(row => row.code === control.code)!;
    assert.equal(combinedControl.control, "12");
    assert.equal(combinedControl.detail, "10");
    assert.equal(combinedControl.manual, "2");
    assert.equal(combinedControl.difference, "0");
    assert.equal(combined.diagnostics.canUse, true);
    if (process.env.COA_JOURNAL_QA_ARTIFACTS === "1") {
      const directory = resolve(".npm-cache/coa-search-qa"); mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "report-snapshot.json"), JSON.stringify(combined));
    }

    const usedControl = await db.account.findUniqueOrThrow({ where: { id: control.id } });
    await db.$transaction(tx => editAccountInTransaction(tx, admin.id, control.id, usedControl.version, { ...controlInput, name: "Hutang Usaha Operasional" }));
    const usedChoice = (await journalChoices(db)).find(account => account.id === control.id);
    assert.equal(usedChoice?.name, "Hutang Usaha Operasional");
    assert.equal(usedChoice?.unavailableReason, undefined);
    assert.equal(await db.journalLine.count({ where: { entryId: posted.id, accountId: control.id } }), 1);
    await executeJournalCommand(db, admin.id, "DELETE", { id: revised.id, version: revised.version, requestKey: randomUUID() });
    const remaining = (await report()).diagnostics.reconciliations.find(row => row.code === control.code)!;
    assert.equal(remaining.control, "10"); assert.equal(remaining.detail, "10"); assert.equal(remaining.manual, "0"); assert.equal(remaining.difference, "0");

    const usedCash = await db.account.findUniqueOrThrow({ where: { id: cash.id } });
    await db.$transaction(tx => setAccountActiveInTransaction(tx, admin.id, cash.id, usedCash.version, false));
    const pending = await db.$transaction(tx => createAccountInTransaction(tx, admin.id, { ...input, code: "1199.1", name: "Menunggu review", isActive: false, requiresReview: true }));
    choices = await journalChoices(db);
    assert.match(choices.find(account => account.id === cash.id)?.unavailableReason ?? "", /nonaktif/i);
    assert.ok(choices.find(account => account.id === pending.id)?.unavailableReason);
    await assert.rejects(executeJournalCommand(db, admin.id, "CREATE", { ...payload, journalNumber: "JU/INACTIVE", requestKey: randomUUID() }), /nonaktif/);
    assert.equal(await db.journalEntry.count(), 1);
  } finally { await isolated.cleanup(); }
});
