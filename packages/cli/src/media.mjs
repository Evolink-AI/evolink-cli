import { randomUUID } from 'node:crypto';
import { hash } from './state.mjs';
import { CliError, requireThat, fileError } from './errors.mjs';
import { APPROVAL_TTL_MS, REFERENCE_BUDGET_FACTOR, priceRose, referenceBudgetExceeded, rulesBudgetExceeded, remainingNoticeBudget } from './platform/core/src/services/pricing-rules-estimate.js';
import { compareDecimal } from './platform/core/src/services/pricing-quote-client.js';
import { batchSummary, publicRefusal, summaryText, limitAction, activePause, requiresIdentityCheck } from './platform/core/src/services/batch-generation.js';
import { inheritBatch, replacementBudget, sameBudget, retire, temporaryBalanceFailure } from './platform/core/src/services/batch-budget.js';
import { DASHBOARD_URL, TOP_UP_URL } from './platform/core/src/services/http-policy.js';
import { withUtm } from './platform/core/src/services/utm.js';
import { dashboardCheck, money, repeatNotice } from './platform/core/src/tools/shared.js';
import { NEXT_READ_MIN_MS, pollIntervalMs } from './platform/core/src/tools/task-format.js';

/** Site links written here, outside a platform call, where the shared core's trackedLink would not know the caller. */
const cliLink = url => withUtm(url, 'cli');

/** Longest single get_task round inside a local wait; each round shares the wait's one deadline. */
const WAIT_ROUND_SECONDS = 30;
const ROUND_PAUSE_MS = 500;
/** The first round starts with at least this much of the wait left; a later round needs the shared core's NEXT_READ_MIN_MS. */
const MIN_ROUND_MS = 300;
/** Drift ignored when the time left becomes whole seconds; the shared core still ends each round at the deadline. */
const ROUND_DRIFT_MS = 50;
const WAIT_STOPS_LOCAL = 'Stopping does not cancel the task.';
/**
 * EvoLink keeps a request ID's outcome for 24 hours (agent idempotency); after that the same ID could start a second
 * paid task. Recovery with the original ID stays an hour inside that window, counted from the first submission.
 */
export const RECOVERY_WINDOW_MS = 23 * 60 * 60_000;
/** Saved states that tasks resume replays with the original request ID. */
const RECOVERABLE = ['submitting', 'outcome_unknown', 'partial'];

/** A quote for several inputs of one model (estimate --inputs-file), submitted in one call. */
const isBatch = quote => Array.isArray(quote.args?.inputs);
const SUMMARY_UNAVAILABLE = 'Earlier receipts are unavailable. Keep the saved task IDs and verify the original batch. Do not submit again.';

/**
 * A quote holds until its expires_at, 24 hours after the estimate at most. Past it a first submission needs a new
 * estimate and approval; recovery cannot replay it either, so the user checks what already went through first.
 */
function replacementRefresh(quote, code) {
  const next = `Resume the original batch with evolink tasks resume --quote ${quote.parent_quote} to check its current replacement. Do not start another batch.`;
  const reason = code === 'estimate_unavailable' ? 'is unavailable' : code === 'price_changed' ? 'changed' : 'expired';
  return new CliError(code, `The replacement estimate ${reason}. Nothing was submitted. ${next}`,
    { quote_id: quote.id, next_step: next, submission_allowed: false, charged: 'no' });
}

function expiredQuote(quote, id, resume) {
  if (quote.parent_quote && !resume) return replacementRefresh(quote, 'quote_expired');
  const at = new Date(quote.expires_at).toISOString(), batch = isBatch(quote), ids = quote.task_ids ?? [];
  const list = 'evolink tasks list --since 2d', collect = ids.length ? `evolink tasks batch --ids ${ids.join(',')}` : undefined;
  const message = !resume ? `This quote expired at ${at}. Refresh it with evolink estimate --refresh-quote ${id} and obtain the user's approval again. Nothing was submitted.`
    : batch ? `This quote expired at ${at}, so its batch cannot be finished with it. Check ${collect ? `${collect} and ${list}` : list} first to see which inputs went through; use only the current replacement offered by the original batch. Do not start a separate batch. Nothing was submitted.`
      : `This quote expired at ${at}, so its submission cannot be recovered with it. Check ${list} first to see whether it went through; only if it did not, estimate it again and, after the user approves, submit it as a new generation. Nothing was submitted.`;
  return new CliError('quote_expired', message, { quote_id: id, client_request_id: quote.client_request_id, expired_at: at, submission_allowed: false,
    ...(ids.length ? { task_ids: ids } : {}), next_step: resume ? collect ?? list : `evolink estimate --refresh-quote ${id}`, ...(resume ? dashboardCheck(cliLink) : {}) });
}

/**
 * Whether a fresh estimate still matches the approved quote: the same input at the approved price or lower. With the
 * core's approval record that is its request hash and total, whatever else changed in the rules. Without one on both
 * sides (an older service, or rules that cannot be read now), any change to the estimate needs a new approval.
 */
export function approvalHolds(fresh, quote) {
  const approved = quote.args?.pricing_quote, now = fresh.pricing_quote;
  if (approved && now) {
    return { input: approved.request_hash === now.request_hash && approved.model_id === now.model_id && approved.batch_items === now.batch_items,
      rose: priceRose(approved, now) };
  }
  const account = quote.account_quote, current = fresh.account_quote;
  if (account && current) return { input: account.request_hash === current.request_hash, rose: compareDecimal(current.quote.amount, account.quote.amount) > 0 };
  return { input: true, rose: priceFingerprint(fresh) !== quote.fingerprint, byFingerprint: true };
}

/** The shared core's batch result names its own tool calls; for the CLI these lines name the CLI commands instead. */
export function cliBatchText(text, id, taskIds) {
  return (text ?? '').split('\n').map(line => {
    if (line.startsWith('Collect the results with list_tasks')) return `Collect the results with evolink tasks batch --ids ${taskIds.join(',')}; it is free and read-only.`;
    if (line.startsWith('To finish the batch, call ')) {
      // tasks resume replays the request ID for 23 of the gateway's 24 hours (RECOVERY_WINDOW_MS).
      return line.replace(/^To finish the batch, call \S+ again with client_request_id "[^"]*" and exactly the same inputs/, `To finish the batch, run evolink tasks resume --quote ${id}`)
        .replace(' with resume_batch=true', '')
        .replace(' within 24 hours of its first submission', ' within 23 hours of its first submission');
    }
    if (line.startsWith('The outcome of ')) {
      return line.replace('check list_tasks', 'check evolink tasks list --since 2d');
    }
    if (line.startsWith('Never resubmit ')) return 'Never resubmit accepted, not-submitted or unknown-outcome inputs with a new estimate or generate command: that creates and charges new tasks.';
    return line;
  }).join('\n');
}

/** The shared core's refusal of a replayed approval, before anything is sent: its price rose, or it expired. */
function replayRefusal(error) {
  const code = error?.details?.error?.code;
  return ['price_changed', 'quote_expired'].includes(code) && error.details.charged === 'no' ? code : undefined;
}

function interrupted(taskId) {
  return new CliError('interrupted', 'Stopped waiting locally. The EvoLink task continues.', { task_id: taskId }, 130);
}

/** At the local limit, report what was last verified instead of claiming the task is still running. */
function waitTimeout(taskId, last) {
  const verified = last?.status_check === 'verified' && last.status;
  return new CliError('wait_timeout', verified
    ? `Stopped waiting at the timeout. ${WAIT_STOPS_LOCAL} Last verified status: ${last.status}${last.read_at ? ` (read at ${last.read_at})` : ''}. Continue with evolink tasks wait ${taskId}.`
    : `Stopped waiting at the timeout. ${WAIT_STOPS_LOCAL} Its latest status could not be verified${last?.status ? ` (last verified: ${last.status})` : ''}. Query it with evolink tasks get ${taskId}.`,
  { task_id: taskId, status_check: verified ? 'verified' : 'unverified',
    ...(last?.status ? { last_status: last.status } : {}), ...(last?.read_at ? { read_at: last.read_at } : {}),
    ...(verified ? {} : dashboardCheck(cliLink)), recovery: `evolink tasks wait ${taskId}` });
}

function pause(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(done, Math.max(0, ms));
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

function quoteError(error, cap) {
  const cause = fileError(error);
  // A short balance says where to top up (checkEstimate); every other refusal gets the general next step below.
  const ownStep = cause instanceof CliError && cause.code === 'insufficient_balance' ? cause.details?.next_step : undefined;
  const code = cause.details?.input_valid === false ? 'invalid_input'
    : cap !== undefined && ['quote_usage_required', 'quote_parameter_required'].includes(cause.details?.error?.code) ? 'uncheckable_cap'
    : cause instanceof CliError ? cause.code : 'estimate_unavailable';
  return new CliError(code,
    cause instanceof CliError ? cause.message : 'The quote could not be obtained. No generation was submitted.', {
      ...(cause instanceof CliError ? cause.details : {}), phase: 'estimate', submission_allowed: false,
      ...(cap !== undefined ? { max_cost_usd: cap } : {}),
      next_step: ownStep ?? 'Resolve the quote error and estimate again with the same budget. Do not use catalog starting prices as task quotes or remove the user budget.',
    }, cause.exitCode);
}

export function priceFingerprint(quote) {
  return hash({ model: quote.model, type: quote.type, input_valid: quote.input_valid, estimate: quote.estimate,
    ...(quote.effective_input ? { effective_input: quote.effective_input } : {}),
    ...(Array.isArray(quote.items) ? { items: quote.items.map(item => item.effective_input ?? null) } : {}),
    warnings: quote.warnings, pricing_warning: quote.pricing_warning, pricing_scope: quote.pricing_scope,
    rules: quote.pricing_quote && { fingerprint: quote.pricing_quote.fingerprint, request_hash: quote.pricing_quote.request_hash, total_uc: quote.pricing_quote.total_uc },
    account: quote.account_quote && { request_hash: quote.account_quote.request_hash, parameters: quote.account_quote.parameters,
      quote: Object.fromEntries(Object.entries(quote.account_quote.quote).filter(([key]) => !['estimate_id', 'expires_at', 'assumptions'].includes(key))) } });
}

/**
 * A balance below the estimate, in figures: what the estimate needs at most (the shared core compares the balance with
 * the same upper end), the balance, the gap rounded up to 0.1 credit so topping up that much is enough, and the top-up link.
 */
export function balanceShortfall(quote) {
  const needed = quote.estimate?.max_credits, balance = quote.balance_credits;
  const short = Number.isFinite(needed) && Number.isFinite(balance)
    ? Math.ceil(Number((Math.max(0, needed - balance) * 10).toFixed(6))) / 10 : undefined;
  return { needed, balance, short, topUp: cliLink(TOP_UP_URL) };
}

function insufficientBalance(quote) {
  const { needed, balance, short, topUp } = balanceShortfall(quote);
  const figures = [
    Number.isFinite(needed) && `it needs about ${money(needed)}`,
    Number.isFinite(balance) && `the balance is ${money(balance)}`,
    short !== undefined && `short by about ${money(short)}`,
  ].filter(Boolean).join(', ');
  return new CliError('insufficient_balance', `The EvoLink account balance does not cover this estimate${figures ? `: ${figures}` : ''}.`, {
    ...(Number.isFinite(needed) ? { estimated_credits: needed } : {}),
    ...(Number.isFinite(quote.estimate?.max_usd) ? { estimated_usd: quote.estimate.max_usd } : {}),
    ...(Number.isFinite(balance) ? { balance_credits: balance } : {}),
    ...(short !== undefined ? { short_by_credits: short } : {}),
    top_up_url: topUp,
    next_step: `Tell the user before asking for confirmation: they can top up at ${topUp}, or choose a cheaper option (a shorter output or a lower resolution).`,
  });
}

export function checkEstimate(quote, cap, batch = false) {
  requireThat(quote.input_valid !== false, 'invalid_input', 'The model input is invalid.', { problems: quote.problems });
  // Partial execution still requires the full approved input and budget below.
  if (!batch) {
    requireThat(quote.enough_limit !== false, 'insufficient_limit', 'The EvoLink MCP or API key spending limit does not cover this estimate. Adjust that limit; this is not the account balance.', { limit_scope: quote.limit_scope });
    requireThat(quote.enough_daily_limit !== false, 'insufficient_daily_limit', 'The daily spending limit does not cover this estimate. Wait for its reset or adjust that limit; this is not the account balance.');
    if (quote.enough_balance === false) throw insufficientBalance(quote);
  }
  if (quote.estimate?.status === 'estimated' || quote.estimate?.status === 'token_billed' && quote.estimate.max_usd !== undefined) {
    const { min_usd, max_usd } = quote.estimate;
    requireThat(Number.isFinite(max_usd) && max_usd >= 0 && (min_usd === undefined || Number.isFinite(min_usd) && min_usd >= 0 && min_usd <= max_usd),
      'estimate_unavailable', 'The service returned an invalid price range. Obtain a valid quote before submission.');
  }
  if (cap !== undefined) {
    requireThat(Number.isFinite(cap) && cap > 0 && cap <= 10_000, 'invalid_cap', 'max-cost-usd must be greater than 0 and at most 10000.');
    requireThat(quote.input_valid === true, 'uncheckable_input', 'The service could not validate the model input. The CLI cannot submit this request with a spending cap.', { problems: quote.problems });
    // A token-billed reference price settles at actual usage: the budget must cover the core's allowance above it.
    const reference = quote.estimate?.status === 'token_billed' && Number.isFinite(quote.estimate.max_usd)
      && quote.estimate.uncheckable_reason === undefined && quote.pricing_quote;
    requireThat(reference || quote.estimate?.status === 'estimated' && Number.isFinite(quote.estimate.max_usd),
      'uncheckable_cap', 'This request has no complete cost estimate. The CLI cannot submit it with a spending cap.', { estimate: quote.estimate });
    const withinBudget = reference ? !referenceBudgetExceeded(quote.pricing_quote.total_uc, cap) : quote.pricing_quote ? !rulesBudgetExceeded(quote.pricing_quote.total_uc, cap) : quote.account_quote
      ? compareDecimal(quote.account_quote.quote.amount, String(cap)) <= 0
      : quote.estimate.max_usd <= cap;
    requireThat(withinBudget, 'cost_exceeds_cap', reference
      ? `The reference price is billed by actual token usage, and ${REFERENCE_BUDGET_FACTOR} times it exceeds max-cost-usd.`
      : 'The estimated cost exceeds max-cost-usd.', { estimate: quote.estimate, max_cost_usd: cap });
  }
  // The core names each missing usage in MCP terms; say once how they map to CLI options.
  requireThat(quote.estimate?.status !== 'needs_input' || !quote.estimate.usage_help?.length, 'estimate_unavailable', [
    'The total cannot be estimated yet, so no quote was saved. It depends on:', ...(quote.estimate?.usage_help ?? []).map(line => `- ${line}`),
    'In the CLI, media_seconds is --media-seconds and pricing_parameters is --pricing-parameters (a JSON object).'].join('\n'),
  // A copy: the redaction of error details shows an object it has already printed as "[truncated]".
  { estimate: quote.estimate, missing_usage: [...(quote.estimate?.missing_usage ?? [])] });
  requireThat(['estimated', 'partial', 'token_billed'].includes(quote.estimate?.status), 'estimate_unavailable', 'Complete the estimate input or choose a model with pricing before submission.', { estimate: quote.estimate });
}

export class Media {
  constructor({ client, mcp = client, state, server, now = Date.now }) { this.client = mcp; this.state = state; this.server = server.href; this.now = now; }
  async estimate(args) {
    const { stored, view } = await this.prepareQuote(args);
    await this.state.write('quotes', stored.id, stored);
    return view;
  }
  /** Obtains and checks an estimate and builds its quote record; nothing is saved. */
  async prepareQuote(args, noticeBudget = args.max_cost_usd, originalBatchBudgetUSD) {
    const { max_cost_usd, workflow, ...input } = args;
    let quote;
    try {
      // A replacement uses the remaining budget for disclosure only. Its approval still checks the full history.
      quote = await this.client.call('estimate_cost', noticeBudget === undefined ? input : { ...input, max_cost_usd: noticeBudget },
        { originalBatchBudgetUSD });

      checkEstimate(quote, max_cost_usd, Array.isArray(input.inputs));
      requireThat(['image', 'video', 'audio'].includes(quote.type), 'unsupported_model', 'This model is not a media generation model.');
    } catch (error) { throw quoteError(error, max_cost_usd); }
    // Keep an explicit user budget; an estimate does not create a spending cap.
    const id = randomUUID();
    const argsToSubmit = { ...input, ...(workflow ? { workflow } : {}), model: quote.model, ...(quote.pricing_quote ? { pricing_quote: quote.pricing_quote } : {}), ...(quote.account_quote ? { account_quote: quote.account_quote } : {}), ...(max_cost_usd !== undefined ? { max_cost_usd } : {}) };
    const serverExpiry = quote.pricing_quote ? Date.parse(quote.pricing_quote.expires_at) : quote.account_quote ? Date.parse(quote.account_quote.quote.expires_at) : undefined;
    requireThat(serverExpiry === undefined || Number.isFinite(serverExpiry) && serverExpiry > this.now(),
      'quote_expired', 'The estimate expired before it could be saved. Request another estimate.');
    const expires = Math.min(this.now() + APPROVAL_TTL_MS, serverExpiry ?? Infinity);
    const stored = { id, server: this.server, binding: quote._binding, args: argsToSubmit,
      ...(this.client.apiUrl ? { backend: 'platform', api_origin: this.client.apiUrl.origin } : {}),
      type: quote.type, args_hash: hash(argsToSubmit), fingerprint: priceFingerprint(quote), estimate: quote.estimate,
      ...(quote.effective_input ? { effective_input: quote.effective_input, defaults_applied: quote.defaults_applied } : {}),
      created_at: this.now(), expires_at: expires, ...(quote.account_quote ? { backend_estimate_id: quote.account_quote.quote.estimate_id,
        server_expires_at: serverExpiry, account_quote: quote.account_quote } : {}), state: 'quoted', client_request_id: `cli-${randomUUID()}` };
    const view = { ...quote, quote_id: id, ...(input.inputs ? { inputs: input.inputs } : { input: input.input || {} }), ...(max_cost_usd !== undefined ? { max_cost_usd, cap_source: 'user' } : {}), expires_at: new Date(stored.expires_at).toISOString(),
      requires_confirmation: true, next_step: `After the user approves, run evolink generate ${quote.type} --quote ${id} --confirm.` };
    return { stored, view };
  }
  /**
   * One generation per estimate. A refresh gives it a new quote but keeps its request ID, and moves a single pointer
   * (intents/<first quote ID>) to the new quote, which is saved first; only the quote that pointer names can be submitted.
   * A quote never refreshed is its own generation and has no pointer, as in earlier releases.
   */
  intentOf(quote) { return quote.intent_id ?? quote.id; }
  async refresh(id) {
    const intentId = this.intentOf(await this.load(id));
    const lock = `quote-${intentId}`;
    // Checked before and again after the estimate, under the lock that submission and recovery share: a submission
    // or another refresh while the estimate ran means no new submittable quote is saved.
    const before = await this.state.lock(lock, () => this.refreshable(intentId));
    const { account_quote, pricing_quote, skip_estimate, ...args } = before.args;
    const { stored, view } = await this.prepareQuote(args);
    return this.state.lock(lock, async () => {
      const current = await this.refreshable(intentId);
      requireThat(current.id === before.id, 'quote_refresh_conflict',
        `Another refresh already replaced this quote with quote ${current.id}. Show the user that quote and obtain approval for it.`,
        { quote_id: id, active_quote_id: current.id, client_request_id: current.client_request_id, submission_allowed: false });
      // Nothing was ever submitted with this request ID, so the refreshed quote keeps it.
      const next = { ...stored, intent_id: intentId, client_request_id: current.client_request_id, refreshed_from: current.id };
      await this.state.write('quotes', next.id, next);
      const intent = await this.state.read('intents', intentId);
      await this.state.write('intents', intentId, { id: intentId, client_request_id: next.client_request_id, active_quote_id: next.id,
        quotes: [...(intent?.quotes ?? [intentId]), next.id], updated_at: this.now() });
      // The pointer above decides; marking the replaced quote only explains it.
      await this.state.write('quotes', current.id, { ...current, state: 'superseded', superseded_by: next.id });
      return { ...view, refreshed_from: id, superseded_quote_id: current.id, client_request_id: next.client_request_id };
    });
  }
  /** The generation's current quote, which must not have started a submission. */
  async refreshable(intentId) {
    const intent = await this.state.read('intents', intentId);
    const active = await this.load(intent?.active_quote_id ?? intentId);
    requireThat(!active.parent_quote, 'replacement_bound', 'A replacement is bound to the original request. Check the original tasks before continuing.');
    requireThat(active.state === 'quoted' && !active.task_id, 'submission_already_started',
      'This submission has started. Recover its original task instead of refreshing its quote.', {
        quote_id: active.id, client_request_id: active.client_request_id, submission_allowed: false,
        ...(active.task_id ? { task_id: active.task_id, recovery: `evolink tasks get ${active.task_id}` }
          : active.task_ids?.length && active.state === 'submitted' ? { task_ids: active.task_ids, recovery: `evolink tasks batch --ids ${active.task_ids.join(',')}` }
            : !isBatch(active) && RECOVERABLE.includes(active.state) ? { recovery: `evolink tasks resume --quote ${active.id}` } : {}) });
    return active;
  }
  /** Only the generation's current quote may be submitted or recovered; any other names the current one or its task. */
  async requireActive(quote, kind) {
    const intentId = this.intentOf(quote);
    const intent = await this.state.read('intents', intentId);
    const activeId = intent?.active_quote_id ?? intentId;
    if (activeId === quote.id) return;
    const details = { quote_id: quote.id, active_quote_id: activeId, client_request_id: quote.client_request_id, submission_allowed: false };
    if (!intent) throw new CliError('quote_refresh_incomplete',
      `This refreshed quote was not saved completely and cannot be submitted. Use quote ${activeId} or refresh it again.`, details);
    const active = await this.state.read('quotes', activeId);
    if (active?.task_id) throw new CliError('quote_superseded',
      `This quote was replaced by quote ${activeId}, which was already submitted as task ${active.task_id}. Do not generate again.`,
      { ...details, task_id: active.task_id, recovery: `evolink tasks get ${active.task_id}` });
    if (active?.state === 'submitted' && active.task_ids?.length) throw new CliError('quote_superseded',
      `This quote was replaced by quote ${activeId}, which was already submitted as ${active.task_ids.length} tasks. Do not generate again.`,
      { ...details, task_ids: active.task_ids, recovery: `evolink tasks batch --ids ${active.task_ids.join(',')}` });
    if (RECOVERABLE.includes(active?.state)) throw new CliError('quote_superseded',
      `This quote was replaced by quote ${activeId}, whose submission is unverified. Recover that quote; do not create a new request.`,
      { ...details, ...(isBatch(active) ? dashboardCheck(cliLink) : { recovery: `evolink tasks resume --quote ${activeId}` }) });
    throw new CliError('quote_superseded', `This quote was replaced by quote ${activeId}. Show the user that quote and obtain approval for it.`,
      { ...details, next_step: `After the user approves, run evolink generate ${kind} --quote ${activeId} --confirm.` });
  }
  async load(id, resume = false) {
    const quote = await this.state.read('quotes', id);
    requireThat(quote?.server === this.server, 'quote_not_found', 'This quote does not exist for the current server.');
    requireThat(!quote.api_origin || quote.api_origin === this.client.apiUrl?.origin, 'quote_platform_changed', 'This quote belongs to a different platform API.');
    const access = await this.client.credentials.access();
    // CLI journals are separate files. Recheck each hidden generation before
    // using it, including when walking the ancestors of a saved replacement.
    const hidden = quote.batch_record?.receiptGuard?.hidden;
    if (quote.binding !== access.binding || hidden) {
      const saved = quote.batch_record?.billingRef;
      // Verify ownership before returning even the original inputs or receipt IDs.
      const token = hidden && quote.binding === access.binding && !!this.client.credentials.token && !saved;
      requireThat(resume && isBatch(quote) && (saved || token) && quote.state !== 'quoted',
        'quote_session_changed', 'Use the original account to check these receipts.');
      const ref = await this.client.batchIdentity(access, { verifyToken: token });
      requireThat(token || (ref && ref.slice(0, 35) === saved.slice(0, 35)), 'quote_session_changed',
        'This quote belongs to a different login. Check the original tasks in the original account.');
      if (hidden) quote.batch_record.receiptGuard.hidden = false;
    }
    requireThat(!(quote.history || quote.original_indices || quote.budget || quote.expected_ref) || !!quote.parent_quote,
      'batch_check_required', 'The original authorization is missing. Check the original batch before continuing.', dashboardCheck(cliLink));
    Object.defineProperty(quote, 'verifiedLogin', { value: access.binding });
    requireThat(quote.args_hash === hash(quote.args), 'quote_changed', 'The saved request changed. Estimate again.');
    return quote;
  }
  /**
   * Generation without a quote, only when the user explicitly opted out of estimates (skip_estimate). The saved record
   * has its own request ID, so tasks resume recovers an uncertain submission and a retry never submits twice.
   */
  async direct(kind, args) {
    requireThat(['image', 'video', 'audio'].includes(kind), 'invalid_type', 'Choose image, video or audio.');
    const { binding } = await this.client.credentials.access();
    const id = randomUUID(), submitArgs = { ...args, skip_estimate: true };
    await this.state.write('quotes', id, { id, server: this.server, binding, args: submitArgs,
      ...(this.client.apiUrl ? { backend: 'platform', api_origin: this.client.apiUrl.origin } : {}),
      type: kind, args_hash: hash(submitArgs), skip_estimate: true, created_at: this.now(), state: 'quoted', client_request_id: `cli-${randomUUID()}` });
    return this.generate(kind, id, { confirmed: true });
  }
  // Resolve the original quote even for older on-disk children. Recheck this
  // chain under the lock: a parent refresh may have revoked a child meanwhile.
  async batchFamily(id) {
    let row = await this.state.read('quotes', id);
    const rows = [row], seen = new Set();
    while (row?.parent_quote) {
      const parent = await this.state.read('quotes', row.parent_quote);
      requireThat(!seen.has(row.id) && parent?.replacement?.quote_id === row.id &&
        parent.replacement.request_id === row.client_request_id && parent.batch_record?.retired,
        'batch_check_required', 'The original batch cannot verify this replacement. Resume the original batch and check the current offer.', dashboardCheck(cliLink));
      seen.add(row.id);
      row = parent;
      rows.unshift(row);
    }
    return { lock: this.intentOf(row ?? { id }), started: row?.approved_at, rows };
  }
  // Rebuild the display from verified journal rows under the original intent lock.
  // Never count copied exposure a second time or infer a missing receipt from a task count.
  async receiptRows(quote) {
    const rows = [];
    const seen = new Set();
    let current = quote;
    for (;;) {
      const record = current.batch_record;
      if (!Array.isArray(record?.items) || seen.has(current.id) || record.items.length !== current.args?.inputs?.length ||
          current.verifiedLogin !== quote.verifiedLogin || current.state === 'submitting') return;
      seen.add(current.id);
      rows.push({ id: current.client_request_id, record, items: current.items });
      if (!current.parent_quote) break;
      const parent = await this.load(current.parent_quote, true);
      if (!parent.batch_record?.retired || parent.replacement?.quote_id !== current.id ||
          parent.replacement.request_id !== current.client_request_id || !current.history ||
          hash(current.history.indices) !== hash(record.history?.indices ?? []) ||
          hash(current.history.indices) !== hash(parent.replacement.original_indices ?? [])) return;
      current = parent;
    }
    return rows.reverse();
  }
  async receipts(quote) {
    if (quote.batch_record?.receiptGuard?.hidden) return;
    const rows = await this.receiptRows(quote);
    return rows && batchSummary(rows);
  }
  // Only local history failures can degrade a verified, already saved receipt.
  // Never convert an identity or authorization error into a successful read.
  async receiptView(quote) {
    let summary;
    try {
      summary = await this.receipts(quote);
    } catch (error) {
      if (!['quote_not_found', 'state_unreadable', 'quote_changed'].includes(error.code)) throw error;
    }
    if (quote.parent_quote || quote.batch_record?.billingRef) {
      const access = await this.client.credentials.access();
      requireThat(access.binding === quote.verifiedLogin && !quote.batch_record?.receiptGuard?.hidden,
        'quote_session_changed', 'Submission may have succeeded. Verify receipts in the original account before continuing.');
    }
    return summary;
  }
  async currentKey(quote, afterSave = false) {
    const row = quote.batch_record;
    if (!row?.billingRef) return;
    const access = await this.client.credentials.access();
    const sameLogin = access.binding === quote.verifiedLogin && !this.client.credentials.token &&
      !row.receiptGuard?.hidden && (quote.binding === access.binding || afterSave);
    let ref;
    try {
      ref = access.binding === quote.verifiedLogin && await this.client.batchIdentity(access, { afterSave });
    } catch (error) {
      if (!sameLogin || !temporaryBalanceFailure(error)) throw error;
      ref = null;
    }
    requireThat((await this.client.credentials.access()).binding === quote.verifiedLogin,
      'quote_session_changed', 'Check the original account before reviewing this batch.');
    if (ref === null && sameLogin) return null;
    requireThat(ref && ref.slice(0, 35) === row.billingRef.slice(0, 35),
      'quote_session_changed', 'Check the original account before reviewing this batch.');
    return ref;
  }
  async canContinue(quote, summary, started, verifiedRef, afterSave = false) {
    const row = quote.batch_record;
    if (!summary?.remaining_indices.length || quote.state !== 'partial' || quote.check_required ||
        quote.refresh_required || !row || requiresIdentityCheck(activePause(row)) || row.retired || row.items.includes('blocked') || quote.budget?.confirmation_blocked ||
        !Number.isFinite(started) || this.now() < started || !(this.now() < started + RECOVERY_WINDOW_MS) ||
        (!quote.skip_estimate && !(this.now() < quote.expires_at)) ||
        !quote.items || quote.items.length !== row.items.length ||
        row.items.some((item, i) => item === null && !(quote.items[i]?.index === i && quote.items[i].finishable === true &&
          ['not_submitted', 'rejected'].includes(quote.items[i].submission_state)))) return false;
    if (!row.billingRef) return quote.binding === quote.verifiedLogin;
    return (verifiedRef === undefined ? await this.currentKey(quote, afterSave) : verifiedRef) === row.billingRef;
  }
  async readSubmitted(quote) {
    const summary = await this.receiptView(quote);
    const ids = quote.task_ids;
    const partial = ids.length !== quote.args.inputs.length || !!summary?.rejected_indices.length || !!summary?.unknown_indices.length;
    const details = { quote_id: quote.id, client_request_id: quote.client_request_id, task_ids: ids,
      batch_summary: summary, recovered: true, resume_allowed: false };
    const result = await this.client.call('list_tasks', { task_ids: ids });
    if (!summary && quote.parent_quote) return { ...result, ...details, summary_unavailable: true,
      submission_allowed: false, next_step: SUMMARY_UNAVAILABLE, text: [SUMMARY_UNAVAILABLE, result.text].filter(Boolean).join('\n') };
    return { ...result, ...details, ...(partial ? { submission_state: 'partial', submission_allowed: false,
      next_step: 'Check the original receipts and refusals. Do not submit this batch again.',
      text: [summaryText(summary) || 'Some inputs could not be verified.', result.text].filter(Boolean).join('\n') } : {}) };
  }
  async generate(kind, id, { confirmed = false, resume = false, approvedTotal } = {}) {
    requireThat(['image', 'video', 'audio'].includes(kind), 'invalid_type', 'Choose image, video or audio.');
    requireThat(confirmed || resume, 'confirmation_required', 'Show the quote to the user and obtain approval before adding --confirm.');
    // Submission, recovery and refresh of one generation share its lock; the quote is validated inside it.
    const { lock } = await this.batchFamily(id);
    return this.state.lock(`quote-${lock}`, async () => {
      const quote = await this.load(id, resume);
      const family = await this.batchFamily(id);
      requireThat(family.lock === lock, 'batch_check_required', 'Check the original batch before continuing.', dashboardCheck(cliLink));
      requireThat(quote.type === kind, 'quote_type_mismatch', 'Use the media type shown in the saved quote.');
      const batch = isBatch(quote);
      if (quote.task_id) return { ...await this.client.call('get_task', { task_id: quote.task_id, wait_seconds: 0 }), quote_id: id, recovered: true };
      // A closed journal may contain both accepted and permanently refused inputs.
      if (batch && quote.state === 'submitted') return this.readSubmitted(quote);
      await this.requireActive(quote, kind);
      if (quote.parent_quote) {
        requireThat(Number.isFinite(family.started) && this.now() < family.started + RECOVERY_WINDOW_MS,
          'recovery_window_passed', 'The original batch recovery window has ended. Verify original tasks and charges.', dashboardCheck(cliLink));
        const parent = await this.state.read('quotes', quote.parent_quote);
        requireThat(parent?.replacement?.quote_id === id && quote.history && quote.budget &&
          parent.batch_record?.retired && parent.replacement.request_id === quote.client_request_id,
          'batch_check_required', 'The original replacement authorization is missing. Verify the original tasks and charges.', dashboardCheck(cliLink));
        requireThat(!quote.budget.confirmation_blocked, 'batch_check_required',
          'The original budget cannot be verified. Check earlier tasks and charges before continuing.', dashboardCheck(cliLink));
      }
      if (quote.parent_quote && quote.refresh_required) throw replacementRefresh(quote, quote.refresh_required);
      if (quote.parent_quote && quote.state === 'refused') throw new CliError('submission_refused',
        'The replacement was refused. Check the original refusal and account permissions. Do not change the request ID or submit a separate batch.',
        { quote_id: id, client_request_id: quote.client_request_id, batch_summary: await this.receipts(quote), original_error: quote.refusal_code, submission_allowed: false, ...dashboardCheck(cliLink) });
      if (!resume && quote.budget?.increase_usd && quote.state === 'quoted') {
        requireThat(confirmed && Number.isFinite(approvedTotal) && approvedTotal >= quote.budget.minimum_total_usd && approvedTotal <= 10000,
          'batch_budget_exceeded', 'An explicit new total budget is required for this replacement.', { budget: quote.budget, submission_allowed: false });
        quote.args.max_cost_usd = approvedTotal;
        quote.args_hash = hash(quote.args);
      } else requireThat(approvedTotal === undefined, 'invalid_option', 'A new total is only allowed for an over-budget replacement.');
      requireThat(quote.state !== 'refused', 'submission_refused',
        'EvoLink refused this submission and reported no charge. Resolve the original error, estimate again with the same budget, and obtain approval for the new quote.',
        { quote_id: id, client_request_id: quote.client_request_id, charged: 'no', submission_allowed: false });
      if (resume && quote.state === 'quoted') throw new CliError('submission_not_started',
        'This quote has never been submitted. After user approval, use generate with this same quote; tasks resume only recovers an uncertain submission.',
        { quote_id: id, client_request_id: quote.client_request_id, submission_allowed: false,
          next_step: `After user approval, run evolink generate ${kind} --quote ${id} --confirm.` });
      if (batch && !resume && RECOVERABLE.includes(quote.state)) {
        const summary = await this.receipts(quote);
        const eligible = await this.canContinue(quote, summary, family.started);
        throw new CliError('submission_already_started', 'This batch already started. Check the original receipts. Do not create a new request ID.',
          { quote_id: id, batch_summary: summary, resume_allowed: eligible,
            ...(eligible ? { recovery: `evolink tasks resume --quote ${id}` } : dashboardCheck(cliLink)) });
      }
      requireThat(resume ? RECOVERABLE.includes(quote.state) : quote.state === 'quoted',
        'submission_already_started', 'A submission already started. Use tasks resume with this quote; do not create a new request ID.',
        { quote_id: id, client_request_id: quote.client_request_id, recovery: `evolink tasks resume --quote ${id}` });
      // Past the gateway's 24 hours the original request ID no longer prevents a second paid task.
      if (resume) requireThat(this.now() < (quote.approved_at ?? quote.created_at) + RECOVERY_WINDOW_MS, 'recovery_window_passed',
        'This request ID was first submitted more than 23 hours ago. EvoLink keeps a request ID for 24 hours, so replaying it now could create and charge a new task. Check recent tasks with evolink tasks list --since 2d instead.',
        { quote_id: id, client_request_id: quote.client_request_id, submission_allowed: false, ...dashboardCheck(cliLink) });
      if (resume && batch && (quote.state === 'submitting' || quote.check_required)) {
        const summary = await this.receipts(quote);
        throw new CliError('batch_check_required', `Check the original tasks with evolink tasks list --since 2d. ${summaryText(summary)}`,
          { task_ids: quote.task_ids, submission_allowed: false, batch_summary: summary, ...dashboardCheck(cliLink) });
      }
      if (resume && batch && quote.state === 'partial' && quote.batch_record?.retired && !quote.check_required)
        throw await this.closedBatch(quote);
      if (!quote.skip_estimate && this.now() >= quote.expires_at) {
        const error = expiredQuote(quote, id, resume);
        if (resume && batch && quote.state === 'partial' && quote.batch_record && !quote.check_required) {
          const record = quote.batch_record;
          record.retired ??= { reason: 'quote_expired', message: error.message,
            remaining_indices: record.items.flatMap((item, i) => item === null ? [i] : []) };
          await this.state.write('quotes', id, quote);
          await this.offerRemaining(quote, error);
        }
        throw error;
      }
      const { max_cost_usd, account_quote, pricing_quote, skip_estimate, workflow, ...checkArgs } = quote.args;
      // skip_estimate: the user opted out of estimates; the shared core still refuses invalid input and an unpriceable budget.
      if (!quote.skip_estimate) {
        let fresh;
        try {
          // Recovery sends the original approved request, which the shared core checks against the current price itself.
          const replay = resume && (account_quote || pricing_quote);
          fresh = replay ? { model: quote.args.model, type: quote.type, input_valid: true, estimate: quote.estimate, account_quote, pricing_quote }
            : await this.client.call('estimate_cost', checkArgs);
          if (!replay) {
            const held = approvalHolds(fresh, quote);
            requireThat(held.input, 'quote_input_changed', 'The input as EvoLink reads it changed since the quote. Estimate again and obtain approval for the new quote.', { estimate: fresh.estimate });
            if (quote.parent_quote && pricing_quote?.total_uc !== fresh.pricing_quote?.total_uc)
              throw replacementRefresh(quote, 'price_changed');
            requireThat(!held.rose, 'price_changed', held.byFingerprint ? 'The quote changed. Estimate again and obtain approval for the new quote.'
              : 'The price rose since the quote was approved. Estimate again and obtain approval for the new quote.', { estimate: fresh.estimate });
          }
          checkEstimate(fresh, max_cost_usd, batch);
        } catch (error) {
          if (quote.parent_quote && !resume && ['price_changed', 'quote_expired', 'estimate_unavailable'].includes(error.code))
            throw replacementRefresh(quote, error.code);
          throw quoteError(error, max_cost_usd);
        }
        if (!resume && fresh.pricing_quote) {
          const expires = Date.parse(fresh.pricing_quote.expires_at);
          requireThat(Number.isFinite(expires) && expires > this.now(), 'quote_expired', 'The refreshed estimate expired before submission.');
          quote.args.pricing_quote = fresh.pricing_quote;
          quote.server_expires_at = expires;
          quote.args_hash = hash(quote.args);
        }
        if (!resume && fresh.account_quote) {
          const expires = Date.parse(fresh.account_quote.quote.expires_at);
          requireThat(Number.isFinite(expires) && expires > this.now(), 'quote_expired', 'The refreshed account quote expired before submission.');
          quote.args.account_quote = fresh.account_quote; quote.account_quote = fresh.account_quote;
          quote.backend_estimate_id = fresh.account_quote.quote.estimate_id; quote.server_expires_at = expires;
          quote.args_hash = hash(quote.args);
        }
      }
      const previous = quote.state;
      quote.state = 'submitting';
      quote.approved_at ??= this.now();
      await this.state.write('quotes', id, quote);
      const { pricing_source, ...generationArgs } = quote.args;
      const request = { ...generationArgs, client_request_id: quote.client_request_id };
      if (batch) return this.submitBatch(kind, id, quote, request, { resume, previous, started: family.started ?? quote.approved_at });
      let result;
      try {
        result = await this.client.call(`generate_${kind}`, request);
        requireThat(typeof result.task_id === 'string' && result.task_id.length > 0, 'outcome_unknown', 'The submission returned no task ID. Recover with the original quote.');
      } catch (e) {
        // Acceptance survives later read/format failures; recovery must query this ID, never POST again.
        const acceptedId = e.details?.submission_state === 'accepted' && typeof e.details?.task_id === 'string'
          && /^[A-Za-z0-9._:-]{1,128}$/.test(e.details.task_id) ? e.details.task_id : undefined;
        if (acceptedId) {
          quote.state = 'submitted';
          quote.task_id = acceptedId;
          await this.state.write('quotes', id, quote);
          throw new CliError(e.code || 'task_response_invalid', e.message, { ...e.details,
            quote_id: id, client_request_id: quote.client_request_id, status_check: 'unverified',
            dashboard_url: e.details.dashboard_url ?? cliLink(DASHBOARD_URL),
            recovery: `evolink tasks get ${acceptedId}` }, e.exitCode);
        }
        quote.state = !resume && e.details?.charged === 'no' && ['not_submitted', 'rejected'].includes(e.details?.submission_state) ? 'refused' : 'outcome_unknown';
        await this.state.write('quotes', id, quote);
        // The shared core refused the replay before sending it: the approval no longer holds (price or age).
        const approval = resume && replayRefusal(e);
        if (approval) throw new CliError(approval, `${approval === 'price_changed' ? 'The price rose since the quote was approved' : 'The quote expired'}, so the replay was not sent, and the original submission remains unverified. Check evolink tasks list --since 2d first to see whether it went through; only if it did not, estimate it again and, after the user approves, submit it as a new generation.`,
          { ...(e.details || {}), charged: 'unknown', submission_state: 'outcome_unknown', quote_id: id, client_request_id: quote.client_request_id, submission_allowed: false,
            next_step: 'evolink tasks list --since 2d', ...dashboardCheck(cliLink) }, e.exitCode);
        throw new CliError(resume ? 'outcome_unknown' : e.code || 'outcome_unknown', resume ? 'The original submission remains unverified. The replay could not proceed; check recent tasks with the original request ID before preparing any new generation.' : e.message, { ...(e.details || {}), ...(quote.state === 'outcome_unknown' ? { charged: 'unknown', submission_state: 'outcome_unknown' } : {}), quote_id: id, client_request_id: quote.client_request_id,
          recovery: `evolink tasks resume --quote ${id}` }, e.exitCode);
      }
      quote.state = 'submitted';
      quote.task_id = result.task_id;
      await this.state.write('quotes', id, quote);
      return { ...result, quote_id: id, client_request_id: quote.client_request_id };
    });
  }
  async closedBatch(quote) {
    const pause = quote.batch_record.retired;
    const error = new CliError(pause.reason, pause.message, { quote_id: quote.id, task_ids: quote.task_ids,
      remaining_indices: pause.remaining_indices, submission_allowed: false, requires_confirmation: false,
      next_step: 'Check original tasks and charges. Use only a verified replacement from the original batch.' });
    await this.offerRemaining(quote, error);
    return error;
  }
  /** Follow only verified links under the original intent lock. Never submit on this path. */
  async offerRemaining(quote, error) {
    delete error.details.remaining_indices;
    error.details.resume_allowed = false;
    await this.findRemaining(quote, error);
    const summary = error.details.batch_summary;
    if (summary && (summary.unverified_indices.length || summary.unknown_indices.length || summary.rejected_indices.length || quote.replacement && error.details.replacement_status))
      error.message += ' ' + summaryText(summary);
  }
  async findRemaining(quote, error) {
    const rows = await this.receiptRows(quote);
    if (!rows) return;
    error.details.batch_summary = batchSummary(rows);
    if (!error.details.batch_summary) return;
    const seen = new Set();
    let previous, next;
    while ((next = quote.replacement)) {
      const parentSummary = error.details.batch_summary;
      const unverified = () => {
        error.code = 'batch_check_required';
        error.message = 'Later replacement receipts could not be verified. No generation requests were sent.';
        Object.assign(error.details, { batch_summary: batchSummary(rows, true), remaining_indices: [],
          requires_confirmation: false, resume_allowed: false, submission_allowed: false,
          next_step: 'Verify the saved task IDs and check evolink tasks list --since 2d in the original account. Do not resubmit unverified inputs.' });
      };
      if (seen.has(quote.id)) return unverified();
      seen.add(quote.id);
      let verified;
      try {
        previous = await this.state.read('quotes', next.quote_id);
        if (!previous || previous.id !== next.quote_id || previous.parent_quote !== quote.id ||
            previous.client_request_id !== next.request_id || !isBatch(previous) || previous.args_hash !== hash(previous.args) ||
            !previous.history || !previous.budget || !Array.isArray(next.original_indices) ||
            hash(previous.history.indices ?? []) !== hash(next.original_indices) ||
            hash(next.original_indices) !== hash(parentSummary.remaining_indices)) return unverified();
        if (previous.state === 'quoted') {
          if (previous.approved_at || previous.batch_record || previous.task_ids?.length) return unverified();
          break;
        }
        verified = await this.load(previous.id, true);
      } catch (failure) {
        if (['state_unreadable', 'quote_not_found', 'quote_changed'].includes(failure.code)) return unverified();
        throw failure;
      }
      const record = verified.batch_record;
      if (verified.verifiedLogin !== quote.verifiedLogin) throw new CliError('quote_session_changed', 'Use the original account.');
      if (!['partial', 'submitted', 'refused'].includes(verified.state) || !Array.isArray(record?.items) ||
          record.items.length !== verified.args.inputs.length || hash(record.history?.indices ?? []) !== hash(next.original_indices))
        return unverified();
      const candidate = { id: verified.client_request_id, record, items: verified.items };
      const summary = batchSummary([...rows, candidate]);
      if (!summary) return unverified();
      rows.push(candidate);
      // Observing a closed ancestor never calls generate. A verified same-account
      // key change can only retire its open child and prepare a fresh approval.
      let ref;
      if (verified.state === 'partial' && !verified.check_required && !record.retired &&
          !record.items.includes('blocked') && summary.remaining_indices.length) {
        ref = await this.currentKey(verified);
        const changed = ref && ref !== record.billingRef;
        if (ref !== null && (changed || (!verified.skip_estimate && this.now() >= verified.expires_at))) {
          if (changed) retire(record, 'billing_key_changed', 'The billing key changed. Review a fresh replacement before confirming.');
          else retire(record, 'quote_expired', 'The replacement estimate expired.');
          await this.state.write('quotes', verified.id, verified);
        }
      }
      if (verified.state === 'partial' && verified.batch_record?.retired && !verified.check_required) {
        error.details.batch_summary = { ...summary, last_stop_reason: verified.batch_record.retired.reason };
        error.code = verified.batch_record.retired.reason;
        error.message = verified.batch_record.retired.message;
        quote = verified;
        previous = undefined;
        continue;
      }
      const family = await this.batchFamily(verified.id);
      const eligible = await this.canContinue(verified, summary, family.started, ref);
      const ids = verified.task_ids ?? [];
      const refused = verified.state === 'refused';
      const mixed = record.items.includes('blocked') && ids.length > 0;
      const waiting = !!record.waitingForBalance && !record.attempted && record.items.every(item => item === null);
      const reason = activePause(record);
      const action = ref !== null && !mixed && !waiting && summary.remaining_indices.length
        ? limitAction(reason, cliLink) : undefined;
      const identity = requiresIdentityCheck(reason) && summary.remaining_indices.length > 0;
      const complete = verified.state === 'submitted' && summary && !mixed &&
        !summary.unknown_indices.length && ids.length === verified.args.inputs.length;
      error.code = refused ? 'submission_refused' : mixed ? 'replacement_partially_refused'
        : complete ? 'replacement_submitted' : action ? reason : 'batch_check_required';
      error.message = refused ? 'The replacement was refused. Check the original refusal and permissions. Do not submit another batch.'
        : mixed ? 'Some inputs were refused. Check each original index before continuing.'
        : waiting ? 'Nothing was sent for this replacement. Check the balance before continuing.'
        : ref === null ? 'Balance checks are temporarily unavailable. Keep the original receipts and check again later.'
        : action ? 'The replacement is paused. ' + action.message
        : identity ? 'Verify the original account and billing key before continuing.'
        : 'This replacement already started. Check its receipts. Do not submit or approve it again.';
      const command = eligible ? `evolink tasks resume --quote ${verified.id}` : undefined;
      const nextStep = command ? `After resolving the issue and obtaining the user's request to continue, run ${command}.`
        : ids.length ? `Check evolink tasks batch --ids ${ids.join(',')} before continuing.` : 'Check evolink tasks list --since 2d before continuing.';
      Object.assign(error.details, { requires_confirmation: false, resume_allowed: eligible,
        ...(action ? { action_url: action.action_url } : {}), batch_summary: summary, remaining_indices: summary?.remaining_indices.slice(),
        replacement_status: { quote_id: previous.id, status: mixed ? 'partially_refused' : complete ? 'submitted' : waiting ? 'not_submitted' : action ? 'paused'
          : verified.state === 'submitted' ? 'check_required' : verified.state, task_ids: ids, original_error: verified.refusal_code },
        ...(command ? { recovery: command } : {}), next_step: nextStep });
      return;
    }
    const row = quote.batch_record;
    const indices = row.retired.remaining_indices;
    if (!indices?.length || row.items.includes('blocked') || indices.some(i => row.items[i] !== null)) return;
    const previousTotal = previous?.budget?.minimum_total_usd ?? quote.budget?.minimum_total_usd;
    const { pricing_quote, account_quote, skip_estimate, max_cost_usd, ...original } = quote.args;
    const cannotQuote = readOnly => {
      error.code = 'batch_check_required';
      if (readOnly) {
        error.message = 'Balance checks are temporarily unavailable. No generation requests were sent.';
        error.details.next_step = 'Balance checks are temporarily unavailable. Keep your task IDs and check this closed batch again later.';
      } else {
        error.message = 'Verify the original billing account and charges before continuing.';
        error.details = { submission_allowed: false, resume_allowed: false, ...dashboardCheck(cliLink) };
      }
    };
    const status = await this.client.refreshClosedBatch(row, quote.verifiedLogin).catch(() => 'hidden');
    if (status !== 'verified') return cannotQuote(status === 'read_only' && quote.binding === quote.verifiedLogin);
    try {
      const history = inheritBatch(row, indices);
      const prior = replacementBudget(history, '0', false, max_cost_usd).prior_uc;
      const prepared = await this.prepareQuote({ ...original, inputs: indices.map(i => original.inputs[i]) },
        remainingNoticeBudget(max_cost_usd, prior), max_cost_usd);
      if (prepared.stored.binding !== quote.verifiedLogin) return cannotQuote(false);
      if (!prepared.stored.args.pricing_quote) return;
      const child = prepared.stored;
      child.parent_quote = quote.id;
      const family = await this.batchFamily(quote.id);
      if (!Number.isFinite(family.started) || this.now() >= family.started + RECOVERY_WINDOW_MS) return;
      child.expires_at = Math.min(child.expires_at, family.started + RECOVERY_WINDOW_MS);
      child.history = history;
      child.original_indices = child.history.indices;
      child.budget = replacementBudget(child.history, child.args.pricing_quote.total_uc, child.estimate.status === 'token_billed', max_cost_usd);
      if (max_cost_usd !== undefined) child.args.max_cost_usd = max_cost_usd;
      child.args_hash = hash(child.args);
      child.expected_ref = row.nextRef ?? row.billingRef;
      if (child.expected_ref) {
        let ref;
        try { ref = await this.currentKey(quote); }
        catch { return cannotQuote(false); }
        if (ref === null) return cannotQuote(true);
        if (!ref || ref !== child.expected_ref) return cannotQuote(false);
      }
      const { pricing_scope, account_pricing } = prepared.view;
      // Cross-login reuse requires a verified, unchanged billing key. A key
      // replacement always rotates the offer, even when prices are identical.
      const reuse = previous && !previous.refresh_required && (previous.binding === child.binding || !!child.expected_ref) &&
        previous.expected_ref === child.expected_ref && previous.expires_at > this.now() &&
        previous.args.pricing_quote && approvalHolds(prepared.view, previous).input &&
        previous.args.pricing_quote.total_uc === child.args.pricing_quote.total_uc &&
        sameBudget(previous.budget, child.budget) && hash(previous.original_indices) === hash(child.original_indices);
      if (reuse) {
        if (previous.binding !== child.binding || hash(previous.history) !== hash(child.history))
          await this.state.write('quotes', previous.id, { ...previous, binding: child.binding, history: child.history });
      } else {
        // Publish the pointer last. A crash between these writes leaves an
        // unreferenced, unusable new quote and the original pointer intact.
        await this.state.write('quotes', child.id, child);
        next = { quote_id: child.id, request_id: child.client_request_id, budget: child.budget,
          original_indices: child.original_indices, estimate: prepared.view.estimate,
          expires_at: new Date(child.expires_at).toISOString(), requires_confirmation: true };
      }
      next = { ...next, estimate: prepared.view.estimate, pricing_scope, account_pricing,
        estimate_decreased: reuse ? previousTotal === child.budget.minimum_total_usd && !!next.estimate_decreased
          : child.budget.minimum_total_usd < previousTotal && !child.budget.increase_usd,
        issued_pricing_scope: (reuse ? previous : child).args.pricing_quote.price_scope, requires_confirmation: !child.budget.confirmation_blocked };
      quote.replacement = next;
      await this.state.write('quotes', quote.id, quote);
    } catch { return; } // Never publish an unverified quote.
    error.details.requires_confirmation = !next.budget?.confirmation_blocked;
    error.details.replacement = next;
    error.details.remaining_indices = next.original_indices.slice();
    error.details.pricing_scope = next.pricing_scope;
    error.details.account_pricing = next.account_pricing;
    const priceNote = next.account_pricing === 'unavailable' ? 'Account prices are temporarily unavailable. This estimate uses public default prices. '
      : next.pricing_scope === 'account' ? 'This estimate uses your account prices. ' : 'This estimate uses public default prices. ';
    const budget = next.budget;
    if (error.code === 'batch_budget_exceeded' && budget?.max_cost_usd !== undefined &&
        !budget.increase_usd && !budget.history_unverified) {
      error.code = 'replacement_ready';
      error.message = 'The current estimate fits the approved total. Review the remaining inputs and confirm the current replacement.';
    }
    const source = next.issued_pricing_scope && next.issued_pricing_scope !== next.pricing_scope
      ? `The quote was issued using ${next.issued_pricing_scope === 'account' ? 'account' : 'public default'} prices. The current check found the same amount. ` : '';
    const lower = next.estimate_decreased
      ? 'The cumulative estimate decreased. No increase is needed. Confirm the updated estimate. ' : '';
    const extra = budget?.increase_usd ? ` --approve-total-usd ${budget.minimum_total_usd}` : '';
    const warning = extra ? `The original total limit is USD ${budget.max_cost_usd}. Ask the user to approve a new cumulative limit of at least USD ${budget.minimum_total_usd} (USD ${budget.increase_usd} more). `
      : budget?.history_unverified ? 'Earlier costs are unknown. Obtain approval for this additional spend. ' : '';
    const refunds = budget?.unconfirmed_refunds
      ? 'Failed or cancelled tasks without verified refunds may still count. Check charges before raising the limit. ' : '';
    error.details.next_step = !budget || budget.confirmation_blocked ? 'Check earlier tasks and charges. This replacement cannot be confirmed.'
      : `${priceNote}${source}${lower}Review original indexes [${next.original_indices.join(', ')}]. ${warning}${refunds}After the user approves, run evolink generate ${quote.type} --quote ${next.quote_id} --confirm${extra}.`;
  }
  async submitBatch(kind, id, quote, request, { resume, previous, started }) {
    let result, failure;
    const batchJournal = { resume, history: quote.history, offerBudget: quote.budget, record: quote.batch_record, expectedLogin: quote.verifiedLogin, expectedRef: quote.expected_ref };
    if (resume && !quote.batch_record) {
      quote.state = previous;
      await this.state.write('quotes', id, quote);
      throw new CliError('batch_check_required', 'This older quote has no verifiable batch record. Check the original tasks before requesting another estimate.', dashboardCheck(cliLink));
    }
    try { result = await this.client.call(`generate_${kind}`, request, { batchJournal }); } catch (error) { failure = error; }
    const preflight = replayRefusal(failure) ?? (failure?.code === 'estimate_unavailable' ? failure.code : undefined);
    if (quote.parent_quote && !resume && !batchJournal.record && preflight && failure.details.charged === 'no' &&
        failure.details.submission_state === 'not_submitted') {
      quote.state = 'quoted';
      quote.refresh_required = preflight;
      delete quote.approved_at;
      await this.state.write('quotes', id, quote);
      throw replacementRefresh(quote, preflight);
    }
    if (batchJournal.record) quote.batch_record = batchJournal.record;
    const outcome = result ?? failure?.details ?? {};
    const row = quote.batch_record;
    // Only a verified stop before the first POST can retire an unstarted replacement.
    if (!resume && quote.parent_quote && row?.retired && failure?.code === row.retired.reason &&
        ['batch_budget_exceeded', 'batch_budget_changed', 'billing_key_changed'].includes(failure.code) &&
        outcome.submitted_this_call === 0 && !row.attempted && !Object.keys(row.uncertain ?? {}).length &&
        !quote.items?.length && !outcome.items?.length && !quote.task_ids?.length && !outcome.task_ids?.length && !outcome.unknown_indices?.length &&
        row.items.length === quote.args.inputs.length && row.items.every(item => item === null)) {
      quote.state = 'partial';
      await this.state.write('quotes', id, quote);
      throw await this.closedBatch(quote);
    }
    // A failed identity probe before the first POST has no receipts to show.
    // Keep the original authorization and require a fresh probe on explicit resume.
    if (!resume && quote.parent_quote && (row?.receiptGuard?.hidden || row?.waitingForBalance) && !row.attempted && !row.retired &&
        failure && outcome.submitted_this_call === 0 && !quote.task_ids?.length && !outcome.items?.length &&
        row.items.every(item => item === null) && !Object.keys(row.uncertain ?? {}).length) {
      quote.state = 'partial';
      if (row.waitingForBalance) {
        quote.items = row.items.map((_, index) => ({ index, submission_state: 'not_submitted', finishable: true }));
        quote.task_ids = [];
      }
      await this.state.write('quotes', id, quote);
      if (row.waitingForBalance && row.receiptGuard?.hidden) throw new CliError('batch_check_required',
        'Nothing was sent for this replacement. Verify the original credentials and balance, then check the closed original batch.',
        { submission_state: 'not_submitted', charged: 'no', submitted_this_call: 0, resume_allowed: false });
      if (row.waitingForBalance) throw new CliError('batch_check_required',
        'Nothing was sent for this replacement. Balance checks are temporarily unavailable.', {
          quote_id: id, submission_state: 'not_submitted', charged: 'no', submitted_this_call: 0, resume_allowed: false,
          next_step: `After balance checks recover, check the closed original batch with evolink tasks resume --quote ${quote.parent_quote}. Only continue the replacement when the user asks.`,
        });
      throw failure;
    }
    if (resume && (failure?.code === 'quote_session_changed' || outcome.submitted_this_call === 0)) {
      quote.state = previous;
      await this.state.write('quotes', id, quote);
      const pause = quote.batch_record?.retired;
      if (pause && failure?.code === pause.reason) throw await this.closedBatch(quote);
      throw failure;
    }
    const neverSent = quote.batch_record && !quote.batch_record.attempted && !quote.batch_record.retired &&
      quote.batch_record.items.every(item => item === null) && outcome.items?.every(item => item.submission_state === 'not_submitted');
    quote.check_required = !neverSent && (outcome.resume_allowed === false || outcome.error?.category === 'batch_check_required');
    const items = Array.isArray(outcome.items) ? outcome.items : undefined;
    // Refused before any input was sent, so this call charged nothing; inputs accepted earlier keep their tasks.
    const refusedBefore = !items && failure?.details?.charged === 'no' && ['not_submitted', 'rejected'].includes(failure.details.submission_state);
    if (items) {
      quote.items = items.map(item => ({ index: item.index, client_request_id: item.client_request_id, submission_state: item.submission_state,
        ...(item.submission_state === 'rejected' ? { refusal_code: publicRefusal(item.error?.code, item.error?.category) } : {}),
        ...(typeof item.task_id === 'string' ? { task_id: item.task_id } : {}), ...(typeof item.finishable === 'boolean' ? { finishable: item.finishable } : {}) }));
      quote.task_ids = items.flatMap(item => item.submission_state === 'accepted' && typeof item.task_id === 'string' ? [item.task_id] : []);
      // partial: the same request ID can still finish or verify some input. Refusals it would only get again close
      // the batch: submitted when some input was accepted, refused when none was.
      quote.state = quote.task_ids.length === quote.args.inputs.length ? 'submitted'
        : items.some(item => item.submission_state === 'outcome_unknown' || item.finishable) ? 'partial' : quote.task_ids.length ? 'submitted' : 'refused';
    } else quote.state = refusedBefore ? (resume ? (previous === 'partial' ? 'partial' : 'outcome_unknown') : 'refused') : 'outcome_unknown';
    if (quote.state === 'refused' && quote.parent_quote) quote.refusal_code = failure?.code;
    await this.state.write('quotes', id, quote);
    const taskIds = quote.task_ids ?? [];
    // The lock and original start time were established before dispatch. Do not re-open
    // the parent for timing after a successful write.
    let summary, eligible = false;
    try {
      summary = await this.receiptView(quote);
      // This optional probe may withhold continuation. A missing field or
      // network outage alone cannot revoke this login's newly saved receipts.
      eligible = await this.canContinue(quote, summary, started, undefined, taskIds.length > 0);
    } catch (error) {
      if (!taskIds.length) throw error;
      throw new CliError('quote_session_changed',
        'Some inputs may already have been accepted. Verify task receipts in the original account. Do not resubmit.',
        { submission_allowed: false, resume_allowed: false, ...dashboardCheck(cliLink) });
    }
    const view = { ...outcome, batch_summary: summary, quote_id: id, client_request_id: quote.client_request_id, task_ids: taskIds, text: cliBatchText(outcome.text, id, taskIds),
      ...(taskIds.length ? { collect: `evolink tasks batch --ids ${taskIds.join(',')}` } : {}),
      ...(quote.check_required ? { next_step: 'Verify the original tasks with evolink tasks list --since 2d before continuing.' } : eligible ? { recovery: `evolink tasks resume --quote ${id}` } : {}) };
    if (!eligible && (outcome.resume_allowed || view.text.includes('To finish the batch, run '))) {
      view.resume_allowed = false;
      view.submission_allowed = false;
      delete view.resume_batch;
      view.next_step = 'Verify the original tasks with evolink tasks list --since 2d before continuing.';
      // The core also embeds its next step in the pause banner. Keep the
      // receipt and limit details, but never suggest "Continue" when blocked.
      view.text = view.text.split('\n').filter(line => !line.startsWith('To finish the batch, run '))
        .map(line => line.startsWith('Batch paused.') && outcome.next_step && line.endsWith(outcome.next_step)
          ? line.slice(0, -outcome.next_step.length) + view.next_step : line).join('\n');
    }
    if (outcome.paused && eligible) view.next_step = `After the user resolves the issue and asks to continue, run evolink tasks resume --quote ${id}.`;
    if (!summary && quote.parent_quote && taskIds.length) {
      view.summary_unavailable = true;
      view.resume_allowed = false;
      view.submission_allowed = false;
      view.next_step = SUMMARY_UNAVAILABLE;
      view.text = [view.text, SUMMARY_UNAVAILABLE].filter(Boolean).join('\n');
    }
    if (result) return view;
    if (items) throw new CliError(failure.code || 'batch_not_submitted', failure.message, view, failure.exitCode);
    // The shared core refused the replay before sending anything because the approval no longer holds (price or age).
    const approval = resume && refusedBefore && replayRefusal(failure);
    const check = `${taskIds.length ? `evolink tasks batch --ids ${taskIds.join(',')} and ` : ''}evolink tasks list --since 2d`;
    throw new CliError(approval || (resume && !refusedBefore ? 'outcome_unknown' : failure.code || 'outcome_unknown'), approval
      ? `${approval === 'price_changed' ? 'The total price rose since the quote was approved' : 'The quote expired'}, so nothing was sent. Check ${check} first to see which inputs went through; use only the current replacement offered by the original batch. Do not start a separate batch.`
      : resume && !refusedBefore ? 'The batch submission remains unverified. The replay could not proceed; check recent tasks with the original request ID before preparing any new generation.' : failure.message, {
      ...view, ...(quote.state === 'outcome_unknown' ? { charged: 'unknown', submission_state: 'outcome_unknown' } : {}),
      ...(refusedBefore && quote.state === 'partial' ? { items: quote.items, next_step: 'This call submitted nothing. Accepted inputs keep their tasks (task_ids). Resolve the error; then resume the original batch to check its current offer. Do not start a separate batch.' } : {}),
    }, failure.exitCode);
  }
  /** Resuming repeats a submission: unless everything was accepted, say to check the original tasks first. */
  async resume(id) {
    const list = 'evolink tasks list';
    try {
      const result = await this.resumeQuote(id);
      if (result.submission_state !== 'partial') return result;
      const { text, data } = repeatNotice(result.text ?? '', result, list);
      return { ...data, text };
    } catch (error) {
      // Every input already has its task, so this only read them: the error is about reading, not about a submission.
      if (!(error instanceof CliError) || await this.allAccepted(id)) throw error;
      const { text, data } = repeatNotice(error.message, error.details ?? {}, list);
      if (data.text) data.text = repeatNotice(data.text, {}, list).text;
      throw new CliError(error.code, text, data, error.exitCode);
    }
  }
  /** Whether the saved receipts hold a task for every input. Read without the login, which may be what failed. */
  async allAccepted(id) {
    try {
      let quote = await this.state.read('quotes', id);
      if (!isBatch(quote)) return !!quote.task_id;
      if (!quote.parent_quote && !quote.replacement) return quote.task_ids.length === quote.args.inputs.length;
      // A replacement finishes what its original left open, so the receipts of every generation count together.
      for (const seen = new Set(); quote.replacement && !seen.has(quote.id); ) {
        seen.add(quote.id);
        quote = await this.state.read('quotes', quote.replacement.quote_id);
      }
      const { rows } = await this.batchFamily(quote.id);
      return batchSummary(rows.map(row => ({ id: row.client_request_id, record: row.batch_record, items: row.items }))).all_accepted;
    } catch {
      return false; // Receipts that are missing or do not fit together prove nothing.
    }
  }
  async resumeQuote(id) {
    const quote = await this.load(id, true);
    // A submitted journal is immutable. A missing ancestor must not prevent
    // a read-only query of this account's already accepted task IDs.
    if (isBatch(quote) && quote.state === 'submitted' && quote.parent_quote && quote.task_ids?.length &&
        hash(quote.task_ids) === hash(quote.batch_record?.items?.flatMap(item => item?.id ? [item.id] : []) ?? []))
      return this.readSubmitted(quote);
    return this.generate(quote.type, id, { resume: true });
  }
  /**
   * Waits locally for one task. A single monotonic deadline bounds every round, read, retry and pause; a round asks
   * only for the whole seconds left. budget.deadline lets the command keep optional work (the update notice) inside it.
   */
  async wait(taskId, { timeout = 1800, signal, progress = () => {}, budget } = {}) {
    const deadline = performance.now() + timeout * 1000;
    if (budget) budget.deadline = deadline;
    let last, rounds = 0;
    for (;;) {
      if (signal?.aborted) throw interrupted(taskId);
      const left = deadline - performance.now();
      // Too little time for another round: report the last verified state as it is. Like a later read in the shared
      // core, a later round needs time to finish; started with less, it would only turn a verified status unverified.
      if (left < (rounds === 0 ? MIN_ROUND_MS : NEXT_READ_MIN_MS)) throw waitTimeout(taskId, last);
      rounds += 1;
      let task;
      try {
        task = await this.client.call('get_task', { task_id: taskId, wait_seconds: Math.min(WAIT_ROUND_SECONDS, Math.floor((left + ROUND_DRIFT_MS) / 1000)) }, { deadline });
      } catch (error) {
        if (signal?.aborted) throw interrupted(taskId);
        // A round that ran out of time is not a task outcome; continue while the wait itself has time left.
        if (!['task_query_timeout', 'wait_deadline_reached'].includes(error.code)) throw error;
        last = { ...last, status_check: 'unverified' };
        const rest = deadline - performance.now();
        if (rest < NEXT_READ_MIN_MS) throw waitTimeout(taskId, last);
        progress(`${taskId}: latest status unverified${last.status ? ` (last verified: ${last.status})` : ''}`);
        await pause(Math.min(ROUND_PAUSE_MS, rest), signal);
        continue;
      }
      if (task.status === 'completed') return task;
      // task.error.code is the shared core's user-facing code, the one the API reports.
      if (['failed', 'cancelled'].includes(task.status)) {
        throw new CliError('task_failed', `The generation task ${task.status === 'failed' ? 'failed' : 'was cancelled'}${
          task.error?.code ? ` with error code ${task.error.code}` : ''}.`, { task });
      }
      last = task.status ? { status: task.status, read_at: task.read_at, status_check: 'verified' }
        : { status: task.last_known_status ?? last?.status, read_at: task.read_at ?? last?.read_at, status_check: 'unverified' };
      progress(task.status ? `${task.task_id}: ${task.status}${task.progress !== undefined ? ` (${task.progress}%)` : ''}`
        : `${taskId}: latest status unverified${last.status ? ` (last verified: ${last.status})` : ''}`);
      const rest = deadline - performance.now();
      if (rest <= 0) throw waitTimeout(taskId, last);
      // Rounds keep the shared polling rhythm for the task type: a short round does not mean reading more often.
      const readMs = Date.parse(task.read_at);
      const sinceRead = Number.isFinite(readMs) ? Math.max(0, Date.now() - readMs) : 0;
      await pause(Math.min(Math.max(ROUND_PAUSE_MS, pollIntervalMs(task.type) - sinceRead), rest), signal);
    }
  }
}
