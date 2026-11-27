import { z } from "zod";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
export const journalFilters = z.object({
  q: z.string().trim().max(100).catch(""), status: z.enum(["", "POSTED", "REVERSED"]).catch(""),
  year: z.string().regex(/^\d{4}$/).or(z.literal("")).catch(""), page: z.coerce.number().int().min(1).max(100000).catch(1),
});
export async function journalList(db: PrismaClient, filters: z.infer<typeof journalFilters>) {
  const where: Prisma.JournalEntryWhereInput = {
    ...(filters.status ? { status: filters.status } : {}), ...(filters.year ? { fiscalYear: { year: Number(filters.year) } } : {}),
    ...(filters.q ? { OR: [{ journalNumber: { contains: filters.q, mode: "insensitive" } }, { description: { contains: filters.q, mode: "insensitive" } }] } : {}),
  };
  return db.$transaction(async tx => {
    const total = await tx.journalEntry.count({ where });
    const pages = Math.max(1, Math.ceil(total / 30)), page = Math.min(filters.page, pages);
    const entries = await tx.journalEntry.findMany({ where, orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 30, skip: (page - 1) * 30, include: { lines: { select: { debit: true } }, openingJournal: { select: { id: true } }, fiscalYear: { select: { status: true } } } });
    return { entries, total, pages, page };
  }, { isolationLevel: "RepeatableRead" });
}
export async function journalChoices(db: PrismaClient) {
  const accounts = await db.account.findMany({ orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, isActive: true, requiresReview: true, reviewedAt: true } });
  return accounts.map(account => {
    let unavailableReason: string | undefined;
    if (!account.isActive) unavailableReason = "Akun nonaktif. Aktifkan melalui daftar COA.";
    else if (account.requiresReview && !account.reviewedAt) unavailableReason = "Klasifikasi akun belum disetujui. Periksa melalui daftar COA.";
    return { id: account.id, code: account.code, name: account.name, unavailableReason };
  });
}
