import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

// fileURLToPath handles Windows drive letters and spaces.
const { fileURLToPath } = await import('node:url');
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const mutants = [
  ['task-response-accepted-id', 'src/media.mjs', 'if (acceptedId) {', 'if (false) {'],
  ['task-response-known-id-recovery', 'src/media.mjs', 'if (quote.task_id) return', 'if (false) return'],
  ['task-response-error-code', 'src/api.mjs', 'taskReadCode || data?.error?.category', 'data?.error?.category'],
  ['search-notice', 'src/platform/core/src/services/pricing-rules-estimate.js', 'estimate.notes.push(`${label} is enabled.', 'estimate.notes.slice(`${label} is enabled.'],
  ['search-dynamic-rate', 'src/platform/core/src/services/pricing-rules-estimate.js', 'amountsForUC(component.rate.uc)', "amountsForUC('0')"],
  ['search-submission-counts', 'src/platform/core/src/tools/generate.js', 'const body = { ...effectiveInput, model: entry.id };', 'const body = { ...effectiveInput, search_count: 0, model: entry.id };'],
  ['seedance-saved-input', 'src/media.mjs', '...(quote.effective_input ? { effective_input: quote.effective_input, defaults_applied: quote.defaults_applied } : {}),', ''],
  ['seedance-input-fingerprint', 'src/media.mjs', '...(quote.effective_input ? { effective_input: quote.effective_input } : {}),', ''],
  ['seedance-submit-body', 'src/platform/core/src/tools/generate.js', 'const body = { ...effectiveInput, model: entry.id };', 'const body = { ...input, model: entry.id };'],
  ['seedance-unknown-search', 'src/platform/core/src/services/pricing-rules-estimate.js', 'missing.add(search.parameter)', 'missing.delete(search.parameter)'],
  ['seedance-edit-duration', 'src/platform/core/src/services/pricing-quote-client.js', "const expectedEditDuration = name === 'duration_seconds' && (isSeedanceEdit(entry) || editRoute);", 'const expectedEditDuration = false;'],
  ['error-refusal-evidence', 'src/media.mjs', "&& ['not_submitted', 'rejected'].includes(e.details?.submission_state)", "&& true"],
  // What the API returned is passed on as returned, also in error details (2026-12-10).
  ['error-passthrough-keys', 'src/errors.mjs', 'if (PASSED_ON_KEYS.has(key)) return passedOn(value);', ''],
  ['error-passthrough-text', 'src/errors.mjs', "if (key === 'text') return safeText(value);", ''],
  ['error-passthrough-lines', 'src/errors.mjs', 'PASSED_ON_LINE.test(line) ? line : safeMessage(line)', 'safeMessage(line)'],
  ['error-passthrough-api-text', 'src/api.mjs', '{ ...data, text: safeText(text) }', '{ ...data, text: safeMessage(text) }'],
  ['task-response-api-task', 'src/platform/core/src/services/task-response.js', 'task.api_task = copy;', 'void 0;'],

  ['rest-capability', 'src/api.mjs', 'if (requireCapability)', 'if (false)'],
  ['rest-strict-input', 'src/platform/core/src/platform-client.js', 'z.object(definition.inputSchema).strict()', 'z.object(definition.inputSchema)'],
  ['rest-origin', 'src/api.mjs', 'origins.has(url.origin)', 'true'],
  ['file-credential-isolation', 'src/api.mjs', "authorization.startsWith('Bearer evup_')", 'true'],
  ['shared-estimate-fresh', 'src/platform/core/src/services/pricing-rules-estimate.js', '{ fresh: true, account }', '{ fresh: false, account }'],
  ['shared-submit-fresh', 'src/platform/core/src/services/pricing-rules-estimate.js', '{ fresh: true, account }', '{ fresh: false, account }'],
  ['quote-api-origin', 'src/media.mjs', '!quote.api_origin || quote.api_origin === this.client.apiUrl?.origin', 'true'],
  ['oauth-metadata-origin', 'src/oauth.mjs', 'endpoint.origin === issuer', 'true'],
  ['oauth-token-scope', 'src/oauth.mjs', "(!value.scope || value.scope.split(' ').includes('mcp'))", 'true'],
  ['oauth-new-grant-refresh', 'src/oauth.mjs', "parameters.grant_type === 'refresh_token' ? prior?.refresh_token : undefined", 'prior?.refresh_token'],
  ['approval', 'src/media.mjs', 'requireThat(confirmed || resume,', 'requireThat(true,'],
  ['cap-direction', 'src/media.mjs', 'quote.estimate.max_usd <= cap', 'quote.estimate.max_usd >= cap'],
  ['partial-cap', 'src/media.mjs', "quote.estimate?.status === 'estimated' && Number.isFinite(quote.estimate.max_usd)", 'Number.isFinite(quote.estimate.max_usd)'],
  ['invalid-input', 'src/media.mjs', 'quote.input_valid !== false', 'true'],
  ['balance', 'src/media.mjs', 'if (quote.enough_balance === false) throw insufficientBalance(quote);', 'if (false) throw insufficientBalance(quote);'],
  ['balance-short-gap', 'src/media.mjs', 'Math.max(0, needed - balance)', 'Math.max(0, needed)'],
  ['balance-short-rounds-down', 'src/media.mjs', 'Math.ceil(Number((Math.max(0, needed - balance) * 10).toFixed(6)))', 'Math.round(Number((Math.max(0, needed - balance) * 10).toFixed(6)))'],
  ['balance-short-upper-end', 'src/media.mjs', 'const needed = quote.estimate?.max_credits', 'const needed = quote.estimate?.min_credits'],
  ['balance-short-link', 'src/media.mjs', "campaign: 'cli', content: 'top_up' })", "campaign: 'mcp_local', content: 'top_up' })"],
  ['balance-short-next-step', 'src/media.mjs', "cause.code === 'insufficient_balance' ? cause.details?.next_step : undefined;", "false ? cause.details?.next_step : undefined;"],
  ['balance-short-figures', 'src/media.mjs', 'short !== undefined && `short by about ${money(short)}`,', ''],
  ['mcp-limit', 'src/media.mjs', 'quote.enough_limit !== false', 'true'],
  ['daily-limit', 'src/media.mjs', 'quote.enough_daily_limit !== false', 'true'],
  ['input-validation-cap', 'src/media.mjs', 'quote.input_valid === true', 'true'],
  ['estimated-price-range', 'src/media.mjs', 'Number.isFinite(max_usd) && max_usd >= 0', 'true'],
  ['request-id', 'src/media.mjs', 'const request = { ...generationArgs, client_request_id: quote.client_request_id };', 'const request = { ...generationArgs, client_request_id: randomUUID() };'],
  ['journal', 'src/media.mjs', "quote.state = 'submitting';", "quote.state = 'quoted';"],
  ['never-submitted-recovery', 'src/media.mjs', "'submission_not_started'", "'submission_already_started'"],
  ['refused-recovery', 'src/media.mjs', "quote.state !== 'refused'", 'true'],
  ['login-binding', 'src/media.mjs', 'quote.binding !== access.binding', 'false'],
  ['quote-ttl-15-minutes', 'src/media.mjs', 'this.now() + APPROVAL_TTL_MS', 'this.now() + 15 * 60_000'],
  ['quote-ttl-server-expiry', 'src/media.mjs', 'Math.min(this.now() + APPROVAL_TTL_MS, serverExpiry ?? Infinity)', 'this.now() + APPROVAL_TTL_MS'],
  ['quote-ttl-expired-boundary', 'src/media.mjs', 'this.now() >= quote.expires_at) {', 'this.now() > quote.expires_at) {'],
  // A quote holds for the same input until its expiry at the approved price or lower; tasks resume follows the same
  // rule through the shared core (quote-expiry.test.mjs, direct-batch.test.mjs).
  ['approval-price-rise', 'src/media.mjs', "requireThat(!held.rose, 'price_changed',", "requireThat(true, 'price_changed',"],
  ['approval-input-change', 'src/media.mjs', "requireThat(held.input, 'quote_input_changed',", "requireThat(true, 'quote_input_changed',"],
  ['approval-same-price-refused', 'src/media.mjs', 'rose: priceRose(approved, now) };', 'rose: BigInt(now.total_uc) >= BigInt(approved.total_uc) };'],
  ['approval-lower-price-refused', 'src/media.mjs', 'rose: priceRose(approved, now) };', 'rose: approved.total_uc !== now.total_uc };'],
  ['approval-rules-version-refused', 'src/media.mjs', 'rose: priceRose(approved, now) };', 'rose: priceRose(approved, now) || approved.fingerprint !== now.fingerprint };'],
  ['approval-account-same-price-refused', 'src/media.mjs', 'compareDecimal(current.quote.amount, account.quote.amount) > 0', 'compareDecimal(current.quote.amount, account.quote.amount) >= 0'],
  ['approval-fingerprint-unchecked', 'src/media.mjs', 'rose: priceFingerprint(fresh) !== quote.fingerprint, byFingerprint: true', 'rose: false, byFingerprint: true'],
  ['approval-generate-allows-expired', 'src/media.mjs', 'if (!quote.skip_estimate && this.now() >= quote.expires_at) {', 'if (resume && !quote.skip_estimate && this.now() >= quote.expires_at) {'],
  ['approval-resume-allows-expired', 'src/media.mjs', 'if (!quote.skip_estimate && this.now() >= quote.expires_at) {', 'if (!resume && !quote.skip_estimate && this.now() >= quote.expires_at) {'],
  ['approval-resume-allows-price-rise', 'src/platform/core/src/services/pricing-rules-estimate.js', 'if (priceRose(approval, fresh.approval))', 'if (false)'],
  ['batch-402-ignored', 'src/platform/core/src/services/batch-budget.js', '[401, 402].includes(error.status)', '[401].includes(error.status)'],
  ['batch-unknown-missing', 'src/platform/core/src/services/batch-generation.js', "record.items[item.index] = 'unknown';", 'record.items[item.index] = null;'],
  // tasks resume: a result or refusal that is not wholly accepted says to check the original tasks first, everywhere it is read.
  ['repeat-partial', 'src/media.mjs', "if (result.submission_state !== 'partial') return result;", 'return result;'],
  ['repeat-every-result', 'src/media.mjs', "if (result.submission_state !== 'partial') return result;", ''],
  ['repeat-partial-text', 'src/media.mjs', 'return { ...data, text };', 'return { ...data, text: result.text };'],
  ['repeat-partial-data', 'src/media.mjs', 'return { ...data, text };', 'return { ...result, text };'],
  ['repeat-internal-error', 'src/media.mjs', "if (!(error instanceof CliError) || await this.allAccepted(id)) throw error;", "if (await this.allAccepted(id)) throw error;"],
  ['repeat-accepted-read', 'src/media.mjs', "if (!(error instanceof CliError) || await this.allAccepted(id)) throw error;", "if (!(error instanceof CliError)) throw error;"],
  ['repeat-accepted-single', 'src/media.mjs', "if (!isBatch(quote)) return !!quote.task_id;", "if (!isBatch(quote)) return false;"],
  ['repeat-accepted-single-any', 'src/media.mjs', "if (!isBatch(quote)) return !!quote.task_id;", "if (!isBatch(quote)) return true;"],
  ['repeat-accepted-part', 'src/media.mjs', "return quote.task_ids.length === quote.args.inputs.length;", "return true;"],
  ['repeat-accepted-older', 'src/media.mjs', "if (!quote.parent_quote && !quote.replacement) return quote.task_ids.length === quote.args.inputs.length;", ""],
  ['repeat-accepted-original', 'src/media.mjs', "if (!quote.parent_quote && !quote.replacement) return", "if (!quote.parent_quote) return"],
  ['repeat-accepted-last', 'src/media.mjs', "if (!quote.parent_quote && !quote.replacement) return", "if (!quote.replacement) return"],
  ['repeat-accepted-replacements', 'src/media.mjs', "for (const seen = new Set(); quote.replacement && !seen.has(quote.id); ) {", "for (const seen = new Set(); false; ) {"],
  ['repeat-accepted-one-replacement', 'src/media.mjs', "for (const seen = new Set(); quote.replacement && !seen.has(quote.id); ) {", "for (const seen = new Set(); quote.replacement && !seen.size; ) {"],
  ['repeat-accepted-loop', 'src/media.mjs', "for (const seen = new Set(); quote.replacement && !seen.has(quote.id); ) {", "for (const seen = new Set(); quote.replacement; ) {"],
  ['repeat-accepted-summary', 'src/media.mjs', "items: row.items }))).all_accepted;", "items: row.items }))) !== undefined;"],
  ['repeat-accepted-generations', 'src/media.mjs', "      rows.unshift(row);\n", ""],
  ['repeat-accepted-unproven', 'src/media.mjs', "return false; // Receipts that are missing", "return true; // Receipts that are missing"],
  ['repeat-error-message', 'src/media.mjs', 'throw new CliError(error.code, text, data, error.exitCode);', 'throw new CliError(error.code, error.message, data, error.exitCode);'],
  ['repeat-error-data', 'src/media.mjs', 'throw new CliError(error.code, text, data, error.exitCode);', 'throw new CliError(error.code, text, error.details, error.exitCode);'],
  ['repeat-error-exit-code', 'src/media.mjs', 'throw new CliError(error.code, text, data, error.exitCode);', 'throw new CliError(error.code, text, data);'],
  ['repeat-error-text', 'src/media.mjs', 'if (data.text) data.text = repeatNotice(data.text, {}, list).text;', ''],
  ['repeat-list-command', 'src/media.mjs', "const list = 'evolink tasks list';", "const list = 'list_tasks';"],
  ['batch-family-window', 'src/media.mjs', "!(this.now() < started + RECOVERY_WINDOW_MS)", "false"],
  ['batch-family-expires', 'src/media.mjs', "!(this.now() < quote.expires_at)", "false"],
  ['batch-family-blocked', 'src/media.mjs', "row.retired || row.items.includes('blocked') || quote.budget", "row.retired || quote.budget"],
  ['batch-family-lower', 'src/media.mjs', "child.budget.minimum_total_usd < previousTotal && !child.budget.increase_usd", "child.budget.minimum_total_usd < previousTotal"],
  ['batch-family-price-source', 'src/media.mjs', "next.issued_pricing_scope !== next.pricing_scope", "true"],
  ['batch-family-unverified', 'src/media.mjs', "batch_summary: batchSummary(rows, true)", "batch_summary: batchSummary(rows)"],
  ['batch-family-after-save', 'src/media.mjs', "view.summary_unavailable = true;", "view.summary_unavailable = false;"],
  ['batch-family-immutable', 'src/media.mjs', "quote.state === 'submitted' && quote.parent_quote && quote.task_ids?.length", "false && quote.parent_quote && quote.task_ids?.length"],
  ['batch-family-pauses', 'src/media.mjs', "const mixed = record.items.includes('blocked') && ids.length > 0;", "const mixed = !!summary.rejected_indices.length && ids.length > 0;"],
  ['batch-family-action', 'src/media.mjs', "action_url: action.action_url", "action_url: undefined"],
  ['batch-family-refused-code', 'src/platform/core/src/services/batch-generation.js', "const reason = publicRefusal(code, error instanceof ApiHttpError ? error.info?.category : undefined);", "const reason = 'reason_unknown';"],
  ['batch-family-banner', 'src/media.mjs', "line.startsWith('Batch paused.') && outcome.next_step", 'false && outcome.next_step'],
  ['batch-family-read-only', 'src/media.mjs', "status === 'read_only' && quote.binding === quote.verifiedLogin", "false"],
  ['batch-family-identity-field', 'src/api.mjs', "afterSave && credits.token.billing_key_ref === undefined", "false"],
  ['batch-family-post-probe', 'src/media.mjs', "if (!sameLogin || !temporaryBalanceFailure(error)) throw error;", "throw error;"],
  ['batch-family-renewed', 'src/media.mjs', "quote.binding === access.binding || afterSave", "quote.binding === access.binding"],
  ['batch-family-no-post', 'src/media.mjs', "waiting ? 'not_submitted' : action", "waiting ? 'partial' : action"],
  ['batch-family-old-action', 'src/media.mjs', "const reason = activePause(record);", "const reason = record.lastStop;"],
  ['batch-family-probe-owner', 'src/media.mjs', "ref && ref.slice(0, 35) === row.billingRef.slice(0, 35)", "ref"],
  ['batch-family-tag', 'src/media.mjs', "limitAction(reason, (url, content) => withUtm(url, { source: 'cli', campaign: 'cli', content }))", "limitAction(reason)"],
  ['batch-family-fees', 'src/media.mjs', 'const status = await this.client.refreshClosedBatch', "const status = quote.parent_quote ? 'verified' : await this.client.refreshClosedBatch"],
  ['batch-family-identity', 'src/media.mjs', 'const changed = ref && ref !== record.billingRef;', 'const changed = false;'],
  ['batch-family-mixed', 'src/media.mjs', "const mixed = record.items.includes('blocked')", "const mixed = false"],
  ['batch-family-unknown', 'src/platform/core/src/services/batch-generation.js', "item.submission_state === 'outcome_unknown' ? [item.index] : []", "false ? [item.index] : []"],
  ['batch-family-resume', 'src/media.mjs', 'const command = eligible ?', "const command = verified.state === 'partial' ?"],
  ['batch-family-refusal', 'src/media.mjs', "const partial = ids.length !== quote.args.inputs.length || !!summary?.rejected_indices.length", 'const partial = false'],
  ['batch-stale-offer', 'src/media.mjs', 'previous.args.pricing_quote.total_uc === child.args.pricing_quote.total_uc &&\n        sameBudget(previous.budget, child.budget)', 'true'],
  ['batch-video-hold', 'src/media.mjs', 'remainingNoticeBudget(max_cost_usd, prior), max_cost_usd', 'max_cost_usd, max_cost_usd'],
  ['batch-video-original', 'src/media.mjs', 'remainingNoticeBudget(max_cost_usd, prior), max_cost_usd', 'remainingNoticeBudget(max_cost_usd, prior), undefined'],
  ['batch-stale-budget', 'src/media.mjs', 'sameBudget(previous.budget, child.budget)', 'true'],
  ['batch-zero-send', 'src/media.mjs', 'row?.retired && failure?.code === row.retired.reason', 'false'],
  ['batch-preflight', 'src/media.mjs', '!batchJournal.record && preflight', 'false'],
  ['batch-key-rotation', 'src/media.mjs', 'previous.expected_ref === child.expected_ref', 'true'],
  ['approval-resume-batch-allows-price-rise', 'src/platform/core/src/services/batch-budget.js', 'actual + future > BigInt(auth.approved)', 'false'],
  ['approval-resume-refusal-code', 'src/media.mjs', "return ['price_changed', 'quote_expired'].includes(code) && error.details.charged === 'no' ? code : undefined;", 'return undefined;'],
  // Generation without a quote, the recovery window and batches (direct-batch.test.mjs).
  ['recovery-window', 'src/media.mjs', 'this.now() < (quote.approved_at ?? quote.created_at) + RECOVERY_WINDOW_MS', 'true'],
  ['recovery-window-boundary', 'src/media.mjs', 'this.now() < (quote.approved_at ?? quote.created_at) + RECOVERY_WINDOW_MS', 'this.now() <= (quote.approved_at ?? quote.created_at) + RECOVERY_WINDOW_MS'],
  ['recovery-window-origin', 'src/media.mjs', '(quote.approved_at ?? quote.created_at) + RECOVERY_WINDOW_MS', 'quote.created_at + RECOVERY_WINDOW_MS'],
  ['direct-skip-flag', 'src/media.mjs', 'submitArgs = { ...args, skip_estimate: true }', 'submitArgs = { ...args }'],
  ['direct-estimates', 'src/media.mjs', 'if (!quote.skip_estimate) {', 'if (true) {'],
  ['direct-forbids-quote', 'src/cli.mjs', 'requireThat(options.quote === undefined && options[\'approve-total-usd\'] === undefined && !options.confirm,', 'requireThat(true,'],
  ['batch-closed-state', 'src/media.mjs', "quote.state = quote.task_ids.length === quote.args.inputs.length ? 'submitted'", "quote.state = quote.task_ids.length >= 0 ? 'submitted'"],
  ['batch-partial-recoverable', 'src/media.mjs', "const RECOVERABLE = ['submitting', 'outcome_unknown', 'partial'];", "const RECOVERABLE = ['submitting', 'outcome_unknown'];"],
  ['batch-repeat-refusal-closes', 'src/media.mjs', ": quote.task_ids.length ? 'submitted' : 'refused';", ": 'partial';"],
  ['batch-submitted-readback', 'src/media.mjs', "if (batch && quote.state === 'submitted') return", 'if (false) return'],
  ['batch-refused-before-keeps-partial', 'src/media.mjs', "(previous === 'partial' ? 'partial' : 'outcome_unknown')", "'outcome_unknown'"],
  ['batch-finish-command', 'src/media.mjs', "if (line.startsWith('To finish the batch, call ')) {", 'if (false) {'],
  ['batch-collect-command', 'src/media.mjs', "if (line.startsWith('Collect the results with list_tasks'))", 'if (false)'],
  ['batch-unknown-command', 'src/media.mjs', "if (line.startsWith('The outcome of ')) {", 'if (false) {'],
  ['batch-never-resubmit', 'src/media.mjs', "if (line.startsWith('Never resubmit '))", 'if (false)'],
  ['batch-wait-refused', 'src/cli.mjs', "requireThat(!(options.wait && options['inputs-file']), 'invalid_option', BATCH_WAIT);", ''],
  ['batch-quote-wait-refused', 'src/cli.mjs', "if (options.wait) requireThat(!Array.isArray((await state.read('quotes', options.quote))?.args?.inputs), 'invalid_option', BATCH_WAIT);", ''],
  ['direct-options-need-skip', 'src/cli.mjs', '!DIRECT_OPTIONS.some(key => options[key] !== undefined)', 'true'],
  ['batch-file-limit', 'src/cli.mjs', 'items.length >= 1 && items.length <= MAX_BATCH_ITEMS', 'items.length >= 1'],
  ['batch-jsonl', 'src/cli.mjs', 'raw.split(/\\r?\\n/).filter(line => line.trim())', '[raw]'],
  ['batch-one-line', 'src/cli.mjs', "if (items && typeof items === 'object' && !Array.isArray(items)) items = [items];", ''],
  ['batch-view-inputs', 'src/media.mjs', '...(input.inputs ? { inputs: input.inputs } : { input: input.input || {} })', 'input: input.input || {}'],
  ['input-binding', 'src/media.mjs', 'quote.args_hash === hash(quote.args)', 'true'],
  ['callback-state', 'src/auth.mjs', "url.searchParams.get('state') !== state", 'false'],
  ['logout-retention', 'src/auth.mjs', "requireThat(response.ok, 'logout_failed'", "requireThat(true, 'logout_failed'"],
  ['download-ua', 'src/network.mjs', "headers: { 'User-Agent': USER_AGENT }, signal }", "headers: {}, signal }"],
  ['download-private-address', 'src/network.mjs', 'addresses.every(a => !privateIP(a.address))', 'true'],
  ['download-dns-pinning', 'src/network.mjs', '? callback(null, [address])', "? callback(null, [{ address: '127.0.0.1', family: 4 }])"],
  ['download-content-type', 'src/media-content.mjs', 'generic || type.startsWith(`${kind}/`)', 'true'],
  ['download-media-header', 'src/media-content.mjs', 'kinds.includes(kind)', 'true'],
  ['quote-error-budget', 'src/media.mjs', '...(cap !== undefined ? { max_cost_usd: cap } : {})', '...{}'],
  ['doctor-prerequisites', 'src/doctor.mjs', 'runtime && storage && login', 'true'],
  ['skill-modified', 'src/skills.mjs', '!modified || replaceModified', 'true'],
  ['model-verification', 'src/doctor.mjs', 'result.models.length > 0', 'true'],
  ['setup-network-login', 'src/setup.mjs', '!LOGIN_ERRORS.has(error.code)', 'false'],
  ['callback-reuse', 'src/auth.mjs', 'if (settled)', 'if (false)'],
  ['doctor-exit-code', 'src/cli.mjs', "if (!view.ok) process.exitCode = view.error?.code === 'interrupted' ? 130 : 1;", 'if (!view.ok) process.exitCode = 0;'],
  ['status-filter-validation', 'src/cli.mjs', 'TASK_STATUS_FILTERS.includes(options.status)', 'true'],
  ['status-pending-alias', 'src/cli.mjs', "Object.freeze(['processing', 'completed', 'failed', 'cancelled'])", "Object.freeze(['processing', 'completed', 'failed', 'cancelled', 'pending'])"],
  ['status-error-values', 'src/cli.mjs', 'allowed_values: TASK_STATUS_FILTERS', 'allowed_values: []'],
  ['status-filter-forwarding', 'src/cli.mjs', 'status: options.status, since:', 'status: undefined, since:'],
  ['task-specific-help', 'src/cli.mjs', '? TASKS_LIST_HELP : reference?.help || HELP', '? HELP : reference?.help || HELP'],
  ['capability-before-call', 'test/legacy-mcp.mjs', 'if (requireCapability)', 'if (false)'],
  ['page-forwarding', 'src/cli.mjs', "key === 'page' ? Number(options[key]) : options[key]", "key === 'page' ? 1 : options[key]"],
  ['delivery-partial-status', 'src/files.mjs', 'ok: complete, task_id:', 'ok: true, task_id:'],
  ['delivery-digest-check', 'src/files.mjs', "digest.digest('hex') === saved.sha256", 'true'],
  ['delivery-duplicate-names', 'src/files.mjs', 'new Set(names.map(name => name.toLowerCase())).size === names.length', 'true'],
  ['delivery-existing-receipt', 'src/files.mjs', "requireThat(!receipt, 'delivery_exists'", "requireThat(true, 'delivery_exists'"],
  ['delivery-commit-journal', 'src/files.mjs', 'await beforeCommit?.(receipt);', 'await Promise.resolve();'],
  ['lock-crash-ticket', 'src/state.mjs', 'match[1] === hostID && dead(Number(match[2]))', 'false'],
  ['lock-error-propagation', 'src/state.mjs', "entered || (error.code !== 'ENOENT' && error.code !== 'EEXIST')", "(error.code !== 'ENOENT' && error.code !== 'EEXIST')"],
  // A late record never replaces a newer owner's record, and a release holds a ticket where a recovery ran.
  ['lock-exclusive-record', 'src/state.mjs', "hostname: os.hostname(), token }), { flag: 'wx', mode: 0o600 });", "hostname: os.hostname(), token }), { mode: 0o600 });"],
  ['lock-lost-record-retry', 'src/state.mjs', "(error.code !== 'ENOENT' && error.code !== 'EEXIST')", "error.code !== 'ENOENT'"],
  ['lock-release-ticket', 'src/state.mjs', "const held = await fs.writeFile(ticket, '', { flag: 'wx', mode: 0o600 }).then(() => true, error => {", 'const held = await Promise.resolve().then(() => false, error => {'],
  ['state-replace-retry', 'src/state.mjs', "if (process.platform !== 'win32' || !busyReplace.has(error.code) || attempt === 10) throw error;", 'throw error;'],
  ['state-replace-windows-only', 'src/state.mjs', "if (process.platform !== 'win32' || !busyReplace.has", 'if (!busyReplace.has'],
  ['state-replace-codes', 'src/state.mjs', '!busyReplace.has(error.code) || attempt', 'attempt'],
  ['state-replace-limit', 'src/state.mjs', 'attempt === 10) throw error;', 'attempt === 11) throw error;'],
  ['utm-cli-campaign', 'src/api.mjs', "temporaryCredential: !!this.credentials.token, clientName: 'EvoLink CLI', linkCampaign: 'cli',", "temporaryCredential: !!this.credentials.token, clientName: 'EvoLink CLI',"],
  ['auth-status-offline', 'src/auth.mjs', 'if (!saved?.tokens) return {', 'if (!saved?.tokens || saved.expires_at <= Date.now()) return {'],
  ['login-update-advice', 'src/auth.mjs', 'if (advice) progress(advice);', 'if (false) progress(advice);'],
  ['login-update-isolation', 'src/auth.mjs', 'const updating = update?.().catch(() => undefined);', 'const updating = update?.();'],
  ['login-failure-advice', 'src/auth.mjs', 'if (hint) progress(hint);', ''],
  ['login-interrupt-quiet', 'src/auth.mjs', "error.code !== 'interrupted' && ", ''],
  ['doctor-update-advice', 'src/doctor.mjs', 'if (advice) guidance.push(advice);', 'if (false) guidance.push(advice);'],
  ['doctor-update-isolation', 'src/doctor.mjs', 'const updating = update?.().catch(() => undefined);', 'const updating = update?.();'],
  ['setup-update-isolation', 'src/setup.mjs', 'const updating = update?.().catch(() => undefined);', 'const updating = update?.();'],
  ['update-equal-version', 'src/update.mjs', "compareVersions(latest, current) > 0 ? 'available'", "compareVersions(latest, current) >= 0 ? 'available'"],
  ['update-older-version', 'src/update.mjs', "compareVersions(latest, current) > 0 ? 'available'", "compareVersions(latest, current) !== 0 ? 'available'"],
  ['update-stable-only', 'src/update.mjs', "requireThat(stable(latest), 'update_check_failed'", "requireThat(parseVersion(latest), 'update_check_failed'"],
  ['update-body-limit', 'src/update.mjs', 'size <= MAX_BODY', 'true'],
  ['update-deadline', 'src/update.mjs', 'timer = setTimeout(stop, timeout);', 'timer = undefined;'],
  ['update-abandoned-count', 'src/update.mjs', 'if (!settled) abandoned++;', ''],
  ['update-opt-out', 'src/update.mjs', 'if (OFF.includes(normalized(env[UPDATE_CHECK_ENV]))) return UPDATE_CHECK_ENV;', ''],
  ['update-opt-out-values', 'src/update.mjs', "const OFF = ['0', 'false', 'no', 'off'];", "const OFF = ['0'];"],
  ['update-no-update-notifier', 'src/update.mjs', "if (env.NO_UPDATE_NOTIFIER !== undefined) return 'NO_UPDATE_NOTIFIER';", ''],
  ['update-ci', 'src/update.mjs', "if (normalized(env.CI) && !OFF.includes(normalized(env.CI))) return 'CI';", ''],
  ['update-loopback', 'src/update.mjs', "if (server && loopback(server)) return 'loopback_server';", ''],
  ['update-cache-interval', 'src/update.mjs', 'if (force || !recent(saved.checked_at, time))', 'if (true)'],
  ['update-forced-check', 'src/update.mjs', 'if (force || !recent(saved.checked_at, time))', 'if (!recent(saved.checked_at, time))'],
  ['update-clock-skew', 'src/update.mjs', 'at <= time + CLOCK_SKEW && ', ''],
  ['update-keep-verified', 'src/update.mjs', 'const latest = stable(saved.latest_version)', 'const latest = !failed && stable(saved.latest_version)'],
  ['update-claim-first', 'src/update.mjs', "catch { if (!force) return view('unknown', null, { reason: 'state_unavailable' }); }", 'catch { /* continue */ }'],
  ['update-forced-claim', 'src/update.mjs', "if (!force) return view('unknown', null, { reason: 'state_unavailable' });", "return view('unknown', null, { reason: 'state_unavailable' });"],
  ['update-notice-throttle', 'src/update.mjs', 'saved.notified_version === result.latest_version && recent(saved.notified_at, time)', 'false'],
  ['update-notice-aborted', 'src/update.mjs', "if (result.status !== 'available' || options.signal?.aborted) return undefined;", "if (result.status !== 'available') return undefined;"],
  ['update-stderr', 'src/cli.mjs', 'io.stderr.write(notice', 'io.stdout.write(notice'],
  ['update-help-check', 'src/cli.mjs', 'const reference = commandHelp(positionals);', 'checkUpdate(); const reference = commandHelp(positionals);'],
  ['update-before-validation', 'src/cli.mjs', 'validateCommand(positionals, options);', 'checkUpdate(); validateCommand(positionals, options);'],
  ['update-after-validation', 'src/cli.mjs', 'const server = serverURL(options.server);', 'const server = serverURL(options.server); checkUpdate(server);'],
  ['update-command-notice', 'src/cli.mjs', "if (!NO_UPDATE_NOTICE.has(positionals[0]) && !NO_UPDATE_NOTICE.has(positionals.slice(0, 2).join(' '))) checkUpdate(server);", ''],
  ['update-auth-status-offline', 'src/cli.mjs', "new Set(['setup', 'doctor', 'auth login', 'auth status'])", "new Set(['setup', 'doctor', 'auth login'])"],
  ['update-doctor-ok', 'src/doctor.mjs', 'return { ok: !!runtime', 'return { ok: updateInfo?.update_available !== true && !!runtime'],
  ['plain-doctor-skills', 'src/doctor.mjs', 'installed = installedSkills(await skillStatus({ home: skillHome }));', 'installed = undefined;'],
  ['plain-doctor-ok', 'src/doctor.mjs', '(agent === undefined || skills?.current === true)', "(agent === undefined ? installed?.status !== 'outdated' : skills?.current === true)"],
  ['plain-doctor-attention', 'src/doctor.mjs', "installations.some(i => i.status !== 'current' && !SKILL_REFRESH.has(i.status)) ? 'needs_attention'", "false ? 'needs_attention'"],
  ['plain-doctor-refresh', 'src/doctor.mjs', "new Set(['outdated', 'legacy', 'unmanaged'])", "new Set(['legacy', 'unmanaged'])"],
  ['failed-wait-code', 'src/media.mjs', "task.error?.code ? ` with error code ${task.error.code}` : ''", "''"],
  ['failed-wait-status', 'src/media.mjs', "task.status === 'failed' ? 'failed' : 'was cancelled'", "'failed'"],
  ['failed-shared-channel', 'src/platform/core/src/services/error-handler.js', "code.startsWith('channel_') ? 'service_unavailable' : code", 'code'],
  ['failed-shared-billing', 'src/platform/core/src/tools/task-format.js', "status === 'failed' && billing.charge_status !== 'charged'", 'false'],
  ['failed-shared-list', 'src/platform/core/src/tools/list-tasks.js', "|| item.status === 'failed'", ''],
  ['failed-shared-message', 'src/platform/core/src/services/error-handler.js', 'publicTaskMessage(error.message)', 'undefined'],
  ['failed-shared-docs-link', 'src/platform/core/src/services/public-error.js', "&& !url.pathname.includes('//')", '&& false'],
  // Local waits: one deadline bounds every round, read, renewal check, pause and the optional update notice.
  ['wait-deadline-round-seconds', 'src/media.mjs', 'Math.floor((left + ROUND_DRIFT_MS) / 1000)', 'Math.ceil(left / 1000)'],
  ['wait-deadline-round-deadline', 'src/media.mjs', '/ 1000)) }, { deadline });', '/ 1000)) });'],
  ['wait-deadline-later-round-needs-time', 'src/media.mjs', '(rounds === 0 ? MIN_ROUND_MS : NEXT_READ_MIN_MS)', 'MIN_ROUND_MS'],
  ['wait-deadline-first-round-always', 'src/media.mjs', 'rounds === 0 ? MIN_ROUND_MS :', 'rounds === 0 ? NEXT_READ_MIN_MS :'],
  ['wait-deadline-polling-rhythm', 'src/media.mjs', 'pollIntervalMs(task.type) - sinceRead', '0'],
  ['wait-deadline-pause-bounded', 'src/media.mjs', 'pollIntervalMs(task.type) - sinceRead), rest)', 'pollIntervalMs(task.type) - sinceRead), Infinity)'],
  ['wait-deadline-round-timeout-continues', 'src/media.mjs', "if (!['task_query_timeout', 'wait_deadline_reached'].includes(error.code)) throw error;", 'throw error;'],
  ['wait-deadline-timeout-unverifies', 'src/media.mjs', "last = { ...last, status_check: 'unverified' };", 'last = { ...last };'],
  ['wait-deadline-unverified-snapshot', 'src/media.mjs', "read_at: task.read_at ?? last?.read_at, status_check: 'unverified' }", "read_at: task.read_at ?? last?.read_at, status_check: 'verified' }"],
  ['wait-deadline-renewal-covers-wait', 'src/auth.mjs', 'const coversWait = !force && Number.isFinite(left)', 'const coversWait = false && Number.isFinite(left)'],
  ['wait-deadline-renewal-needs-time', 'src/auth.mjs', 'if (left < REFRESH_MIN_MS) throw', 'if (false) throw'],
  ['wait-deadline-renewal-forced', 'src/auth.mjs', 'const coversWait = !force && Number.isFinite(left)', 'const coversWait = Number.isFinite(left)'],
  ['wait-deadline-credentials-deadline', 'src/api.mjs', 'this.credentials.access(attempt > 0, { deadline })', 'this.credentials.access(attempt > 0)'],
  ['wait-deadline-context-deadline', 'src/api.mjs', '...(deadline !== undefined ? { deadline } : {}) } };', '} };'],
  ['wait-deadline-query-timeout-code', 'src/api.mjs', "'task_status_unknown', 'task_query_timeout']", "'task_status_unknown']"],
  ['wait-deadline-notice-deadline', 'src/cli.mjs', 'timer = setTimeout(resolve, left);', 'timer = setTimeout(resolve, left + 2_000);'],
  // One generation per estimate: a refresh replaces its quote and keeps its request ID; only the current quote is submittable.
  ['quote-intent-current-only', 'src/media.mjs', 'await this.requireActive(quote, kind);', ''],
  ['quote-intent-recheck', 'src/media.mjs', 'const current = await this.refreshable(intentId);', 'const current = before;'],
  ['quote-intent-version', 'src/media.mjs', "requireThat(current.id === before.id, 'quote_refresh_conflict',", "requireThat(true, 'quote_refresh_conflict',"],
  ['quote-intent-request-id', 'src/media.mjs', 'client_request_id: current.client_request_id, refreshed_from: current.id', 'refreshed_from: current.id'],
  ['quote-intent-shared-lock', 'src/media.mjs', 'return this.state.lock(`quote-${lock}`, async () => {', 'return this.state.lock(`quote-${id}`, async () => {'],
  ['quote-intent-first-check', 'src/media.mjs', 'const before = await this.state.lock(lock, () => this.refreshable(intentId));', 'const before = await this.load(id);'],
  ['quote-intent-incomplete', 'src/media.mjs', "if (!intent) throw new CliError('quote_refresh_incomplete',", "if (false) throw new CliError('quote_refresh_incomplete',"],
  ['quote-intent-supersede-mark', 'src/media.mjs', "await this.state.write('quotes', current.id, { ...current, state: 'superseded', superseded_by: next.id });", ''],
  ['quote-intent-active-task', 'src/media.mjs', "if (active?.task_id) throw new CliError('quote_superseded',", "if (false) throw new CliError('quote_superseded',"],
  ['quote-intent-active-recovery', 'src/media.mjs', "if (RECOVERABLE.includes(active?.state)) throw new CliError('quote_superseded',", "if (false) throw new CliError('quote_superseded',"],
  ['quote-intent-refresh-recovery', 'src/media.mjs', ": !isBatch(active) && RECOVERABLE.includes(active.state) ? { recovery:", ': false ? { recovery:'],
  // The vendored core prices Midjourney settings from model_params and promptless V7 edits as fast.
  ['mj-quote-nested-read', 'src/platform/core/src/services/pricing-quote-client.js', ': nestedSpec[key] ? nestedInput[key] : undefined', ': undefined'],
  ['mj-quote-prompt-present', 'src/platform/core/src/services/pricing-quote-client.js', "typeof input.prompt === 'string' && effectiveMjV7EditPrompt(input.prompt) !== ''", 'true'],
  // An estimate short of billing usage names it and how to give it as CLI options, and shows no zero total.
  ['unknown-total-help', 'src/media.mjs', "quote.estimate?.status !== 'needs_input' || !quote.estimate.usage_help?.length", 'true'],
  ['unknown-total-mapping', 'src/media.mjs', "'In the CLI, media_seconds is --media-seconds and pricing_parameters is --pricing-parameters (a JSON object).'].join('\\n')", "].join('\\n')"],
  ['unknown-total-zero-amounts', 'src/platform/core/src/services/pricing-rules-estimate.js', "...(status === 'needs_input' ? {} : {", '...(false ? {} : {'],
  // GPT Image token models: a reference price, ignored token counts, 1.5 times the reference against a budget, no quote at 0.
  ['reference-cap-allowance', 'src/media.mjs', '!referenceBudgetExceeded(quote.pricing_quote.total_uc, cap)', '!rulesBudgetExceeded(quote.pricing_quote.total_uc, cap)'],
  ['reference-cap-refused', 'src/media.mjs', "const reference = quote.estimate?.status === 'token_billed' && Number.isFinite(quote.estimate.max_usd)", 'const reference = false && Number.isFinite(quote.estimate.max_usd)'],
  ['reference-range-unchecked', 'src/media.mjs', "quote.estimate?.status === 'token_billed' && quote.estimate.max_usd !== undefined", 'false'],
  ['reference-status', 'src/platform/core/src/services/pricing-rules-estimate.js', "reserved?.gpt || reserved?.omni || reserved?.qwen || reserved?.minimax ? 'token_billed' : 'estimated'", "reserved?.gpt || reserved?.omni || reserved?.qwen || reserved?.minimax ? 'estimated' : 'estimated'"],
  ['reference-counts-hashed', 'src/platform/core/src/services/pricing-rules-estimate.js', '.filter(name => declared.has(name) && (/tokens$/.test(name) || svgAuthor(name))).sort() : [];', '.filter(() => false) : [];'],
  ['reference-zero-total', 'src/platform/core/src/services/pricing-rules-estimate.js', 'if (total === 0n) {', 'if (false) {'],
  ['reference-balance', 'src/platform/core/src/tools/estimate-cost.js', "(estimate.status === 'estimated' || estimate.status === 'token_billed') && estimate.max_credits !== undefined", "estimate.status === 'estimated' && estimate.max_credits !== undefined"],
  ['reference-omni', 'src/platform/core/src/services/pricing-rules-estimate.js', "if (isOmniTokenModel(id)) {\n        const usage = omniReservation(", "if (false) {\n        const usage = omniReservation("],
  ['reference-qwen', 'src/platform/core/src/services/pricing-rules-estimate.js', "if (isQwenTTSModel(id)) {\n        const usage = qwenTTSReservation(", "if (false) {\n        const usage = qwenTTSReservation("],
  ['reference-omni-tiers', 'src/platform/core/src/services/omni-tokens.js', 'return reservation.input_videos?.resolution_assumed ? [...TIERS] : [];', 'return [];'],

  // Workflow commands: the one request to the MCP service and what the CLI does with its answer.
  ['workflow-quality-no-4k', 'src/cli.mjs', "['480p', '720p', '1080p', '4k'].includes(options.quality)", "['480p', '720p', '1080p'].includes(options.quality)"],
  ['workflow-token-header', 'src/workflow.mjs', "headers: { Authorization: `Bearer ${access.access_token}`, 'Content-Type': 'application/json',", "headers: { 'Content-Type': 'application/json',"],
  ['workflow-renew-once', 'src/workflow.mjs', 'if (attempt === 0) continue;', 'if (false) continue;'],
  ['workflow-unknown-tool', 'src/workflow.mjs', "const unknown = /tool \\S+ not found|unknown tool/i.test(said);", 'const unknown = false;'],
  ['workflow-refused-values', 'src/workflow.mjs', "if (/input validation error|invalid arguments|invalid params/i.test(said)) throw", 'if (false) throw'],
  ['workflow-account-category', 'src/workflow.mjs', "(BROAD_CATEGORIES.has(category) || !category ? finer : category)", '(finer)'],
  ['workflow-finer-code', 'src/workflow.mjs', "(BROAD_CATEGORIES.has(category) || !category ? finer : category)", '(category)'],
  ['workflow-cut-off-read-kept', 'src/workflow.mjs', 'if (KEPT_FAILURES.has(code)) return { ...data, ok: false, text };', ''],
  ['workflow-result-whole', 'src/workflow.mjs', '      return { ...data, text };\n    }\n    throw new CliError', '      return { ...data, text: safeMessage(text) };\n    }\n    throw new CliError'],
  ['workflow-unmarked-result', 'src/workflow.mjs', 'if (data.ok !== true) throw unreadable(name);', ''],
  ['workflow-run-forwarded', 'src/workflow.mjs', "...(section !== undefined ? { section } : {}), ...(run !== undefined ? { run_id: run } : {}) });", "...(section !== undefined ? { section } : {}) });"],
  ['workflow-commands-shown', 'src/workflow.mjs', '...lines, \'\', result.text', 'result.text'],
  ['ad-refresh-hook-style', 'src/ad-refresh.mjs', '{hook_style:styles}', '{hook_style:[...styles].reverse()}'],
  ['ad-refresh-prompt-length', 'src/ad-refresh.mjs', '[...prompt].length <= 2000', 'prompt.length <= 2000'],
  ['ad-refresh-keep-order', 'src/ad-refresh.mjs', 'keep.from < keep.to', 'keep.from <= keep.to'],
  ['ad-refresh-success-hook', 'src/ad-refresh.mjs', 'video_url:v.hook_video_url', 'video_url:v.video_url'],
  ['ad-refresh-approved-amount', 'src/ad-refresh.mjs', 'confirmed_uc: saved.estimate_uc', 'confirmed_uc: saved.estimate_uc + 1'],
  ['ad-refresh-retry-id', 'src/ad-refresh.mjs', 'const request_id = journal;', 'const request_id = crypto.randomUUID();'],
  ['ad-refresh-hook-selection', 'src/ad-refresh.mjs', '(options.index === undefined || clip.version === index)', 'true'],
  ['ad-refresh-hook-saved', 'src/ad-refresh.mjs', 'if (clip.video_url) targets.push', 'if (false) targets.push'],
  ['ad-refresh-failed-download', 'src/ad-refresh.mjs', "!failures.includes(index)", "true"],
  ['ad-refresh-failed-batch', 'src/ad-refresh.mjs', "row.status === 'failed'", "false"],
  ['ad-refresh-download-version', 'src/ad-refresh.mjs', '.find(v => v.version === index)', '.find(v => v.version === 1)'],
  ['ad-refresh-end-card-optional', 'src/ad-refresh.mjs', 'first === undefined ? second === undefined : validLine(first)', 'validLine(first)'],
  ['ad-refresh-end-card-line2-alone', 'src/ad-refresh.mjs', 'first === undefined ? second === undefined', 'first === undefined ? true'],
  ['ad-refresh-end-card-mode', 'src/ad-refresh.mjs', "mode === 'hook_and_end_card' || (first === undefined && second === undefined)", 'true'],
  ['ad-refresh-end-card-absent', 'src/ad-refresh.mjs', '...(first && { end_card:', '...({ end_card:'],
  ['ad-refresh-end-card-help', 'src/help.mjs', 'Optional exact text for the end card. Leave it out and we make the end card from your ad.', 'Required for a new end card'],
  ['workflow-target-forwarded', 'src/workflow.mjs', '...(target !== undefined ? { target } : {}), ', ''],
  ['workflow-empty-target', 'src/workflow.mjs', "requireThat(target.trim(), 'invalid_input', 'The target file is empty.');", ''],
  ['workflow-target-size', 'src/workflow.mjs', 'requireThat(stat.size <= MAX_TARGET_BYTES,', 'requireThat(true,'],
  ['workflow-read-may-run', 'src/workflow.mjs', "name === 'analyze_video' && response.status >= 500 ? READ_MAY_RUN", 'false ? READ_MAY_RUN'],
  ['workflow-estimate-needs-plan', 'src/cli.mjs', "requireThat(options.seconds !== undefined && options.keyframes !== undefined, 'missing_option',", "requireThat(true, 'missing_option',"],
  ['workflow-analyze-needs-run', 'src/cli.mjs', "requireThat(options.run && options.step && options.purpose, 'missing_option',", "requireThat(true, 'missing_option',"],
  ['workflow-rate-limit-code', 'src/workflow.mjs', 'if (response.status === 429) {', 'if (false) {'],
  // models pricing: signed in it reads the account's own rules; without a login it still reads the public ones.
  ['account-pricing-models-pricing-anonymous', 'src/api.mjs', 'access ? this.context(access, name, deadline) :', 'false ? this.context(access, name, deadline) :'],
  ['account-pricing-models-pricing-needs-login', 'src/api.mjs', 'catch (error) { if (this.signal?.aborted) throw error; }', 'catch (error) { throw error; }'],
  // Workflow attribution: the run and step named with a quote travel with it and nowhere else; the two commands pass on what was asked.
  ['attribution-quote-keeps-binding', 'src/media.mjs', 'const argsToSubmit = { ...input, ...(workflow ? { workflow } : {}), model: quote.model,', 'const argsToSubmit = { ...input, model: quote.model,'],
  ['attribution-needs-run-and-step', 'src/cli.mjs', "/^wfr-[0-9a-f]{20}-[0-9a-f]{10}$/.test(options.run ?? '') && /^[a-z][a-z0-9_]{0,39}$/.test(options.step ?? '')", "/^wfr-[0-9a-f]{20}-[0-9a-f]{10}$/.test(options.run ?? '') || /^[a-z][a-z0-9_]{0,39}$/.test(options.step ?? '')"],
  ['attribution-run-format', 'src/cli.mjs', "/^wfr-[0-9a-f]{20}-[0-9a-f]{10}$/.test(options.run ?? '')", 'Boolean(options.run)'],
  ['attribution-step-format', 'src/cli.mjs', "/^[a-z][a-z0-9_]{0,39}$/.test(options.step ?? '')", 'Boolean(options.step)'],
  ['attribution-fixed-with-quote', 'src/cli.mjs', 'requireThat(options.run === undefined && options.step === undefined && !DIRECT_OPTIONS.some(', 'requireThat(!DIRECT_OPTIONS.some('],
  ['attribution-fixed-on-refresh', 'src/cli.mjs', "requireThat(!['run','step','model', 'input',", "requireThat(!['model', 'input',"],
  ['attribution-direct-binding', 'src/cli.mjs', "return { model: options.model, ...body, ...(workflow ? { workflow } : {}),", 'return { model: options.model, ...body,'],
  ['attribution-command-deliver-needs-run', 'src/cli.mjs', "requireThat(options.run, 'missing_option', 'Pass --run RUN_ID for the selected video.');", ''],
  ['attribution-command-deliver-run', 'src/cli.mjs', "workflows.call('record_workflow_delivery', { run_id: options.run, task_id: id,", "workflows.call('record_workflow_delivery', { task_id: id,"],
  ['attribution-command-deliver-previous', 'src/cli.mjs', "...(options['previous-task'] ? { previous_task_id: options['previous-task'] } : {}) });", '});'],
  ['attribution-command-deliver-help', 'src/cli.mjs', '                                 Record the finished video a workflow run delivered (free)\n', ''],
  ['attribution-command-task-id-read', 'src/workflow.mjs', "/^task-unified-[A-Za-z0-9-]{4,96}$/.test(videoUrl) ? { input_task_id: videoUrl }", "false ? { input_task_id: videoUrl }"],
  ['attribution-command-task-id-whole', 'src/workflow.mjs', '/^task-unified-[A-Za-z0-9-]{4,96}$/.test(videoUrl)', '/task-unified-[A-Za-z0-9-]{4,96}/.test(videoUrl)'],
  // A run's paid steps carry the call source mcp_workflow (shared code); ordinary generation carries none.
  ['attribution-source-header', 'src/platform/core/src/services/api-client.js', "headers['X-EvoLink-Source'] = WORKFLOW_CALL_SOURCE;", ''],
  ['attribution-source-everywhere', 'src/platform/core/src/services/api-client.js', 'if (options.workflow) {', "headers['X-EvoLink-Source'] = WORKFLOW_CALL_SOURCE; if (options.workflow) {"],
  ['attribution-source-on-every-call', 'src/platform/core/src/services/http-policy.js', "'X-Evo-Tool': tool,", "'X-Evo-Tool': tool, 'X-EvoLink-Source': WORKFLOW_CALL_SOURCE,"],
];

// Mutants of the update, login, local-wait and quote-refresh changes run only the test that covers them, which keeps the CI matrix fast.
const PATTERNS = {
  ...Object.fromEntries(['approval-price-rise', 'approval-input-change', 'approval-same-price-refused',
    'approval-lower-price-refused', 'approval-rules-version-refused', 'approval-account-same-price-refused',
    'approval-fingerprint-unchecked'].map(name => [name, '^seed 20261015:|^a quote holds for 24 hours'])),
  'approval-resume-allows-price-rise': '^tasks resume follows',
  'approval-resume-refusal-code': '^tasks resume follows',
  'recovery-window': '^tasks resume replays',
  'recovery-window-boundary': '^tasks resume replays',
  'recovery-window-origin': '^tasks resume replays',
  'direct-skip-flag': '--skip-estimate|^a direct submission',
  'direct-estimates': '--skip-estimate|^a direct submission',
  'direct-options-need-skip': '--skip-estimate|^the CLI reads a batch',
  'approval-resume-allows-expired': 'tasks resume follows the same rule',
  'approval-generate-allows-expired': 'a quote submits before its expiry|a quote holds for 24 hours',
  'approval-resume-batch-allows-price-rise': 'a partly submitted batch|a higher replacement estimate',
  'direct-forbids-quote': 'the CLI reads a batch',
  'batch-402-ignored': 'verified rejection stops the queue',
  'batch-unknown-missing': 'CLI retains unknown',
  'batch-family-window': 'family receipts: open',
  'batch-family-expires': 'family receipts: open',
  'batch-family-blocked': 'family receipts: open',
  'batch-family-lower': 'replacement recovery: still-over',
  'batch-family-price-source': 'replacement recovery: still-over',
  'batch-family-unverified': 'family receipts: lost-file',
  'batch-family-after-save': 'family CLI process missing',
  'batch-family-immutable': 'family CLI process corrupt',
  'batch-family-pauses': 'family pause: insufficient_quota',
  'batch-family-action': 'family pause: token_daily_quota_exceeded',
  'batch-family-refused-code': 'family pause: insufficient_token_quota',
  'batch-family-banner': 'family after save: original missing',
  'batch-family-read-only': 'family closed outage: 503',
  'batch-family-identity-field': 'family after save: original missing',
  'batch-family-post-probe': 'family after save: replacement disconnect',
  'batch-family-renewed': 'family after save: renewed login',
  'batch-family-no-post': 'family before dispatch: 503',
  'batch-family-old-action': 'family pause: stale balance',
  'batch-family-probe-owner': 'family after save: original other',
  'batch-family-tag': 'family pause: token_daily_quota_exceeded',
  'batch-family-fees': 'family receipts: fees',
  'batch-family-identity': 'family receipts: key',
  'batch-family-mixed': 'family receipts: conflict',
  'batch-family-unknown': 'family receipts: open',
  'batch-family-resume': 'family receipts: retained',
  'batch-family-refusal': 'family receipts: denied',
  'batch-wait-refused': 'the CLI reads a batch',
  'batch-quote-wait-refused': 'the CLI reads a batch',
  'batch-file-limit': 'the CLI reads a batch',
  'batch-jsonl': 'the CLI reads a batch',
  'batch-one-line': 'the CLI reads a batch',
  'batch-view-inputs': 'one batch quote prices each',
  'batch-closed-state': 'an approved batch can spend',
  'batch-partial-recoverable': 'an approved batch can spend',
  'batch-repeat-refusal-closes': 'an input whose request ID',
  'batch-submitted-readback': 'an input whose request ID',
  'batch-refused-before-keeps-partial': 'a partly submitted batch',
  'batch-finish-command': 'a batch submits its inputs together',
  'batch-collect-command': 'a batch submits its inputs together',
  'batch-unknown-command': 'a lost batch receipt',
  'batch-never-resubmit': 'a batch submits its inputs together',
  'batch-stale-offer': 'replacement rotation: repriced',
  'batch-video-hold': 'replacement video hold',
  'batch-video-original': 'replacement video hold',
  'batch-stale-budget': 'replacement recovery: history',
  'batch-zero-send': 'replacement recovery: spent',
  'batch-preflight': 'replacement recovery: unavailable',
  'batch-key-rotation': 'replacement recovery: relogin',
  'callback-state': 'callback rejects wrong state',
  ...Object.fromEntries([
    [['update-equal-version', 'update-older-version', 'update-stable-only', 'update-body-limit', 'update-deadline', 'update-abandoned-count'], '^a forced check reports a newer release'],
    [['update-opt-out', 'update-opt-out-values', 'update-no-update-notifier', 'update-ci', 'update-loopback'], '^every switch, convention and server combination'],
    [['update-cache-interval', 'update-forced-check', 'update-clock-skew', 'update-keep-verified'], '^cache state, registry answer'],
    [['update-claim-first', 'update-forced-claim'], '^an unwritable state directory'],
    [['update-notice-throttle', 'update-notice-aborted'], '^notices repeat a release'],
    [['update-stderr', 'update-help-check', 'update-before-validation', 'update-after-validation', 'update-command-notice', 'update-auth-status-offline'], '^main prints the notice on stderr'],
    [['update-doctor-ok', 'plain-doctor-skills', 'plain-doctor-ok', 'plain-doctor-attention', 'plain-doctor-refresh'], '^plain doctor reports update'],
    [['auth-status-offline', 'login-update-advice', 'login-update-isolation'], '^auth status is an offline view'],
    [['login-failure-advice', 'login-interrupt-quiet'], '^a failed login still names an available update'],
    [['doctor-update-advice', 'doctor-update-isolation', 'setup-update-isolation'], '^doctor and setup report the latest published release'],
    [['wait-deadline-round-seconds', 'wait-deadline-round-deadline', 'wait-deadline-later-round-needs-time', 'wait-deadline-first-round-always', 'wait-deadline-polling-rhythm', 'wait-deadline-pause-bounded'], '^rounds share one deadline'],
    [['wait-deadline-round-timeout-continues'], '^a round that ran out of time'],
    [['wait-deadline-timeout-unverifies', 'wait-deadline-unverified-snapshot'], '^after a verified status'],
    [['wait-deadline-renewal-covers-wait', 'wait-deadline-renewal-needs-time', 'wait-deadline-renewal-forced', 'wait-deadline-credentials-deadline'], '^near a deadline'],
    [['wait-deadline-context-deadline', 'wait-deadline-query-timeout-code'], '^one get_task round carries'],
    [['wait-deadline-notice-deadline'], '^the update notice is awaited'],
    [['quote-intent-current-only', 'quote-intent-request-id', 'quote-intent-first-check', 'quote-intent-supersede-mark', 'quote-intent-active-task'], '^a refresh replaces the quote'],
    [['quote-intent-recheck'], '^a submission that finishes while a refresh waits'],
    [['quote-intent-shared-lock'], '^a refresh during the current quote'],
    [['quote-intent-version'], '^two refreshes at once'],
    [['quote-intent-incomplete'], '^crash orderings'],
    [['quote-intent-active-recovery', 'quote-intent-refresh-recovery'], '^an unverified submission of the current quote'],
    [['state-replace-retry', 'state-replace-windows-only', 'state-replace-codes', 'state-replace-limit'], '^on Windows a replacement denied'],
    [['mj-quote-nested-read', 'mj-quote-prompt-present'], '^Midjourney settings in model_params'],
    [['unknown-total-help', 'unknown-total-mapping', 'unknown-total-zero-amounts'], '^an estimate without its billing usage'],
    [['workflow-token-header', 'workflow-result-whole', 'workflow-run-forwarded', 'workflow-commands-shown'], '^workflow rules: one tools/call'],
    [['workflow-estimate-needs-plan'], '^workflow estimate: the planned output'],
    [['attribution-quote-keeps-binding', 'attribution-needs-run-and-step', 'attribution-run-format', 'attribution-step-format', 'attribution-fixed-with-quote', 'attribution-fixed-on-refresh', 'attribution-direct-binding', 'attribution-source-header', 'attribution-source-everywhere'], '^workflow ownership travels with the quote'],
    [['attribution-source-on-every-call'], '^real CLI processes: discovery'],
    [['attribution-command-deliver-needs-run', 'attribution-command-deliver-run', 'attribution-command-deliver-previous', 'attribution-command-deliver-help', 'attribution-command-task-id-read', 'attribution-command-task-id-whole'], '^workflow deliver and a task ID'],
    [['workflow-target-forwarded', 'workflow-empty-target', 'workflow-target-size', 'workflow-analyze-needs-run'], '^video analyze: the read is passed on'],
    [['workflow-account-category', 'workflow-finer-code', 'workflow-cut-off-read-kept', 'workflow-unmarked-result'], '^a failed read exits non-zero'],
    [['workflow-renew-once', 'workflow-unknown-tool', 'workflow-refused-values', 'workflow-rate-limit-code', 'workflow-read-may-run'], '^a service without workflows'],
    [['repeat-partial', 'repeat-every-result', 'repeat-partial-text', 'repeat-partial-data', 'repeat-internal-error', 'repeat-error-message', 'repeat-error-data', 'repeat-error-exit-code', 'repeat-error-text', 'repeat-list-command'], '^tasks resume says to check'],
    [['repeat-accepted-read', 'repeat-accepted-single', 'repeat-accepted-single-any', 'repeat-accepted-part', 'repeat-accepted-older', 'repeat-accepted-original', 'repeat-accepted-last', 'repeat-accepted-replacements', 'repeat-accepted-one-replacement', 'repeat-accepted-loop', 'repeat-accepted-summary', 'repeat-accepted-generations', 'repeat-accepted-unproven'], '^tasks resume keeps'],
  ].flatMap(([names, pattern]) => names.map(name => [name, pattern]))),
};

let killed = 0;
// Validate the entire manifest before spawning the first test, including when CI runs a shard.
const sources = new Map();
const names = new Set();
const problems = [];
for (const [name, file, before, after] of mutants) {
  if (names.has(name)) problems.push('Duplicate mutation: ' + name);
  names.add(name);
  if (!sources.has(file)) sources.set(file, await fs.readFile(path.join(packageRoot, file), 'utf8'));
  const count = sources.get(file).split(before).length - 1;
  if (count !== 1 || before === after) problems.push(name + ' in ' + file + ': ' + count + ' targets');
}
if (problems.length) throw new Error(problems.join('\n'));
const shard = process.env.EVOLINK_MUTATION_SHARD ?? '1/1';
const [part, total] = shard.split('/').map(Number);
if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || part > total || total > mutants.length ||
    (process.env.EVOLINK_MUTATION_ONLY && total !== 1)) throw new Error('Invalid mutation shard');
const selected = mutants.filter(([name], i) => process.env.EVOLINK_MUTATION_ONLY
  ? name === process.env.EVOLINK_MUTATION_ONLY : i % total === part - 1);
console.log('Mutation shard ' + shard + ': ' + selected.length + ' of ' + mutants.length);
if (!selected.length) throw new Error('Unknown mutation name');
for (const [name, file, before, after] of selected) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-mutant-'));
  try {
    for (const dir of ['src', 'test', 'bin', 'skills']) await fs.cp(path.join(packageRoot, dir), path.join(home, dir), { recursive: true });
    await fs.copyFile(path.join(packageRoot, 'package.json'), path.join(home, 'package.json'));
    await fs.symlink(path.join(packageRoot, 'node_modules'), path.join(home, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const target = path.join(home, file); const source = await fs.readFile(target, 'utf8');
    if (!source.includes(before)) throw new Error(`Missing mutation target: ${name}`);
    await fs.writeFile(target, source.replace(before, after));
    const files = name.startsWith('task-response-') ? ['task-response.test.mjs']
      : name.startsWith('search-') ? ['search-pricing.test.mjs']
      : name.startsWith('seedance-') ? ['seedance-pricing.test.mjs']
      : name.startsWith('quote-ttl-') ? ['quote-expiry.test.mjs']
      : name.startsWith('approval-') ? ['quote-expiry.test.mjs', 'direct-batch.test.mjs']
      : name.startsWith('repeat-') ? ['direct-batch.test.mjs']
      : ['direct-', 'batch-', 'expired-', 'recovery-'].some(prefix => name.startsWith(prefix)) ? ['direct-batch.test.mjs']
      : ['rest-capability', 'rest-strict-input', 'rest-origin', 'file-credential-isolation', 'shared-estimate-fresh', 'shared-submit-fresh', 'quote-api-origin', 'oauth-metadata-origin', 'oauth-token-scope', 'oauth-new-grant-refresh', 'utm-cli-campaign'].includes(name) ? ['api.test.mjs']
      : name.startsWith('delivery-') || ['page-forwarding', 'capability-before-call'].includes(name) ? ['capabilities.test.mjs']
      : name === 'error-refusal-evidence' ? ['media.test.mjs']
      : name.startsWith('error-passthrough-') ? ['error-projection.test.mjs', 'task-response.test.mjs']
      : name.startsWith('failed-') ? ['failed-task.test.mjs']
      : name === 'callback-state' ? ['auth.test.mjs']
      : name.startsWith('status-') || name === 'task-specific-help' ? ['task-help.test.mjs']
      : name.startsWith('lock-') || name.startsWith('state-replace-') ? ['state.test.mjs']
      : ['request-id', 'journal', 'download-ua'].includes(name) ? ['e2e.test.mjs']
      : name.startsWith('update-') || name.startsWith('plain-doctor-') ? ['update.test.mjs']
      : ['auth-status-offline', 'login-update-advice', 'login-update-isolation', 'login-failure-advice', 'login-interrupt-quiet'].includes(name) ? ['auth.test.mjs']
      : ['doctor-update-advice', 'doctor-update-isolation', 'setup-update-isolation'].includes(name) ? ['setup.test.mjs']
      : name.startsWith('wait-deadline-') ? ['wait-deadline.test.mjs']
      : name.startsWith('quote-intent-') ? ['quote-intent.test.mjs']
      : name.startsWith('mj-quote-') ? ['mj-pricing.test.mjs']
      : name.startsWith('unknown-total-') ? ['unknown-total.test.mjs']
      : name.startsWith('reference-') ? ['token-billed.test.mjs']
      : name.startsWith('attribution-command-') ? ['workflow.test.mjs']
      : name.startsWith('attribution-') ? ['e2e.test.mjs']
      : name.startsWith('workflow-') ? ['workflow.test.mjs']
      : name.startsWith('ad-refresh-') ? ['ad-refresh.test.mjs']
      : name.startsWith('balance-short-') ? ['balance-shortfall.test.mjs']
      : name.startsWith('account-pricing-') ? ['account-pricing.test.mjs']
      : ['media.test.mjs', 'auth.test.mjs', 'acceptance.test.mjs', 'readiness.test.mjs', 'setup.test.mjs', 'skills.test.mjs'];
    const tests = files.map(n => path.join(home, 'test', n));
    const selection = PATTERNS[name] ? [`--test-name-pattern=${PATTERNS[name]}`] : [];
    const run = spawnSync(process.execPath, ['--test', ...selection, ...tests], { cwd: home, encoding: 'utf8', timeout: process.platform === 'win32' ? 120_000 : 60_000 });
    const output = `${run.stdout || ''}\n${run.stderr || ''}`;
    const needsAssertion = name.startsWith('batch-video-') || name.startsWith('batch-family-') || name === 'quote-intent-shared-lock' || name === 'quote-intent-refresh-recovery';
    const asserted = !needsAssertion || /ERR_ASSERTION|AssertionError/.test(output);
    if (asserted && run.status > 0 && !run.error && /not ok \d+|✖ /.test(output) && !/SyntaxError:|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(output)) { killed++; console.log(`DETECTED ${name}`); }
    else { console.error(`${run.error || run.signal ? 'INCONCLUSIVE' : 'SURVIVED'} ${name} (status=${run.status}, signal=${run.signal}, error=${run.error?.code || 'none'})\n${output.slice(-2000)}`); process.exitCode = 1; }
  } finally { await fs.rm(home, { recursive: true, force: true }); }
}
console.log(`${killed}/${selected.length} mutations detected`);
