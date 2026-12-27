// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { currentRequestCredentials, currentClientName } from '../request-context.js';
import { MCP_VERSION } from '../version.js';
export const DEFAULT_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_WRITE_TIMEOUT_MS = 120_000;
/** A generation submit only queues a task; keep it well inside the ~60 s tool-call limit of Codex and Cursor. */
export const DEFAULT_SUBMIT_TIMEOUT_MS = 30_000;
export const MAX_RETRY_DELAY_MS = 30_000;
/**
 * X-EvoLink-Source of what a workflow does on the gateway: its paid submissions (a run and a step named) and its
 * video reads. The gateway records it on the task and on the log, so these calls can be told apart from the other
 * MCP and CLI calls of the account. Ordinary generation carries no source.
 */
export const WORKFLOW_CALL_SOURCE = 'mcp_workflow';
/** Public site for console links in errors and results. */
export const EVOLINK_SITE = 'https://evolink.ai';
export const DASHBOARD_URL = `${EVOLINK_SITE}/dashboard`;
export const LOGS_URL = `${EVOLINK_SITE}/dashboard/logs`;
export const TOP_UP_URL = `${EVOLINK_SITE}/dashboard/credits`;
export const API_KEYS_URL = `${EVOLINK_SITE}/dashboard/keys`;
/**
 * Where a signed-in user manages the EvoLink MCP limit and pause. Until the
 * console has an MCP section, the account's internal MCP key is listed under
 * API Keys (as MCP_KEY_NAME) and its limit and on/off switch are set there.
 * The gateway's action_url, when it sends one, takes precedence.
 */
export const MCP_CONSOLE_URL = API_KEYS_URL;
/** Name of the account's internal MCP key in the API Keys list (set by the gateway). */
export const MCP_KEY_NAME = 'EvoLink MCP (OAuth)';
/** The gateway accepts Idempotency-Key values of 16–96 characters from this set. */
export const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{16,96}$/;
export class RequestTimeoutError extends Error {
    timeoutMs;
    constructor(timeoutMs) {
        super(`request timed out after ${timeoutMs}ms`);
        this.timeoutMs = timeoutMs;
        this.name = 'RequestTimeoutError';
    }
}
/** Monotonic milliseconds for wait deadlines; unlike Date.now(), system clock changes do not move them. */
export function monotonicNow() {
    return performance.now();
}
/** Milliseconds left before a monotonic deadline: 0 once it has passed, Infinity without one. */
export function remainingMs(deadline) {
    return deadline === undefined ? Infinity : Math.max(0, deadline - monotonicNow());
}
/** A task read is not started with less than this left in its wait. */
export const MIN_READ_MS = 100;
/** The wait ran out before a task read could be verified. The task itself is not affected. */
export class TaskQueryTimeoutError extends Error {
    cause;
    code = 'task_query_timeout';
    constructor(cause) {
        super('The wait limit was reached before the latest task status could be verified. Stopping this wait does not cancel the task.');
        this.cause = cause;
        this.name = 'TaskQueryTimeoutError';
    }
}
export class SubmissionNotStartedError extends Error {
    cause;
    constructor(cause) {
        super('Generation was not submitted.');
        this.cause = cause;
        this.name = 'SubmissionNotStartedError';
    }
}
export class PaidRequestOutcomeUnknownError extends Error {
    cause;
    idempotencyKey;
    constructor(cause, idempotencyKey) {
        super('paid request outcome is unknown after the bounded idempotent retry; do not create a new paid intent');
        this.cause = cause;
        this.idempotencyKey = idempotencyKey;
        this.name = 'PaidRequestOutcomeUnknownError';
    }
}
export function newRunId() {
    return `run_${randomUUID().replaceAll('-', '')}`;
}
/** Headers that tell the gateway this call came from the MCP server, which tool and which assistant. */
export function evoHeaders(tool) {
    const headers = {
        'X-Evo-Client': currentRequestCredentials()?.http?.client ?? 'mcp',
        'X-Evo-Client-Version': currentRequestCredentials()?.http?.version ?? MCP_VERSION,
        'X-Evo-Tool': tool,
    };
    const clientName = currentClientName();
    if (clientName)
        headers['X-Evo-Client-Name'] = clientName;
    return headers;
}
/** Turns a console path such as /dashboard/credits into a full link; full https links pass through. */
export function siteUrl(pathOrUrl, fallback) {
    const value = (pathOrUrl ?? '').trim();
    try {
        if (value.startsWith('//') || /[\\\u0000-\u0020]/.test(value))
            return fallback;
        const url = new URL(value, EVOLINK_SITE);
        if (url.origin !== EVOLINK_SITE || url.username || url.password || url.hash
            || !['/dashboard', '/dashboard/credits', '/dashboard/keys', '/dashboard/mcp'].includes(url.pathname))
            return fallback;
        // A numeric dashboard row ID is safe only on the key list. No credentials or caller tracking.
        if (url.pathname === '/dashboard/keys' && /^\?key=[1-9]\d{0,15}$/.test(url.search)
            && Number.isSafeInteger(Number(url.searchParams.get('key'))))
            return url.href;
        if ([...url.searchParams].some(([key, v]) => key !== 'tab' || v !== 'mcp'))
            return fallback;
        return url.href;
    }
    catch {
        return fallback;
    }
}
export function timeoutFromEnv(name, fallback) {
    const raw = process.env[name];
    if (!raw)
        return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 600_000) {
        throw new Error(`${name} must be an integer between 1000 and 600000 milliseconds`);
    }
    return parsed;
}
/** The pause the server asked for, uncapped: a task wait ends instead of retrying before it. */
export function requestedRetryAfterMs(value, nowMs = Date.now()) {
    if (!value)
        return undefined;
    const seconds = Number(value.trim());
    if (Number.isFinite(seconds) && seconds >= 0)
        return Math.ceil(seconds * 1000);
    const dateMs = Date.parse(value);
    if (!Number.isFinite(dateMs))
        return undefined;
    return Math.max(0, dateMs - nowMs);
}
export function parseRetryAfter(value, nowMs = Date.now()) {
    const requested = requestedRetryAfterMs(value, nowMs);
    return requested === undefined ? undefined : Math.min(requested, MAX_RETRY_DELAY_MS);
}
export function responseRequestId(headers) {
    return headers.get('x-request-id')?.trim()
        || headers.get('x-oneapi-request-id')?.trim()
        || undefined;
}
export async function fetchWithTimeout(url, init, timeoutMs, fetchImpl) {
    const controller = new AbortController();
    const context = currentRequestCredentials()?.http;
    const signals = [init.signal, context?.signal].filter((signal) => !!signal);
    const abort = () => controller.abort();
    for (const signal of signals) {
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted)
            abort();
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
        const headers = new Headers(init.headers);
        if (context?.userAgent)
            headers.set('User-Agent', context.userAgent);
        return await (fetchImpl ?? context?.fetch ?? fetch)(url, { ...init, headers,
            ...(context ? { redirect: 'error' } : {}), signal: controller.signal });
    }
    catch (error) {
        if (timedOut) {
            throw new RequestTimeoutError(timeoutMs);
        }
        throw error;
    }
    finally {
        clearTimeout(timer);
        for (const signal of signals)
            signal.removeEventListener('abort', abort);
    }
}
/** Bound body consumption as well as response headers. Cancelling a reader also closes stalled streams. */
/** Bodies readJsonBody stands in for an empty or non-JSON response (a proxy's HTML page): not the API's own response. */
const madeUpBodies = new WeakSet();
function madeUp(body) {
    madeUpBodies.add(body);
    return body;
}
export function isMadeUpBody(value) {
    return typeof value === 'object' && value !== null && madeUpBodies.has(value);
}
export async function readJsonBody(response, timeoutMs = DEFAULT_READ_TIMEOUT_MS, operationSignal) {
    const signals = [currentRequestCredentials()?.http?.signal, operationSignal].filter((signal) => !!signal);
    const reader = response.body?.getReader();
    let timer;
    let abort;
    const read = async () => {
        if (!reader)
            return response.text();
        const decoder = new TextDecoder();
        let body = '';
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done)
                return body + decoder.decode();
            body += decoder.decode(chunk.value, { stream: true });
        }
    };
    try {
        const body = await Promise.race([read(), new Promise((_, reject) => {
                const stop = (error) => { reject(error); void reader?.cancel().catch(() => undefined); };
                timer = setTimeout(() => stop(new RequestTimeoutError(timeoutMs)), timeoutMs);
                abort = () => stop(new Error('Request interrupted during response read'));
                for (const signal of signals) {
                    signal.addEventListener('abort', abort, { once: true });
                    if (signal.aborted)
                        abort();
                }
            })]);
        if (!body)
            return madeUp({});
        try {
            return JSON.parse(body);
        }
        catch {
            return madeUp({ message: body.slice(0, 2000) });
        }
    }
    finally {
        clearTimeout(timer);
        if (abort)
            for (const signal of signals)
                signal.removeEventListener('abort', abort);
        reader?.releaseLock();
    }
}
