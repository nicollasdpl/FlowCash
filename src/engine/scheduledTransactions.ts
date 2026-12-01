import type { Transaction, TransactionPayment } from "@/types/financial";
import { SEED_INVOICE_PAYMENT_CATEGORY_ID } from "@/types/financial";

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Evidência temporal apenas para cadastros reais; backups antigos usam meia-noite sintética. */
function registeredInAdvance(tx: Transaction): boolean {
  if (!tx.createdAt?.includes("T") || /T00:00:00(?:\.000)?Z$/.test(tx.createdAt)) return false;
  if (Number.isNaN(Date.parse(tx.createdAt))) return false;
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(tx.createdAt));
  // O app antigo usava hoje em UTC. Exigir antecedência em ambos os fusos
  // evita tratar compras lançadas às 22h como contas do dia seguinte.
  const registeredDay = date > tx.createdAt.slice(0, 10) ? date : tx.createdAt.slice(0, 10);
  return registeredDay < tx.competenceDate || registeredDay < tx.paymentDate;
}

export function isScheduledExpense(tx: Transaction): boolean {
  if (tx.type !== "expense") return false;
  if (tx.origin === "invoice" || tx.categoryId === SEED_INVOICE_PAYMENT_CATEGORY_ID) return true;
  if (tx.isRecurring || tx.recurringRuleId || tx.origin === "recurring") return true;
  return tx.isScheduled ?? (tx.status !== "paid" || tx.scheduledAmount !== undefined || registeredInAdvance(tx));
}

/** Migração idempotente: somente metadados, sem inferir valores previstos antigos. */
export function repairScheduledTransactions(transactions: Transaction[]): Transaction[] {
  const roots = new Set(transactions.map(tx => tx.recurringRuleId).filter(Boolean));
  let changed = false;
  const repaired = transactions.map(tx => {
    if (tx.type !== "expense" || tx.isScheduled !== undefined) return tx;
    if (tx.origin === "invoice" || tx.categoryId === SEED_INVOICE_PAYMENT_CATEGORY_ID) return tx;
    if (!roots.has(tx.id) && !isScheduledExpense(tx)) return tx;
    changed = true;
    return { ...tx, isScheduled: true,
      ...(tx.status !== "paid" ? { scheduledAmount: tx.amount, scheduledDueDate: tx.paymentDate } : {}),
    };
  });
  return changed ? repaired : transactions;
}

export function activePayments(tx: Transaction): TransactionPayment[] {
  return (tx.payments ?? []).filter(payment => !payment.reversedAt);
}

export function remainingScheduledAmount(tx: Transaction): number {
  if (tx.status === "paid") return 0;
  return money(Math.max(0, tx.amount - activePayments(tx).reduce((sum, payment) => sum + payment.amount, 0)));
}

/** Expande obrigação em eventos de caixa + somente seu saldo pendente, sem duplicação. */
export function transactionEvents(transactions: Transaction[]): Transaction[] {
  return transactions.flatMap(tx => {
    if (!tx.payments) return [tx];
    const event = { ...tx, payments: undefined };
    const paid = activePayments(tx).map(payment => ({
      ...event, id: `${tx.id}:${payment.id}`, amount: payment.amount,
      accountId: payment.accountId, paymentDate: payment.paymentDate, status: "paid" as const,
    }));
    const remaining = remainingScheduledAmount(tx);
    return remaining > 0 ? [...paid, { ...event, amount: remaining }] : paid;
  });
}

export function payScheduledTransaction(
  tx: Transaction, payment: TransactionPayment, partial = false,
): Transaction {
  if (tx.payments?.some(item => item.id === payment.id)) return tx;
  if (tx.type !== "expense" || tx.status === "paid") throw new Error("A obrigação não está pendente.");
  if (!Number.isFinite(payment.amount) || money(payment.amount) <= 0) throw new Error("Valor de pagamento inválido.");
  if (partial && money(payment.amount) >= remainingScheduledAmount(tx)) {
    throw new Error("O pagamento parcial deve ser menor que o saldo pendente.");
  }
  const payments = [...(tx.payments ?? []), { ...payment, amount: money(payment.amount) }];
  return {
    ...tx, isScheduled: true,
    scheduledAmount: tx.scheduledAmount ?? tx.amount,
    scheduledDueDate: tx.scheduledDueDate ?? tx.paymentDate,
    payments,
    amount: partial ? tx.amount : money(payments.filter(p => !p.reversedAt).reduce((sum, p) => sum + p.amount, 0)),
    status: partial ? tx.status : "paid",
    paymentDate: partial ? tx.paymentDate : payment.paymentDate,
  };
}

export function reverseScheduledPayment(tx: Transaction, paymentId: string, reversedAt: string): Transaction {
  if (!activePayments(tx).some(payment => payment.id === paymentId)) return tx;
  return {
    ...tx, status: "pending", amount: tx.scheduledAmount ?? tx.amount,
    paymentDate: tx.scheduledDueDate ?? tx.paymentDate,
    payments: tx.payments!.map(payment => payment.id === paymentId ? { ...payment, reversedAt } : payment),
  };
}

/** Guarda comum a formulário, dashboard e copiloto. */
export function updateScheduledTransaction(previous: Transaction, next: Transaction, at: string): Transaction {
  if (previous.origin === "invoice" || previous.categoryId === SEED_INVOICE_PAYMENT_CATEGORY_ID) return next;
  if (!isScheduledExpense(previous)) return next;
  let updated: Transaction = { ...next, isScheduled: true,
    isRecurring: previous.isRecurring, recurringRuleId: previous.recurringRuleId, origin: previous.origin,
    scheduledAmount: previous.scheduledAmount ?? (previous.status !== "paid" ? previous.amount : next.amount),
    scheduledDueDate: previous.scheduledDueDate ?? previous.paymentDate,
    payments: previous.payments,
  };
  if (previous.status !== "paid" && next.status === "paid") {
    return payScheduledTransaction({ ...updated, amount: previous.amount, status: previous.status, paymentDate: previous.paymentDate }, {
      // UPD_TX edita o total da obrigação; PAY_TX recebe o valor de uma baixa.
      id: at, amount: money(next.amount - activePayments(previous).reduce((sum, payment) => sum + payment.amount, 0)),
      paymentDate: next.paymentDate, accountId: next.accountId,
    });
  }
  if (previous.status === "paid" && next.status !== "paid") {
    if (!updated.payments) updated = { ...updated, payments: [{ id: `legacy:${previous.id}`, amount: previous.amount, accountId: previous.accountId, paymentDate: previous.paymentDate }] };
    for (const payment of activePayments(updated)) updated = reverseScheduledPayment(updated, payment.id, at);
    return { ...updated, status: next.status };
  }
  if (previous.status === "paid" && (next.amount !== previous.amount || next.paymentDate !== previous.paymentDate || next.accountId !== previous.accountId)) {
    if (!updated.payments) updated = { ...updated, payments: [{ id: `legacy:${previous.id}`, amount: previous.amount, accountId: previous.accountId, paymentDate: previous.paymentDate }] };
    for (const payment of activePayments(updated)) updated = reverseScheduledPayment(updated, payment.id, at);
    return payScheduledTransaction(updated, { id: at, amount: next.amount, paymentDate: next.paymentDate, accountId: next.accountId });
  }
  if (previous.status !== "paid" && next.status !== "paid") {
    updated = { ...updated, scheduledAmount: next.amount, scheduledDueDate: next.paymentDate };
  }
  return updated;
}
