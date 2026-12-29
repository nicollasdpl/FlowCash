import { NextRequest } from "next/server";
import { buildAssistantContext, todayInSaoPaulo } from "@/lib/assistant/core";
import {
  assistantErrorResponse,
  assistantJson,
  loadAssistantState,
  requireAssistantToken,
} from "@/lib/assistant/server";

export async function GET(req: NextRequest) {
  try {
    const { uid, scopes } = await requireAssistantToken(req, "read");
    const state = await loadAssistantState(uid);
    return assistantJson({
      ok: true,
      scopes,
      ...buildAssistantContext(state, todayInSaoPaulo()),
    });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
