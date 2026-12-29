import { NextRequest } from "next/server";
import { verifyUid } from "@/lib/auth/verifyUid";
import { AssistantApiError } from "@/lib/assistant/core";
import {
  assistantErrorResponse,
  assistantJson,
  createAssistantToken,
  getAssistantTokenInfo,
  readJsonBody,
  revokeAssistantTokens,
  type AssistantScope,
} from "@/lib/assistant/server";

// Gerenciamento do token pelo próprio usuário logado (Firebase ID token).
// O token do assistente em si NÃO é aceito aqui — só a sessão do app.

async function requireUser(req: NextRequest): Promise<string> {
  const uid = await verifyUid(req);
  if (!uid) {
    throw new AssistantApiError(401, "UNAUTHORIZED", "Sessão expirada. Faça login novamente.");
  }
  return uid;
}

export async function GET(req: NextRequest) {
  try {
    const uid = await requireUser(req);
    const info = await getAssistantTokenInfo(uid);
    return assistantJson({
      ok: true,
      active: info !== null,
      scopes: info?.scopes ?? [],
      createdAt: info?.createdAt ?? null,
      lastUsedAt: info?.lastUsedAt ?? null,
    });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const uid = await requireUser(req);
    const body = (await readJsonBody(req).catch(() => ({}))) as {
      scopes?: unknown;
    };
    let scopes: AssistantScope[] = ["read", "write"];
    if (body.scopes !== undefined) {
      if (
        !Array.isArray(body.scopes) ||
        body.scopes.length === 0 ||
        body.scopes.some(scope => scope !== "read" && scope !== "write")
      ) {
        throw new AssistantApiError(
          400,
          "VALIDATION",
          'scopes deve ser uma lista contendo "read" e/ou "write".',
        );
      }
      scopes = Array.from(new Set(body.scopes as AssistantScope[]));
      if (!scopes.includes("read")) scopes.unshift("read");
    }
    const created = await createAssistantToken(uid, scopes);
    return assistantJson({
      ok: true,
      token: created.token,
      scopes: created.scopes,
      warning:
        "Copie o token agora: ele não será exibido de novo. Gerar outro revoga este.",
    });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const uid = await requireUser(req);
    const revoked = await revokeAssistantTokens(uid);
    return assistantJson({ ok: true, revoked });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
