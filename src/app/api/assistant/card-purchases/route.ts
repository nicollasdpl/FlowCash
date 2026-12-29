import { NextRequest } from "next/server";
import {
  buildAssistantCardPurchases,
  todayInSaoPaulo,
  updateAssistantCardPurchase,
} from "@/lib/assistant/core";
import {
  assistantErrorResponse,
  assistantJson,
  loadAssistantState,
  mutateAssistantState,
  purchaseIdFor,
  readJsonBody,
  requireAssistantToken,
} from "@/lib/assistant/server";

export async function GET(req: NextRequest) {
  try {
    const { uid } = await requireAssistantToken(req, "read");
    const state = await loadAssistantState(uid);
    const cardId = req.nextUrl.searchParams.get("cardId") ?? undefined;
    const purchases = state.purchases
      .filter(purchase => !cardId || purchase.cardId === cardId)
      .sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate))
      .slice(0, 200)
      .map(purchase => ({
        ...purchase,
        installments: state.installments
          .filter(installment => installment.purchaseId === purchase.id)
          .sort((a, b) => a.competenceMonth.localeCompare(b.competenceMonth)),
      }));
    return assistantJson({ ok: true, returned: purchases.length, purchases });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { uid } = await requireAssistantToken(req, "write");
    const body = await readJsonBody(req);
    const result = await mutateAssistantState(uid, state => {
      const built = buildAssistantCardPurchases(state, body, {
        today: todayInSaoPaulo(),
        nowIso: new Date().toISOString(),
        idForExternalId: externalId => purchaseIdFor(uid, externalId),
      });
      const newInstallments = built.created.flatMap(item => item.installments);
      return {
        patch:
          built.created.length > 0
            ? {
                purchases: [
                  ...built.created.map(item => item.purchase),
                  ...state.purchases,
                ],
                installments: [...state.installments, ...newInstallments],
              }
            : {},
        result: built,
      };
    });
    return assistantJson(
      {
        ok: true,
        created: result.created,
        duplicates: result.duplicates,
        createdCount: result.created.length,
        duplicateCount: result.duplicates.length,
      },
      result.created.length > 0 ? 201 : 200,
    );
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { uid } = await requireAssistantToken(req, "write");
    const body = await readJsonBody(req);
    const result = await mutateAssistantState(uid, state => {
      const updated = updateAssistantCardPurchase(state, body);
      return {
        patch: {
          purchases: state.purchases.map(purchase =>
            purchase.id === updated.id ? updated : purchase,
          ),
        },
        result: updated,
      };
    });
    return assistantJson({ ok: true, purchase: result });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
