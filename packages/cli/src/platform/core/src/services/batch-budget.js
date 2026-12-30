// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { createHash } from 'node:crypto';
import { gatewayAuthHeaders } from '../config.js';
import { currentCredentialMode, currentRequestCredentials } from '../request-context.js';
import { ApiHttpError, getCredits, queryTasks } from './api-client.js';
import { API_KEYS_URL, DASHBOARD_URL, MCP_KEY_NAME, TOP_UP_URL, RequestTimeoutError, TaskQueryTimeoutError } from './http-policy.js';
import { totalBudget } from './pricing-rules-estimate.js';
import { taskBilling } from '../tools/task-billing.js';
import { trackedLink } from './utm.js';
function exposure(record) {
    const rows = [];
    record.items.forEach((item, i) => {
        if (item === 'unknown')
            rows.push({ ...record.uncertain?.[i], unknown: true, billingRef: record.billingRef });
        if (item && typeof item === 'object')
            rows.push({ ...item, billingRef: record.billingRef });
    });
    return rows;
}
// A new approval replaces only the missing inputs, never the cost of the earlier requests.
export function inheritBatch(record, indices) {
    return { entries: [...(record.history?.entries ?? []), ...exposure(record)],
        indices: indices.map(i => record.history?.indices[i] ?? i) };
}
function sumExposure(entries) {
    let total = 0n;
    for (const e of entries) {
        const n = e.spent ?? e.held;
        if (n === undefined || !Number.isSafeInteger(n) || n < 0)
            return;
        total += BigInt(n);
    }
    return total;
}
export function replacementBudget(history, uc, metered, cap) {
    const prior = sumExposure(history.entries);
    const unconfirmed_refunds = history.entries.some(e => e.refundUnverified);
    if (prior === undefined)
        return { prior_uc: undefined, unconfirmed_refunds, history_unverified: true, max_cost_usd: cap,
            confirmation_blocked: cap !== undefined, increase_usd: undefined, minimum_total_usd: undefined };
    return { unconfirmed_refunds, prior_uc: String(prior), confirmation_blocked: false, history_unverified: false,
        ...totalBudget(prior * 2n + BigInt(uc) * (metered ? 3n : 2n), cap) };
}
// Compare the actual spend and consent terms. Quote timestamps and price sources
// may change independently of the amount the user is being asked to approve.
export function sameBudget(a, b) {
    return a.prior_uc === b.prior_uc && a.max_cost_usd === b.max_cost_usd &&
        a.minimum_total_usd === b.minimum_total_usd && a.increase_usd === b.increase_usd &&
        a.history_unverified === b.history_unverified && a.unconfirmed_refunds === b.unconfirmed_refunds &&
        a.confirmation_blocked === b.confirmation_blocked;
}
const lifetime = 23 * 60 * 60 * 1000;
const MAX_RECORDS = 4096;
const records = new Map();
const active = new Set();
export const checkFirst = (message) => ({
    reason: 'batch_check_required', message, action_url: DASHBOARD_URL,
});
const digest = (value) => createHash('sha256').update(value).digest('hex');
const MAX_PER_OWNER = 512;
const compact = new Map();
const MAX_COMPACT = 8192;
const MAX_COMPACT_PER_OWNER = 1024;
const families = new Set();
function archive(key, row) {
    if (row.receiptGuard?.hidden || !row.attempted || row.history || row.retired || row.replacement || row.pendingApproval ||
        Object.keys(row.uncertain ?? {}).length)
        return false;
    const ids = row.items.flatMap(item => item && typeof item === 'object' ? [item.id] : []);
    // Sent but unverified and retained refusals never become empty slots.
    if (ids.length !== row.items.length && !row.items.every(item => item === null))
        return false;
    if (ids.some(id => !id || id.length > 256))
        return false;
    const { owner, login, billingRef, fingerprint, started } = row;
    compact.set(key, { owner, login, billingRef, fingerprint, started, count: row.items.length, ids: ids.length ? ids : undefined });
    return true;
}
function archived(key) {
    const data = compact.get(key);
    if (!data)
        return;
    const { ids, count, ...metadata } = data;
    return { ...metadata, attempted: true, items: ids ? ids.map(id => ({ id })) : Array(count).fill(null) };
}
const login = () => digest(currentRequestCredentials()?.batchLogin ?? gatewayAuthHeaders().Authorization);
const interactive = () => currentCredentialMode() === 'signed_in' && !currentRequestCredentials()?.temporaryCredential;
let capacityRefusals = 0;
export function batchCapacity() {
    return { full: records.size, full_limit: MAX_RECORDS, compact: compact.size, compact_limit: MAX_COMPACT,
        active: active.size, refused: capacityRefusals };
}
function makeRoom(owner, now) {
    const ok = reserveRoom(owner, now);
    if (!ok)
        capacityRefusals++;
    return ok;
}
function reserveRoom(owner, now) {
    if (records.size < MAX_PER_OWNER)
        return true;
    let count = 0;
    for (const [key, record] of records) {
        if (!active.has(key) && now - record.started >= lifetime) {
            records.delete(key);
            continue;
        }
        if (record.owner === owner)
            count++;
    }
    // Reclaim only never-dispatched placeholders. A null slot can also be a refused POST.
    for (const [key, row] of records) {
        if (count < MAX_PER_OWNER && records.size < MAX_RECORDS)
            return true;
        if (active.has(key) || (count >= MAX_PER_OWNER && row.owner !== owner))
            continue;
        if (row.attempted || row.history || row.pendingApproval || row.retired || row.replacement ||
            row.items.some(item => item !== null) || Object.keys(row.uncertain ?? {}).length)
            continue;
        if (row.owner === owner)
            count--;
        records.delete(key);
    }
    if (count < MAX_PER_OWNER && records.size < MAX_RECORDS)
        return true;
    const totals = new Map();
    for (const [id, saved] of compact) {
        if (!active.has(id) && now - saved.started >= lifetime)
            compact.delete(id);
        else if (saved.owner)
            totals.set(saved.owner, (totals.get(saved.owner) ?? 0) + 1);
    }
    if (compact.size >= MAX_COMPACT)
        return false;
    for (const [key, row] of records) {
        if (active.has(key) || (count >= MAX_PER_OWNER && row.owner !== owner))
            continue;
        if (row.owner && (totals.get(row.owner) ?? 0) < MAX_COMPACT_PER_OWNER && archive(key, row)) {
            records.delete(key);
            return true;
        }
    }
    return false;
}
function batchOwner() {
    const ctx = currentRequestCredentials();
    return digest(interactive() ? 'oauth:' + (ctx?.uploadOwner ?? (ctx?.batchJournal ? 'cli' : login())) : 'key:' + login());
}
// A hint only. beginBatch repeats the owner, fingerprint and lifetime checks under the lock.
export function isReceiptReplay(id) {
    if (currentRequestCredentials()?.batchJournal)
        return false;
    const key = batchOwner() + ':' + id;
    const row = records.get(key);
    return compact.has(key) || (!!row && !row.pendingApproval);
}
// Read and rotate a pending offer only while its parent holds the family lock.
export function linkedBatch(id) {
    const key = batchOwner() + ':' + id;
    return records.get(key);
}
export function replacePending(id, old, nextId, request) {
    const owner = batchOwner();
    const key = owner + ':' + id;
    const nextKey = owner + ':' + nextId;
    if (!old.family || !families.has(old.family) || active.has(key) || records.get(key) !== old ||
        !old.pendingApproval || old.attempted || old.items.some(Boolean) || records.has(nextKey) || compact.has(nextKey))
        return;
    const fingerprint = digest(JSON.stringify([owner, nextId, request]));
    const record = { ...old, fingerprint };
    records.delete(key);
    records.set(nextKey, record);
    return record;
}
export function beginBatch(id, request, count, resume, create = true) {
    const journal = currentRequestCredentials()?.batchJournal;
    const now = Date.now();
    const owner = batchOwner();
    const key = owner + ':' + id;
    const fingerprint = digest(JSON.stringify([owner, id, request]));
    const saved = journal ? undefined : compact.get(key);
    const previous = journal ? journal.record : records.get(key) ?? archived(key);
    const family = previous?.family ?? key;
    if (active.has(key) || families.has(family))
        return checkFirst('This batch is already being submitted. Wait for its receipts.');
    if (previous) {
        let compare = fingerprint;
        // Only a pending offer that explicitly asks for a higher cap can bind a new total.
        const approval = request[4];
        if (previous.pendingApproval && previous.increaseRequired && Array.isArray(approval)) {
            if (typeof approval[0] !== 'number' || approval[0] < previous.proposedCap)
                return checkFirst('Obtain explicit user approval for the new cumulative max_cost_usd before confirming this offer.');
            compare = digest(JSON.stringify([owner, id, [...request.slice(0, 4), [previous.proposedCap, ...approval.slice(1)]]]));
        }
        if (previous.fingerprint !== compare || previous.items.length !== count ||
            !(now >= previous.started && now - previous.started < lifetime)) {
            return checkFirst('The original credential, inputs, approval or recovery window could not be verified. Check the original tasks. Never reuse a client_request_id with different inputs.');
        }
    }
    else if (resume || journal?.resume || (!create && !journal)) {
        // A first submission that only left out new_batch has no original tasks to find. A continuation, or an ID this service
        // issued, did have an earlier call: its record may be gone after a restart, so it never gets this advice.
        const mayBeFirst = !resume && !journal?.resume && !/^(?:run|remaining)_[0-9a-f]{32}$/.test(id);
        return checkFirst('No matching batch record. Check the original tasks and charges in the same account. Do not change the ID or resubmit unverified inputs.'
            + (mayBeFirst ? ' If this batch was never submitted before, send it again with the same client_request_id and new_batch=true.' : ''));
    }
    else if (!journal && !makeRoom(owner, now)) {
        return checkFirst('Too many open batches. Check the original tasks and try later.');
    }
    const record = previous ?? { owner, login: login(), fingerprint, started: now, items: Array(count).fill(null) };
    if (!previous && journal?.history) {
        record.history = journal.history;
        record.offerBudget = journal.offerBudget;
    }
    if (!previous && journal?.expectedRef)
        record.billingRef = journal.expectedRef;
    if (journal)
        journal.record = record;
    // Read-only replay uses no full-record slot.
    else if (!saved || (!saved.ids && resume)) {
        if (saved) {
            if (!makeRoom(owner, now))
                return checkFirst('Too many open batches. Keep this ID and try again later.');
            compact.delete(key);
        }
        record.family = family;
        records.set(key, record);
    }
    families.add(family);
    active.add(key);
    return { record, fingerprint, replayOnly: !!previous && !(resume || journal?.resume), release: () => { active.delete(key); families.delete(family); } };
}
export function retire(record, reason, message) {
    // Never include accepted, conflicted, in-flight or uncertain indices.
    return record.retired ??= { ...checkFirst(message), reason,
        remaining_indices: record.items.flatMap((item, i) => item === null ? [i] : []) };
}
export function billingIdentity(credits) {
    const ref = credits.token.billing_key_ref;
    return typeof ref === 'string' && /^v1\.[a-f0-9]{32}\.[a-f0-9]{32}$/.test(ref) ? ref : undefined;
}
function hideReceipts(record) {
    (record.receiptGuard ??= { hidden: false }).hidden = true;
}
// Classify only failures of the read-only credits probe. A cancellation, malformed
// identity, authentication error or unrelated exception cannot grant receipt access.
export function temporaryBalanceFailure(error) {
    if (error instanceof ApiHttpError)
        return (error.status === 429 || (error.status >= 500 && error.status < 600)) && !rejection(error);
    if (error instanceof RequestTimeoutError || error instanceof TaskQueryTimeoutError)
        return true;
    const code = error?.cause?.code;
    return error instanceof TypeError && (error.message === 'fetch failed' ||
        (typeof code === 'string' && /^(ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(code)));
}
// A transient credits outage can still allow receipt display for a verified session.
// Never infer ownership from a status code, an API key digest, or a changed login.
const readOnlyStops = new WeakSet();
export const isReceiptOnlyStop = (pause) => readOnlyStops.has(pause);
function checkIdentity(record, credits) {
    if (!interactive()) {
        if (record.receiptGuard)
            record.receiptGuard.hidden = false;
        return;
    }
    const ref = billingIdentity(credits);
    if (record.billingRef) {
        if (!ref || ref.slice(0, 35) !== record.billingRef.slice(0, 35)) {
            hideReceipts(record);
            return checkFirst('The original billing account could not be verified. Use the original account.');
        }
        if (record.receiptGuard)
            record.receiptGuard.hidden = false;
        // Only a new, unconfirmed offer may bind the current key. billingRef stays immutable.
        record.nextRef = ref;
        if (ref !== record.billingRef)
            return retire(record, 'billing_key_changed', 'The billing key changed. Check original tasks. Resume the original batch to request an updated offer for confirmed missing inputs.');
    }
    else if (record.login !== login()) {
        return checkFirst('This earlier batch cannot be verified across logins. Check the original tasks.');
    }
    else if (!record.items.some(Boolean) && ref)
        record.billingRef = ref;
}
// A changed login must be verified before revealing even a cached receipt.
export async function checkLogin(config, record, deadline) {
    if (!record.receiptGuard?.hidden && (!interactive() || record.login === login()))
        return;
    if (interactive() && !record.billingRef)
        return checkFirst('The original billing identity is unavailable. Check the original tasks in the same account. Do not resubmit.');
    try {
        const failure = checkIdentity(record, await getCredits(config, 'check_balance', { deadline }, true));
        if (!failure)
            record.login = login();
        return failure;
    }
    catch {
        hideReceipts(record);
        return checkFirst('The original billing account could not be verified. Check the original tasks.');
    }
}
// Keep the original cost even after its temporary Key reservation is released.
function checkCost(record, prices, auth) {
    const notice = 'Check original tasks and charges. Use only the replacement offered by the original batch. Do not resend accepted or unverified requests.';
    if (auth.expired)
        return retire(record, 'quote_expired', 'The batch estimate expired. ' + notice);
    if (!auth.recovering && !record.history && !record.items.some(Boolean))
        return;
    if (auth.approved === undefined && auth.cap === undefined)
        return;
    const actual = sumExposure(exposure(record));
    const earlier = sumExposure(record.history?.entries ?? []);
    if (actual === undefined || (auth.cap !== undefined && earlier === undefined)) {
        const message = 'The cost of an earlier request is unknown. Verify the original tasks and charges. Do not retry unknown items.';
        return record.items.includes('unknown') ? retire(record, 'batch_check_required', message) : checkFirst(message);
    }
    let future = 0n;
    for (const [i, item] of record.items.entries()) {
        if (item !== null)
            continue;
        const n = prices[i];
        if (n === undefined || n < 0 || !Number.isSafeInteger(n))
            return checkFirst('The remaining price could not be verified.');
        future += BigInt(n);
    }
    // The child's price approval covers the child only. Its user cap spans every generation.
    const budget = totalBudget(((earlier ?? 0n) + actual) * 2n + future * (auth.metered ? 3n : 2n), auth.cap);
    if ((auth.approved !== undefined && actual + future > BigInt(auth.approved)) || budget.increase_usd) {
        return retire(record, 'batch_budget_exceeded', 'Earlier costs and remaining requests exceed the approved batch budget. ' + notice);
    }
    if (!record.attempted && record.history && record.offerBudget) {
        const updated = replacementBudget(record.history, String(future), !!auth.metered, record.offerBudget.max_cost_usd);
        if (!sameBudget(record.offerBudget, updated) || (auth.approved !== undefined && future !== BigInt(auth.approved))) {
            return retire(record, 'batch_budget_changed', 'The cumulative estimate or earlier charges changed. ' + notice);
        }
    }
}
export function rejection(error) {
    if (!(error instanceof ApiHttpError))
        return;
    const info = error.info;
    if (!info || !([401, 402].includes(error.status) ||
        ['billing_key_changed', 'wallet_cooldown', 'key_disabled', 'key_expired', 'mcp_paused', 'mcp_key_expired',
            'connection_ended', 'account_disabled', 'sign_in_token_rejected'].includes(info.category)))
        return;
    return { reason: info.category, message: [info.headline ?? info.message, info.next_step].join(' '),
        action_url: info.action_url, retry_after_seconds: info.retry_after_seconds };
}
// Gateway credits have four decimal places. Never round an untrusted amount to zero.
export function toUC(credits) {
    if (credits === undefined || !Number.isFinite(credits))
        return;
    const uc = Math.round(credits * 10000);
    return Number.isSafeInteger(uc) && Math.abs(credits * 10000 - uc) < 0.00001 ? uc : undefined;
}
function dayAt(at, zone) {
    if (!zone)
        return;
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(at);
    }
    catch {
        return;
    }
}
export async function batchBudget(config, record, prices, deadline, auth = {}) {
    const held = record.items.flatMap(item => item && typeof item === 'object' ? [item] : []);
    const history = record.history?.entries ?? [];
    const receipts = [...held, ...history.filter((e) => !!e.id)];
    if (record.items.some(item => item === 'blocked')) {
        return checkFirst('Some earlier submissions cannot be safely resumed. Verify the original tasks and charges first.');
    }
    // Read task settlement before refreshing credits. Missing or unverified receipts keep their reservations.
    for (let start = 0; start < receipts.length; start += 50) {
        try {
            const group = receipts.slice(start, start + 50);
            const { tasks } = await queryTasks(config, group.map(item => item.id), 'list_tasks', { deadline });
            for (const item of group) {
                const task = tasks.find(t => t.id === item.id);
                if (!task)
                    continue;
                const used = toUC(task.usage?.credits_used ?? task.usage?.cost?.credits);
                if (task.status === 'completed' && used !== undefined && used >= 0) {
                    delete item.refundUnverified;
                    item.spent = used;
                    item.held = 0;
                }
                else if (task.status === 'failed' || task.status === 'cancelled') {
                    // A terminal status alone does not prove release. Keep the reservation until
                    // the ledger confirms it. Never add the refund to the wallet locally.
                    item.refundUnverified = true;
                    if (taskBilling(task).refund_status !== 'completed' ||
                        (task.billing?.charged_credits ?? 0) !== 0 || (used !== undefined && used !== 0))
                        continue;
                    delete item.refundUnverified;
                    item.spent = 0;
                    item.held = 0;
                }
            }
        }
        catch { /* Retain this batch's unsettled Key usage. */ }
    }
    // A confirmed replacement that has never reached POST can be resumed with
    // the same authorization. Never infer this from the absence of task IDs.
    const unstarted = record.history && !record.attempted && !record.retired &&
        record.items.every(item => item === null) && !Object.keys(record.uncertain ?? {}).length;
    let credits;
    try {
        credits = await getCredits(config, 'check_balance', { deadline }, interactive());
    }
    catch (error) {
        const temporary = temporaryBalanceFailure(error);
        const failure = rejection(error) ?? checkFirst(temporary
            ? 'Balance checks are temporarily unavailable. Keep the original request ID and check again later.'
            : 'The current balance and limits could not be verified. Recheck before continuing.');
        const context = currentRequestCredentials();
        const session = context?.uploadOwner || (context?.linkCampaign === 'cli' && context.batchLogin);
        if (unstarted)
            record.waitingForBalance = true;
        if (temporary && interactive() && session && record.billingRef &&
            record.login === login() && !record.receiptGuard?.hidden)
            readOnlyStops.add(failure);
        else if (record.items.some(Boolean) || record.history)
            hideReceipts(record);
        return failure;
    }
    const mismatch = checkIdentity(record, credits);
    if (mismatch) {
        if (unstarted && !record.retired)
            record.waitingForBalance = true;
        return mismatch;
    }
    delete record.waitingForBalance;
    if (record.retired)
        return record.retired;
    const over = checkCost(record, prices, auth);
    if (over)
        return over;
    for (const [index, item] of record.items.entries()) {
        if (item !== 'unknown')
            continue;
        const saved = record.uncertain?.[index];
        if (!saved || saved.held === undefined)
            return retire(record, 'batch_check_required', 'An earlier request has an unknown cost. Check the original receipt. Never retry it automatically.');
        held.push({ id: '', ...saved });
    }
    for (const entry of history) {
        if (entry.billingRef === record.billingRef && entry.held !== undefined)
            held.push({ id: entry.id ?? '', held: entry.held, day: entry.day });
    }
    const { user, token } = credits;
    const today = dayAt(Date.now(), token.reset_timezone);
    const balance = toUC(user.remaining_credits);
    const total = token.unlimited_credits === true ? Infinity : toUC(token.remaining_credits);
    const daily = token.daily_limit_credits === undefined || token.daily_limit_credits === 0 ? Infinity : toUC(token.daily_limit_credits);
    const used = daily === Infinity ? 0 : toUC(token.daily_used_credits);
    if (balance === undefined || total === undefined || daily === undefined || used === undefined || used < 0 || daily < 0 ||
        held.some(item => item.held === undefined)) {
        return checkFirst('The balance or unsettled Key usage could not be verified. Check the original tasks.');
    }
    const signedIn = currentCredentialMode() === 'signed_in';
    const label = signedIn ? MCP_KEY_NAME : 'API key';
    const keys = trackedLink(API_KEYS_URL);
    const limits = [
        { reason: 'account_balance_insufficient', name: 'Account balance', url: trackedLink(TOP_UP_URL),
            left: balance - [...Object.values(record.uncertain ?? {}), ...history.filter(e => e.unknown)].reduce((sum, value) => sum + (value.held ?? 0), 0) },
        { reason: signedIn ? 'mcp_limit_reached' : 'key_quota_exhausted', name: label + ' total limit', url: keys,
            left: total - held.reduce((sum, item) => sum + (item.held ?? 0), 0) },
        { reason: signedIn ? 'mcp_daily_limit_reached' : 'key_daily_quota_exhausted', name: label + ' daily limit', url: keys,
            left: daily - used - held.reduce((sum, item) => sum + (today && item.day && item.day !== today ? 0 : item.held ?? 0), 0) },
    ];
    return {
        today,
        // Synchronous admission happens before the first await of each worker.
        reserve(index) {
            const price = prices[index];
            const low = limits.filter(l => price === undefined ? l.left <= 0 : l.left < price);
            if (low.length) {
                const pending = prices.filter((_, i) => i >= index && !record.items[i]);
                const rest = pending.every(n => n !== undefined) ? pending.reduce((sum, n) => sum + n, 0) : undefined;
                const reasons = low.map(l => ({ reason: l.reason, action_url: l.url, remaining_credits: l.left / 10000,
                    next_shortfall: price === undefined ? undefined : (price - l.left) / 10000,
                    total_shortfall: rest === undefined ? undefined : (rest - l.left) / 10000 }));
                const message = low.map((l, i) => {
                    const diff = reasons[i];
                    const action = l.url === keys ? 'Raise this limit' : 'Add credits';
                    const reset = l === limits[2] ? ' Or wait for the daily reset' + (today ? ' (' + token.reset_timezone + ')' : '') + '.' : '';
                    return l.name + ' is insufficient. Estimated remaining credits after reservations: ' + diff.remaining_credits + '. ' +
                        (price === undefined ? '' : 'The next request needs ' + price / 10000 + ' credits (' + diff.next_shortfall + ' more). ') +
                        action + (diff.total_shortfall === undefined ? '' : ' by ' + diff.total_shortfall + ' credits for all remaining requests at current prices') +
                        ' at ' + l.url + '.' + reset;
                }).join(' ');
                return { reason: low[0].reason, action_url: low[0].url, limits: reasons,
                    message: message + (low.every(l => l.url === keys) && rest !== undefined && limits[0].left >= rest
                        ? ' The estimated account balance covers the remaining requests.' : '') };
            }
            for (const l of limits)
                l.left -= price ?? 0;
        },
        adjust(index, reserved) {
            for (const l of limits)
                l.left -= reserved - (prices[index] ?? 0);
            if (reserved > (prices[index] ?? 0) && record.items.includes(null) && auth.cap !== undefined)
                return checkCost(record, prices, { ...auth, approved: undefined });
        },
    };
}
