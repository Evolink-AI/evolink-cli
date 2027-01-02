// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { z } from 'zod';
import { isReceiptReplay } from '../services/batch-budget.js';
import { submitTask } from '../services/api-client.js';
import { BATCH_REQUEST_ID_MAX, BATCH_SUBMIT_CONCURRENCY, MAX_BATCH_ITEMS, batchTotal, checkBatchApproval, allAttemptsRefused, keptRefusal, keyConflict, refusedBeforeRunning, submitBatch, summaryText, limitAction, requiresIdentityCheck } from '../services/batch-generation.js';
import { ambiguousModels, aliasResolution, resolveModel, suggestModels } from '../services/model-catalog.js';
import { formatIssues, validateInput } from '../services/param-validator.js';
import { formatEstimateRange } from '../services/pricing-client.js';
import { ApprovedAccountQuote, QuoteParameters, QuoteError, checkExpectedSeconds, expectedSecondsCorrection, quoteErrorAt, quoteErrorFields } from '../services/pricing-quote-client.js';
import { ApprovedRulesEstimate, approvalExpired, REFERENCE_BUDGET_FACTOR, accountFallbackNote, accountPricingStatus, accountRulesAccess, amountsForUC, calculateRulesEstimate, createRulesEstimate, checkRulesApproval, readPricingRulesFor, referenceAllowance, referenceBudgetExceeded, rulesBudgetExceeded, remainingNoticeBudget, videoHoldNotice } from '../services/pricing-rules-estimate.js';
import { PricingRulesError } from '../services/pricing-rules-client.js';
import { isOmniTokenModel } from '../services/omni-tokens.js';
import { isQwenTTSModel, qwenTTSInput } from '../services/qwen-tts-tokens.js';
import { isMiniMaxH3ImageModel } from '../services/minimax-h3-image-tokens.js';
import { CLIENT_REQUEST_ID_PATTERN, monotonicNow, newRunId, remainingMs } from '../services/http-policy.js';
import { formatUsd } from '../services/error-handler.js';
import { tagDashboard } from '../services/utm.js';
import { DASHBOARD_CHECK_GUIDANCE, MEDIA_SECONDS_DESCRIPTION, MEDIA_SECONDS_MAX, PAID, alsoCorrect, apiErrorOf, dashboardCheck, errorResult, failure, money, ok, progressReporter, retryText, usdOf } from './shared.js';
import { textModelRefusal } from './text-model.js';
import { RESULT_DELIVERY_GUIDANCE, TERMINAL_STATUSES, describeTask, waitForTask } from './task-format.js';
import { PAID_GENERATION_GUIDANCE } from '../tool-guidance.js';
import { currentRequestCredentials } from '../request-context.js';
import { prepareSeedanceInput } from '../services/seedance-input.js';
const PATHS = {
    image: '/v1/images/generations',
    video: '/v1/videos/generations',
    audio: '/v1/audios/generations',
};
/** Images usually finish in seconds, so the tool waits for them; video and audio return the task at once. */
const WAIT_MS = { image: 40_000, video: 0, audio: 0 };
/** The longest post-submit wait wait_seconds may ask for, so the call stays within clients' tool-call limits. */
const MAX_WAIT_SECONDS = 40;
const DESCRIPTIONS = {
    image: 'Generate or edit images with an EvoLink image model. PAID: charges the user\'s EvoLink balance.',
    video: 'Generate a video with an EvoLink video model (text-to-video, image-to-video, reference, edit, extend). PAID: charges the user\'s EvoLink balance.',
    audio: 'Generate music, songs or speech with an EvoLink audio model. PAID: charges the user\'s EvoLink balance.',
};
const AFTER = {
    image: 'Waits up to 40 s (wait_seconds) and returns the image links when ready; otherwise returns the task_id for get_task.',
    video: 'Returns a task_id at once (videos take minutes) unless wait_seconds is set; then call get_task (each call waits up to 45 s).',
    audio: 'Returns a task_id at once unless wait_seconds is set; then call get_task (each call waits up to 45 s).',
};
function description(kind) {
    return [
        DESCRIPTIONS[kind],
        PAID_GENERATION_GUIDANCE,
        'Find models with search_models and their parameters with get_model; pass the parameters in input.',
        AFTER[kind],
        'Never call this again to check progress or to "retry" a running task: each call creates and charges a new task.',
        'For a paused batch, keep the client_request_id. Check unknown outcomes first.',
        RESULT_DELIVERY_GUIDANCE,
    ].join(' ');
}
/** Longest prompt accepted through the prompt shortcut. */
const PROMPT_SHORTCUT_MAX = 20_000;
const workflowInput = z.object({
    run_id: z.string().regex(/^wfr-[0-9a-f]{20}-[0-9a-f]{10}$/),
    step: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
}).strict().describe('Run ID and generation step issued by the current EvoLink workflow.');
/** `media`: the workflow tool, which takes the kind as an argument. */
function inputSchema(kind) {
    const defaultWait = kind === 'media'
        ? `default ${WAIT_MS.image / 1000} for an image, ${WAIT_MS.video / 1000} for video and audio`
        : `default ${WAIT_MS[kind] / 1000}`;
    return {
        workflow: workflowInput.optional(),
        model: z.string().min(1).max(128).describe(kind === 'media'
            ? 'Model ID from search_models; it must be a model of the given kind.'
            : `${kind[0].toUpperCase()}${kind.slice(1)} model ID from search_models.`),
        // The cap is checked in the handler: a schema limit makes the SDK answer with a bare validation error.
        prompt: z.string().optional().describe(`Shortcut for input.prompt; up to ${PROMPT_SHORTCUT_MAX.toLocaleString('en-US')} characters (get_model lists the model's own limit).`),
        input: z.record(z.string(), z.unknown()).optional()
            .describe('Model parameters exactly as listed by get_model, e.g. {"prompt":"…","quality":"1080p"}. Do not put model or callback_url here.'),
        // The leading max() lets zod stop at an oversized array instead of checking every element.
        inputs: z.array(z.record(z.string(), z.unknown())).max(MAX_BATCH_ITEMS).min(1).optional()
            .describe(`Several tasks of this model at once (1–${MAX_BATCH_ITEMS}), each item like input. One pricing_quote from estimate_cost with the same inputs, in the same order, approves the whole batch; submit the affordable prefix (up to ${BATCH_SUBMIT_CONCURRENCY} at a time). Collect existing tasks with list_tasks. Only after the user asks to continue, use resume_batch=true with the original client_request_id, approval, budget and inputs in order within 23 hours. Never create a new ID for an unverified task. media_seconds and pricing_parameters apply to every item. Pass input or inputs, not both.`),
        new_batch: z.boolean().optional().describe('Use only for a genuinely new custom batch or to confirm the exact replacement ID and quote after explicit approval. Never change IDs to recover a batch.'),
        resume_batch: z.boolean().optional().describe('Continue the original batch only after the user requests it. Requires the original client_request_id and inputs.'),
        client_request_id: z.string().regex(CLIENT_REQUEST_ID_PATTERN).optional()
            .describe(`Normally omit this optional idempotency key. Never reuse an ID after changing inputs (16–96 characters: letters, digits, . _ -; with inputs at most ${BATCH_REQUEST_ID_MAX}, since each item adds .NN). Reuse the same value only to retry the same request after a network error or timeout, or to finish a batch with exactly the same inputs, within 23 hours of the first submission.`),
        strict_budget: z.boolean().optional().describe('Set true if the user requires a guaranteed limit on holds or charges. This pauses submission, including retries and skip_estimate. Never turn it off without explicit consent.'),
        max_cost_usd: z.number().positive().max(10_000).optional()
            .describe(`Compatibility option for a budget explicitly specified by the user. Compare the submission estimate against that budget; never derive this value from the estimate. This does not limit the final charge. Refuses when the estimate is incomplete or exceeds the budget; a token-billed reference price must fit ${REFERENCE_BUDGET_FACTOR} times over. With inputs it applies to the batch total.`),
        account_quote: ApprovedAccountQuote.optional().describe('Legacy approval. Refresh with estimate_cost and obtain user approval before using the new pricing rules.'),
        pricing_quote: ApprovedRulesEstimate.optional().describe('Client approval record from estimate_cost, for exactly this input (or these inputs), valid until its expires_at (24 hours from the estimate). Rechecked against fresh pricing rules before submission: refused if the input changed, the price rose or it expired; an unchanged or lower price submits. Does not bind final settlement.'),
        pricing_parameters: QuoteParameters.optional().describe('The billing usage you gave estimate_cost, if any. The pricing_parameters an estimate shows are what it priced; they need not be passed back.'),
        media_seconds: z.number().positive().max(MEDIA_SECONDS_MAX).optional().describe(MEDIA_SECONDS_DESCRIPTION),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional()
            .describe(`Seconds to wait for the result after submitting, 0–${MAX_WAIT_SECONDS} (${defaultWait}; with inputs only 0). 0 returns the task_id right after submission: use it when submitting several tasks, then collect them with list_tasks.`),
        skip_estimate: z.boolean().optional().describe('Only when the user has explicitly said not to estimate or not to confirm (for example "generate directly", "no need to estimate", "from now on just generate"); never on your own initiative. Submits without an approved estimate, also when the price cannot be computed or a pricing_quote changed or expired, and says so in the result; the task is charged by actual usage. Invalid input and an explicit max_cost_usd are still checked.'),
    };
}
const argsSchema = (kind) => z.object(inputSchema(kind));
/**
 * What lowers a reference price: GPT Image's output settings, a Gemini Omni video's resolution, length and media, a Qwen
 * TTS text, or a MiniMax H3 Image's resolution, size, count, prompt enhancement and reference images.
 */
const lowerReference = (model) => isOmniTokenModel(model) ? 'quality, duration, images or input videos'
    : isQwenTTSModel(model) ? 'length of the text' : isMiniMaxH3ImageModel(model) ? 'resolution, size, n, prompt_extend or reference images'
        : 'size, quality, count or reference images';
function rangeText(estimate) {
    return formatEstimateRange(estimate) ?? 'unknown';
}
/** A pricing_quote refused for its input, its price or its age: skip_estimate submits anyway and says why. */
const QUOTE_REFUSALS = new Set(['quote_input_changed', 'price_changed', 'quote_expired']);
/**
 * Why the price could not be computed, when skip_estimate may set that aside: rules that are missing, unreadable or
 * limited, or usage known only once the task runs. Input problems and a cancelled call are never set aside.
 */
function unpriced(error) {
    if (error instanceof PricingRulesError) {
        if (error.code === 'interrupted')
            return undefined;
        if (error.code === 'rate_limit_exceeded')
            return { reason: 'rules_rate_limited', why: 'the platform was limiting pricing requests, so the price was not checked' };
        if (error.code === 'not_found')
            return { reason: 'no_published_rule', why: 'no published price is available for this model' };
        return { reason: 'rules_unavailable', why: 'the pricing rules could not be read, so the price was not checked' };
    }
    if (!(error instanceof QuoteError))
        return undefined;
    if (error.code === 'pricing_rules_unavailable')
        return { reason: 'no_published_rule', why: 'no published price is available for this model and input' };
    if (error.code === 'quote_usage_required')
        return { reason: 'needs_input', why: `no total can be estimated before the task runs (it depends on ${error.param ?? 'usage measured when it runs'})` };
    if (error.code === 'search_pricing_unavailable')
        return { reason: 'search_price_unverified', why: 'the unit price of the enabled search could not be verified' };
    if (error.code === 'invalid_pricing_expression')
        return { reason: 'rules_unavailable', why: 'the published pricing rules could not be evaluated' };
    return undefined;
}
/**
 * A pricing_quote that no longer applies, set aside by skip_estimate: the result names the approved and the current
 * price (`now`, undefined when no total can be computed before the task runs).
 */
function changedApproval(error, approval, now, batch = false) {
    if (error.code === 'quote_input_changed') {
        return { reason: 'quote_input_changed', why: batch ? `the pricing_quote was for different inputs${now ? `; the estimate of these inputs is ${now}` : ''}`
                : `the pricing_quote was for a different input${now ? `; this input's estimate is ${now}` : ''}` };
    }
    const approved = money(Number(amountsForUC(approval.total_uc).credits));
    if (error.code === 'quote_expired') {
        return { reason: 'quote_expired', why: `the pricing_quote expired at ${approval.expires_at} (approved ${approved}, now ${now ?? 'not computable before the task runs'})`,
            approved: approval.total_uc };
    }
    return { reason: 'price_changed', why: `the price rose after it was approved (approved ${approved}, now ${now ?? 'not computable before the task runs'})`,
        approved: approval.total_uc };
}
/** Why max_cost_usd could not be checked, and what the assistant can do next. */
function uncheckedCap(estimate, pricingWarning) {
    if (estimate.uncheckable_reason === 'usage')
        return ['published pricing rules need additional billing usage to calculate a complete estimate', `Provide the missing expected or measured usage. ${(estimate.usage_help ?? estimate.possible_extras).join(' ')}`];
    if (estimate.uncheckable_reason === 'output_duration') {
        return ['the generated output duration is not fixed, so the declared seconds cannot establish an upper bound', 'Use an explicit duration if the model accepts it; otherwise ask the user whether to proceed without a cap.'];
    }
    if (estimate.uncheckable_reason === 'reference_video') {
        return [
            'this per-second video request uses input.video_urls, input.video_url or input.source_task_id, and published prices do not fully cover input video seconds or video-dependent billing multipliers',
            'media_seconds cannot resolve this billing gap. Ask the user whether to proceed without a cap.',
        ];
    }
    if (estimate.status === 'token_billed') {
        return ['it is billed by tokens used, so its cost is only known afterwards', 'Ask the user whether to proceed without a cap.'];
    }
    if (estimate.missing === 'media_seconds') {
        return [
            'it is billed per second and has no duration parameter, so EvoLink measures the seconds when the task runs (usually the length of the input video or audio)',
            'If you know that length, pass it as media_seconds; otherwise ask the user whether to proceed without a cap.',
        ];
    }
    if (estimate.missing === 'duration') {
        return ['it is billed per second and input.duration is not set', 'Set input.duration, or ask the user whether to proceed without a cap.'];
    }
    // Notes end with a full stop; the sentence around the reason adds its own.
    const note = estimate.notes[0] ?? pricingWarning ?? 'no price could be found for it';
    return [note.replace(/[.\s]+$/, ''), 'Ask the user whether to proceed without a cap.'];
}
/** The catalog entry of a generate tool's model, or the refusal to return. */
async function generationModel(config, kind, model, viaWorkflow = false) {
    const { catalog, entry } = await resolveModel(model, config, { fresh: true, allowStale: false, skipPricing: true });
    if (!entry) {
        const matches = ambiguousModels(catalog, model);
        if (matches.length)
            return { refused: failure('This alias matches multiple models. Choose a specific model ID from ' + matches.join(', ') + '. Nothing was submitted or charged.', { error: { category: 'invalid_request', param: 'model' }, suggestions: matches, charged: 'no' }) };
        const textOnly = textModelRefusal(catalog, model);
        if (textOnly)
            return { refused: textOnly };
        const suggestions = suggestModels(catalog, model, kind);
        return { refused: failure(`Unknown ${kind} model "${model}".${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''} Use search_models to find model IDs. Nothing was submitted or charged.`, { error: { category: 'not_found', param: 'model' }, suggestions, charged: 'no' }) };
    }
    if (entry.kind !== kind) {
        const article = entry.kind === 'video' ? 'a' : 'an';
        // The workflow tool stays the tool to use: another tool would submit without the workflow binding.
        if (viaWorkflow) {
            return { refused: failure(`${entry.id} is ${article} ${entry.kind} model; set kind to "${entry.kind}" and use a workflow step for ${entry.kind} generation. Nothing was submitted or charged.`, {
                    error: { category: 'invalid_request', param: 'kind' },
                    use_kind: entry.kind,
                    charged: 'no',
                }) };
        }
        return { refused: failure(`${entry.id} is ${article} ${entry.kind} model; use generate_${entry.kind}. Nothing was submitted or charged.`, {
                error: { category: 'invalid_request', param: 'model' },
                use_tool: `generate_${entry.kind}`,
                charged: 'no',
            }) };
    }
    return { catalog, entry };
}
/** An input as generate_* submits it, with the problems that stop it and the warnings it carries. */
function checkGenerationInput(entry, input) {
    const prepared = prepareSeedanceInput(entry, qwenTTSInput(entry.id, input));
    const errors = [], warnings = [];
    if (entry.spec) {
        const validation = validateInput(entry.spec, prepared.input);
        errors.push(...validation.errors, ...prepared.errors);
        warnings.push(...[...validation.warnings, ...prepared.warnings].map(issue => `${issue.param} ${issue.problem}`));
    }
    else {
        warnings.push('This model\'s parameters are not documented here, so the input was not checked before sending.');
    }
    return { prepared, effectiveInput: prepared.input, errors, warnings };
}
export function registerGenerateTools(server, config) {
    for (const kind of ['image', 'video', 'audio'])
        registerGenerate(server, config, kind);
}
function registerGenerate(server, config, kind) {
    const name = `generate_${kind}`;
    const title = `Generate ${kind} (paid)`;
    server.registerTool(name, {
        title,
        description: description(kind),
        inputSchema: inputSchema(kind),
        annotations: { title, ...PAID },
    }, (args, extra) => generateMedia(config, kind, args, extra));
}
function strictBudgetPause() {
    return failure('Submission paused. Temporary holds and final charges cannot be guaranteed to stay within a budget. No new request was submitted. Keep the limit in place unless the user explicitly accepts this risk.', {
        error: { category: 'invalid_request', code: 'strict_budget_unavailable', param: 'strict_budget' },
        submission_allowed: false, final_budget_enforced: false, charged: 'no',
    });
}
/** Hosted workflow entry. A missing binding is rejected by the tool schema before paid work. */
export function registerWorkflowGenerate(server, config, hooks = {}) {
    server.registerTool('generate_workflow_media', {
        title: 'Generate media for a workflow (paid)',
        description: 'Submit one approved workflow generation step. Uses the same pricing, budget and retry rules as generate_image, generate_video and generate_audio.',
        inputSchema: { ...inputSchema('media'), kind: z.enum(['image', 'video', 'audio']).describe('Media kind of the model: image, video or audio.'), workflow: workflowInput },
        annotations: { title: 'Generate workflow media', ...PAID },
    }, async (args, extra) => {
        const started = Date.now();
        if (args.strict_budget)
            return strictBudgetPause();
        const refused = await hooks.before?.(args.workflow, args.kind);
        if (refused)
            return refused;
        const result = await generateMedia(config, args.kind, args, extra, true);
        try {
            hooks.after?.(args.workflow, args.kind, result, Date.now() - started);
        }
        catch { /* A record that cannot be written never changes the answer. */ }
        return result;
    });
}
async function generateMedia(config, kind, args, extra, viaWorkflow = false) {
    if (args.strict_budget)
        return strictBudgetPause();
    const name = `generate_${kind}`;
    const started = Date.now();
    const startedMono = monotonicNow();
    const credentials = currentRequestCredentials();
    const unavailable = !credentials?.serviceChannel && !credentials?.apiKey ? credentials?.unavailableReason : undefined;
    if (unavailable)
        return failure(`${unavailable} Nothing was submitted or charged.`, {
            error: { category: 'unauthorized' }, charged: 'no',
        });
    const offerId = args.pricing_quote?.request_hash;
    if (offerId?.startsWith('remaining_') || /^remaining_[0-9a-f]{32}$/.test(args.client_request_id ?? '')) {
        if (!args.inputs || !offerId || offerId !== args.client_request_id || args.skip_estimate)
            return failure('Use the exact replacement quote, ID and missing inputs. Do not skip the estimate or change IDs.', {
                error: { category: 'batch_check_required' }, charged: 'no', submitted_this_call: 0
            });
    }
    if (args.new_batch && (!args.inputs || !args.client_request_id || args.resume_batch))
        return failure('new_batch requires a fresh custom ID, inputs and no continuation.', { error: { category: 'invalid_request' }, charged: 'no' });
    if (args.resume_batch && (!args.inputs || !args.client_request_id))
        return failure('A continuation needs the original inputs and client_request_id. Check the original tasks.', {
            error: { category: 'batch_check_required' }, charged: 'no'
        });
    if (args.inputs && Array.isArray(args.pricing_parameters?.input_seconds)
        && new Set(args.inputs.map(item => JSON.stringify(item.video_urls))).size > 1) {
        return failure('Use separate estimates for different video sets or omit the clip lengths to reserve the maximum. Nothing was submitted or charged.', { error: { category: 'invalid_request', param: 'pricing_parameters.input_seconds' }, charged: 'no' });
    }
    if (args.inputs !== undefined)
        return generateBatch(config, kind, args, extra, startedMono, viaWorkflow);
    const input = { ...(args.input ?? {}) };
    if (args.prompt !== undefined) {
        if (input.prompt !== undefined && input.prompt !== args.prompt) {
            return failure('prompt was given twice with different values (prompt and input.prompt). Pass it once. Nothing was submitted or charged.', {
                error: { category: 'invalid_request', param: 'prompt' },
                charged: 'no',
            });
        }
        if (args.prompt.length > PROMPT_SHORTCUT_MAX) {
            return failure(`The prompt is ${args.prompt.length.toLocaleString('en-US')} characters; the limit is ${PROMPT_SHORTCUT_MAX.toLocaleString('en-US')}. Shorten it and try again. Nothing was submitted or charged.`, {
                error: { category: 'invalid_request', param: 'prompt' },
                charged: 'no',
            });
        }
        input.prompt = args.prompt;
    }
    let clientRequestId;
    let acceptedTaskId;
    let correction;
    try {
        const resolved = await generationModel(config, kind, args.model, viaWorkflow);
        if ('refused' in resolved)
            return resolved.refused;
        const { catalog, entry } = resolved;
        const { prepared, effectiveInput, errors, warnings } = checkGenerationInput(entry, input);
        if (errors.length > 0) {
            return failure([
                `The input for ${entry.id} has problems; nothing was submitted or charged:`,
                ...formatIssues(errors),
                'get_model lists every parameter with its allowed values.',
            ].join('\n'), { error: { category: 'invalid_request' }, problems: errors, charged: 'no' });
        }
        // media_seconds only prices the request; the body below is built from input alone.
        const skip = args.skip_estimate === true;
        if (args.account_quote && !skip)
            throw new QuoteError('quote_refresh_required', 'Refresh the legacy account estimate with estimate_cost and obtain user approval.');
        let rulesEstimate;
        let skipped;
        // The price is checked against what this account is billed, read again right before submitting.
        const account = accountRulesAccess(config);
        try {
            rulesEstimate = await createRulesEstimate(entry, effectiveInput, { mediaSeconds: args.media_seconds, pricingParameters: args.pricing_parameters,
                purpose: 'generation', signal: extra.signal, account });
        }
        catch (error) {
            // The user asked to generate without an estimate: a price that cannot be computed no longer stops it.
            skipped = skip && !extra.signal.aborted ? unpriced(error) : undefined;
            if (!skipped) {
                correction = expectedSecondsCorrection(entry, [effectiveInput], args.pricing_parameters);
                throw error;
            }
            checkExpectedSeconds(entry, effectiveInput, args.pricing_parameters);
        }
        if (args.pricing_quote && rulesEstimate) {
            try {
                checkRulesApproval(args.pricing_quote, rulesEstimate);
            }
            catch (error) {
                if (!skip || !(error instanceof QuoteError))
                    throw error;
                skipped = changedApproval(error, args.pricing_quote, rulesEstimate.estimate.status === 'needs_input' ? undefined : money(Number(rulesEstimate.amounts.credits)));
            }
        }
        const estimate = rulesEstimate?.estimate;
        // A reference price is settled at actual token usage, so a budget must leave room above it.
        const reference = estimate?.status === 'token_billed' && estimate.max_usd !== undefined && estimate.uncheckable_reason === undefined;
        const allowance = reference && rulesEstimate ? referenceAllowance(rulesEstimate.amounts.uc) : undefined;
        if (args.max_cost_usd !== undefined) {
            // skip_estimate sets aside the estimate, never the user's own budget.
            if (!rulesEstimate || !estimate) {
                return failure(`max_cost_usd cannot be checked for ${entry.id}: ${skipped?.why ?? 'no price could be computed'}. Nothing was submitted or charged. skip_estimate does not set aside the user's budget: ask the user whether to proceed without the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' },
                    charged: 'no',
                });
            }
            if (!reference && (estimate.uncheckable_reason !== undefined || estimate.status !== 'estimated' || estimate.max_usd === undefined)) {
                const [reason, next] = uncheckedCap(estimate, catalog.pricingWarning);
                return failure(`max_cost_usd cannot be checked for ${entry.id}: ${reason}. Nothing was submitted or charged. ${next}`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' },
                    estimate,
                    charged: 'no',
                });
            }
            if (allowance && referenceBudgetExceeded(rulesEstimate.amounts.uc, args.max_cost_usd)) {
                return failure(`The reference price ${rangeText(estimate)} is billed by actual token usage, and ${REFERENCE_BUDGET_FACTOR} times it ($${allowance.usd}, ${allowance.credits} credits) is above max_cost_usd $${args.max_cost_usd}. Nothing was submitted or charged. Lower the ${lowerReference(entry.id)}, or ask the user to raise the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' },
                    estimate, budget_check: { factor: REFERENCE_BUDGET_FACTOR, amounts: allowance },
                    charged: 'no',
                });
            }
            if (!allowance && rulesBudgetExceeded(rulesEstimate.amounts.uc, args.max_cost_usd)) {
                return failure(`The estimated cost ${rangeText(estimate)} is above max_cost_usd $${formatUsd(args.max_cost_usd)}. Nothing was submitted or charged. Lower the duration, count or quality, or ask the user to raise the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' },
                    estimate,
                    charged: 'no',
                });
            }
        }
        if (estimate?.status === 'needs_input') {
            if (!skip) {
                return failure([`No total can be estimated for ${entry.id} yet, so nothing was submitted or charged. The total depends on:`,
                    ...(estimate.usage_help ?? []).map(line => `- ${line}`),
                    'Estimate again with this usage and get the user\'s approval before generating.'].join('\n'), {
                    error: { category: 'estimate_unavailable', code: 'quote_usage_required' },
                    missing_usage: estimate.missing_usage, usage_help: estimate.usage_help, charged: 'no', submission_state: 'not_submitted'
                });
            }
            skipped ??= { reason: 'needs_input', why: `no total can be estimated before the task runs (it depends on ${estimate.missing_usage?.join(', ') ?? 'usage measured when it runs'})` };
        }
        // An approved pricing_quote that still matches means nothing was skipped.
        const estimateSkipped = skip && !(args.pricing_quote && rulesEstimate && !skipped);
        clientRequestId = args.client_request_id ?? newRunId();
        const body = { ...effectiveInput, model: entry.id };
        const submitted = await submitTask(config, {
            path: entry.spec?.path ?? PATHS[kind],
            body,
            tool: name,
            idempotencyKey: clientRequestId, workflow: args.workflow,
        });
        acceptedTaskId = submitted.id;
        let task = submitted;
        let statusCheck = 'not_requested';
        // The post-submit wait has its own deadline; it never bounds or interrupts the paid submission above.
        const waitMs = args.wait_seconds !== undefined ? args.wait_seconds * 1000 : WAIT_MS[kind];
        const waitUntil = startedMono + waitMs;
        if ((!task.status || !TERMINAL_STATUSES.has(task.status)) && waitMs > 0 && remainingMs(waitUntil) > 3_000) {
            const report = progressReporter(extra, waitMs / 1000);
            try {
                const waited = await waitForTask(config, submitted.id, {
                    deadline: waitUntil,
                    tool: name,
                    signal: extra.signal,
                    onPoll: current => report((Date.now() - started) / 1000, `${current.status}${current.progress !== undefined ? `, ${current.progress}%` : ''}`),
                });
                task = waited.task;
                statusCheck = waited.statusCheck;
            }
            catch {
                // The task exists; a failed status read must not turn a successful submit into an error.
                task = submitted;
                statusCheck = 'unverified';
            }
            task.usage = { ...submitted.usage, ...task.usage };
        }
        const view = describeTask({ ...task, request_id: task.request_id ?? submitted.request_id }, statusCheck);
        const header = submitted.idempotency_replayed
            ? `This client_request_id was used before: returning the original task (no new charge).`
            : `Submitted ${entry.id}.`;
        const alias = aliasResolution(args.model, entry);
        const lines = [...(alias ? [alias.line] : []), header, ...view.lines];
        const reserved = submitted.usage?.credits_reserved;
        if (typeof reserved === 'number' && reserved > 0 && !lines.some(line => line.startsWith('Reserved:')) && task.status !== 'completed') {
            lines.push(`Reserved: ${money(reserved)}`);
        }
        if (estimateSkipped) {
            if (!skipped)
                lines.push('Submitted at the user\'s request without an approved estimate (skip_estimate).');
            else if (QUOTE_REFUSALS.has(skipped.reason))
                lines.push(`Submitted at the user's request (skip_estimate) although ${skipped.why}.`);
            else
                lines.push(`Price check skipped at the user's request (skip_estimate): ${skipped.why}. The task is charged by actual usage.`);
            if (!(typeof reserved === 'number' && reserved > 0) && task.status !== 'completed')
                lines.push('get_task shows the charge when the task finishes.');
        }
        if (estimate?.status === 'estimated')
            lines.push(`Estimate before submitting: ${rangeText(estimate)}`);
        if (reference && estimate)
            lines.push(`Reference price before submitting: ${rangeText(estimate)}. Billed by actual token usage; the final charge is settled when the task finishes.`);
        if (allowance && args.max_cost_usd !== undefined)
            lines.push(`max_cost_usd $${args.max_cost_usd} covers ${REFERENCE_BUDGET_FACTOR} times the reference price ($${allowance.usd}, ${allowance.credits} credits). This was checked before submitting; it does not limit the final charge.`);
        if (estimate?.search_charges?.length && estimate.status === 'estimated') {
            for (const note of estimate.notes.filter(note => /^(Web|Image) search is enabled\./.test(note)))
                lines.push(`Note: ${note}`);
        }
        for (const applied of prepared.defaults)
            lines.push(`Applied default: ${applied.param}=${applied.value} (${applied.reason}).`);
        if (estimate?.status === 'partial') {
            lines.push(`Partial estimate at published rates: ${rangeText(estimate)} (not a total or an upper bound).`);
            for (const extra of estimate.possible_extras)
                lines.push(`May also charge: ${extra}`);
            for (const note of estimate.notes)
                lines.push(`Note: ${note}`);
        }
        for (const warning of warnings)
            lines.push(`Warning: ${warning}`);
        lines.push(`client_request_id: ${clientRequestId}`);
        return ok(lines.join('\n'), {
            ...view.structured,
            submitted: { model: entry.id, input: effectiveInput },
            ...(alias ? { requested_model: alias.requested_model } : {}),
            ...(prepared.applies ? { effective_input: effectiveInput, defaults_applied: prepared.defaults,
                usage_assumptions: (estimate?.notes ?? []).filter(note => note.startsWith('Web search is enabled.')) } : {}),
            pricing_scope: rulesEstimate?.approval.price_scope ?? 'public_default',
            ...(rulesEstimate ? accountPricingStatus(account, rulesEstimate.approval.price_scope, rulesEstimate.account_fallback) : {}),
            pricing_source: 'pricing_rules',
            ...(rulesEstimate && estimate?.status !== 'needs_input' ? { amounts: rulesEstimate.amounts } : {}),
            final_budget_enforced: false,
            ...(estimate?.search_charges?.length ? { search_charges: estimate.search_charges, estimate,
                amount_scope: estimate.status === 'partial' ? 'known_components_subtotal' : 'expected_usage_estimate' } : {}),
            client_request_id: clientRequestId,
            submission_state: 'accepted',
            replayed: submitted.idempotency_replayed === true,
            ...(estimateSkipped ? { estimate_skipped: true, estimate_skip_reason: skipped?.reason ?? 'none' } : {}),
            ...(skipped?.approved ? { approved_amounts: amountsForUC(skipped.approved) } : {}),
            ...(typeof reserved === 'number' ? { reserved_credits: reserved, reserved_usd: usdOf(reserved) } : {}),
            ...(estimate?.status === 'estimated' && !estimate.search_charges?.length ? { estimate: { min_usd: estimate.min_usd, max_usd: estimate.max_usd } } : {}),
            ...(estimate?.status === 'partial' ? { estimate } : {}),
            ...(reference && estimate ? { estimate: { status: estimate.status, min_usd: estimate.min_usd, max_usd: estimate.max_usd, total_known: false,
                    reference_usage: estimate.reference_usage } } : {}),
            ...(allowance && args.max_cost_usd !== undefined ? { budget_check: { factor: REFERENCE_BUDGET_FACTOR, amounts: allowance, max_cost_usd: args.max_cost_usd } } : {}),
            ...(warnings.length ? { warnings } : {}),
        }, view.resources);
    }
    catch (error) {
        if (error instanceof PricingRulesError)
            return alsoCorrect(failure(error.code === 'rate_limit_exceeded'
                ? `The platform is limiting pricing requests right now, so the price could not be checked and nothing was submitted or charged. Try again in ${retryText(error.retryAfter)}.`
                : 'The pricing rules could not be verified. Nothing was submitted or charged.', {
                error: { category: 'estimate_unavailable', code: error.code, ...(error.retryAfter !== undefined ? { retry_after_seconds: error.retryAfter } : {}) },
                charged: 'no', submission_state: 'not_submitted'
            }), correction);
        if (error instanceof QuoteError)
            return failure(`${error.message} Nothing was submitted or charged.`, { error: { category: 'estimate_unavailable', ...quoteErrorFields(error) }, charged: 'no', submission_state: 'not_submitted' });
        // clientRequestId is set right before the submit, so it also tells whether a request may have gone out.
        return alsoCorrect(errorResult(error, { paid: clientRequestId !== undefined, clientRequestId, taskId: acceptedTaskId,
            phase: acceptedTaskId ? 'accepted' : clientRequestId ? 'submit_started' : 'before_submit' }), correction);
    }
}
const itemList = (indexes) => indexes.map(index => `inputs[${index}]`).join(', ');
/**
 * A batch item's outcome, classified like a single submission. An item that never started, or that the gateway rate
 * limited on every attempt (it releases the key), is not submitted; a refusal that ran nothing is fixed and finished
 * with the same client_request_id, unless the gateway keeps it for the key. An item whose key was used for a different
 * input is refused: the same call would conflict again.
 */
function itemReport(submission, cancelled, paused) {
    const index = submission.index, at = `inputs[${index}]`, base = { index, client_request_id: submission.requestId };
    const task = submission.receipt;
    if (task) {
        const reserved = task.usage?.credits_reserved, replayed = task.idempotency_replayed === true;
        const held = typeof reserved === 'number' && reserved > 0 ? reserved : undefined;
        return { index, state: 'accepted', finishable: false, taskId: task.id, reserved: held, replayed,
            line: `- ${at}: task ${task.id}, ${task.status ?? 'accepted'}${held ? `; reserved ${money(held)}` : ''}${replayed ? ' (submitted earlier with this client_request_id: the original task, no new charge)' : ''}${task.api_task ? `\n    All fields from the EvoLink API: ${JSON.stringify(task.api_task)}` : ''}`,
            structured: { ...base, submission_state: 'accepted', task_id: task.id, ...(task.status ? { status: task.status } : {}), replayed,
                ...(typeof reserved === 'number' ? { reserved_credits: reserved, reserved_usd: usdOf(reserved) } : {}),
                ...(task.api_task ? { api_task: task.api_task } : {}) } };
    }
    if (submission.uncertain)
        return { index, state: 'outcome_unknown', finishable: false,
            line: `- ${at}: outcome unknown. Check the original request. It has not been resent.`,
            structured: { ...base, submission_state: 'outcome_unknown', charged: 'unknown', retryable: false } };
    if (!submission.started) {
        return { index, state: 'not_submitted', finishable: true,
            line: `- ${at}: not submitted (${paused ? 'batch paused' : cancelled ? 'the call was cancelled' : 'the batch ran out of time'}). Nothing was charged for it.`,
            structured: { ...base, submission_state: 'not_submitted', charged: 'no', finishable: true, reason: paused ? 'batch_paused' : cancelled ? 'cancelled' : 'deadline', retryable: !paused } };
    }
    const failed = errorResult(submission.error, { paid: true, clientRequestId: submission.requestId, phase: 'submit_started' })
        .structuredContent;
    const apiError = apiErrorOf(submission.error);
    const apiErrorLine = apiError ? `\n    Error response from the EvoLink API (HTTP ${apiError.status}): ${JSON.stringify(apiError.body)}` : '';
    const info = failed.error;
    // Nothing ran either way, so nothing was charged; but the same key with this input conflicts every time.
    const refused = refusedBeforeRunning(submission);
    if (refused && keyConflict(submission)) {
        return { index, state: 'rejected', finishable: false, conflict: true, error: info,
            line: `- ${at}: refused (idempotency_conflict, HTTP 409): ${at} differs from what this client_request_id submitted earlier. Check the original request first. Never change the ID to bypass a conflict. A different task needs a new estimate and approval. No new charge was made for this refusal.${apiErrorLine}`,
            structured: { ...base, submission_state: 'rejected', charged: 'no', finishable: false,
                error: { category: 'idempotency_conflict', code: 'idempotency_conflict', status: 409,
                    message: `${at} differs from what this client_request_id submitted earlier.`, retryable: false },
                ...(apiError ? { api_error: apiError } : {}) } };
    }
    const state = refused || failed.submission_state === 'not_submitted' ? 'not_submitted'
        : failed.submission_state === 'rejected' && allAttemptsRefused(submission) ? 'rejected' : 'outcome_unknown';
    const kept = state === 'rejected' && keptRefusal(info.code);
    const finishable = state === 'not_submitted' || state === 'rejected' && !kept;
    const label = `${info.category}${info.code ? `, ${info.code}` : ''}${info.status ? `, HTTP ${info.status}` : ''}`;
    const verb = state === 'outcome_unknown' ? 'outcome unknown' : state === 'rejected' ? 'refused' : 'not submitted';
    return { index, state, finishable, error: info,
        line: `- ${at}: ${verb} (${label}): ${info.headline ?? info.message}${state === 'outcome_unknown' ? ' Whether a charge was made is unknown.' : ' Nothing was charged for it.'}${kept
            ? ' The gateway keeps this refusal for this client_request_id for 24 hours: once it is fixed, submit this input separately, as a new task with a new estimate, approval and client_request_id.' : ''}${apiErrorLine}`,
        structured: { ...base, submission_state: state, charged: state === 'outcome_unknown' ? 'unknown' : 'no', ...(state === 'outcome_unknown' ? {} : { finishable }),
            error: { category: info.category, ...(info.code ? { code: info.code } : {}), ...(info.status ? { status: info.status } : {}), message: info.message,
                retryable: state !== 'outcome_unknown' && (state === 'not_submitted' || (info.retryable && !kept)), ...(info.retry_after_seconds !== undefined ? { retry_after_seconds: info.retry_after_seconds } : {}),
                ...(info.request_id ? { request_id: info.request_id } : {}) }, ...(apiError ? { api_error: apiError } : {}) } };
}
/**
 * Several inputs for one model: every input is checked first, the rules are read once, one batch approval (or
 * skip_estimate) covers them all and max_cost_usd the total; then the items are submitted together (submitBatch).
 */
async function generateBatch(config, kind, args, extra, startedMono, viaWorkflow = false) {
    const journal = currentRequestCredentials()?.batchJournal;
    const recovering = args.resume_batch === true || journal?.resume === true;
    const name = `generate_${kind}`, inputs = args.inputs, count = inputs.length, batch = { items: count };
    const refuse = (param, text) => failure(`${text} Nothing was submitted or charged.`, { error: { category: 'invalid_request', param }, charged: 'no', batch });
    if (args.input !== undefined)
        return refuse('inputs', 'Pass input for one task or inputs for a batch, not both.');
    if (args.prompt !== undefined)
        return refuse('prompt', 'The prompt shortcut is for one input; with inputs, put each prompt in its item.');
    if (args.wait_seconds)
        return refuse('wait_seconds', 'wait_seconds is not used with inputs: a batch returns as soon as its items are submitted; collect the results with list_tasks (task_ids).');
    if (args.client_request_id !== undefined && args.client_request_id.length > BATCH_REQUEST_ID_MAX) {
        return refuse('client_request_id', `With inputs, client_request_id has at most ${BATCH_REQUEST_ID_MAX} characters, since each item adds .NN to it.`);
    }
    let batchId;
    let correction;
    try {
        const resolved = await generationModel(config, kind, args.model, viaWorkflow);
        if ('refused' in resolved)
            return resolved.refused;
        const { catalog, entry } = resolved;
        const checked = inputs.map(item => checkGenerationInput(entry, item));
        const problems = checked.flatMap((item, index) => item.errors.map(issue => ({ ...issue, param: `inputs[${index}].${issue.param}` })));
        if (problems.length > 0) {
            return failure([`Some inputs for ${entry.id} have problems; nothing was submitted or charged:`, ...formatIssues(problems),
                'get_model lists every parameter with its allowed values.'].join('\n'), { error: { category: 'invalid_request' }, problems, charged: 'no', batch });
        }
        const skipEstimate = args.skip_estimate === true;
        if (args.account_quote && !skipEstimate)
            throw new QuoteError('quote_refresh_required', 'Refresh the legacy account estimate with estimate_cost and obtain user approval.');
        const receiptOnly = !recovering && !!args.client_request_id && isReceiptReplay(args.client_request_id);
        // One read of the rules prices every input. skip_estimate sets aside a price that cannot be computed, batch-wide
        // (unreadable rules) or for single inputs; anything else stops the whole batch.
        let batchSkipped;
        const itemSkipped = inputs.map(() => undefined);
        let rules;
        let rulesFallback;
        // The prices are checked against what this account is billed, read again right before submitting.
        const account = accountRulesAccess(config);
        if (!receiptOnly) {
            try {
                const read = await readPricingRulesFor(entry, { purpose: 'generation', signal: extra.signal, account });
                rules = read.body;
                rulesFallback = read.accountFallback;
            }
            catch (error) {
                batchSkipped = skipEstimate && !extra.signal.aborted ? unpriced(error) : undefined;
                if (!batchSkipped) {
                    correction = expectedSecondsCorrection(entry, checked.map(item => item.effectiveInput), args.pricing_parameters, true);
                    throw error;
                }
                checked.forEach((item, index) => checkExpectedSeconds(entry, item.effectiveInput, args.pricing_parameters, index));
            }
        }
        const priced = rules ? checked.map((item, index) => {
            try {
                return calculateRulesEstimate(rules, entry, item.effectiveInput, { mediaSeconds: args.media_seconds, pricingParameters: args.pricing_parameters });
            }
            catch (error) {
                itemSkipped[index] = skipEstimate ? unpriced(error) : undefined;
                if (!itemSkipped[index])
                    throw error instanceof QuoteError ? quoteErrorAt(error, index) : error;
                checkExpectedSeconds(entry, item.effectiveInput, args.pricing_parameters, index);
                return undefined;
            }
        }) : [];
        const estimates = rules && priced.every(item => item !== undefined) ? priced : undefined;
        const total = estimates ? batchTotal(entry.id, estimates) : undefined;
        if (args.pricing_quote && total) {
            try {
                // Replacement input identity is verified by the stored fingerprint before dispatch.
                const quote = args.pricing_quote;
                checkBatchApproval(quote.request_hash.startsWith('remaining_') ? { ...quote, request_hash: total.approval.request_hash } : quote, total.approval, total.requestHashes, recovering);
            }
            catch (error) {
                if (!skipEstimate || !(error instanceof QuoteError))
                    throw error;
                batchSkipped = changedApproval(error, args.pricing_quote, total.status === 'needs_input' ? undefined : money(Number(total.amounts.credits)), true);
            }
        }
        // A batch reference price is settled at actual token usage, so a budget must leave room above it.
        const tokenBilled = total !== undefined && estimates.every(item => item.estimate.status === 'token_billed' && item.estimate.max_usd !== undefined
            && item.estimate.uncheckable_reason === undefined);
        const budgetRoom = tokenBilled ? referenceAllowance(total.amounts.uc) : undefined;
        if (!receiptOnly && args.max_cost_usd !== undefined) {
            // skip_estimate sets aside the estimate, never the user's own budget.
            if (!total || !estimates) {
                const first = itemSkipped.findIndex(Boolean);
                return failure(`max_cost_usd cannot be checked for ${batchSkipped || first < 0 ? '' : `inputs[${first}] of `}${entry.id}: ${batchSkipped?.why ?? itemSkipped[first]?.why ?? 'no price could be computed'}. Nothing was submitted or charged. skip_estimate does not set aside the user's budget: ask the user whether to proceed without the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' }, charged: 'no', batch
                });
            }
            const open = tokenBilled ? -1 : estimates.findIndex(item => item.estimate.uncheckable_reason !== undefined || item.estimate.status !== 'estimated' || item.estimate.max_usd === undefined);
            if (open >= 0) {
                const [reason, next] = uncheckedCap(estimates[open].estimate, catalog.pricingWarning);
                return failure(`max_cost_usd cannot be checked for inputs[${open}] of ${entry.id}: ${reason}. Nothing was submitted or charged. ${next}`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' }, estimate: total.estimate, charged: 'no', batch
                });
            }
            if (!recovering && budgetRoom && referenceBudgetExceeded(total.amounts.uc, args.max_cost_usd)) {
                return failure(`The reference price of the batch, ${rangeText(total.estimate)}, is billed by actual token usage, and ${REFERENCE_BUDGET_FACTOR} times it ($${budgetRoom.usd}, ${budgetRoom.credits} credits) is above max_cost_usd $${args.max_cost_usd}. Nothing was submitted or charged. Use fewer inputs, or lower the ${lowerReference(entry.id)}, or ask the user to raise the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' }, estimate: total.estimate, budget_check: { factor: REFERENCE_BUDGET_FACTOR, amounts: budgetRoom }, charged: 'no', batch
                });
            }
            if (!recovering && !budgetRoom && rulesBudgetExceeded(total.amounts.uc, args.max_cost_usd)) {
                return failure(`The estimated cost of the batch, ${rangeText(total.estimate)}, is above max_cost_usd $${formatUsd(args.max_cost_usd)}. Nothing was submitted or charged. Use fewer inputs, or lower the duration, count or quality, or ask the user to raise the cap.`, {
                    error: { category: 'invalid_request', param: 'max_cost_usd' }, estimate: total.estimate, charged: 'no', batch
                });
            }
        }
        if (total && total.needsInput.length > 0) {
            if (!skipEstimate) {
                return failure([`No total can be estimated for ${itemList(total.needsInput)} of ${entry.id} yet, so nothing was submitted or charged. The total depends on:`,
                    ...(total.estimate.usage_help ?? []).map(line => `- ${line}`),
                    'Estimate again with this usage and get the user\'s approval before generating.'].join('\n'), {
                    error: { category: 'estimate_unavailable', code: 'quote_usage_required' }, missing_usage: total.estimate.missing_usage,
                    usage_help: total.estimate.usage_help, charged: 'no', submission_state: 'not_submitted', batch
                });
            }
            for (const index of total.needsInput) {
                itemSkipped[index] ??= { reason: 'needs_input', why: `no total can be estimated before the task runs (it depends on ${estimates[index].estimate.missing_usage?.join(', ') ?? 'usage measured when it runs'})` };
            }
        }
        const someItemsSkipped = itemSkipped.some(Boolean);
        // An approved batch pricing_quote that still matches means nothing was skipped.
        const skippedBatch = !receiptOnly && skipEstimate && !(args.pricing_quote && total && !batchSkipped && !someItemsSkipped);
        const skipReasons = batchSkipped ? batchSkipped.reason : someItemsSkipped
            ? [...new Set(itemSkipped.flatMap(item => item ? [item.reason] : []))].sort().join(',') : 'none';
        batchId = args.client_request_id ?? newRunId();
        const token = extra._meta?.progressToken;
        let pausedMessage;
        let replacementItems;
        const dispatch = await submitBatch(config, { path: entry.spec?.path ?? PATHS[kind], bodies: checked.map(item => ({ ...item.effectiveInput, model: entry.id })),
            workflow: args.workflow, batchId, tool: name, startedMono, signal: extra.signal,
            approval: [args.max_cost_usd, args.pricing_quote, args.skip_estimate, args.media_seconds, args.pricing_parameters],
            resume: recovering,
            create: !receiptOnly && (!args.client_request_id || (args.new_batch === true && !/^(run|remaining)_[0-9a-f]{32}$/.test(args.client_request_id))),
            confirmReplacement: args.new_batch === true && !!args.pricing_quote,
            replacement: estimates ? indices => {
                replacementItems = indices.map(i => estimates[i]);
                const next = batchTotal(entry.id, replacementItems);
                if (next.status === 'needs_input')
                    return;
                return { quote: next.approval, metered: next.status === 'token_billed', approval: [args.max_cost_usd, next.approval, undefined, args.media_seconds, args.pricing_parameters] };
            } : undefined,
            authorization: {
                recovering,
                approved: args.pricing_quote && !batchSkipped ? args.pricing_quote.total_uc : undefined,
                expired: recovering && !!args.pricing_quote && approvalExpired(args.pricing_quote),
                cap: args.max_cost_usd, metered: tokenBilled,
            },
            variablePrices: priced.some(item => item?.estimate.status === 'token_billed'),
            prices: inputs.map((_, i) => {
                const item = priced[i];
                if (!item || !['estimated', 'token_billed'].includes(item.estimate.status) || itemSkipped[i])
                    return undefined;
                const uc = Math.ceil(Number(item.amounts.uc));
                return Number.isSafeInteger(uc) && uc >= 0 ? uc : undefined;
            }),
            onPause: (reason, accepted, processed, unsent) => {
                pausedMessage = tagDashboard(`Batch paused. ${unsent} unsent. ID ${batchId}. ${reason.message} Check all receipts before continuing.`);
                if (token !== undefined)
                    void extra.sendNotification({ method: 'notifications/progress',
                        params: { progressToken: token, progress: processed, total: count, message: `${pausedMessage} ${accepted} accepted so far.` } }).catch(() => undefined);
            },
            onSubmitted: (done, accepted) => {
                const message = pausedMessage ? `${pausedMessage} ${accepted} accepted so far.` : `Processed ${done} of ${count}`;
                if (token !== undefined)
                    void extra.sendNotification({ method: 'notifications/progress',
                        params: { progressToken: token, progress: done, total: count, message } }).catch(() => undefined);
            } });
        const summary = dispatch.summary;
        const overview = summaryText(summary);
        if ('blocked' in dispatch) {
            const existing = dispatch.existing;
            if (dispatch.waitingForBalance || existing?.status === 'not_submitted') {
                const id = existing?.client_request_id ?? batchId;
                const step = `Nothing was sent for this replacement. After balance checks recover and the user asks to continue, use the saved replacement inputs, quote, budget and client_request_id ${id} with resume_batch=true. Omit new_batch. This can spend credits.`;
                return failure(step, {
                    ...(summary ? { batch_summary: summary } : {}),
                    ...(existing ? { replacement_status: existing, task_ids: dispatch.taskIds } : { submission_state: 'not_submitted', charged: 'no' }),
                    error: { category: 'batch_check_required', message: step }, next_step: step, client_request_id: batchId,
                    submitted_this_call: 0, resume_allowed: false, requires_confirmation: false,
                });
            }
            if (existing) {
                const action = existing.status === 'started' ? limitAction(summary?.current_pause_reason) : undefined;
                const step = action ? action.message + ' After the user asks to continue, use only the saved replacement and original inputs.'
                    : existing.status === 'refused' ? 'Check the refused inputs and original receipts. Do not submit this replacement again.'
                        : existing.status === 'submitted' ? 'Collect the replacement receipts with list_tasks. Do not submit again.'
                            : 'Check the current replacement receipts and unknown items before continuing that replacement. Do not approve the original offer again.';
                return failure(`Replacement ${existing.client_request_id} already started. No new requests were sent. ${overview} ${step}`, {
                    batch_summary: summary, action_url: action?.action_url, remaining_indices: summary?.remaining_indices.slice(),
                    client_request_id: batchId, task_ids: dispatch.taskIds, unknown_indices: dispatch.unknown, replacement_status: existing,
                    error: { category: 'batch_check_required', message: step }, next_step: step, requires_confirmation: false,
                    submitted_this_call: 0, resume_allowed: false, charged: 'unknown'
                });
            }
            const offer = dispatch.replacement;
            const budget = offer?.budget;
            const fits = dispatch.blocked.reason === 'batch_budget_exceeded' && budget?.max_cost_usd !== undefined &&
                !budget.increase_usd && !budget.history_unverified;
            const stop = dispatch.blocked;
            const reason = { ...(fits ? { ...dispatch.blocked, reason: 'replacement_ready',
                    message: 'The current estimate fits the approved total. Review the remaining inputs and confirm the current replacement.' } : stop),
                remaining_indices: (offer?.original_indices ?? summary?.remaining_indices)?.slice() };
            const pricing = rules ? { pricing_scope: rules.meta.price_scope,
                ...accountPricingStatus(account, rules.meta.price_scope, rulesFallback) } : {};
            const priceNote = accountFallbackNote(rulesFallback) ?? (rules?.meta.price_scope === 'account'
                ? 'This estimate uses your account prices.' : 'This estimate uses public default prices.');
            const sourceNote = offer && rules && offer.pricing_quote.price_scope !== rules.meta.price_scope
                ? ` The quote was issued using ${offer.pricing_quote.price_scope === 'account' ? 'account' : 'public default'} prices. The current check found the same amount. Keep the issued quote unchanged.` : '';
            const lower = dispatch.decreased ? ' The cumulative estimate decreased. No increase is needed. Confirm the updated estimate.' : '';
            const cap = budget?.max_cost_usd;
            const instruction = budget?.increase_usd
                ? `The original total limit is USD ${budget.max_cost_usd}. Ask the user to approve a new total of at least USD ${budget.minimum_total_usd} (USD ${budget.increase_usd} more). Supply that explicitly approved max_cost_usd. Adding credits alone is not consent.`
                : budget?.history_unverified ? 'Earlier costs are unknown. Obtain explicit approval for this additional spend.' : cap === undefined
                    ? 'Leave max_cost_usd unset.' : `Keep the approved cumulative limit: max_cost_usd=${Number(cap.toFixed(2)) === cap ? cap.toFixed(2) : cap}.`;
            const refunds = budget?.unconfirmed_refunds
                ? ' This estimate includes reservations for failed or cancelled tasks without verified refunds. Check charges before raising the limit.' : '';
            const holdNote = offer && replacementItems && !budget?.confirmation_blocked
                ? videoHoldNotice(replacementItems, remainingNoticeBudget(cap, budget?.prior_uc), cap) : undefined;
            const step = offer
                ? budget?.confirmation_blocked
                    ? 'The original total limit cannot be verified. Check earlier tasks and charges in the same account before any further submission.'
                    : `${priceNote}${sourceNote}${lower} Review original indexes [${offer.original_indices.join(', ')}] only. Ask for approval of ${amountsForUC(offer.pricing_quote.total_uc).credits} credits. ${instruction}${refunds}${holdNote ? ' ' + holdNote : ''} Only after confirmation use new_batch=true, ID ${offer.client_request_id} and the replacement pricing_quote with these inputs in order. Omit skip_estimate and resume_batch.`
                : reason.message;
            return failure(`Batch paused. ID ${batchId}. ${reason.message} No new requests were sent. ${overview} ${offer ? step : ''} ${DASHBOARD_CHECK_GUIDANCE}`, {
                ...(summary ? { batch_summary: summary } : {}),
                ...(dispatch.taskIds ? { task_ids: dispatch.taskIds, unknown_indices: dispatch.unknown, remaining_indices: reason.remaining_indices?.slice() } : {}),
                ...pricing,
                ...(offer ? { replacement: { ...offer, requires_confirmation: !budget?.confirmation_blocked, new_batch: !budget?.confirmation_blocked } } : {}),
                error: { category: reason.reason, message: reason.message }, paused: true, pause: reason, next_step: step,
                action_url: reason.action_url, resume_allowed: false, submitted_this_call: 0, charged: 'unknown', submission_state: 'outcome_unknown', client_request_id: batchId,
            });
        }
        const { submissions, pause } = dispatch;
        const reports = submissions.map(item => itemReport(item, extra.signal.aborted, !!pause));
        const accepted = reports.filter(report => report.state === 'accepted');
        const tally = (state) => reports.filter(report => report.state === state).length;
        // Unknown outcomes are reconciled separately and never queued for a retry.
        const finishing = reports.filter(report => report.finishable).map(report => report.index);
        const unknown = reports.filter(report => report.state === 'outcome_unknown').map(report => report.index);
        const counts = { items: count, accepted: accepted.length, replayed: accepted.filter(report => report.replayed).length,
            not_submitted: tally('not_submitted'), rejected: tally('rejected'), outcome_unknown: tally('outcome_unknown'), finishable: finishing.length };
        const taskIds = accepted.map(report => report.taskId);
        const heldCredits = accepted.reduce((sum, report) => sum + (report.reserved ?? 0), 0);
        const alias = aliasResolution(args.model, entry);
        const lines = [...(alias ? [alias.line] : []), `Submitted ${accepted.length} of ${count} input${count === 1 ? '' : 's'} to ${entry.id}.`];
        if (counts.replayed)
            lines.push(`${counts.replayed} of them had been submitted earlier with this client_request_id: the original task${counts.replayed === 1 ? ' was' : 's were'} returned without a new charge.`);
        lines.push(...reports.map(report => dispatch.originalIndices
            ? report.line.replace(`- inputs[${report.index}]`, `- Replacement inputs[${report.index}] (original index ${dispatch.originalIndices[report.index]})`)
            : report.line));
        if (heldCredits > 0)
            lines.push(`${counts.replayed ? 'Reserved for new requests' : 'Reserved in total'}: ${money(heldCredits)} (each final charge is settled when its task finishes).`);
        if (skippedBatch && accepted.length) {
            if (!batchSkipped && !someItemsSkipped)
                lines.push('Submitted at the user\'s request without an approved estimate (skip_estimate).');
            else if (batchSkipped && QUOTE_REFUSALS.has(batchSkipped.reason))
                lines.push(`Submitted at the user's request (skip_estimate) although ${batchSkipped.why}.`);
            else if (batchSkipped)
                lines.push(`Price check skipped at the user's request (skip_estimate): ${batchSkipped.why}. The tasks are charged by actual usage.`);
            const whys = [...new Set(itemSkipped.flatMap(item => item ? [item.why] : []))];
            for (const why of whys)
                lines.push(`Price check skipped at the user's request (skip_estimate) for ${itemList(itemSkipped.flatMap((item, index) => item?.why === why ? [index] : []))}: ${why}. Charged by actual usage.`);
            if (accepted.some(report => !report.reserved))
                lines.push('list_tasks or get_task shows each charge when its task finishes.');
        }
        if (total?.status === 'estimated')
            lines.push(`Estimate before submitting: ${rangeText(total.estimate)} for ${count} input${count === 1 ? '' : 's'}.`);
        if (tokenBilled && total)
            lines.push(`Reference price before submitting: ${rangeText(total.estimate)} for ${count} input${count === 1 ? '' : 's'}. Billed by actual token usage; each final charge is settled when its task finishes.`);
        if (budgetRoom && args.max_cost_usd !== undefined)
            lines.push(`max_cost_usd $${args.max_cost_usd} covers ${REFERENCE_BUDGET_FACTOR} times the batch reference price ($${budgetRoom.usd}, ${budgetRoom.credits} credits). This was checked before submitting; it does not limit the final charge.`);
        if (total?.status === 'partial') {
            lines.push(`Partial estimate at published rates: ${rangeText(total.estimate)} for ${count} inputs (not a total or an upper bound; partial for ${itemList(total.partial)}).`);
            for (const item of total.estimate.possible_extras)
                lines.push(`May also charge: ${item}`);
        }
        checked.forEach((item, index) => {
            for (const applied of item.prepared.defaults)
                lines.push(`Applied default: inputs[${index}].${applied.param}=${applied.value} (${applied.reason}).`);
        });
        const warnings = [...new Set(checked.flatMap((item, index) => item.warnings.map(warning => entry.spec ? `inputs[${index}].${warning}` : warning)))];
        for (const warning of warnings)
            lines.push(`Warning: ${warning}`);
        if (taskIds.length)
            lines.push(`Collect the results with list_tasks (task_ids: ${taskIds.join(', ')}); it is free and read-only.`);
        if (dispatch.closed && summary) {
            lines.length = 0;
            lines.push('Original receipts only. Per-batch items describe the original submission. Use batch_summary for the current outcomes across replacements.');
        }
        if (overview)
            lines.push(overview);
        const canResume = !dispatch.closed && !requiresIdentityCheck(pause?.reason) && finishing.length > 0 && !reports.some(report => report.conflict || (report.state === 'rejected' && !report.finishable));
        const nextStep = dispatch.closed ? 'This batch is closed. Check original receipts and use only the approved replacement for confirmed missing items.' : canResume
            ? 'After resolving the issue, reply “Continue” to recheck and submit only the remaining requests. Keep the original credentials, budget and inputs.'
            : 'Check the original tasks and charges before continuing. Do not resubmit unverified requests.';
        const unsent = submissions.filter(s => !s.started && !s.receipt && !s.uncertain).length;
        if (dispatch.closed && summary)
            lines.push(nextStep);
        else if (pause)
            lines.unshift(`Batch paused. ${accepted.length} of ${count} accepted, ${unsent} unsent, ${counts.rejected + counts.not_submitted - unsent} refused, ${counts.outcome_unknown} unknown. ID ${batchId}. ${pause.message} ${nextStep}`);
        if (finishing.length && canResume) {
            const fixFirst = reports.some(report => report.finishable && report.state === 'rejected');
            lines.push(`To finish the batch, call ${name} again with client_request_id "${batchId}" and exactly the same inputs with resume_batch=true within 23 hours of its first submission${fixFirst ? ', after fixing what the refused inputs need' : ''}: ${itemList(finishing)} will be rechecked against the remaining budget. Keep the accepted task IDs.`);
        }
        if (unknown.length)
            lines.push(`The outcome of ${itemList(unknown)} is unknown: check list_tasks and reconcile the original requests first. Do not retry automatically. Independent requests with sufficient budget can continue separately.`);
        if (accepted.length < count)
            lines.push('Never resubmit accepted, not-submitted or unknown-outcome inputs under a new client_request_id without verification. Use a replacement only for confirmed missing inputs after the original batch is closed and the user approves.');
        // Each distinct next step once, with the refused inputs it applies to.
        const steps = new Map();
        for (const report of reports) {
            if (report.state === 'rejected' && !report.conflict && report.error)
                steps.set(report.error.next_step, [...(steps.get(report.error.next_step) ?? []), report.index]);
        }
        if (steps.size)
            lines.push('Next steps for refused inputs:', ...[...steps].map(([step, indexes]) => `- ${itemList(indexes)}: ${step}`));
        if (counts.outcome_unknown)
            lines.push(DASHBOARD_CHECK_GUIDANCE);
        lines.push(`client_request_id: ${batchId}`);
        const structured = {
            model: entry.id,
            ...(alias ? { requested_model: alias.requested_model } : {}),
            type: kind,
            batch: { client_request_id: batchId, ...counts },
            ...(summary ? { batch_summary: summary } : {}),
            ...(dispatch.closed && summary ? { remaining_indices: summary.remaining_indices.slice(), submitted_this_call: 0 } : {}),
            ...(pause ? { paused: true, pause, next_step: nextStep, action_url: pause.action_url, resume_allowed: canResume,
                not_sent: unsent,
                ...(canResume ? { resume_batch: true } : {}) } : {}),
            ...(!canResume && accepted.length < count ? { resume_allowed: false, next_step: nextStep } : {}),
            items: reports.map(report => dispatch.originalIndices
                ? { ...report.structured, original_index: dispatch.originalIndices[report.index] } : report.structured),
            task_ids: taskIds,
            pricing_scope: rules?.meta.price_scope ?? 'public_default',
            ...(rules ? accountPricingStatus(account, rules.meta.price_scope, rulesFallback) : {}),
            pricing_source: 'pricing_rules',
            ...(total && total.status !== 'needs_input' ? { amounts: total.amounts } : {}),
            final_budget_enforced: false,
            client_request_id: batchId,
            submission_state: accepted.length === count ? 'accepted' : accepted.length ? 'partial'
                : counts.outcome_unknown ? 'outcome_unknown' : counts.rejected ? 'rejected' : 'not_submitted',
            ...(skippedBatch ? { estimate_skipped: true, estimate_skip_reason: skipReasons } : {}),
            ...(batchSkipped?.approved ? { approved_amounts: amountsForUC(batchSkipped.approved) } : {}),
            ...(heldCredits > 0 ? { reserved_credits: heldCredits, reserved_usd: usdOf(heldCredits) } : {}),
            ...(total?.status === 'estimated' ? { estimate: { min_usd: total.estimate.min_usd, max_usd: total.estimate.max_usd } } : {}),
            ...(total?.status === 'partial' ? { estimate: total.estimate } : {}),
            ...(tokenBilled && total ? { estimate: { status: total.status, min_usd: total.estimate.min_usd, max_usd: total.estimate.max_usd, total_known: false } } : {}),
            ...(budgetRoom && args.max_cost_usd !== undefined ? { budget_check: { factor: REFERENCE_BUDGET_FACTOR, amounts: budgetRoom, max_cost_usd: args.max_cost_usd } } : {}),
            ...(warnings.length ? { warnings } : {}),
            ...(counts.outcome_unknown ? dashboardCheck() : {}),
        };
        if (accepted.length > 0)
            return ok(lines.join('\n'), structured);
        const first = reports.find(report => report.error)?.error;
        return failure(lines.join('\n'), { ...structured, error: { category: pause?.reason ?? first?.category ?? 'not_submitted', ...(pause ? { message: pause.message, next_step: nextStep } : {}), ...(first?.code ? { code: first.code } : {}) },
            charged: counts.outcome_unknown ? 'unknown' : 'no' });
    }
    catch (error) {
        if (error instanceof PricingRulesError)
            return alsoCorrect(failure(error.code === 'rate_limit_exceeded'
                ? `The platform is limiting pricing requests right now, so the prices of these inputs could not be checked and nothing was submitted or charged. Try again in ${retryText(error.retryAfter)}.`
                : 'The pricing rules could not be verified for these inputs. Nothing was submitted or charged.', {
                error: { category: 'estimate_unavailable', code: error.code, ...(error.retryAfter !== undefined ? { retry_after_seconds: error.retryAfter } : {}) },
                charged: 'no', submission_state: 'not_submitted', batch
            }), correction);
        if (error instanceof QuoteError)
            return failure(`${error.message} Nothing was submitted or charged.`, {
                error: { category: 'estimate_unavailable', ...quoteErrorFields(error) }, charged: 'no', submission_state: 'not_submitted', batch
            });
        // Each submission reports its own outcome, so an error here came before any item was submitted.
        return alsoCorrect(errorResult(error, { paid: false, clientRequestId: batchId, phase: 'before_submit' }), correction);
    }
}
