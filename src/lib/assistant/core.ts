// ─────────────────────────────────────────────────────────────────────────────
// API DO ASSISTENTE — núcleo puro (validação + aplicação no estado)
// Sem Firestore, sem rede: as rotas em src/app/api/assistant/* cuidam de auth,
// token e da transação de leitura/escrita no documento único do usuário.
// Saldo nunca é gravado aqui — só eventos (transações/compras), como no app.
// ─────────────────────────────────────────────────────────────────────────────

import {
  addMonths,
  endOfMonth,
  getCardLimitSummary,
  getCurrentBalance,
  getProjectedBalance,
} from "@/engine/financialEngine";
import {
  generateInstallments,
  generateSubscriptionInstallment,
  getCompetenceMonth,
} from "@/engine/invoiceEngine";
import type {
  Account,
  Budget,
  CardInstallment,
  CardPurchase,
  Category,
  CreditCard,
  Goal,
  Transaction,
} from "@/types/financial";
import { SEED_INTERNAL_TRANSFER_CATEGORY_ID } from "@/types/financial";

export interface AssistantState {
  accounts: Account[];
  transactions: Transaction[];
  cards: CreditCard[];
  purchases: CardPurchase[];
  installments: CardInstallment[];
  categories: Category[];
  budgets: Budget[];
  goals: Goal[];
}

export class AssistantApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): never {
  throw new AssistantApiError(400, "VALIDATION", message);
}

/** Dia civil em America/Sao_Paulo (o servidor da Vercel roda em UTC). */
export function todayInSaoPaulo(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function isValidDateString(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    badRequest(`${label} deve ser um objeto JSON.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  item: Record<string, unknown>,
  field: string,
  maxLength: number,
): string {
  const value = item[field];
  if (typeof value !== "string" || !value.trim()) {
    badRequest(`Campo obrigatório ausente ou vazio: ${field}.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    badRequest(`Campo ${field} excede ${maxLength} caracteres.`);
  }
  return trimmed;
}

function optionalString(
  item: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = item[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") badRequest(`Campo ${field} deve ser texto.`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    badRequest(`Campo ${field} excede ${maxLength} caracteres.`);
  }
  return trimmed || undefined;
}

function requiredAmount(item: Record<string, unknown>): number {
  const value = item.amount;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    badRequest("amount deve ser um número maior que zero (em reais, ex.: 123.45).");
  }
  if (value > 10_000_000) badRequest("amount acima do limite aceito pela API.");
  return Math.round(value * 100) / 100;
}

function requiredExternalId(item: Record<string, unknown>): string {
  const externalId = requiredString(item, "idempotencyKey", 128);
  if (externalId.length < 8 || !/^[A-Za-z0-9._:-]+$/.test(externalId)) {
    badRequest(
      "idempotencyKey deve ter de 8 a 128 caracteres (letras, números, . _ : -). " +
        "Reuse a mesma chave ao repetir uma chamada para não duplicar o lançamento.",
    );
  }
  return externalId;
}

function optionalDate(
  item: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = item[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (!isValidDateString(value)) {
    badRequest(`Campo ${field} deve ser uma data válida no formato YYYY-MM-DD.`);
  }
  return value;
}

function normalizeItems(input: unknown, wrapperKey: string): Record<string, unknown>[] {
  if (Array.isArray(input)) {
    if (input.length === 0) badRequest("Envie pelo menos um item.");
    if (input.length > 50) badRequest("Máximo de 50 itens por chamada.");
    return input.map((item, i) => asRecord(item, `${wrapperKey}[${i}]`));
  }
  const record = asRecord(input, "body");
  const wrapped = record[wrapperKey];
  if (wrapped !== undefined) return normalizeItems(wrapped, wrapperKey);
  return [record];
}

// ─── CONTEXTO (leitura) ──────────────────────────────────────────────────────

export function buildAssistantContext(state: AssistantState, referenceDate: string) {
  const referenceMonth = referenceDate.slice(0, 7);
  const projectedUntil = endOfMonth(referenceMonth);
  return {
    referenceDate,
    timezone: "America/Sao_Paulo",
    projectedUntil,
    accounts: state.accounts.map(account => ({
      id: account.id,
      name: account.name,
      type: account.type,
      active: account.active,
      currentBalance: getCurrentBalance(account, state.transactions, referenceDate),
      projectedBalance: getProjectedBalance(
        account,
        state.transactions,
        projectedUntil,
        state.cards,
        state.installments,
        state.purchases,
        referenceDate,
      ),
    })),
    cards: state.cards.map(card => {
      const summary = getCardLimitSummary(
        card,
        state.installments,
        state.purchases,
        referenceMonth,
      );
      return {
        id: card.id,
        name: card.name,
        lastDigits: card.lastDigits,
        brand: card.brand,
        active: card.active,
        closingDay: card.closingDay,
        dueDay: card.dueDay,
        paymentAccountId: card.paymentAccountId,
        totalLimit: summary.totalLimit,
        usedLimit: Math.round(summary.usedLimit * 100) / 100,
        availableLimit: Math.round(summary.availableLimit * 100) / 100,
        currentInvoiceAmount: Math.round(summary.currentInvoiceAmount * 100) / 100,
      };
    }),
    categories: state.categories.map(category => ({
      id: category.id,
      name: category.name,
      type: category.type,
      isSystem: category.isSystem === true,
      excludeFromReports: category.excludeFromReports === true,
    })),
    budgets: state.budgets,
    goals: state.goals.map(goal => ({
      id: goal.id,
      name: goal.name,
      targetAmount: goal.targetAmount,
      currentAmount: goal.currentAmount,
      deadline: goal.deadline,
      accountId: goal.accountId,
      completed: goal.completed,
    })),
    counts: {
      transactions: state.transactions.length,
      purchases: state.purchases.length,
      installments: state.installments.length,
    },
  };
}

// ─── TRANSAÇÕES EM CONTA ─────────────────────────────────────────────────────

export interface CreateTransactionsResult {
  created: Transaction[];
  duplicates: Transaction[];
}

export function buildAssistantTransactions(
  state: AssistantState,
  input: unknown,
  options: {
    today: string;
    nowIso: string;
    idForExternalId: (externalId: string) => string;
  },
): CreateTransactionsResult {
  const items = normalizeItems(input, "transactions");
  const created: Transaction[] = [];
  const duplicates: Transaction[] = [];
  const seenInBatch = new Set<string>();

  for (const item of items) {
    const externalId = requiredExternalId(item);
    const existing =
      state.transactions.find(t => t.source === "assistant" && t.externalId === externalId) ??
      created.find(t => t.externalId === externalId);
    if (existing) {
      duplicates.push(existing);
      continue;
    }
    if (seenInBatch.has(externalId)) {
      badRequest(`idempotencyKey repetida no mesmo lote: ${externalId}.`);
    }
    seenInBatch.add(externalId);

    const type = item.type;
    if (type !== "income" && type !== "expense" && type !== "transfer") {
      badRequest('type deve ser "income", "expense" ou "transfer".');
    }

    const accountId = requiredString(item, "accountId", 128);
    const account = state.accounts.find(a => a.id === accountId);
    if (!account) badRequest(`Conta não encontrada: ${accountId}. Consulte /api/assistant/context.`);
    if (!account.active) badRequest(`Conta inativa: ${account.name} (${accountId}).`);

    let transferToAccountId: string | undefined;
    if (type === "transfer") {
      transferToAccountId = requiredString(item, "transferToAccountId", 128);
      if (transferToAccountId === accountId) {
        badRequest("transferToAccountId deve ser diferente de accountId.");
      }
      const destination = state.accounts.find(a => a.id === transferToAccountId);
      if (!destination) badRequest(`Conta de destino não encontrada: ${transferToAccountId}.`);
      if (!destination.active) badRequest(`Conta de destino inativa: ${destination.name}.`);
    } else if (item.transferToAccountId !== undefined) {
      badRequest("transferToAccountId só é aceito quando type é \"transfer\".");
    }

    const categoryId =
      type === "transfer" && (item.categoryId === undefined || item.categoryId === "")
        ? SEED_INTERNAL_TRANSFER_CATEGORY_ID
        : requiredString(item, "categoryId", 128);
    const category = state.categories.find(c => c.id === categoryId);
    if (!category) badRequest(`Categoria não encontrada: ${categoryId}. Consulte /api/assistant/context.`);
    if (type !== "transfer") {
      if (category.isSystem) {
        badRequest(
          `Categoria de sistema não pode ser lançada pela API: ${category.name}. ` +
            "Pagamento de fatura e transferência interna têm fluxos próprios.",
        );
      }
      if (category.type !== type) {
        badRequest(
          `Categoria ${category.name} é de ${category.type === "income" ? "receita" : "despesa"}, ` +
            `mas o lançamento é ${type === "income" ? "receita" : "despesa"}.`,
        );
      }
    }

    const competenceDate =
      optionalDate(item, "competenceDate") ??
      optionalDate(item, "paymentDate") ??
      options.today;
    const paymentDate = optionalDate(item, "paymentDate") ?? competenceDate;

    const statusInput = item.status;
    if (
      statusInput !== undefined &&
      statusInput !== "paid" &&
      statusInput !== "pending" &&
      statusInput !== "overdue"
    ) {
      badRequest('status deve ser "paid", "pending" ou "overdue".');
    }
    const status =
      statusInput ?? (paymentDate <= options.today ? "paid" : "pending");

    const amount = requiredAmount(item);
    const isScheduled = item.isScheduled === true;

    created.push({
      id: options.idForExternalId(externalId),
      accountId,
      type,
      amount,
      description: requiredString(item, "description", 160),
      categoryId,
      competenceDate,
      paymentDate,
      status,
      isRecurring: false,
      origin: "import",
      ...(transferToAccountId ? { transferToAccountId } : {}),
      ...(optionalString(item, "notes", 500)
        ? { notes: optionalString(item, "notes", 500) }
        : {}),
      createdAt: options.nowIso,
      ...(isScheduled
        ? { isScheduled: true, scheduledAmount: amount, scheduledDueDate: paymentDate }
        : {}),
      source: "assistant",
      externalId,
    });
  }

  return { created, duplicates };
}

// ─── COMPRAS NO CARTÃO ───────────────────────────────────────────────────────

export interface CreateCardPurchasesResult {
  created: { purchase: CardPurchase; installments: CardInstallment[] }[];
  duplicates: CardPurchase[];
}

export function buildAssistantCardPurchases(
  state: AssistantState,
  input: unknown,
  options: {
    today: string;
    nowIso: string;
    idForExternalId: (externalId: string) => string;
  },
): CreateCardPurchasesResult {
  const items = normalizeItems(input, "purchases");
  const created: CreateCardPurchasesResult["created"] = [];
  const duplicates: CardPurchase[] = [];

  for (const item of items) {
    const externalId = requiredExternalId(item);
    const existing =
      state.purchases.find(p => p.source === "assistant" && p.externalId === externalId) ??
      created.find(c => c.purchase.externalId === externalId)?.purchase;
    if (existing) {
      duplicates.push(existing);
      continue;
    }

    const cardId = requiredString(item, "cardId", 128);
    const card = state.cards.find(c => c.id === cardId);
    if (!card) badRequest(`Cartão não encontrado: ${cardId}. Consulte /api/assistant/context.`);
    if (!card.active) badRequest(`Cartão inativo: ${card.name} (${cardId}).`);

    const categoryId = requiredString(item, "categoryId", 128);
    const category = state.categories.find(c => c.id === categoryId);
    if (!category) badRequest(`Categoria não encontrada: ${categoryId}. Consulte /api/assistant/context.`);
    if (category.isSystem || category.type !== "expense") {
      badRequest("Compra no cartão exige uma categoria de despesa que não seja de sistema.");
    }

    const totalInstallmentsInput = item.totalInstallments ?? 1;
    if (
      typeof totalInstallmentsInput !== "number" ||
      !Number.isInteger(totalInstallmentsInput) ||
      totalInstallmentsInput < 1 ||
      totalInstallmentsInput > 36
    ) {
      badRequest("totalInstallments deve ser um inteiro entre 1 e 36.");
    }
    const isSubscription = item.isSubscription === true;
    if (isSubscription && totalInstallmentsInput !== 1) {
      badRequest("Assinatura (isSubscription) deve ter totalInstallments igual a 1; o valor é o mensal.");
    }

    const purchase: CardPurchase = {
      id: options.idForExternalId(externalId),
      cardId,
      amount: requiredAmount(item),
      description: requiredString(item, "description", 160),
      categoryId,
      purchaseDate: optionalDate(item, "purchaseDate") ?? options.today,
      totalInstallments: totalInstallmentsInput,
      ...(isSubscription ? { isSubscription: true } : {}),
      ...(optionalString(item, "responsiblePerson", 80)
        ? { responsiblePerson: optionalString(item, "responsiblePerson", 80) }
        : {}),
      createdAt: options.nowIso,
      source: "assistant",
      externalId,
    };

    // Mesma geração de parcelas do app (AppContext ADD_PURCHASE):
    // compra normal parcela pela competência da fatura; assinatura pré-gera
    // 12 meses. Compra no cartão NÃO reduz saldo — só o pagamento da fatura.
    let installments: CardInstallment[];
    if (isSubscription) {
      const firstCompetence = getCompetenceMonth(purchase.purchaseDate, card.closingDay);
      installments = Array.from({ length: 12 }, (_, i) =>
        generateSubscriptionInstallment(purchase, card, addMonths(firstCompetence, i)),
      );
    } else {
      installments = generateInstallments(purchase, card, state.installments);
    }

    created.push({ purchase, installments });
  }

  return { created, duplicates };
}

export function updateAssistantCardPurchase(
  state: AssistantState,
  input: unknown,
): CardPurchase {
  const item = asRecord(input, "body");
  const id = requiredString(item, "id", 128);
  const existing = state.purchases.find(purchase => purchase.id === id);
  if (!existing) {
    throw new AssistantApiError(404, "NOT_FOUND", `Compra não encontrada: ${id}.`);
  }

  const updated: CardPurchase = { ...existing };
  let changed = false;

  if (item.description !== undefined) {
    updated.description = requiredString(item, "description", 160);
    changed = true;
  }
  if (item.categoryId !== undefined) {
    const categoryId = requiredString(item, "categoryId", 128);
    const category = state.categories.find(c => c.id === categoryId);
    if (!category) badRequest(`Categoria não encontrada: ${categoryId}. Consulte /api/assistant/context.`);
    if (category.isSystem || category.type !== "expense") {
      badRequest("Compra no cartão exige uma categoria de despesa que não seja de sistema.");
    }
    updated.categoryId = categoryId;
    changed = true;
  }
  if (item.responsiblePerson !== undefined) {
    const responsiblePerson = optionalString(item, "responsiblePerson", 80);
    if (responsiblePerson) {
      updated.responsiblePerson = responsiblePerson;
    } else {
      delete updated.responsiblePerson;
    }
    changed = true;
  }

  if (!changed) {
    badRequest("Envie ao menos um campo para atualizar: description, categoryId ou responsiblePerson.");
  }
  return updated;
}

// ─── LISTAGEM DE TRANSAÇÕES ──────────────────────────────────────────────────

export interface TransactionQuery {
  from?: string;
  to?: string;
  dateField: "paymentDate" | "competenceDate";
  accountId?: string;
  categoryId?: string;
  type?: string;
  status?: string;
  search?: string;
  limit: number;
}

export function parseTransactionQuery(params: URLSearchParams): TransactionQuery {
  const dateFieldParam = params.get("dateField") ?? "paymentDate";
  if (dateFieldParam !== "paymentDate" && dateFieldParam !== "competenceDate") {
    badRequest('dateField deve ser "paymentDate" ou "competenceDate".');
  }
  const from = params.get("from") ?? undefined;
  const to = params.get("to") ?? undefined;
  if (from !== undefined && !isValidDateString(from)) badRequest("from deve ser YYYY-MM-DD.");
  if (to !== undefined && !isValidDateString(to)) badRequest("to deve ser YYYY-MM-DD.");
  if (from && to && from > to) badRequest("from deve ser anterior ou igual a to.");

  const limitParam = params.get("limit");
  const limit = limitParam === null ? 100 : Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    badRequest("limit deve ser um inteiro entre 1 e 500.");
  }

  return {
    from,
    to,
    dateField: dateFieldParam,
    accountId: params.get("accountId") ?? undefined,
    categoryId: params.get("categoryId") ?? undefined,
    type: params.get("type") ?? undefined,
    status: params.get("status") ?? undefined,
    search: params.get("search")?.trim().toLowerCase() || undefined,
    limit,
  };
}

export function listAssistantTransactions(
  state: AssistantState,
  query: TransactionQuery,
): { transactions: Transaction[]; total: number } {
  const filtered = state.transactions
    .filter(t => {
      const date = t[query.dateField];
      if (query.from && date < query.from) return false;
      if (query.to && date > query.to) return false;
      if (query.accountId && t.accountId !== query.accountId) return false;
      if (query.categoryId && t.categoryId !== query.categoryId) return false;
      if (query.type && t.type !== query.type) return false;
      if (query.status && t.status !== query.status) return false;
      if (query.search && !t.description.toLowerCase().includes(query.search)) return false;
      return true;
    })
    .sort((a, b) =>
      b[query.dateField].localeCompare(a[query.dateField]) ||
      b.createdAt.localeCompare(a.createdAt),
    );
  return { transactions: filtered.slice(0, query.limit), total: filtered.length };
}
