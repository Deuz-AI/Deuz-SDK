# @deuz-sdk/ai-sdk-provider

## 2.6.2

### Patch Changes

- **One overloaded answer no longer uses up a budget.** A call answered with 413, 503 or 529 releases its hold, as a 429's always did: the provider did not run it. Before, its estimate stayed charged, and a small budget could refuse the AI SDK's own retry.

## 2.6.1

## 2.6.0

## 2.5.0

### Minor Changes

- First release. `deuz(model, { budget })` wraps a Vercel AI SDK 7 language model (`LanguageModelV4`) with a persistent USD and token ceiling. Every `doGenerate` and `doStream` passes a breaker check, a reservation on a Deuz budget ledger (backed by any `BudgetStore`), the call, and a settlement priced by Deuz's price table with a cost receipt. Fallback models take over only before the first content byte. `deuzMiddleware(options)` gives the same budget, breaker and receipts as an AI SDK middleware for `wrapLanguageModel`, without fail-over; that is also the path for AI SDK 5 and 6 models, which `deuz()` refuses with a typed error. A refused call throws `DeuzBudgetError`, which the AI SDK does not retry. Output capping is opt-in (`estimate.capOutputTokens`).
