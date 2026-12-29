"use client";
import { useCallback, useEffect, useState } from "react";
import { Bot, Copy, KeyRound, Trash2 } from "lucide-react";
import { useApp } from "@/context/AppContext";

interface TokenStatus {
  active: boolean;
  scopes: string[];
  createdAt: string | null;
  lastUsedAt: string | null;
}

function formatDateTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function AssistantIntegrationCard() {
  const { user } = useApp();
  const [status, setStatus] = useState<TokenStatus | null>(null);
  const [allowWrite, setAllowWrite] = useState(true);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  const callApi = useCallback(
    async (method: "GET" | "POST" | "DELETE", body?: unknown) => {
      if (!user) throw new Error("Faça login para gerenciar a integração.");
      const idToken = await user.getIdToken();
      const res = await fetch("/api/assistant/token", {
        method,
        headers: {
          Authorization: `Bearer ${idToken}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error(
          typeof data.error === "string" ? data.error : "Falha na integração do assistente.",
        );
      }
      return data;
    },
    [user],
  );

  const refresh = useCallback(async () => {
    try {
      const data = await callApi("GET");
      setStatus({
        active: data.active === true,
        scopes: Array.isArray(data.scopes) ? (data.scopes as string[]) : [],
        createdAt: typeof data.createdAt === "string" ? data.createdAt : null,
        lastUsedAt: typeof data.lastUsedAt === "string" ? data.lastUsedAt : null,
      });
    } catch {
      // Sem status (ex.: servidor sem Admin SDK) o card continua utilizável
      // para tentar gerar; o erro aparece na ação.
      setStatus(null);
    }
  }, [callApi]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    callApi("GET")
      .then(data => {
        if (cancelled) return;
        setStatus({
          active: data.active === true,
          scopes: Array.isArray(data.scopes) ? (data.scopes as string[]) : [],
          createdAt: typeof data.createdAt === "string" ? data.createdAt : null,
          lastUsedAt: typeof data.lastUsedAt === "string" ? data.lastUsedAt : null,
        });
      })
      .catch(() => {
        if (!cancelled) setStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [user, callApi]);

  async function generate() {
    setBusy(true);
    setHint(null);
    setConfirmRevoke(false);
    try {
      const data = await callApi("POST", {
        scopes: allowWrite ? ["read", "write"] : ["read"],
      });
      setNewToken(typeof data.token === "string" ? data.token : null);
      await refresh();
    } catch (error) {
      setHint(error instanceof Error ? error.message : "Falha ao gerar o token.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    setHint(null);
    try {
      await callApi("DELETE");
      setNewToken(null);
      setConfirmRevoke(false);
      setHint("Token revogado. O assistente não acessa mais o FlowCash.");
      await refresh();
    } catch (error) {
      setHint(error instanceof Error ? error.message : "Falha ao revogar o token.");
    } finally {
      setBusy(false);
    }
  }

  async function copyToken() {
    if (!newToken) return;
    try {
      await navigator.clipboard.writeText(newToken);
      setHint("Token copiado. Cole no cofre seguro do assistente — não mande no chat.");
    } catch {
      setHint("Não consegui copiar automaticamente. Selecione o token e copie manualmente.");
    }
  }

  const createdLabel = formatDateTime(status?.createdAt ?? null);
  const lastUsedLabel = formatDateTime(status?.lastUsedAt ?? null);
  const canWrite = status?.scopes.includes("write") === true;

  return (
    <div className="soft-card" style={{ overflow: "hidden", marginBottom: "14px" }}>
      <div
        style={{
          padding: "13px 16px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          gap: "10px",
        }}
      >
        <Bot size={16} strokeWidth={1.5} color="var(--accent)" />
        <p className="section-heading" style={{ marginBottom: 0 }}>
          Assistente (API)
        </p>
      </div>

      <div style={{ padding: "16px" }}>
        <p style={{ fontSize: "13px", color: "var(--text-2)", lineHeight: 1.5, marginBottom: "12px" }}>
          Gere um token para o seu assistente consultar contas, cartões e lançamentos
          e — se você permitir — criar lançamentos e compras no cartão sem abrir o app.
          O token fica salvo no servidor só como hash e pode ser revogado a qualquer momento.
        </p>

        {status?.active && (
          <p style={{ fontSize: "12px", color: "var(--text-2)", lineHeight: 1.5, marginBottom: "12px" }}>
            Token ativo ({canWrite ? "leitura + escrita" : "somente leitura"})
            {createdLabel ? ` · criado em ${createdLabel}` : ""}
            {lastUsedLabel ? ` · último uso em ${lastUsedLabel}` : " · ainda não usado"}.
          </p>
        )}

        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            fontSize: "13px",
            color: "var(--text-1)",
            marginBottom: "12px",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={allowWrite}
            onChange={event => setAllowWrite(event.target.checked)}
            style={{ width: "18px", height: "18px", accentColor: "var(--accent)" }}
          />
          Permitir criar lançamentos e compras no cartão
        </label>

        {newToken && (
          <div
            style={{
              background: "var(--bg-input)",
              border: "1px solid var(--border-accent)",
              borderRadius: "var(--r-md)",
              padding: "12px",
              marginBottom: "12px",
            }}
          >
            <p style={{ fontSize: "12px", fontWeight: 700, color: "var(--text-1)", marginBottom: "6px" }}>
              Copie agora — ele não será exibido de novo
            </p>
            <code
              style={{
                display: "block",
                fontSize: "11px",
                color: "var(--text-2)",
                wordBreak: "break-all",
                lineHeight: 1.5,
                marginBottom: "10px",
              }}
            >
              {newToken}
            </code>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void copyToken()}
              style={{ width: "100%", justifyContent: "center", display: "flex", alignItems: "center", gap: "8px" }}
            >
              <Copy size={15} strokeWidth={1.5} />
              Copiar token
            </button>
          </div>
        )}

        <button
          type="button"
          className="btn-primary"
          disabled={busy || !user}
          onClick={() => void generate()}
          style={{ width: "100%", justifyContent: "center", display: "flex", alignItems: "center", gap: "8px" }}
        >
          <KeyRound size={15} strokeWidth={1.5} />
          {busy
            ? "Aguarde..."
            : status?.active
              ? "Gerar novo token (revoga o atual)"
              : "Gerar token do assistente"}
        </button>

        {status?.active && !confirmRevoke && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => setConfirmRevoke(true)}
            style={{
              width: "100%",
              justifyContent: "center",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              marginTop: "8px",
            }}
          >
            <Trash2 size={15} strokeWidth={1.5} />
            Revogar token
          </button>
        )}

        {confirmRevoke && (
          <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
            <button
              type="button"
              className="btn-danger"
              disabled={busy}
              onClick={() => void revoke()}
              style={{ flex: 1, justifyContent: "center" }}
            >
              Sim, revogar
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setConfirmRevoke(false)}
              style={{ flex: 1, justifyContent: "center" }}
            >
              Cancelar
            </button>
          </div>
        )}

        {hint && (
          <p style={{ fontSize: "11.5px", color: "var(--text-2)", lineHeight: 1.45, marginTop: "10px" }}>
            {hint}
          </p>
        )}
      </div>
    </div>
  );
}
