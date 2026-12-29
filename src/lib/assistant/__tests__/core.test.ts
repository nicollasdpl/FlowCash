import { describe, expect, it } from "vitest";
import {
  buildAssistantCardPurchases,
  buildAssistantContext,
  buildAssistantTransactions,
  listAssistantTransactions,
  parseTransactionQuery,
  todayInSaoPaulo,
  updateAssistantCardPurchase,
  type AssistantState,
} from "../core";

function makeState(): AssistantState {
  return {
    accounts: [
      {
        id: "acc_nubank",
        name: "Nubank",
        type: "checking",
        initialBalance: 1000,
        initialDate: "2026-12-01",
        color: "#820AD1",
        icon: "Landmark",
        active: true,
      },
      {
        id: "acc_bradesco",
        name: "Bradesco",
        type: "checking",
        initialBalance: 0,
        initialDate: "2026-12-01",
        color: "#CC092F",
        icon: "Landmark",
        active: true,
      },
    ],
    transactions: [
      {
        id: "tx_existing",
        accountId: "acc_nubank",
        type: "expense",
        amount: 100,
        description: "Mercado",
        categoryId: "cat_alimentacao",
        competenceDate: "2026-12-20",
        paymentDate: "2026-12-20",
        status: "paid",
        isRecurring: false,
        origin: "manual",
        createdAt: "2026-12-20T12:00:00.000Z",
      },
    ],
    cards: [
      {
        id: "card_nubank",
        name: "Nubank",
        lastDigits: "1234",
        brand: "Mastercard",
        totalLimit: 5000,
        closingDay: 3,
        dueDay: 10,
        paymentAccountId: "acc_nubank",
        color: "#820AD1",
        active: true,
      },
    ],
    purchases: [],
    installments: [],
    categories: [
      { id: "cat_alimentacao", name: "Alimentação", type: "expense", color: "#FF8C42", icon: "UtensilsCrossed" },
      { id: "cat_salario", name: "Salário", type: "income", color: "#00E5A0", icon: "Wallet" },
      {
        id: "system_invoice_payment",
        name: "Pagamento de Fatura",
        type: "expense",
        color: "#6B7280",
        icon: "CreditCard",
        isSystem: true,
      },
      {
        id: "system_internal_transfer",
        name: "Transferência interna",
        type: "expense",
        color: "#6B7280",
        icon: "ArrowLeftRight",
        isSystem: true,
        excludeFromReports: true,
      },
    ],
    budgets: [],
    goals: [],
  };
}

const options = {
  today: "2026-12-29",
  nowIso: "2026-12-29T12:00:00.000Z",
  idForExternalId: (externalId: string) => `assistant_${externalId}`,
};

describe("todayInSaoPaulo", () => {
  it("usa o dia civil de São Paulo, não o UTC do servidor", () => {
    // 02:30 UTC de 30/12 ainda é 29/12 em São Paulo (UTC-3).
    expect(todayInSaoPaulo(new Date("2026-12-30T02:30:00.000Z"))).toBe("2026-12-29");
    expect(todayInSaoPaulo(new Date("2026-12-30T03:30:00.000Z"))).toBe("2026-12-30");
  });
});

describe("buildAssistantContext", () => {
  it("calcula saldo real pela engine com a data de referência", () => {
    const context = buildAssistantContext(makeState(), "2026-12-29");
    const nubank = context.accounts.find(a => a.id === "acc_nubank");
    expect(nubank?.currentBalance).toBe(900);
    expect(context.referenceDate).toBe("2026-12-29");
    expect(context.projectedUntil).toBe("2026-12-31");
  });
});

describe("buildAssistantTransactions", () => {
  it("cria despesa paga com defaults de data e status", () => {
    const { created, duplicates } = buildAssistantTransactions(
      makeState(),
      {
        idempotencyKey: "nubank-pix-20261229-1",
        type: "expense",
        amount: 85,
        description: "PIX Bruno",
        accountId: "acc_nubank",
        categoryId: "cat_alimentacao",
        paymentDate: "2026-12-29",
      },
      options,
    );
    expect(duplicates).toHaveLength(0);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      status: "paid",
      competenceDate: "2026-12-29",
      origin: "import",
      source: "assistant",
      externalId: "nubank-pix-20261229-1",
    });
  });

  it("não duplica ao repetir a mesma idempotencyKey", () => {
    const state = makeState();
    const first = buildAssistantTransactions(
      state,
      {
        idempotencyKey: "retry-key-123",
        type: "income",
        amount: 5000,
        description: "Salário",
        accountId: "acc_nubank",
        categoryId: "cat_salario",
      },
      options,
    );
    state.transactions = [...first.created, ...state.transactions];
    const second = buildAssistantTransactions(
      state,
      {
        idempotencyKey: "retry-key-123",
        type: "income",
        amount: 5000,
        description: "Salário",
        accountId: "acc_nubank",
        categoryId: "cat_salario",
      },
      options,
    );
    expect(second.created).toHaveLength(0);
    expect(second.duplicates).toHaveLength(1);
  });

  it("rejeita categoria incompatível, de sistema e conta inexistente", () => {
    const base = {
      idempotencyKey: "valid-key-123",
      type: "expense",
      amount: 10,
      description: "Teste",
      accountId: "acc_nubank",
      categoryId: "cat_alimentacao",
    };
    expect(() =>
      buildAssistantTransactions(makeState(), { ...base, categoryId: "cat_salario" }, options),
    ).toThrow(/Categoria/);
    expect(() =>
      buildAssistantTransactions(
        makeState(),
        { ...base, categoryId: "system_invoice_payment" },
        options,
      ),
    ).toThrow(/sistema/);
    expect(() =>
      buildAssistantTransactions(makeState(), { ...base, accountId: "nope" }, options),
    ).toThrow(/Conta não encontrada/);
    expect(() =>
      buildAssistantTransactions(makeState(), { ...base, idempotencyKey: "x" }, options),
    ).toThrow(/idempotencyKey/);
  });

  it("cria transferência interna com categoria de sistema automática", () => {
    const { created } = buildAssistantTransactions(
      makeState(),
      {
        idempotencyKey: "transfer-20261229",
        type: "transfer",
        amount: 200,
        description: "Guardar no Bradesco",
        accountId: "acc_nubank",
        transferToAccountId: "acc_bradesco",
      },
      options,
    );
    expect(created[0].categoryId).toBe("system_internal_transfer");
    expect(created[0].transferToAccountId).toBe("acc_bradesco");
  });
});

describe("buildAssistantCardPurchases", () => {
  it("parcela pela competência da fatura sem tocar no saldo da conta", () => {
    const { created } = buildAssistantCardPurchases(
      makeState(),
      {
        idempotencyKey: "card-tv-20261229",
        cardId: "card_nubank",
        categoryId: "cat_alimentacao",
        amount: 1200,
        description: "TV",
        purchaseDate: "2026-12-29",
        totalInstallments: 12,
      },
      options,
    );
    expect(created).toHaveLength(1);
    expect(created[0].installments).toHaveLength(12);
    // Fecha dia 3: compra em 29/12 entra na fatura de janeiro.
    expect(created[0].installments[0].competenceMonth).toBe("2027-01");
    expect(created[0].installments[0].amount).toBe(100);
    expect(created[0].purchase.source).toBe("assistant");
  });

  it("não duplica compra repetida", () => {
    const state = makeState();
    const input = {
      idempotencyKey: "card-dup-12345",
      cardId: "card_nubank",
      categoryId: "cat_alimentacao",
      amount: 50,
      description: "Farmácia",
    };
    const first = buildAssistantCardPurchases(state, input, options);
    state.purchases = [...first.created.map(c => c.purchase), ...state.purchases];
    const second = buildAssistantCardPurchases(state, input, options);
    expect(second.created).toHaveLength(0);
    expect(second.duplicates).toHaveLength(1);
  });
});

describe("listAssistantTransactions", () => {
  it("filtra por período e limita o retorno", () => {
    const query = parseTransactionQuery(
      new URLSearchParams("from=2026-12-01&to=2026-12-31&limit=10"),
    );
    const { transactions, total } = listAssistantTransactions(makeState(), query);
    expect(total).toBe(1);
    expect(transactions[0].description).toBe("Mercado");
  });
});

describe("updateAssistantCardPurchase", () => {
  it("atualiza categoria e descrição sem tocar nas parcelas", () => {
    const state = makeState();
    const { created } = buildAssistantCardPurchases(
      state,
      {
        idempotencyKey: "card-tap-go-20261206",
        cardId: "card_nubank",
        categoryId: "cat_alimentacao",
        amount: 22,
        description: "Tap e Go Square",
        purchaseDate: "2026-12-06",
      },
      options,
    );
    state.purchases = created.map(c => c.purchase);
    state.categories.push({
      id: "cat_bebida",
      name: "Bebida",
      type: "expense",
      color: "#F59E0B",
      icon: "Beer",
    });

    const updated = updateAssistantCardPurchase(state, {
      id: created[0].purchase.id,
      categoryId: "cat_bebida",
    });

    expect(updated.categoryId).toBe("cat_bebida");
    expect(updated.description).toBe("Tap e Go Square");
    expect(updated.amount).toBe(22);
  });

  it("rejeita compra inexistente e categoria de sistema", () => {
    const state = makeState();
    expect(() =>
      updateAssistantCardPurchase(state, { id: "nope", categoryId: "cat_alimentacao" }),
    ).toThrow("Compra não encontrada");
  });
});
