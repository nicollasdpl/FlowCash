import { NextRequest } from "next/server";
import {
  buildAssistantTransactions,
  listAssistantTransactions,
  parseTransactionQuery,
  todayInSaoPaulo,
} from "@/lib/assistant/core";
import {
  assistantErrorResponse,
  assistantJson,
  loadAssistantState,
  mutateAssistantState,
  readJsonBody,
  requireAssistantToken,
  transactionIdFor,
} from "@/lib/assistant/server";

export async function GET(req: NextRequest) {
  try {
    const { uid } = await requireAssistantToken(req, "read");
    const query = parseTransactionQuery(req.nextUrl.searchParams);
    const state = await loadAssistantState(uid);
    const { transactions, total } = listAssistantTransactions(state, query);
    return assistantJson({ ok: true, total, returned: transactions.length, transactions });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { uid } = await requireAssistantToken(req, "write");
    const body = await readJsonBody(req);
    const result = await mutateAssistantState(uid, state => {
      const built = buildAssistantTransactions(state, body, {
        today: todayInSaoPaulo(),
        nowIso: new Date().toISOString(),
        idForExternalId: externalId => transactionIdFor(uid, externalId),
      });
      return {
        patch:
          built.created.length > 0
            ? { transactions: [...built.created, ...state.transactions] }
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
