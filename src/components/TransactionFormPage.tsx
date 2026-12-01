"use client";
import { useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useApp, newId } from "@/context/AppContext";
import type { Transaction } from "@/context/AppContext";
import type { RecurringFrequency } from "@/types/financial";
import { today } from "@/engine/financialEngine";
import { activePayments, isScheduledExpense, remainingScheduledAmount } from "@/engine/scheduledTransactions";
import { parsePtBrAmount } from "@/lib/invoiceImport/csvShared";
import { iconLabel } from "@/components/CategoryIcon";
import { RefreshCw } from "lucide-react";

function addFrequency(dateStr: string, freq: RecurringFrequency): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  switch (freq) {
    case "weekly": {
      const dt = new Date(y, m - 1, d + 7);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    }
    case "monthly": {
      const nm = m === 12 ? 1 : m + 1;
      const ny = m === 12 ? y + 1 : y;
      const lastDay = new Date(ny, nm, 0).getDate();
      return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
    }
    case "yearly": {
      const lastDay = new Date(y + 1, m, 0).getDate();
      return `${y + 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
    }
    default:
      return dateStr;
  }
}

interface Props {
  transaction?: Transaction;
}

export default function TransactionFormPage({ transaction }: Props) {
  const router = useRouter();
  const { state, dispatch } = useApp();
  const todayStr = today();

  const expenseCategories = state.categories.filter(c => c.type === "expense" && !c.isSystem);
  const incomeCategories  = state.categories.filter(c => c.type === "income" && !c.isSystem);
  const activeAccounts = useMemo(
    () => state.accounts.filter(a => a.active),
    [state.accounts],
  );

  const [txType, setTxType]   = useState<"income" | "expense">(transaction?.type === "income" ? "income" : "expense");
  const [description, setDesc]  = useState(transaction?.description ?? "");
  const [amount, setAmount]     = useState(transaction ? String(transaction.status !== "paid" ? remainingScheduledAmount(transaction) : transaction.amount) : "");
  const [partialPayment, setPartialPayment] = useState(false);
  const [scheduled, setScheduled] = useState(transaction ? isScheduledExpense(transaction) : false);
  const [accountId, setAccount] = useState(transaction?.accountId ?? "");
  const [categoryId, setCategory] = useState(transaction?.categoryId ?? "");
  const [competenceDate, setCompetence] = useState(transaction?.competenceDate ?? todayStr);
  const [paymentDate, setPayment]       = useState(transaction?.paymentDate ?? todayStr);
  const [status, setStatus] = useState<Transaction["status"]>(transaction?.status ?? "paid");
  const [notes, setNotes]   = useState(transaction?.notes ?? "");
  const [error, setError]   = useState("");
  const [isRecurring, setIsRecurring]           = useState(transaction?.isRecurring ?? false);
  const [recurringFrequency, setFrequency]      = useState<RecurringFrequency>("monthly");
  const [recurringEndDate, setRecurringEndDate] = useState("");

  const currentCategories = txType === "income" ? incomeCategories : expenseCategories;
  const resolvedCategoryId = currentCategories.some(category => category.id === categoryId) ? categoryId : currentCategories[0]?.id ?? "";
  const resolvedAccountId = activeAccounts.some(account => account.id === accountId) ? accountId : activeAccounts[0]?.id ?? "";

  function handleSave() {
    if (!description.trim()) return setError("Informe a descrição.");
    const amt = parsePtBrAmount(amount);
    if (amt === null || amt <= 0) return setError("Informe um valor válido.");
    if (!resolvedAccountId) return setError("Selecione uma conta.");
    if (resolvedAccountId !== accountId) setAccount(resolvedAccountId);
    setError("");

    const baseId = transaction?.id ?? newId();
    const now = new Date().toISOString();
    const recurring = isEdit ? transaction!.isRecurring : isRecurring;

    const baseTx: Transaction = {
      ...transaction,
      id: baseId,
      accountId: resolvedAccountId,
      type: txType,
      amount: amt,
      description: description.trim(),
      categoryId: resolvedCategoryId,
      competenceDate,
      paymentDate,
      status,
      isRecurring: recurring,
      recurringRuleId: transaction?.recurringRuleId,
      origin: transaction?.origin ?? "manual",
      notes: notes.trim() || undefined,
      createdAt: transaction?.createdAt ?? now,
      isScheduled: txType === "expense" && (scheduled || recurring || status !== "paid" || paymentDate > todayStr),
    };

    if (transaction && txType === "expense" && transaction.status !== "paid" && status === "paid") {
      if (partialPayment && amt >= remainingScheduledAmount(transaction)) {
        return setError("O pagamento parcial deve ser menor que o saldo pendente.");
      }
      // Editar dados e pagar são eventos distintos; o reducer guarda a previsão original.
      dispatch({ type: "UPD_TX", payload: { ...baseTx, amount: transaction.amount, status: transaction.status, paymentDate: transaction.paymentDate } });
      dispatch({ type: "PAY_TX", payload: {
        transactionId: transaction.id,
        payment: { id: newId(), amount: amt, paymentDate, accountId: resolvedAccountId },
        partial: partialPayment,
      } });
      router.back();
      return;
    }

    if (transaction?.payments && transaction.status !== "paid") {
      // O campo mostra o restante; o total da obrigação inclui as baixas anteriores.
      baseTx.amount = amt + activePayments(transaction).reduce((sum, payment) => sum + payment.amount, 0);
    }

    if (isEdit || !isRecurring) {
      dispatch({ type: isEdit ? "UPD_TX" : "ADD_TX", payload: baseTx });
    } else {
      const occurrences: Transaction[] = [baseTx];
      let prevComp = competenceDate;
      let prevPay  = paymentDate;
      for (let i = 1; i < 12; i++) {
        prevComp = addFrequency(prevComp, recurringFrequency);
        prevPay  = addFrequency(prevPay, recurringFrequency);
        if (recurringEndDate && prevPay > recurringEndDate) break;
        occurrences.push({
          ...baseTx,
          id: newId(),
          competenceDate: prevComp,
          paymentDate: prevPay,
          status: "pending",
          recurringRuleId: baseId,
          origin: "recurring",
        });
      }
      dispatch({ type: "BULK_ADD_TX", payload: occurrences });
    }

    router.back();
  }

  function handleDelete() {
    if (!transaction) return;
    if (!confirm("Excluir esta transação?")) return;
    dispatch({ type: "DEL_TX", payload: transaction.id });
    router.back();
  }

  const isEdit = !!transaction;

  return (
    <>
      {/* ── Sticky header ── */}
      <div style={{
        position: "sticky",
        top: 0,
        zIndex: 10,
        background: "var(--bg)",
        borderBottom: "1px solid var(--border)",
        display: "flex",
        alignItems: "center",
        gap: "4px",
        padding: "0 8px 0 4px",
        height: "60px",
        flexShrink: 0,
      }}>
        <button
          type="button"
          className="icon-btn ghost"
          onClick={() => router.back()}
          aria-label="Voltar"
          style={{ fontSize: "24px", flexShrink: 0 }}
        >‹</button>
        <span className="page-title" style={{ fontSize: "17px", flex: 1 }}>
          {isEdit ? "Editar transação" : "Nova transação"}
        </span>
        {isEdit && (
          <button
            type="button"
            className="chip-btn danger"
            onClick={handleDelete}
          >Excluir</button>
        )}
      </div>

      {/* ── Form ── */}
      <div style={{ padding: "20px 16px 140px" }}>

        {/* Tipo */}
        <div className="form-group">
          <label className="form-label">Tipo</label>
          <div className="type-toggle">
            <button
              type="button"
              className={`type-toggle-btn${txType === "expense" ? " active-expense" : ""}`}
              onClick={() => setTxType("expense")}
              style={{ touchAction: "manipulation" }}
            >↓ Despesa</button>
            <button
              type="button"
              className={`type-toggle-btn${txType === "income" ? " active-income" : ""}`}
              onClick={() => setTxType("income")}
              style={{ touchAction: "manipulation" }}
            >↑ Receita</button>
          </div>
        </div>

        {/* Valor */}
        <div className="form-group">
          <label className="form-label">Valor (R$)</label>
          <input
            className="form-input mono"
            type="text"
            inputMode="decimal"
            pattern="[0-9]*[.,]?[0-9]*"
            placeholder="0,00"
            value={amount}
            onChange={e => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            autoComplete="off"
            style={{ fontSize: "24px", letterSpacing: "0.02em" }}
          />
        </div>

        {/* Descrição */}
        <div className="form-group">
          <label className="form-label">Descrição</label>
          <input
            className="form-input"
            type="text"
            inputMode="text"
            placeholder="Ex: iFood, Salário, Aluguel..."
            value={description}
            onChange={e => setDesc(e.target.value)}
            autoComplete="off"
            autoCorrect="off"
          />
        </div>

        {/* Categoria */}
        <div className="form-group">
          <label className="form-label">Categoria</label>
          <select className="form-input" value={resolvedCategoryId} onChange={e => setCategory(e.target.value)}>
            {currentCategories.length === 0 && (
              <option value="">Nenhuma categoria</option>
            )}
            {currentCategories.map(c => (
              <option key={c.id} value={c.id}>{iconLabel(c.icon, c.name)}</option>
            ))}
          </select>
        </div>

        {/* Conta */}
        <div className="form-group">
          <label className="form-label">Conta</label>
          {activeAccounts.length === 0 ? (
            <p style={{ fontSize: "13px", color: "var(--red)", padding: "12px 0" }}>
              Nenhuma conta. <Link href="/contas" style={{ color: "var(--accent)" }}>Criar conta</Link>
            </p>
          ) : (
            <select className="form-input" value={resolvedAccountId} onChange={e => setAccount(e.target.value)}>
              {activeAccounts.map(a => (
                <option key={a.id} value={a.id}>{a.icon} {a.name}</option>
              ))}
            </select>
          )}
        </div>

        {/* Datas */}
        <div className="form-row">
          <div className="form-group" style={{ margin: 0 }}>
            <label className="form-label">Competência</label>
            <input className="form-input" type="date" value={competenceDate} onChange={e => setCompetence(e.target.value)} />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label className="form-label">Pagamento</label>
            <input className="form-input" type="date" value={paymentDate} onChange={e => setPayment(e.target.value)} />
          </div>
        </div>

        {/* Status */}
        <div className="form-group" style={{ marginTop: "4px" }}>
          <label className="form-label">Status</label>
          <div style={{ display: "flex", gap: "8px" }}>
            {([
              { key: "paid" as const,    label: txType === "income" ? "Recebido" : "Pago" },
              { key: "pending" as const, label: txType === "income" ? "A receber" : "A pagar" },
              { key: "overdue" as const, label: "Vencido", danger: true },
            ]).map(opt => (
              <button
                key={opt.key}
                type="button"
                className={`chip-btn grow${status === opt.key ? (opt.danger ? " danger" : " active") : ""}`}
                onClick={() => setStatus(opt.key)}
                style={{ minHeight: "48px" }}
              >{opt.label}</button>
            ))}
          </div>
        </div>

        {transaction && txType === "expense" && transaction.status !== "paid" && status === "paid" && (
          <div className="form-group">
            <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}>
              <input type="checkbox" checked={partialPayment} onChange={event => setPartialPayment(event.target.checked)} />
              Pagamento parcial — manter o restante a pagar
            </label>
          </div>
        )}
        {transaction && isScheduledExpense(transaction) && (
          <p style={{ color: "var(--text-3)", fontSize: 12, marginBottom: 12 }}>
            Conta programada: o pagamento não consome o orçamento variável.
          </p>
        )}
        {transaction?.payments && transaction.payments.length > 0 && (
          <div className="form-group">
            <span className="form-label">Histórico de pagamentos</span>
            {transaction.payments.map(payment => (
              <p key={payment.id} style={{ fontSize: 13, color: "var(--text-2)", marginTop: 6 }}>
                {payment.paymentDate.split("-").reverse().join("/")} · {payment.amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
                {payment.reversedAt ? " · Estornado" : " · Pago"}
                {!payment.reversedAt && <button type="button" className="chip-btn" style={{ marginLeft: 8 }} onClick={() => {
                  dispatch({ type: "REVERSE_TX_PAYMENT", payload: { transactionId: transaction.id, paymentId: payment.id, reversedAt: new Date().toISOString() } });
                  router.back();
                }}>Estornar</button>}
              </p>
            ))}
          </div>
        )}

        {/* Recorrência */}
        {txType === "expense" && status === "paid" && !transaction?.payments && !isRecurring && (
          <div className="form-group">
            <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}>
              <input type="checkbox" checked={scheduled} onChange={event => setScheduled(event.target.checked)} />
              Conta programada (já prevista)
            </label>
          </div>
        )}
        {!isEdit && (
          <div className="form-group">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: "44px" }}>
              <span className="form-label" style={{ marginBottom: 0, display: "flex", alignItems: "center", gap: "6px" }}>
                <RefreshCw size={11} strokeWidth={2} />
                Recorrente
              </span>
              <button
                type="button"
                onClick={() => setIsRecurring(v => !v)}
                style={{
                  width: "44px", height: "24px", borderRadius: "12px", flexShrink: 0,
                  background: isRecurring ? "var(--accent)" : "rgba(255,255,255,0.12)",
                  border: "none", cursor: "pointer", position: "relative",
                  transition: "background 0.2s",
                  touchAction: "manipulation", WebkitTapHighlightColor: "transparent",
                }}
              >
                <span style={{
                  position: "absolute", top: "2px",
                  left: isRecurring ? "22px" : "2px",
                  width: "20px", height: "20px", borderRadius: "50%",
                  background: "#fff", transition: "left 0.2s",
                }} />
              </button>
            </div>
            {isRecurring && (
              <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "12px" }}>
                <div>
                  <label className="form-label">Frequência</label>
                  <div style={{ display: "flex", gap: "8px" }}>
                    {([
                      { key: "monthly" as const, label: "Mensal"  },
                      { key: "weekly"  as const, label: "Semanal" },
                      { key: "yearly"  as const, label: "Anual"   },
                    ]).map(opt => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`chip-btn grow${recurringFrequency === opt.key ? " active" : ""}`}
                        onClick={() => setFrequency(opt.key)}
                        style={{ minHeight: "44px" }}
                      >{opt.label}</button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="form-label">Término (opcional)</label>
                  <input
                    className="form-input"
                    type="date"
                    value={recurringEndDate}
                    onChange={e => setRecurringEndDate(e.target.value)}
                  />
                </div>
                <p style={{ fontSize: "11px", color: "var(--text-3)", lineHeight: 1.5 }}>
                  Serão geradas até 12 ocorrências com status pendente.
                </p>
              </div>
            )}
          </div>
        )}

        {/* Observação */}
        <div className="form-group" style={{ marginBottom: 0 }}>
          <label className="form-label">Observação (opcional)</label>
          <input
            className="form-input"
            type="text"
            inputMode="text"
            placeholder="Notas adicionais..."
            value={notes}
            onChange={e => setNotes(e.target.value)}
            autoComplete="off"
          />
        </div>
      </div>

      {/* ── CTA fixo no fundo ── */}
      <div style={{
        position: "fixed",
        bottom: 0,
        left: 0,
        right: 0,
        zIndex: 50,
        background: "var(--bg)",
        borderTop: "1px solid var(--border)",
        padding: "12px 16px",
        paddingBottom: "calc(12px + env(safe-area-inset-bottom, 0px))",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}>
        {error && (
          <p style={{ color: "var(--red)", fontSize: "13px", fontWeight: 600, textAlign: "center" }}>{error}</p>
        )}
        <button
          type="button"
          className="btn-primary"
          onClick={handleSave}
          style={{ width: "100%", textAlign: "center", justifyContent: "center" }}
        >
          {isEdit ? "Salvar alterações" : "Adicionar transação"}
        </button>
      </div>
    </>
  );
}
