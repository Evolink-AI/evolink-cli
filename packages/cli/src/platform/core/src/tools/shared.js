// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { CredentialError } from '../config.js';
import { TOOL_TEXT_MAX, publicIdentifier, publicErrorDetails, publicToolText, tagOwnFields, tagOwnText } from '../services/public-error.js';
import { processCredentialsAllowed } from '../request-context.js';
import { ApiHttpError } from '../services/api-client.js';
import { CREDITS_PER_USD, formatCredits, formatUsd } from '../services/error-handler.js';
import { API_KEYS_URL, DASHBOARD_URL, PaidRequestOutcomeUnknownError, RequestTimeoutError, SubmissionNotStartedError, TaskQueryTimeoutError } from '../services/http-policy.js';
import { RECORDS_AT, trackedLink } from '../services/utm.js';
import { TaskResponseError } from '../services/task-response.js';
/** Free lookups: clients can run them without asking. */
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Spends the user's balance and cannot be undone: clients ask before running it. */
export const PAID = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
/** Changes stored state without spending money (uploads). */
export const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Written with the plain link; ok() and failure() tag it as the text goes out. */
export const DASHBOARD_CHECK_GUIDANCE = `${RECORDS_AT}${DASHBOARD_URL}. Sign in with the same EvoLink account and keep the original task ID. This link does not confirm completion, charges or refunds.`;
/** The CLI passes its own link: it adds these fields after its platform call ended, where trackedLink no longer knows the caller. */
export function dashboardCheck(link = trackedLink) {
    const url = link(DASHBOARD_URL);
    return { dashboard_url: url, dashboard_guidance: DASHBOARD_CHECK_GUIDANCE.replace(DASHBOARD_URL, () => url) };
}
/** The media_seconds argument of estimate_cost and the generate tools. */
export const MEDIA_SECONDS_MAX = 3_600;
export const MEDIA_SECONDS_DESCRIPTION = 'Duration of one input video or audio in seconds. For multiple Seedance reference, editing or extension videos, Kling 4 reference videos, PixVerse V7 reference videos or Muse Video 2 edit videos, omit media_seconds and supply pricing_parameters.input_seconds as one number per clip in an array. Seedance edits use the first array item for output. Without a list the maximum is reserved. For generated audio with unknown duration, only an expected output length for an illustrative estimate. For Gemini Omni Flash, the length of the input video, or of the reference videos (the longest one\'s), which its reference price counts. It is not sent to the model, and EvoLink charges by the measured duration. It cannot establish max_cost_usd for unknown output duration or for per-second video requests with video_urls, video_url or source_task_id, whose billing is not fully covered by published prices.';
/** Text and structured content carry the same facts: some clients show the model only one of them. */
export function ok(text, structured, resources = []) {
    return { content: [{ type: 'text', text: tagOwnText(text) }, ...resources], structuredContent: tagOwnFields({ ok: true, ...structured }) };
}
export function failure(text, structured) {
    return { content: [{ type: 'text', text: tagOwnText(publicToolText(text), TOOL_TEXT_MAX) }], structuredContent: tagOwnFields({ ok: false, ...(structured.charged === 'no' ? { submission_state: 'not_submitted' } : {}), ...publicErrorDetails(structured) }), isError: true };
}
/**
 * Adds what else the request needs (expectedSecondsCorrection) to a failed price read, in the text and in the structured
 * message. The error itself, its code and its retry advice stay.
 */
export function alsoCorrect(failed, correction) {
    const [first] = failed.content, error = failed.structuredContent?.error;
    if (!correction || first?.type !== 'text')
        return failed;
    return { ...failed, content: [{ type: 'text', text: `${first.text}\n${correction}` }],
        structuredContent: { ...failed.structuredContent, error: { ...error, message: `${error?.message ?? first.text} ${correction}` } } };
}
/** A refusal speaks for this attempt only: an earlier one with the same ID may have been charged. */
export function repeatNotice(text, data, list = 'list_tasks') {
    const notice = `If this is a retry or you are unsure, check ${list} in the same account first. If you cannot verify the outcome, ask the user before generating again. Any statement that nothing was charged applies only to this attempt.`;
    const checkFirst = (step) => typeof step === 'string' ? `${notice} ${step}` : notice;
    const error = data.error;
    return { text: `${notice}\n${text}`, data: { ...data, charged: 'unknown',
            submission_state: data.submission_state === 'partial' ? 'partial' : 'outcome_unknown',
            next_step: checkFirst(data.next_step ?? error?.next_step),
            ...(error?.next_step ? { error: { ...error, next_step: checkFirst(error.next_step) } } : {}) } };
}
export function money(credits) {
    if (typeof credits !== 'number' || !Number.isFinite(credits))
        return undefined;
    return `${formatCredits(credits)} credits (≈$${formatUsd(credits / CREDITS_PER_USD)})`;
}
/** The calling key's daily limit, when the gateway reports one (none means no daily limit is set). */
export function dailyLimitOf(token) {
    const limit = token.daily_limit_credits;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)
        return undefined;
    const raw = token.daily_used_credits;
    const used = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const zone = typeof token.reset_timezone === 'string' && token.reset_timezone.trim() ? token.reset_timezone.trim() : undefined;
    return { used, limit, left: Math.max(0, limit - used), zone };
}
export function usdOf(credits) {
    if (typeof credits !== 'number' || !Number.isFinite(credits))
        return undefined;
    return Number((credits / CREDITS_PER_USD).toFixed(6));
}
function infoFor(error) {
    if (error instanceof TaskResponseError)
        return {
            status: 0, category: 'server_error', code: error.code, message: error.message,
            next_step: 'Retry the free query with the original task ID. Its status, charge and refund are unverified; do not generate again.',
            retryable: true, request_id: error.requestId,
        };
    if (error instanceof SubmissionNotStartedError)
        return infoFor(error.cause);
    if (error instanceof ApiHttpError && error.info)
        return error.info;
    if (error instanceof ApiHttpError) {
        return { status: error.status, category: 'server_error', message: 'The operation returned an unverified error.', next_step: 'Retry in a minute.', retryable: true, request_id: error.requestId };
    }
    if (error instanceof PaidRequestOutcomeUnknownError) {
        return {
            status: 0,
            category: 'outcome_unknown',
            message: 'The submission timed out or the connection dropped, so it is unknown whether a task was created.',
            next_step: 'Do not submit again with a new client_request_id. Look for the task with list_tasks (status processing), or retry with the same client_request_id.',
            retryable: true,
        };
    }
    if (error instanceof TaskQueryTimeoutError)
        return {
            status: 0, category: 'server_error', code: error.code, message: error.message,
            next_step: 'Query the original task again later. Its status, charge and refund are unverified; do not generate again.', retryable: true,
        };
    if (error instanceof RequestTimeoutError || error instanceof TypeError) {
        return { status: 0, category: 'server_error', message: 'EvoLink did not respond in time.', next_step: 'Retry in a minute.', retryable: true };
    }
    if (!(error instanceof CredentialError))
        return {
            status: 0, category: 'server_error', message: 'EvoLink could not complete this operation.',
            next_step: 'Retry free queries. For a generation, recover the original task or client_request_id before creating a new paid request.', retryable: false,
        };
    const message = 'No EvoLink credential is available for this request.';
    // Credential problems surface as typed errors from getApiKey(): no key in this scope, or a
    // signed-in connection that cannot use the hosted service channel.
    return {
        status: 0,
        category: 'unauthorized',
        message,
        next_step: processCredentialsAllowed()
            ? `Set EVOLINK_API_KEY (create a key at ${trackedLink(API_KEYS_URL)}), or configure EVOLINK_CREDENTIAL_HELPER with an API-key helper. The browser CLI uses \`evolink auth login\` independently.`
            : 'Ask the user to reconnect EvoLink in this client. If it keeps failing, retry in a few minutes.',
        retryable: false,
    };
}
/** Category, code and HTTP status of an error, without its message: enough to say why a later read failed. */
export function errorSummary(error) {
    const info = infoFor(error);
    return { category: info.category, ...(info.code ? { code: info.code } : {}), ...(info.status ? { status: info.status } : {}) };
}
/** Converts a thrown error into a tool error with a category and a concrete next step. */
/** The HTTP status and JSON error response the EvoLink API returned for a refused request, as it returned them. */
export function apiErrorOf(error) {
    if (!(error instanceof ApiHttpError) || error.apiBody === undefined)
        return undefined;
    try {
        return { status: error.status, body: JSON.parse(JSON.stringify(error.apiBody)) };
    }
    catch {
        return undefined;
    }
}
export function errorResult(error, context = {}) {
    const info = infoFor(error);
    const requestId = publicIdentifier(info.request_id);
    const clientRequestId = publicIdentifier(context.clientRequestId);
    const taskId = publicIdentifier(context.taskId ?? (error instanceof TaskResponseError ? error.taskId : undefined));
    const queryUnverified = context.phase === 'query' || error instanceof TaskResponseError;
    if (queryUnverified && taskId)
        info.next_step = `Query the original task ${taskId} again. This read could not verify its latest status, charge or refund. Do not generate again to recover it.`;
    const label = `${info.category}${info.code ? `, ${info.code}` : ''}${info.status ? `, HTTP ${info.status}` : ''}`;
    const lines = info.headline ? [info.headline] : [`Error (${label}): ${info.message}`];
    let charged;
    let submissionState;
    if (context.paid) {
        // An accepted task is stronger evidence than a later credential/read failure.
        const accepted = context.phase === 'accepted' || !!taskId;
        const beforeSubmit = !accepted && (context.phase === 'before_submit' || error instanceof SubmissionNotStartedError || error instanceof CredentialError);
        const rejected = !accepted && error instanceof ApiHttpError && error.submissionState === 'rejected';
        submissionState = accepted ? 'accepted' : beforeSubmit ? 'not_submitted' : rejected ? 'rejected' : 'outcome_unknown';
        charged = beforeSubmit || rejected ? 'no' : 'unknown';
        if (charged === 'unknown') {
            info.next_step = taskId
                ? `Query the original task ${taskId}. Do not submit another generation to recover this result.`
                : clientRequestId
                    ? `Check list_tasks for the original request. To recover this exact submission, pass client_request_id "${clientRequestId}" with identical input; do not create a new quote or request ID.`
                    : 'Check list_tasks for the original request. Recover only with the same client_request_id and identical input; do not create a new quote or request ID.';
            lines.push('Whether a charge was made is unknown. A new generation is separately paid and requires a fresh estimate and explicit user approval.');
        }
        else
            lines.push(beforeSubmit ? 'Nothing was submitted or charged.' : 'Nothing was submitted or charged. Gateway admission rejected the generation before dispatch.');
    }
    // The error response exactly as the EvoLink API returned it: customers get what the public API gives them (2026-12-10).
    const apiError = apiErrorOf(error);
    if (apiError)
        lines.push(`Error response from the EvoLink API (HTTP ${apiError.status}): ${JSON.stringify(apiError.body)}`);
    lines.push(`Next step: ${info.next_step}`);
    const websiteCheck = queryUnverified || charged === 'unknown';
    if (websiteCheck)
        lines.push(DASHBOARD_CHECK_GUIDANCE);
    // No HTTP status: the request timed out or the connection dropped, so the upload's outcome is unknown.
    if (context.upload && info.category === 'server_error' && !info.status) {
        lines.push('The upload may not have finished. Calling upload_file again is safe.');
    }
    if (info.headline)
        lines.push(`Error: ${label}`);
    if (requestId)
        lines.push(`Request ID: ${requestId}`);
    return failure(lines.join('\n'), {
        error: info,
        ...(apiError ? { api_error: apiError } : {}),
        ...(charged ? { charged } : {}),
        ...(submissionState ? { submission_state: submissionState } : {}),
        ...(clientRequestId && context.paid ? { client_request_id: clientRequestId } : {}),
        ...(taskId ? { task_id: taskId } : {}),
        ...(websiteCheck ? dashboardCheck() : {}),
        ...(queryUnverified ? { phase: 'query', status_check: 'unverified',
            ...(error instanceof TaskResponseError && error.rawStatus ? { raw_status: error.rawStatus } : {}) } : {}),
    });
}
/** Sends a progress notification when the client asked for them; failures are ignored. */
export function progressReporter(extra, totalSeconds) {
    const token = extra?._meta?.progressToken;
    let last = -1;
    return async (elapsedSeconds, message) => {
        if (token === undefined || !extra)
            return;
        const progress = Math.max(last + 1, Math.round(elapsedSeconds));
        last = progress;
        await extra.sendNotification({
            method: 'notifications/progress',
            params: { progressToken: token, progress, total: Math.max(totalSeconds, progress), message },
        }).catch(() => undefined);
    };
}
/** "N seconds" from a Retry-After, or about a minute (the platform's limit window) when it gave none. */
export function retryText(seconds) {
    return seconds === undefined ? 'about a minute' : `${seconds} second${seconds === 1 ? '' : 's'}`;
}
export function sleep(ms, signal) {
    return new Promise(resolve => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
    });
}
