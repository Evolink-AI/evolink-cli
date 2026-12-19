# Usage and budget boundaries

For Seedance 2.5/2.6, automatic duration reserves 30 seconds of output and edits use the first clip. Pass `--max-cost-usd` when estimating if the user set a budget. Seedance and PixVerse show a budget risk notice only when the estimate fits but a possible hold exceeds that budget. A batch gets one comparison for its total. This check does not cap the final charge. If the user requires a guaranteed limit on holds or charges, pause before submitting or resuming. Never bypass the limit with a direct submission. Use `--strict-budget` on generation requests to stop before submission. This setting cannot guarantee a price.

Read when the user asks about cost, historical usage, bills or spending limits.

```sh
evolink balance --json
evolink usage --since 30d --max-pages 5 --json
evolink usage --since 2026-10-01T00:00:00Z --until 2026-10-09T00:00:00Z --model MODEL --json
```

`balance` reports the account balance and calling MCP key's reported limits. `usage` is an account-wide summary of retained generation tasks, grouped by task creation time. It scans at most `max-pages` × 50 tasks (default 5 pages, maximum 20), counts task states, and sums valid reported credits only for completed tasks. USD is approximate at 68 credits per dollar.

Always show the interval, account-wide scope, completed-task cost, missing-cost count and coverage. `complete_for_retained_tasks` means all currently retained matching tasks were scanned under the observed pagination; historical retention and snapshot consistency are not guaranteed. `truncated`, invalid rows or detected concurrent changes prevent claiming a full total. Do not turn missing costs into zero or infer a refund from failed/cancelled task status. This summary excludes reservations, payments, refunds and non-task charges. It is not a bill, tax invoice or a transactions API.

The default flow shows the estimated cost and asks for approval; it creates no spending cap. A user who explicitly opts out of estimates gets `--skip-estimate` instead: no quote and no confirmation, charged by actual usage, while a budget they gave is still checked. When the user specifies a budget, compare the estimate with that budget and preserve it across retries. The compatibility option `--max-cost-usd` checks this estimate comparison, not the final charge. Unknown totals, token usage, generated audio duration or incompletely priced reference inputs can prevent a complete comparison. Pause if the estimate exceeds the budget or cannot be checked; explain the uncertainty before accepting any changed requirement.

A final task/workflow cap requires server-side reservation and settlement enforcement with an authoritative quote and ledger. This client cannot create that guarantee by polling, summing history or stopping local waiting. Do not label this version as supporting final settlement budgets or downloadable invoices.


Estimates use published full pricing rules at the signed-in account's own rates when the
platform offers them (`pricing_scope: account`); otherwise they show public default prices,
excluding personal discounts. Local approvals are current for up to 24 hours from the estimate; submission verifies fresh rules: the same input at the approved price or lower submits, while a higher price, a changed input or an expired approval needs a new estimate and approval.
Use `evolink estimate --refresh-quote ID` only for an unsubmitted approval; preserve
the input and explicit user budget and obtain approval again. The refreshed quote
replaces the old one and keeps its request ID: submit only the newest quote, which
`quote_superseded` names. Supply missing billing
usage with `--pricing-parameters JSON`; never invent unknown token counts or media
lengths. GPT Image token models, Gemini Omni Flash video models (`gemini-omni-flash-*`, `gemini-omni-1.1-flash-*`, `gemini-omni-1.2-flash-*`) and `qwen-audio-3.1-tts-flash` need no
token counts: their reference price comes from the input, and a `--max-cost-usd` budget must cover 1.5 times it.
For a Gemini Omni video, give an input or reference video's length with `--media-seconds` (for several reference videos, the longest one's). EvoLink reads that video's resolution at submission, so the reference counts it at 4k, and the estimate also gives the price at each input resolution. Partial subtotals cannot check a budget. If rules are unavailable or change,
pause and preserve the budget. Actual usage can change the final charge. The budget is not enforced at final settlement (`final_budget_enforced: false`).

Search defaults to off for Gemini 3 Pro Image, Gemini 3.1 Flash Image, Nano Banana 2.1 and 3, and Seedance 2.0, 2.0 Fast, 2.5 and 2.5 Flash text-to-video. Keep model web and image search off unless the user
explicitly requests or approves enabling it. Never enable it on your own or copy
an enabled example without that consent. If you think search is needed, first
explain its extra per-search rates and unknown total, end the reply, and wait for
explicit consent before enabling it. Approval of a task without search does not
authorize adding search; changed search settings need a fresh estimate and approval.
If the final input enables search, disclose each returned `search_charges` unit
rate before generation approval, even when the user requested search. Missing
counts use a zero-search partial subtotal that excludes search fees. One task may perform no searches or multiple
searches; actual counts and fees are unknown before execution. Do not invent
expected search counts to make the estimate complete. An explicit expected zero
does not disable search, and any expected count is not an execution limit.
