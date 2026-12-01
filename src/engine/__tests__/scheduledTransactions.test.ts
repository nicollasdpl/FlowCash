import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Transaction } from "@/types/financial";
import { buildDailySpendingMap } from "@/engine/spendingCalendarEngine";
import { generateInstallments } from "@/engine/invoiceEngine";
import {
  activePayments, isScheduledExpense, payScheduledTransaction, remainingScheduledAmount,
  repairScheduledTransactions, reverseScheduledPayment, transactionEvents, updateScheduledTransaction,
} from "@/engine/scheduledTransactions";
import { getCashFlow, getCurrentBalance, getMonthlyProjections, getProjectedBalance } from "@/engine/financialEngine";
import { getSpendingRoom } from "@/engine/reportInsightsEngine";
import { buildLiveWeekBarModel, collectWeekVariableSpend, getWeekBounds } from "@/lib/budgetPacing";

const account: Account = { id: "bank", name: "Banco", type: "checking", initialBalance: 1000,
  initialDate: "2026-11-01", active: true, color: "", icon: "" };
const bill = (patch: Partial<Transaction> = {}): Transaction => ({
  id: "bill", accountId: "bank", type: "expense", amount: 100, description: "Conta",
  categoryId: "home", competenceDate: "2026-11-05", paymentDate: "2026-11-05",
  status: "pending", isRecurring: false, origin: "manual", createdAt: "2026-10-20T12:00:00Z", ...patch,
});
const payment = (id: string, amount: number, paymentDate = "2026-11-04") => ({ id, amount, paymentDate, accountId: "bank" });
function indicators(tx: Transaction, date = "2026-11-04") {
  const source = { accounts: [account], transactions: [tx], purchases: [], installments: [], cards: [] };
  return buildLiveWeekBarModel(getSpendingRoom([account], [tx], [], [], date), getWeekBounds(date), date, source);
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-04T15:00:00Z")); });
afterEach(() => vi.useRealTimers());

describe("liquidação de obrigações e indicadores", () => {
  it.each([false, true])("paga conta avulsa/recorrente sem nova redução do projetado (recorrente=%s)", recurring => {
    const planned = bill({ isRecurring: recurring });
    const paid = updateScheduledTransaction(planned, { ...planned, status: "paid", paymentDate: "2026-11-04" }, "pay");
    expect(getCurrentBalance(account, [planned])).toBe(1000);
    expect(getCurrentBalance(account, [paid])).toBe(900);
    expect(paid.status).toBe("paid");
    expect(remainingScheduledAmount(paid)).toBe(0);
    expect(getProjectedBalance(account, [planned], "2026-11-30")).toBe(900);
    expect(getProjectedBalance(account, [paid], "2026-11-30")).toBe(900);
    expect(indicators(paid)).toMatchObject({ gastoSemana: 0, saldoProjetado: 900 });
    expect(indicators(paid).disponivelHoje).toBeCloseTo(indicators(planned).disponivelHoje);
    expect(indicators(paid).days).toEqual(indicators(planned).days);
  });

  it.each([80, 120])("liquida por %s e reflete só a diferença", amount => {
    const paid = payScheduledTransaction(bill(), payment("pay", amount));
    expect(paid).toMatchObject({ amount, scheduledAmount: 100, status: "paid" });
    expect(getCurrentBalance(account, [paid])).toBe(1000 - amount);
    expect(getProjectedBalance(account, [paid], "2026-11-30")).toBe(1000 - amount);
    expect(indicators(paid).gastoSemana).toBe(0);
    expect(getMonthlyProjections([account], [paid], 2).map(p => p.projectedBalance)).toEqual([1000 - amount, 1000 - amount]);
  });

  it("mantém o restante no projetado após pagamento parcial e baixa apenas o pago", () => {
    const partial = payScheduledTransaction(bill(), payment("first", 40), true);
    expect(partial.status).toBe("pending");
    expect(remainingScheduledAmount(partial)).toBe(60);
    expect(getCurrentBalance(account, [partial])).toBe(960);
    expect(getProjectedBalance(account, [partial], "2026-11-30")).toBe(900);
    expect(indicators(partial).days).toEqual(indicators(bill()).days);
    const fullyPaid = payScheduledTransaction(partial, payment("second", 60));
    expect(getCurrentBalance(account, [fullyPaid])).toBe(900);
    expect(getProjectedBalance(account, [fullyPaid], "2026-11-30")).toBe(900);
    expect(fullyPaid.payments).toHaveLength(2);
    expect(fullyPaid.status).toBe("paid");
  });

  it("aceita valor final diferente após parcial sem duplicar", () => {
    const partial = payScheduledTransaction(bill(), payment("first", 40), true);
    const paid = payScheduledTransaction(partial, payment("second", 70));
    expect(paid.amount).toBe(110);
    expect(paid.scheduledAmount).toBe(100);
    expect(getProjectedBalance(account, [paid], "2026-11-30")).toBe(890);
    expect(indicators(paid).gastoSemana).toBe(0);
  });

  it.each([100, 110])("mudança de status via UPD_TX quita somente o restante do total %s", total => {
    const partial = payScheduledTransaction(bill(), payment("first", 40), true);
    const paid = updateScheduledTransaction(partial, { ...partial, status: "paid", amount: total, paymentDate: "2026-11-04" }, "second");
    expect(paid.amount).toBe(total);
    expect(activePayments(paid)[1].amount).toBe(total - 40);
    expect(getCurrentBalance(account, [paid])).toBe(1000 - total);
  });

  it("estorna parcial e integral, reabre previsão e preserva eventos", () => {
    const partial = payScheduledTransaction(bill(), payment("first", 40), true);
    const paid = payScheduledTransaction(partial, payment("second", 70));
    const reopened = reverseScheduledPayment(paid, "second", "2026-11-04T16:00:00Z");
    expect(reopened.payments).toHaveLength(2);
    expect(reopened.payments![1].reversedAt).toBeDefined();
    expect(remainingScheduledAmount(reopened)).toBe(60);
    expect(getCurrentBalance(account, [reopened])).toBe(960);
    expect(getProjectedBalance(account, [reopened], "2026-11-30")).toBe(900);
    const reversed = reverseScheduledPayment(reopened, "first", "2026-11-04T16:01:00Z");
    expect(getCurrentBalance(account, [reversed])).toBe(1000);
    expect(getProjectedBalance(account, [reversed], "2026-11-30")).toBe(900);
    expect(indicators(reversed).gastoSemana).toBe(0);
    expect(reverseScheduledPayment(reversed, "first", "later")).toBe(reversed);
  });

  it("estorna pelo fluxo de edição e registra novo pagamento sem apagar o anterior", () => {
    const paid = updateScheduledTransaction(bill(), { ...bill(), status: "paid", paymentDate: "2026-11-04" }, "one");
    const reversed = updateScheduledTransaction(paid, { ...paid, status: "pending" }, "two");
    expect(reversed.paymentDate).toBe("2026-11-05");
    const repaid = updateScheduledTransaction(reversed, { ...reversed, status: "paid", amount: 105, paymentDate: "2026-11-04" }, "three");
    expect(repaid.payments).toHaveLength(2);
    expect(activePayments(repaid)).toHaveLength(1);
    expect(getCurrentBalance(account, [repaid])).toBe(895);
  });

  it("corrige valor de baixa preservando a baixa anterior como estornada", () => {
    const paid = payScheduledTransaction(bill(), payment("one", 100));
    const edited = updateScheduledTransaction(paid, { ...paid, amount: 110 }, "two");
    expect(edited.payments).toHaveLength(2);
    expect(getCurrentBalance(account, [edited])).toBe(890);
    expect(getProjectedBalance(account, [edited], "2026-11-30")).toBe(890);
  });

  it("mantém o evento original ao corrigir pagamento legado sem histórico de baixas", () => {
    const legacy = bill({ status: "paid", paymentDate: "2026-11-04", isScheduled: true });
    const edited = updateScheduledTransaction(legacy, { ...legacy, amount: 110 }, "correction");
    expect(edited.payments).toHaveLength(2);
    expect(edited.payments![0]).toMatchObject({ amount: 100, reversedAt: "correction" });
    expect(getCurrentBalance(account, [edited])).toBe(890);
  });

  it("pagos futuros e parciais futuros entram somente na projeção", () => {
    const partial = payScheduledTransaction(bill(), payment("one", 40, "2026-11-08"), true);
    expect(getCurrentBalance(account, [partial])).toBe(1000);
    expect(getProjectedBalance(account, [partial], "2026-11-30")).toBe(900);
    const paid = payScheduledTransaction(bill(), payment("one", 100, "2026-12-01"));
    expect(getCurrentBalance(account, [paid])).toBe(1000);
    expect(getProjectedBalance(account, [paid], "2026-11-30")).toBe(1000);
    expect(getProjectedBalance(account, [paid], "2026-12-31")).toBe(900);
  });

  it("somente gasto imprevisto reduz acumulado diário e semanal", () => {
    const unexpected = bill({ status: "paid", competenceDate: "2026-11-03", paymentDate: "2026-11-03", createdAt: "2026-11-03T12:00:00Z" });
    const model = indicators(unexpected);
    expect(model.gastoSemana).toBe(100);
    expect(model.days[1].spent).toBe(100);
    expect(model.disponivelHoje).toBeLessThan(indicators(bill()).disponivelHoje);
  });

  it("preserva a recorrência mesmo se um editor enviar flags apagados", () => {
    const recurring = bill({ isRecurring: true, origin: "recurring", recurringRuleId: "root" });
    const updated = updateScheduledTransaction(recurring, { ...recurring, isRecurring: false, origin: "manual", recurringRuleId: undefined, status: "paid" }, "pay");
    expect(updated).toMatchObject({ isRecurring: true, origin: "recurring", recurringRuleId: "root", isScheduled: true });
  });

  it("projeta vencidos e meses seguintes sem recontar histórico pago", () => {
    const txs = [bill({ id: "old", status: "paid", amount: 150, paymentDate: "2026-11-02" }),
      bill({ id: "overdue", status: "overdue", amount: 50, paymentDate: "2026-10-31" }),
      bill({ id: "next", amount: 200, paymentDate: "2026-12-01" })];
    const projections = getMonthlyProjections([account], txs, 2);
    expect(projections.map(p => p.projectedBalance)).toEqual([800, 600]);
    expect(projections.map(p => p.projectedExpense)).toEqual([50, 200]);
    expect(projections[0].projectedBalance).toBe(getProjectedBalance(account, txs, "2026-11-30"));
  });

  it("fluxo de caixa mostra eventos parciais e pendência uma única vez", () => {
    const partial = payScheduledTransaction(bill(), payment("one", 40), true);
    const entries = getCashFlow(account, [partial], "2026-11-01", "2026-11-30");
    expect(entries.map(entry => entry.amount)).toEqual([1000, 40, 60]);
    expect(entries.at(-1)!.runningBalance).toBe(900);
    expect(transactionEvents(transactionEvents([partial]))).toEqual(transactionEvents([partial]));
  });

  it("recusa valores inválidos e parcial que liquida tudo", () => {
    for (const amount of [0, -1, NaN, Infinity]) expect(() => payScheduledTransaction(bill(), payment("one", amount))).toThrow();
    expect(() => payScheduledTransaction(bill(), payment("one", 100), true)).toThrow();
  });

  it("duplo envio da mesma baixa é idempotente", () => {
    const paid = payScheduledTransaction(bill(), payment("one", 100));
    expect(payScheduledTransaction(paid, payment("one", 100))).toBe(paid);
  });

  it("atualiza previsão editada antes da baixa e restaura esse valor no estorno", () => {
    const edited = updateScheduledTransaction(bill(), { ...bill(), amount: 130 }, "edit");
    const paid = payScheduledTransaction(edited, payment("pay", 125));
    const reversed = reverseScheduledPayment(paid, "pay", "reverse");
    expect(reversed.amount).toBe(130);
    expect(getProjectedBalance(account, [reversed], "2026-11-30")).toBe(870);
  });

  it("calendário de caixa mantém baixas parciais nas datas corretas", () => {
    const partial = payScheduledTransaction(bill(), payment("one", 40, "2026-11-02"), true);
    const paid = payScheduledTransaction(partial, payment("two", 60, "2026-11-04"));
    const calendar = buildDailySpendingMap("2026-11", [paid], [], [], "payment");
    expect(calendar["2026-11-02"].expenseTotal).toBe(40);
    expect(calendar["2026-11-04"].expenseTotal).toBe(60);
  });

  it("projeta faturas no vencimento sem recontar pagamentos já no caixa", () => {
    const card = { id: "card", name: "Visa", brand: "Visa", lastDigits: "1234", totalLimit: 1000,
      closingDay: 25, dueDay: 5, paymentAccountId: account.id, color: "", active: true };
    const purchase = { id: "purchase", cardId: card.id, amount: 80, description: "Compra", categoryId: "home",
      purchaseDate: "2026-11-01", totalInstallments: 1, createdAt: "2026-11-01T12:00:00Z" };
    const installments = generateInstallments(purchase, card);
    const paidBill = payScheduledTransaction(bill(), payment("bill", 100));
    expect(getMonthlyProjections([account], [paidBill], 2, installments, [purchase], [card]).map(p => p.projectedBalance)).toEqual([900, 820]);
    const invoice = bill({ id: "invoice", description: "Pagamento Fatura Visa Dez/26", amount: 80, status: "paid",
      origin: "invoice", categoryId: "system_invoice_payment", paymentDate: "2026-11-04" });
    expect(getMonthlyProjections([account], [paidBill, invoice], 2, installments, [purchase], [card]).map(p => p.projectedBalance)).toEqual([820, 820]);
  });

  it("fluxo considera transferências entre contas e pago futuro só uma vez", () => {
    const transfer = bill({ id: "transfer", type: "transfer", status: "paid", amount: 30,
      transferToAccountId: "other", paymentDate: "2026-11-03" });
    const futurePaid = payScheduledTransaction(bill(), payment("pay", 100, "2026-11-10"));
    expect(getCashFlow(account, [transfer, futurePaid], "2026-11-01", "2026-11-30").at(-1)!.runningBalance).toBe(870);
    expect(getCashFlow({ ...account, id: "other", initialBalance: 0 }, [transfer], "2026-11-01", "2026-11-30").at(-1)!.runningBalance).toBe(30);
  });

  it("fluxo futuro mantém obrigações vencidas no início do horizonte", () => {
    const overdue = bill({ status: "overdue", paymentDate: "2026-10-31" });
    const flow = getCashFlow(account, [overdue], "2026-11-04", "2026-11-30");
    expect(flow.at(-1)).toMatchObject({ date: "2026-11-04", amount: 100, runningBalance: 900 });
    expect(flow.at(-1)!.runningBalance).toBe(getProjectedBalance(account, [overdue], "2026-11-30"));
  });
});

describe("migração histórica conservadora", () => {
  it("recupera avulsas cadastradas antes e raiz de recorrência editada", () => {
    const paid = bill({ status: "paid", isRecurring: false });
    const transactions = [paid, bill({ id: "next", recurringRuleId: paid.id })];
    const repaired = repairScheduledTransactions(transactions);
    expect(repaired[0].isScheduled).toBe(true);
    expect(repaired[0].scheduledAmount).toBeUndefined();
    expect(repaired[0].amount).toBe(paid.amount);
    expect(repairScheduledTransactions(repaired)).toBe(repaired);
    expect(transactions[0].isScheduled).toBeUndefined();
  });

  it("não inventa previsão em importações com createdAt sintético nem classifica por nome", () => {
    const legacy = bill({ description: "Conta de força", status: "paid", createdAt: "2026-11-01T00:00:00.000Z" });
    expect(isScheduledExpense(legacy)).toBe(false);
    expect(repairScheduledTransactions([legacy])[0]).toBe(legacy);
    expect(isScheduledExpense(bill({ status: "paid", createdAt: "invalid" }))).toBe(false);
    expect(isScheduledExpense(bill({ status: "paid", competenceDate: "2026-10-28", paymentDate: "2026-10-28", createdAt: "2026-10-28T01:13:54.719Z" }))).toBe(false);
  });

  it("recalcula indicadores antigos pela classificação recuperada", () => {
    const legacy = bill({ status: "paid", paymentDate: "2026-11-03" });
    const repaired = repairScheduledTransactions([legacy]);
    const spend = collectWeekVariableSpend({ bounds: getWeekBounds("2026-11-06"), throughDate: "2026-11-06",
      accounts: [account], transactions: repaired, purchases: [], cards: [], installments: [] });
    expect(spend.gastoSemana).toBe(0);
    expect(getCurrentBalance(account, repaired)).toBe(getCurrentBalance(account, [legacy]));
  });
});
