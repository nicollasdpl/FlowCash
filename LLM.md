# FlowCash — briefing para IAs

Leia este arquivo **antes** de alterar código. É a fonte de verdade do produto, do domínio financeiro e das convenções. Não invente regras de saldo, fatura ou relatório que não estejam aqui ou no código citado.

App pessoal de finanças (PWA) do Nicollas. UI e copy em **pt-BR**. Repositório: `https://github.com/nicollasdpl/FlowCash`. Produção Vercel: `https://flowcash-rho.vercel.app`. Firebase project: `flowcash-39f72`.

## O que é

Contas bancárias, transações, cartões de crédito (fatura ≠ conta), orçamentos, metas, relatórios, import de fatura (PDF Bradesco / CSV Nubank), copiloto (Gemini) e push FCM.

**Princípio:** saldo é **consequência** de eventos. Nunca gravar saldo derivado no Firestore. Recalcular com funções puras em `src/engine/`.

## Stack

- Next.js 16 App Router (`src/app/`), React 19, TypeScript, Tailwind 4
- Estado cliente: `src/context/AppContext.tsx` (reducer + sync Firestore)
- Auth: Google via Firebase Auth
- Dados: um documento `users/{uid}/app/state` (estado inteiro do app)
- IA: `src/app/api/ai/route.ts` → `gemini-flash-lite-latest`
- Testes: Vitest (`npm test`)
- Deploy: Vercel (Hobby) + Firebase Functions/Scheduler para cron de push

Next.js desta versão **não** é o da sua memória de treino. Consulte `node_modules/next/dist/docs/` e `AGENTS.md` antes de APIs novas.

## Mapa de pastas

| Caminho | Função |
|---|---|
| `src/types/financial.ts` | Tipos e IDs de categorias de sistema |
| `src/engine/financialEngine.ts` | Saldo real, projetado, fluxo, limite do cartão |
| `src/engine/invoiceEngine.ts` | Competência da compra, datas de fatura, parcelas |
| `src/engine/budgetEngine.ts` | Gasto por categoria (visão fatura / competência) |
| `src/engine/spendingCalendarEngine.ts` | Mapa de calor de gastos |
| `src/app/relatorios/consumptionByCategory.ts` | Visão “gasto real / consumo” |
| `src/lib/repairCardState.ts` | Reparo de compras/faturas corrompidas |
| `src/lib/invoiceImport/` | Parse PDF/CSV, match, categoria |
| `src/lib/ai/` | Contexto, intents, respostas locais, sanitização |
| `src/app/api/ai/route.ts` | Copiloto |
| `src/app/api/ai-categorize/route.ts` | Categoria no import |
| `src/app/api/ai-match/route.ts` | Emparelha sobras do import (valor+nome; sem chute) |
| `src/app/api/ai-budget/route.ts` | Sugestão de orçamento |
| `src/app/api/assistant/*` | API do assistente externo (token pessoal) |
| `src/lib/assistant/core.ts` | Validação pura + aplicação da API do assistente no estado |
| `src/lib/assistant/server.ts` | Token (hash) + transação Firestore da API do assistente |
| `src/components/AccountScopePicker.tsx` | Filtro de conta no dashboard |

Rotas de UI: `/` dashboard, `/transacoes`, `/contas`, `/cartoes`, `/orcamentos`, `/metas`, `/relatorios`, `/assistente`, `/configuracoes`.

## Domínio — regras que não podem quebrar

### Datas

- `competenceDate`: quando a obrigação existe.
- `paymentDate`: quando o dinheiro entra/sai.
- Status `paid` com `paymentDate` **futura** não entra no saldo real; entra no projetado.
- Contas programadas têm `isScheduled`, `scheduledAmount` e `scheduledDueDate`; não são gasto variável, mesmo avulsas. A migração conservadora está em `src/engine/scheduledTransactions.ts`.
- `Transaction.payments` guarda baixas parciais e estornos (`reversedAt`). Para caixa/projeção, use `transactionEvents`: eventos ativos pagos + apenas o restante pendente. Para competência, a obrigação continua contando uma vez pelo `amount` total. Nunca somar o total da obrigação novamente às suas baixas.
- Datas de calendário: `YYYY-MM-DD` local. Evite `toISOString().split("T")[0]` para “hoje/fim do mês” (UTC quebra no Brasil). Use `currentMonth()`, `today()`, `endOfMonth()`.

### Conta vs cartão

- Cartão **não** é conta. Compra no cartão **não** reduz saldo.
- Só o **pagamento da fatura** (transação `expense`, `origin: "invoice"`, categoria `system_invoice_payment`) reduz a conta `paymentAccountId`.
- Essa categoria **não** conta como gasto por categoria (as parcelas já contam pelas categorias das compras).

### Compras de outras pessoas no cartão

- `CardPurchase.responsiblePerson` ausente = compra minha; nome preenchido = compra inteira de outra pessoa, inclusive todas as parcelas futuras.
- O **total do cartão** e o limite usado incluem todas as compras, para bater com o banco. A **minha parte a pagar** soma apenas parcelas próprias ainda não pagas.
- Compras de outras pessoas não entram em saldo projetado pessoal, patrimônio, gastos por categoria, orçamentos, compromissos futuros nem alertas pessoais. Relatórios brutos de parcelas devem identificar o responsável.
- Ao quitar uma fatura mista no app, a transação na conta é somente a parte própria pendente; o total bruto da fatura permanece visível para conferência.

### Saldo real — `getCurrentBalance`

`initialBalance` + transações `paid` com `paymentDate <= hoje` na conta (e transferências de entrada). Sem pendentes. Sem fatura aberta.

Não muda ao navegar meses na UI.

### Saldo projetado — `getProjectedBalance` + `projectionHorizon`

Base = saldo real de **hoje**. Soma pendentes / pagos futuros / faturas não pagas **até** `upToDate`.

Na UI (dashboard e transações), `upToDate` é `projectionHorizon(selectedMonth)`:

- mês **passado** → fim do **mês atual** (o número **não** pode pular ao voltar agosto/setembro)
- mês atual ou futuro → fim do mês selecionado (olhar outubro inclui vencimentos de outubro)

Não use o fim do mês passado como horizonte do projetado.

Fatura unpaid só desconta se `dueDate <= upToDate` e **não** existe “Pagamento Fatura {nome} {Mês/AA}” pago no extrato (`hasPaidInvoiceTx` / `hasInvoicePaymentForDue`).

### Fatura — `invoiceEngine`

- Compra com `purchaseDate` **antes** do fechamento do mês → competência desse mês; **no fechamento ou depois** → mês seguinte (`getCompetenceMonth`).
- `dueDay > closingDay` → vence no mesmo mês de competência; senão vence no mês seguinte (`getInvoiceDates`).
- Parcelar N vezes = N `CardInstallment` em competências distintas. Assinatura gera parcelas à frente, mas limite do cartão só conta o mês atual da assinatura.

### Relatórios / dashboard

- **Receitas (caixa):** `income` + `paid` + `paymentDate` no mês, **exceto** `excludeFromReports` (empréstimo, reembolso de receita).
- **Despesas / donut “por fatura”:** `getSpentByCategory` — competência + parcelas do mês, **sem** pagamento de fatura.
- **Donut “gasto real”:** `getConsumptionByCategory` — à vista no mês da `purchaseDate`; parcelado no mês civil a partir da compra; não inflar com liquidação de fatura.
- Empréstimo: dinheiro **entra no saldo**, **não** entra em “Receitas”. Reembolso: PIX de terceiro não é renda; despesa no cartão fica separada.

### Edição de compra no cartão

Nunca apagar/recriar parcelas pagas como não pagas. Parse de valor pt-BR: `"1.240,62"` é 1240.62, não 1.24. Há reparo em `repairCardState` para dados já corrompidos.

## Copiloto

- Cliente: `src/components/ai/*`, FAB em `CopilotFab` / `FabStack`.
- Servidor manda bloco de contexto (`buildFinancialContext` / `formatFinancialContextBlock`), schema JSON, intents `launch | question | mixed | action`.
- Gastos no cartão aberto viram `card_purchase`, não transação na conta.
- Não lançar transação automaticamente sem confirmação do usuário.
- Rate limit e modelo flash-lite existem para caber no free tier; não trocar para modelo pesado sem motivo.

## API do assistente externo

Token pessoal gerado em **Configurações → Assistente (API)** (`AssistantIntegrationCard`), com escopos `read` e/ou `write`. Um token ativo por usuário; gerar outro revoga o anterior. O texto puro aparece uma única vez — no Firestore fica só `assistantTokens/{sha256(token)}` → `{ uid, scopes, createdAt, lastUsedAt }`, acessado apenas via Admin SDK (`FIREBASE_SERVICE_ACCOUNT_JSON` na Vercel, a mesma env do copiloto/push).

- `GET/POST/DELETE /api/assistant/token` — gerencia o token; exige Firebase ID token da sessão do app (o token do assistente **não** serve aqui).
- `GET /api/assistant/context` (`read`) — contas com saldo real/projetado (engine, dia civil `America/Sao_Paulo`), cartões com limite/fatura atual, categorias, orçamentos e metas.
- `GET /api/assistant/transactions?from&to&dateField&accountId&categoryId&type&status&search&limit` (`read`).
- `POST /api/assistant/transactions` (`write`) — cria 1–50 transações (`income`/`expense`/`transfer`). `idempotencyKey` obrigatória por item: repetir a chave devolve o lançamento existente em `duplicates`, sem duplicar. Categoria de sistema não é lançável (pagamento de fatura tem fluxo próprio); transferência usa `system_internal_transfer` automaticamente. Lançamentos ganham `source: "assistant"` + `externalId` + `origin: "import"`.
- `GET/POST /api/assistant/card-purchases` (`read`/`write`) — compra no cartão com parcelas geradas pela `invoiceEngine` (assinatura pré-gera 12 meses, igual ao app). Compra no cartão **não** reduz saldo.

Escrita é transação de leitura-modificação-escrita sobre `users/{uid}/app/state`, preservando os demais campos e atualizando `updatedAt` — o listener do app recebe a mudança como qualquer sync. Limitação conhecida da arquitetura de documento único: se o app tiver uma alteração local pendente no exato momento da chamada, o `persistState` do cliente pode sobrescrever; na prática, lançar com o app fechado/parado é o fluxo seguro.

## Persistência

Documento único do usuário. `ignoreUndefinedProperties` no Firestore. Sync ao mudar estado e ao voltar ao primeiro plano (PWA).

**Nunca** liberar `setDoc` do estado só com cache `localStorage` — só depois do pull/listener confirmar o servidor (`hasHydratedRef`). Antes de gravar, `persistState` compara riqueza local vs remoto (`isDestructiveOverwrite` em `src/lib/syncGuards.ts`) e **bloqueia wipe** (estado vazio/parcial sobrescrevendo doc rico). Restore de emergência: rota escondida `/importar-backup` (sem link no app; exige login + digitar `CONFIRMAR`).

Não commitar `.env*`, `public/fcm-init.js`, chaves Firebase. `NEXT_PUBLIC_FIREBASE_*` e `GEMINI_API_KEY` / equivalentes só em env da Vercel.

## Como trabalhar neste repo

1. Entenda se a mudança é **saldo**, **fatura**, **relatório** ou **UI**. Cada um tem motor diferente.
2. Funções de engine são **puras**. Sem `Date.now` escondido além de `today()`/`currentMonth()`.
3. Alinhe totais: dashboard, `/transacoes` e relatórios devem usar a **mesma** função para o mesmo conceito.
4. Teste com Vitest no motor/relatório/import. `npm test`.
5. UI: verifique no browser (login Google). Sem login, não declare fluxo autenticado como testado.
6. Não commitar `debug-*.log`, `.cursor/debug-*.log`, arquivos soltos tipo `novo 1.txt`.
7. Commits em pt ou conventional commits curtos (`fix(dashboard): …`), focados no porquê.
8. Produção = push em `master` (GitHub → Vercel). Branch `cursor/*` gera preview (`flowcash-git-…vercel.app`), não substitui produção sozinha.

## Armadilhas já vistas

| Sintoma | Causa típica |
|---|---|
| Projetado muda ao voltar um mês | Horizonte amarrado no mês da tela; usar `projectionHorizon` |
| Projetado cai duas vezes após pagar fatura | Parcela `paid: false` + transação de pagamento no extrato; respeitar `hasPaidInvoiceTx` |
| Fatura “vencida” depois de editar compra | Parcelas pagas recriadas; `repairCardState` / não resetar `paid` |
| Receitas infladas | Empréstimo/reembolso sem `excludeFromReports` |
| Donut ≠ card Despesas | Funções diferentes (`getSpentByCategory` vs consumo vs caixa) |
| App quebrado no celular | Service worker / FCM; ver rotas `fcm-init` e PWA |
| Dados sumiram / estado quase vazio | Sync gravou seed antes do remoto; ver `hasHydratedRef` + `isDestructiveOverwrite` |

## Comandos

```bash
npm run dev      # http://localhost:3000
npm test
npm run build
npm run lint
```
