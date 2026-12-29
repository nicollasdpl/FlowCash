// ─────────────────────────────────────────────────────────────────────────────
// API DO ASSISTENTE — lado servidor (token + Firestore via Admin SDK)
// O token em texto puro NUNCA é gravado: o documento é assistantTokens/{sha256}.
// Escrita no estado usa transação de leitura-modificação-escrita sobre o
// documento único users/{uid}/app/state, preservando todos os campos.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import {
  AssistantApiError,
  type AssistantState,
} from "./core";

export type AssistantScope = "read" | "write";

export interface AssistantTokenInfo {
  uid: string;
  scopes: AssistantScope[];
  createdAt: string | null;
  lastUsedAt: string | null;
}

const TOKEN_PREFIX = "fc_live_";

export function hashAssistantToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function deterministicId(prefix: string, uid: string, externalId: string): string {
  const hash = createHash("sha256")
    .update(`${uid}:${externalId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${prefix}_${hash}`;
}

export function transactionIdFor(uid: string, externalId: string): string {
  return deterministicId("assistant_tx", uid, externalId);
}

export function purchaseIdFor(uid: string, externalId: string): string {
  return deterministicId("assistant_purchase", uid, externalId);
}

function toIso(value: unknown): string | null {
  if (value && typeof value === "object" && "toDate" in value) {
    const date = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return typeof value === "string" ? value : null;
}

function normalizeScopes(value: unknown): AssistantScope[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (scope): scope is AssistantScope => scope === "read" || scope === "write",
  );
}

/**
 * Gera um token novo para o usuário, revogando os anteriores (um token ativo
 * por usuário mantém a revogação simples e previsível).
 */
export async function createAssistantToken(
  uid: string,
  scopes: AssistantScope[],
): Promise<{ token: string; scopes: AssistantScope[] }> {
  const db = adminDb();
  const previous = await db
    .collection("assistantTokens")
    .where("uid", "==", uid)
    .get();

  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const batch = db.batch();
  for (const doc of previous.docs) batch.delete(doc.ref);
  batch.set(db.doc(`assistantTokens/${hashAssistantToken(token)}`), {
    uid,
    scopes,
    createdAt: FieldValue.serverTimestamp(),
    lastUsedAt: null,
  });
  await batch.commit();
  return { token, scopes };
}

export async function getAssistantTokenInfo(
  uid: string,
): Promise<AssistantTokenInfo | null> {
  const snap = await adminDb()
    .collection("assistantTokens")
    .where("uid", "==", uid)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const data = snap.docs[0].data();
  return {
    uid,
    scopes: normalizeScopes(data.scopes),
    createdAt: toIso(data.createdAt),
    lastUsedAt: toIso(data.lastUsedAt),
  };
}

export async function revokeAssistantTokens(uid: string): Promise<number> {
  const db = adminDb();
  const snap = await db.collection("assistantTokens").where("uid", "==", uid).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  for (const doc of snap.docs) batch.delete(doc.ref);
  await batch.commit();
  return snap.size;
}

/** Autentica pelo token do assistente (Authorization: Bearer fc_live_…). */
export async function requireAssistantToken(
  req: NextRequest,
  requiredScope: AssistantScope,
): Promise<AssistantTokenInfo> {
  const header = req.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) {
    throw new AssistantApiError(401, "UNAUTHORIZED", "Token do assistente ausente.");
  }
  const token = header.slice(7).trim();
  if (!token.startsWith(TOKEN_PREFIX)) {
    throw new AssistantApiError(401, "UNAUTHORIZED", "Token do assistente inválido.");
  }

  const ref = adminDb().doc(`assistantTokens/${hashAssistantToken(token)}`);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new AssistantApiError(
      401,
      "UNAUTHORIZED",
      "Token do assistente inválido ou revogado. Gere um novo em Configurações.",
    );
  }
  const data = snap.data() ?? {};
  const uid = typeof data.uid === "string" ? data.uid : "";
  const scopes = normalizeScopes(data.scopes);
  if (!uid) {
    throw new AssistantApiError(401, "UNAUTHORIZED", "Token do assistente inválido.");
  }
  if (!scopes.includes(requiredScope)) {
    throw new AssistantApiError(
      403,
      "FORBIDDEN",
      requiredScope === "write"
        ? "Este token é somente leitura. Gere um token com permissão de escrita em Configurações."
        : "Este token não tem permissão de leitura.",
    );
  }

  // Auditoria leve; falha aqui não pode derrubar a chamada principal.
  void ref
    .update({ lastUsedAt: FieldValue.serverTimestamp() })
    .catch(() => undefined);

  return {
    uid,
    scopes,
    createdAt: toIso(data.createdAt),
    lastUsedAt: toIso(data.lastUsedAt),
  };
}

function normalizeState(data: Record<string, unknown> | undefined): AssistantState {
  const list = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  return {
    accounts: list(data?.accounts),
    transactions: list(data?.transactions),
    cards: list(data?.cards),
    purchases: list(data?.purchases),
    installments: list(data?.installments),
    categories: list(data?.categories),
    budgets: list(data?.budgets),
    goals: list(data?.goals),
  };
}

export async function loadAssistantState(uid: string): Promise<AssistantState> {
  const snap = await adminDb().doc(`users/${uid}/app/state`).get();
  if (!snap.exists) {
    throw new AssistantApiError(
      404,
      "STATE_NOT_FOUND",
      "Estado do FlowCash não encontrado para este usuário. Abra o app logado e tente de novo.",
    );
  }
  return normalizeState(snap.data());
}

/**
 * Aplica uma mutação no estado dentro de uma transação do Firestore.
 * O callback recebe o estado normalizado e devolve os campos alterados;
 * todos os demais campos do documento são preservados.
 */
export async function mutateAssistantState<T>(
  uid: string,
  mutate: (state: AssistantState) => { patch: Partial<AssistantState>; result: T },
): Promise<T> {
  const db = adminDb();
  const ref = db.doc(`users/${uid}/app/state`);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new AssistantApiError(
        404,
        "STATE_NOT_FOUND",
        "Estado do FlowCash não encontrado para este usuário. Abra o app logado e tente de novo.",
      );
    }
    const { patch, result } = mutate(normalizeState(snap.data()));
    if (Object.keys(patch).length > 0) {
      tx.update(ref, {
        ...patch,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return result;
  });
}

export function assistantErrorResponse(error: unknown): NextResponse {
  if (error instanceof AssistantApiError) {
    return NextResponse.json(
      { ok: false, code: error.code, error: error.message },
      { status: error.status, headers: { "Cache-Control": "no-store" } },
    );
  }
  console.error("[assistant-api]", error);
  const message =
    error instanceof Error && error.message.includes("FIREBASE_SERVICE_ACCOUNT_JSON")
      ? "Configuração do servidor incompleta (FIREBASE_SERVICE_ACCOUNT_JSON)."
      : "Erro interno na API do assistente.";
  return NextResponse.json(
    { ok: false, code: "INTERNAL", error: message },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}

export function assistantJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function readJsonBody(req: NextRequest): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new AssistantApiError(400, "VALIDATION", "JSON inválido.");
  }
}
