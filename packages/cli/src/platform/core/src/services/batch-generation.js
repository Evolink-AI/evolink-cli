// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { getApiKey } from '../config.js';
import { currentRequestCredentials, runWithRequestCredentials } from '../request-context.js';
import { batchBudget, isReceiptOnlyStop, beginBatch, checkLogin, linkedBatch, replacePending, sameBudget, inheritBatch, replacementBudget, checkFirst, rejection, toUC } from './batch-budget.js';
import { ApiHttpError, submitTask } from './api-client.js';
import { trackedLink } from './utm.js';
import { remainingMs, newRunId, TOP_UP_URL, API_KEYS_URL } from './http-policy.js';
import { QuoteError, quoteRequestHash } from './pricing-quote-client.js';
import { APPROVAL_TTL_MS, MAX_BATCH_ITEMS, PRICING_PARAMETERS_NOT_ESTIMATED, amountsForUC, approvalExpired, priceRose, pricingParameterNotEstimated } from './pricing-rules-estimate.js';
export { MAX_BATCH_ITEMS };
/** Submissions of one batch in flight at once. */
export const BATCH_SUBMIT_CONCURRENCY = 10;
/**
 * No item of a batch starts later than this after the call began. Submissions usually take 1–3 s, so 50 items need
 * 5–15 s; the rest of a slow batch is reported not submitted, to be finished with the same client_request_id.
 */
export const BATCH_SUBMIT_DEADLINE_MS = 25_000;
/** A batch client_request_id leaves room for the ".NN" each item adds, within the gateway's 96 characters. */
export const BATCH_REQUEST_ID_MAX = 93;
let submitDeadlineMs = BATCH_SUBMIT_DEADLINE_MS;
/** Tests shorten the submission deadline; undefined restores it. */
export function setBatchSubmitDeadlineForTests(ms) { submitDeadlineMs = ms ?? BATCH_SUBMIT_DEADLINE_MS; }
/** Item `index` of the batch `batchId` always has this idempotency key, so a retry finds what an earlier call submitted. */
export function batchItemRequestId(batchId, index) {
    return `${batchId}.${String(index).padStart(2, '0')}`;
}
const unique = (lines) => [...new Set(lines)];
/**
 * The inputs' estimates as one: complete only when every input is. Any input that still needs usage leaves the batch
 * without a total (needs_input), any partial one makes it partial; amounts add up exactly in UC.
 */
export function batchTotal(model, items) {
    const statusOf = (item) => item.estimate.status;
    const needsInput = items.flatMap((item, index) => statusOf(item) === 'needs_input' ? [index] : []);
    const partial = items.flatMap((item, index) => statusOf(item) === 'partial' ? [index] : []);
    const status = needsInput.length ? 'needs_input' : partial.length ? 'partial'
        : items.some(item => statusOf(item) === 'token_billed') ? 'token_billed' : 'estimated';
    const amounts = amountsForUC(String(items.reduce((sum, item) => sum + BigInt(item.amounts.uc), 0n)));
    // Every input of a batch is priced from one read of the rules, so they share one scope.
    const approval = { source: 'pricing_rules', price_scope: items[0]?.approval.price_scope ?? 'public_default', model_id: model,
        request_hash: quoteRequestHash(model, { batch: items.map(item => item.approval.request_hash) }),
        fingerprint: quoteRequestHash(model, { batch: items.map(item => item.approval.fingerprint) }),
        total_uc: amounts.uc, expires_at: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(), batch_items: items.length };
    const missing = unique(items.flatMap(item => item.estimate.missing_usage ?? [])).sort();
    const basis = unique(items.flatMap(item => item.estimate.basis));
    const estimate = { status,
        ...(status === 'needs_input' ? {} : { min_usd: Number(amounts.usd), max_usd: Number(amounts.usd),
            min_credits: Number(amounts.credits), max_credits: Number(amounts.credits) }),
        total_known: status === 'estimated',
        // A reference price names each input's tokens; past a few inputs only the first one is shown.
        basis: basis.length > 3 ? [basis[0], `The other inputs are priced the same way (${basis.length - 1} more lines; see items).`] : basis,
        possible_extras: unique(items.flatMap(item => item.estimate.possible_extras)),
        notes: unique(items.flatMap(item => item.estimate.notes)),
        ...(missing.length ? { uncheckable_reason: 'usage', missing_usage: missing,
            usage_help: unique(items.flatMap(item => item.estimate.usage_help ?? [])) } : {}) };
    // As for one input: the hash over every given pricing parameter (issued up to 1.13.0) still holds, and one without
    // pricing_parameters tells an added set apart from a changed input.
    const requestHashes = {
        exact: quoteRequestHash(model, { batch: items.map(item => item.requestHashes?.exact ?? item.approval.request_hash) }),
        withoutPricingParameters: quoteRequestHash(model, { batch: items.map(item => item.requestHashes?.withoutPricingParameters ?? item.approval.request_hash) }),
        withoutEach: Object.fromEntries([...new Set(items.flatMap(item => Object.keys(item.requestHashes?.withoutEach ?? {})))].map(name => [name, quoteRequestHash(model, { batch: items.map(item => item.requestHashes?.withoutEach?.[name] ?? item.approval.request_hash) })])),
    };
    return { status, amounts, approval, estimate, partial, needsInput, requestHashes };
}
function fail(code, message) { throw new QuoteError(code, message); }
/**
 * A batch approval holds for the same inputs, in the same order, until its expires_at, at the approved total or lower:
 * the total counts, not any one input's price. An approval of one input never approves a batch.
 */
export function checkBatchApproval(approval, fresh, hashes = {}, recovering = false) {
    if (approval.batch_items === undefined) {
        fail('quote_input_changed', 'This pricing_quote approves one input; estimate these inputs together (inputs) and obtain approval.');
    }
    const sameRequest = approval.request_hash === fresh.request_hash || approval.request_hash === hashes.exact;
    if (approval.batch_items !== fresh.batch_items || !sameRequest || approval.model_id !== fresh.model_id) {
        if (approval.batch_items === fresh.batch_items && approval.model_id === fresh.model_id) {
            if (approval.request_hash === hashes.withoutPricingParameters) {
                throw new QuoteError('quote_input_changed', PRICING_PARAMETERS_NOT_ESTIMATED.replace('the same input', 'the same inputs'), 'pricing_parameters', 'caller');
            }
            const added = Object.entries(hashes.withoutEach ?? {}).find(([, hash]) => hash === approval.request_hash)?.[0];
            if (added)
                throw new QuoteError('quote_input_changed', pricingParameterNotEstimated(added).replace('the same input', 'the same inputs'), 'pricing_parameters', 'caller');
        }
        fail('quote_input_changed', 'The inputs differ from the approved batch estimate (the same inputs, in the same order).');
    }
    // On recovery compare costs under the batch lock, using original receipts.
    if (recovering)
        return;
    if (approvalExpired(approval)) {
        fail('quote_expired', `The approved batch estimate expired at ${approval.expires_at}. For a started batch, check list_tasks first. Resume the original batch for a replacement offer. If unavailable, check the original tasks and charges first. Never resend unverified inputs.`);
    }
    if (priceRose(approval, fresh))
        fail('price_changed', 'The estimated total of the batch rose after approval. For a replacement, resume the original batch for a new offer. For an unstarted ordinary batch, estimate again and obtain approval.');
}
/**
 * The gateway answered every attempt without running it: a rate limit (it releases the key, so the same key can be
 * submitted again) or a key already used for a different input. Only then is a failed item certainly not submitted.
 */
export function allAttemptsRefused(submission) {
    return submission.attempts.length > 0 && submission.attempts.every(e => e instanceof ApiHttpError &&
        (e.status === 429 || e.info?.category === 'billing_key_changed' || e.submissionState === 'rejected' || e.submissionState === 'not_submitted'));
}
export function refusedBeforeRunning(submission) {
    return submission.attempts.length > 0 && submission.attempts.every(error => error instanceof ApiHttpError
        && (error.status === 429 || error.status === 409 && error.info?.code === 'idempotency_conflict'));
}
/** The item's key was used before for a different input: the same call conflicts again, so only exactly that input finishes it. */
export function keyConflict(submission) {
    return submission.attempts.some(error => error instanceof ApiHttpError && error.status === 409 && error.info?.code === 'idempotency_conflict');
}
/**
 * A refusal the gateway keeps for the key: it checks the key's model access after recording the key and releases a
 * key only after a 402 or 429 refusal, so the same client_request_id gets this refusal again for 24 hours. Other
 * refusals before dispatch are fixed and finished with the same client_request_id (auth refusals come before the key).
 */
export function keptRefusal(code) {
    return code?.toLowerCase() === 'key_model_not_allowed';
}
// Keep only public reasons, even when reconstructing a legacy journal.
export function publicRefusal(code, category) {
    const known = ['idempotency_conflict', 'key_model_not_allowed', 'account_balance_insufficient',
        'key_quota_exhausted', 'key_daily_quota_exhausted', 'mcp_limit_reached', 'mcp_daily_limit_reached',
        'key_disabled', 'key_expired', 'mcp_key_expired', 'mcp_paused', 'wallet_cooldown', 'billing_key_changed',
        'connection_ended', 'account_disabled', 'sign_in_token_rejected'];
    if (code === 'idempotency_conflict' || code === 'key_model_not_allowed')
        return code;
    if (category && known.includes(category))
        return category;
    if (code && known.includes(code))
        return code;
    if (['insufficient_quota', 'insufficient_user_quota', 'quota_not_enough'].includes(code ?? ''))
        return 'account_balance_insufficient';
    if (code === 'insufficient_token_quota')
        return 'key_quota_exhausted';
    if (code === 'token_daily_quota_exceeded')
        return 'key_daily_quota_exhausted';
    return 'reason_unknown';
}
export function requiresIdentityCheck(reason) {
    return !!reason && ['billing_key_changed', 'connection_ended', 'account_disabled', 'sign_in_token_rejected',
        'key_expired', 'key_disabled', 'mcp_key_expired', 'mcp_paused'].includes(reason);
}
export function limitAction(reason, link = trackedLink) {
    if (reason === 'account_balance_insufficient' || reason === 'wallet_cooldown') {
        const action_url = link(TOP_UP_URL, 'top_up');
        const message = reason === 'wallet_cooldown' ? 'Wait for the cooldown and check your balance at ' : 'Add account credits at ';
        return { action_url, message: message + action_url + '.' };
    }
    if (reason && ['key_quota_exhausted', 'key_daily_quota_exhausted', 'mcp_limit_reached', 'mcp_daily_limit_reached'].includes(reason)) {
        const action_url = link(API_KEYS_URL, 'api_keys');
        return { action_url, message: 'Check the ' + (reason.includes('daily') ? 'daily' : 'total') + ' key limit at ' + action_url + '.' };
    }
}
export function activePause(record) {
    return record.activeStop === undefined ? record.lastStop : record.activeStop ?? undefined;
}
export function batchSummary(rows, incomplete = false) {
    const items = [];
    let remaining = [];
    let last_stop_reason;
    for (const { id, record, items: saved } of rows) {
        if (!Array.isArray(record.items) || (saved !== undefined && !Array.isArray(saved)) ||
            record.items.some(item => item !== null && item !== 'unknown' && item !== 'blocked' &&
                !(item && typeof item === 'object' && typeof item.id === 'string' && item.id)))
            return;
        const indices = record.history?.indices ?? record.items.map((_, i) => i);
        if (!Array.isArray(indices) || indices.length !== record.items.length || (items.length
            ? indices.length !== remaining.length || indices.some((n, i) => n !== remaining[i])
            : indices.some((n, i) => n !== i)))
            return;
        remaining = [];
        record.items.forEach((item, i) => {
            const index = indices[i];
            const client_request_id = batchItemRequestId(id, i);
            const previous = saved?.find(entry => entry?.index === i);
            if (item === null)
                remaining.push(index);
            if (item === 'unknown')
                items[index] = { index, submission_state: 'outcome_unknown', client_request_id };
            else if (item && typeof item === 'object')
                items[index] = { index, submission_state: 'accepted', task_id: item.id };
            else if (item === 'blocked' || record.refusals?.[i] || previous?.submission_state === 'rejected')
                items[index] = { index, submission_state: record.refusals?.[i] === 'wallet_cooldown' ? 'not_submitted' : 'rejected', client_request_id,
                    error_code: publicRefusal(record.refusals?.[i] ?? previous?.refusal_code) };
            else
                items[index] = { index, submission_state: 'not_submitted' };
        });
        last_stop_reason = record.retired?.reason ?? record.lastStop ?? last_stop_reason;
    }
    // A later generation may already have dispatched any of these gaps.
    const unverified_indices = incomplete ? remaining.slice() : [];
    for (const index of unverified_indices)
        items[index] = { index, submission_state: 'unverified' };
    const all_accepted = items.length > 0 && items.every(item => item.submission_state === 'accepted');
    const latest = rows.at(-1)?.record;
    const current_pause_reason = latest && !incomplete && !latest.retired && remaining.length ? activePause(latest) : undefined;
    return { items, last_stop_reason, current_pause_reason, all_accepted, unverified_indices, remaining_indices: incomplete ? [] : remaining,
        unknown_indices: items.flatMap(item => item.submission_state === 'outcome_unknown' ? [item.index] : []),
        rejected_indices: items.flatMap(item => item.submission_state === 'rejected' ? [item.index] : []),
        task_ids: items.flatMap(item => item.task_id ? [item.task_id] : []) };
}
export function summaryText(summary) {
    if (!summary)
        return '';
    const lines = summary.items.map(item => `[${item.index}] ${item.task_id ? 'accepted ' + item.task_id
        : item.error_code ? item.submission_state + ' (' + item.error_code + ')' : item.submission_state}`);
    const stop = summary.last_stop_reason && !summary.all_accepted && !summary.unverified_indices.length ? ` Last stop: ${summary.last_stop_reason}.` : '';
    const unknown = summary.unknown_indices.length ? ' Verify unknown outcomes in the same account. Never retry them automatically.' : '';
    const refused = summary.rejected_indices.length ? ' Check refusals before continuing. Never change IDs to bypass a conflict.' : '';
    const missing = summary.unverified_indices.length ? ' Later receipts could not be verified. Do not resubmit those inputs.' : '';
    return `Original inputs: ${lines.join(', ')}.${stop}${unknown}${refused}${missing}`;
}
function familyReceipts(record, id, incomplete = false) {
    if (currentRequestCredentials()?.batchJournal)
        return;
    let current = record.rootId ?? id;
    const rows = [];
    const seen = new Set();
    for (;;) {
        const row = current === id ? record : linkedBatch(current);
        if (!row || row.family !== record.family || row.started !== record.started || seen.has(row)) {
            incomplete = true;
            break;
        }
        if (row.pendingApproval)
            break;
        seen.add(row);
        rows.push({ id: current, record: row });
        if (!row.replacement)
            break;
        current = row.replacement.client_request_id;
    }
    if (seen.has(record))
        return batchSummary(rows, incomplete);
}
// Walk only closed records under the family lock. A started, open child can
// return receipts here, but must be continued with its own request and ID.
async function replacementOffer(config, options, origin, refresh) {
    if (currentRequestCredentials()?.batchJournal || !options.replacement)
        return {};
    let parent = origin;
    const seen = new Set();
    while (parent.replacement) {
        const id = parent.replacement.client_request_id;
        const row = linkedBatch(id);
        if (!row || !row.history || row.family !== origin.family || row.started !== origin.started || seen.has(row))
            return { blocked: checkFirst('The linked replacement could not be verified. Check original receipts.'),
                summary: familyReceipts(origin, options.batchId, true) };
        if (row.pendingApproval)
            break;
        if (!row.retired) {
            const ids = row.items.flatMap(item => item && typeof item === 'object' ? [item.id] : []);
            return { existing: { client_request_id: id, task_ids: ids,
                    status: row.items.includes('blocked') ? 'refused' : row.waitingForBalance ? 'not_submitted' : ids.length === row.items.length ? 'submitted' : 'started' } };
        }
        seen.add(row);
        parent = row;
    }
    const indices = parent.retired?.remaining_indices;
    if (!indices?.length || indices.some(i => parent.items[i] !== null))
        return {};
    if (refresh || parent !== origin) {
        const verified = await batchBudget(config, parent, [], options.startedMono + submitDeadlineMs);
        if (verified !== parent.retired) {
            if ('reason' in verified && isReceiptOnlyStop(verified))
                return { blocked: verified, summary: familyReceipts(origin, options.batchId, true) };
            return { blocked: checkFirst('Check the original account and charges before requesting a new offer.') };
        }
    }
    const prior = parent.replacement;
    const child = prior && linkedBatch(prior.client_request_id);
    const history = inheritBatch(parent, indices);
    const mapped = history.indices.map(i => origin.history ? origin.history.indices.indexOf(i) : i);
    if (mapped.some(i => !options.bodies[i] || origin.items[i] !== null))
        return {};
    const offer = options.replacement(mapped);
    if (!offer)
        return {};
    const cap = parent === origin ? options.authorization?.cap : parent.approvedCap;
    const budget = replacementBudget(history, offer.quote.total_uc, offer.metered, cap);
    const previousTotal = prior?.budget.minimum_total_usd ?? parent.offerBudget?.minimum_total_usd;
    const decreased = previousTotal !== undefined && budget.minimum_total_usd !== undefined &&
        budget.minimum_total_usd < previousTotal && !budget.increase_usd;
    const ref = parent.nextRef ?? parent.billingRef;
    if (prior && child && !child.retired && child.billingRef === ref && !approvalExpired(prior.pricing_quote) &&
        prior.pricing_quote.total_uc === offer.quote.total_uc && sameBudget(prior.budget, budget)) {
        child.history = history;
        return { replacement: prior, blocked: parent.retired, decreased: child.estimateDecreased };
    }
    const id = 'remaining_' + newRunId().slice(4);
    // A replacement is deliberately not a reusable input hash. Its full request is bound in the locked record.
    const quote = { ...offer.quote, request_hash: id };
    const approval = [...offer.approval];
    approval[1] = quote;
    approval[0] = budget.increase_usd ? budget.minimum_total_usd : cap;
    const request = [config.baseUrl, options.path, mapped.map(i => options.bodies[i]), options.workflow, approval];
    let next;
    if (prior && child) {
        next = replacePending(prior.client_request_id, child, id, request);
    }
    else {
        const row = beginBatch(id, request, indices.length, false);
        if ('reason' in row)
            return {};
        next = row.record;
        row.release();
    }
    if (!next)
        return {};
    next.family = parent.family;
    next.rootId = origin.rootId ?? options.batchId;
    next.receiptGuard = parent.receiptGuard ??= { hidden: false };
    next.started = parent.started;
    delete next.retired;
    delete next.nextRef;
    next.billingRef = ref;
    next.offerBudget = budget;
    next.estimateDecreased = decreased;
    next.history = history;
    next.increaseRequired = !!budget.increase_usd;
    next.proposedCap = budget.minimum_total_usd;
    next.pendingApproval = true;
    parent.replacement = { client_request_id: id, pricing_quote: quote, budget, original_indices: history.indices };
    return { replacement: parent.replacement, decreased, blocked: parent.retired };
}
/** Pin a local helper's credential once, including across the balance lookup and transport retries. */
export async function submitBatch(config, options) {
    const scoped = currentRequestCredentials() ?? { apiKey: getApiKey() };
    return runWithRequestCredentials(scoped, async () => {
        const quote = Array.isArray(options.approval) ? options.approval[1] : undefined;
        const scopedOffer = quote?.request_hash?.startsWith('remaining_');
        // A replacement quote must never open an independent record, including
        // direct calls to the shared client that bypass the tool schema.
        if (scopedOffer && (quote?.request_hash !== options.batchId || !linkedBatch(options.batchId)?.history))
            return { blocked: checkFirst('Verify the original batch and use its current replacement ID and quote only.') };
        const batch = beginBatch(options.batchId, [config.baseUrl, options.path, options.bodies, options.workflow, options.approval], options.bodies.length, options.resume, options.create);
        if ('reason' in batch)
            return { blocked: batch };
        try {
            const identity = await checkLogin(config, batch.record, options.startedMono + submitDeadlineMs);
            const record = batch.record;
            if (identity && identity !== record.retired)
                return { blocked: identity };
            const receipts = () => ({
                taskIds: record.items.flatMap(item => item && typeof item === 'object' ? [item.id] : []),
                unknown: record.items.flatMap((item, i) => item === 'unknown' ? [i] : []),
            });
            if (record.pendingApproval) {
                if (!options.confirmReplacement || options.resume)
                    return { blocked: checkFirst('Obtain approval for the replacement quote before submitting the confirmed missing inputs.') };
                record.fingerprint = batch.fingerprint;
                record.approvedCap = options.authorization?.cap;
                record.pendingApproval = false;
                batch.replayOnly = false;
            }
            const alreadyClosed = !!record.retired;
            const result = record.retired && !batch.replayOnly ? { blocked: record.retired }
                : await dispatchBatch(config, options, record, batch.replayOnly);
            if ('blocked' in result && result.blocked === record.retired) {
                const offer = await replacementOffer(config, options, record, alreadyClosed);
                if (offer.blocked && !offer.replacement) {
                    if (!offer.summary)
                        return { blocked: offer.blocked };
                    return { blocked: offer.blocked, summary: offer.summary, ...receipts() };
                }
                const summary = familyReceipts(record, options.batchId);
                return { ...result, ...offer, ...receipts(), summary };
            }
            if ('blocked' in result && record.waitingForBalance && isReceiptOnlyStop(result.blocked))
                return { ...result, waitingForBalance: true };
            if ('blocked' in result && isReceiptOnlyStop(result.blocked))
                return { ...result, ...receipts(), summary: familyReceipts(record, options.batchId) };
            if ('submissions' in result) {
                if (!batch.replayOnly) {
                    record.activeStop = result.pause?.reason ?? null;
                    if (result.pause)
                        record.lastStop = result.pause.reason;
                }
                if (record.history || record.replacement || batch.replayOnly || record.items.includes('blocked'))
                    return { ...result, originalIndices: record.history?.indices, summary: familyReceipts(record, options.batchId) };
            }
            if ('blocked' in result && record.receiptGuard?.hidden)
                return { blocked: result.blocked };
            if ('blocked' in result && record.items.includes('blocked'))
                return { ...result, ...receipts(), summary: familyReceipts(record, options.batchId) };
            if ('blocked' in result && !['account_disabled', 'connection_ended', 'sign_in_token_rejected'].includes(result.blocked.reason)
                && result.blocked.reason !== 'batch_check_required')
                return { ...result, ...receipts() };
            return result;
        }
        finally {
            batch.release();
        }
    });
}
async function dispatchBatch(config, options, record, replayOnly) {
    const deadline = options.startedMono + submitDeadlineMs;
    const submissions = options.bodies.map((_, index) => ({ index, requestId: batchItemRequestId(options.batchId, index),
        started: false, attempts: [] }));
    let next = 0, done = 0, accepted = 0;
    for (const item of submissions) {
        const saved = record.items[item.index];
        if (saved === 'unknown') {
            item.uncertain = true;
            done++;
        }
        else if (saved && typeof saved === 'object') {
            item.receipt = { id: saved.id, idempotency_replayed: true };
            accepted++;
            done++;
        }
    }
    if (accepted === submissions.length)
        return { submissions };
    if (record.items.includes('blocked'))
        return { blocked: checkFirst('A conflict or retained refusal cannot be replayed. Check the original tasks.'),
            taskIds: record.items.flatMap(item => item && typeof item === 'object' ? [item.id] : []) };
    if (replayOnly)
        return { submissions, closed: !!record.retired, pause: { reason: 'batch_replay', message: 'Original receipts only. No additional requests were sent.' } };
    const budget = await batchBudget(config, record, options.prices, deadline, options.authorization);
    if ('reason' in budget) {
        if (record.receiptGuard?.hidden || record.waitingForBalance || isReceiptOnlyStop(budget) || record.retired || budget.reason === 'batch_check_required' && record.items.includes('unknown'))
            return { blocked: budget };
        options.onPause?.(budget, accepted, done, submissions.length - accepted);
        return { submissions, pause: budget };
    }
    let pause;
    const retries = new AbortController();
    const stop = (cause) => {
        // A confirmed write-side mismatch overrides a provisional client-side
        // balance stop, even when another worker finished first.
        if (pause && (pause.reason === 'billing_key_changed' || cause.reason !== 'billing_key_changed'))
            return;
        pause = cause;
        retries.abort();
        options.onPause?.(cause, accepted, done, submissions.filter(item => !item.started && !item.receipt).length);
    };
    const worker = async () => {
        while (!pause && next < submissions.length && !options.signal?.aborted && remainingMs(deadline) > 0) {
            const item = submissions[next++];
            if (item.receipt || item.uncertain)
                continue;
            const limit = budget.reserve(item.index);
            if (limit) {
                stop(limit);
                break;
            }
            record.attempted = true;
            item.started = true;
            if (record.refusals)
                delete record.refusals[item.index];
            record.items[item.index] = 'unknown';
            // Keep the estimate even if the transport never returns a receipt.
            const uncertain = record.uncertain ??= {};
            uncertain[item.index] = { held: options.variablePrices ? undefined : options.prices[item.index], day: budget.today };
            try {
                item.receipt = await submitTask(config, { path: options.path, body: options.bodies[item.index], tool: options.tool,
                    workflow: options.workflow, billingKeyRef: record.billingRef, idempotencyKey: item.requestId, retrySignal: retries.signal,
                    onAttemptError: error => {
                        item.attempts.push(error);
                        const cause = rejection(error);
                        if (cause)
                            stop(cause);
                    } });
                accepted++;
                const reserved = toUC(item.receipt.usage?.credits_reserved ?? item.receipt.billing?.reserved_credits);
                const held = reserved !== undefined && reserved > 0 ? reserved : options.variablePrices ? undefined : options.prices[item.index];
                record.items[item.index] = { id: item.receipt.id, held, day: budget.today };
                if (held === undefined && next < submissions.length)
                    stop(checkFirst('The reservation could not be verified. Check the accepted task before continuing.'));
                delete uncertain[item.index];
                if (held !== undefined) {
                    const over = budget.adjust(item.index, held);
                    if (over)
                        stop(over);
                }
            }
            catch (error) {
                item.error = error;
                if (keyConflict(item)) {
                    record.items[item.index] = 'blocked';
                    stop({ ...checkFirst('Request ID conflict. Check the original request and receipts. Do not change IDs to retry.'),
                        reason: 'idempotency_conflict' });
                }
                else if (allAttemptsRefused(item)) {
                    record.items[item.index] = error instanceof ApiHttpError && keptRefusal(error.info?.code) ? 'blocked' : null;
                }
                if (record.items[item.index] !== 'unknown') {
                    delete uncertain[item.index];
                    if (record.items[item.index] === 'blocked' || (error instanceof ApiHttpError && error.submissionState === 'rejected')) {
                        const code = keyConflict(item) ? 'idempotency_conflict' : error instanceof ApiHttpError ? error.info?.code : undefined;
                        const reason = publicRefusal(code, error instanceof ApiHttpError ? error.info?.category : undefined);
                        (record.refusals ??= {})[item.index] = reason;
                        if (record.items[item.index] === 'blocked')
                            record.lastStop = reason;
                    }
                }
                if ((options.variablePrices || options.prices[item.index] === undefined) && record.items[item.index] === 'unknown') {
                    stop(checkFirst('The cost of the last submission is unknown. Verify it before continuing.'));
                }
            }
            options.onSubmitted?.(++done, accepted);
        }
    };
    // A token estimate is a reference. Reconcile each reservation before the next request.
    const width = options.variablePrices || options.prices.includes(undefined) ? 1 : BATCH_SUBMIT_CONCURRENCY;
    await Promise.all(Array.from({ length: Math.min(width, submissions.length) }, worker));
    return { submissions, pause };
}
