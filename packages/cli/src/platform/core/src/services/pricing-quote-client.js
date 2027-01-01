// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { currentRequestCredentials } from '../request-context.js';
import { requestAccountQuote } from './api-client.js';
import { getPricingRules, PricingMoney } from './pricing-rules-client.js';
import { isSeedanceEdit } from './seedance-input.js';
import { searchUsage } from './search-usage.js';
import { effectiveMjV7EditPrompt } from './mj-prompt.js';
import { CONSERVATIVE_QUOTE_PARAMETERS, derivedQuoteParameter, derivedUsage, isRuleDefaultWord } from './pricing-derived.js';
const decimal = z.string().max(64).regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/);
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const rational = z.string().max(128).regex(/^(?:0|[1-9]\d*)(?:\.\d+|\/[1-9]\d*)?$/);
export const QuoteParameters = z.record(z.string().min(1).max(100), z.union([z.string().max(128), z.number().finite(), z.boolean(),
    z.array(z.number().finite().positive()).min(2).max(10)]))
    .refine(value => Object.entries(value).every(([key, v]) => !Array.isArray(v) || key === 'input_seconds'), 'Only input_seconds accepts a list of clip lengths.')
    .refine(value => Object.keys(value).length <= 100, 'At most 100 pricing parameters are allowed.');
const Component = z.object({ id: identifier, role: identifier, dimension: identifier, sku_id: identifier,
    quantity: rational, billed_quantity: rational, unit: identifier, unit_price: decimal, subtotal: decimal,
    unit_price_amounts: PricingMoney, subtotal_amounts: PricingMoney, minimum_charge_amounts: PricingMoney,
    tier_multiplier: decimal.refine(value => compareDecimal(value, '0') > 0), minimum_charge_applied: z.boolean(), billing_rule: identifier,
    applied_rules: z.array(z.string().max(128)).max(100) });
export const AccountQuoteSchema = z.object({ estimate_id: identifier, catalog_version: identifier,
    pricing_version: identifier, exchange_rate_version: z.literal('pricing-fx/v1:USD-CNY=6.8'),
    price_scope: z.literal('account'), policy_version: z.number().int().positive(),
    policy_checksum: z.string().regex(/^[a-f0-9]{64}$/), model_id: identifier, product_id: identifier,
    operation: identifier, settlement_basis: z.enum(['request_only', 'actual_usage', 'request_then_actual']),
    currency: z.literal('USD'), amount: decimal, amounts: PricingMoney,
    components: z.array(Component).min(1).max(200), assumptions: z.array(z.string().max(2000)).max(100),
    expires_at: z.string().datetime({ offset: true }) });
export const ApprovedAccountQuote = z.object({ quote: AccountQuoteSchema,
    request_hash: z.string().regex(/^[a-f0-9]{64}$/), parameters: QuoteParameters }).strict();
export class QuoteError extends Error {
    code;
    param;
    origin;
    check;
    validator;
    itemIndex;
    constructor(code, message, param, origin, check, validator, itemIndex) {
        super(message);
        this.code = code;
        this.param = param;
        this.origin = origin;
        this.check = check;
        this.validator = validator;
        this.itemIndex = itemIndex;
    }
}
/** The structured error both quoting tools return: the code, and for a rejected value its parameter, origin and check. */
export function quoteErrorFields(error) {
    return { code: error.code, ...(error.param ? { param: error.param } : {}),
        ...(error.origin ? { origin: error.origin } : {}), ...(error.check ? { check: error.check } : {}),
        ...(error.validator ? { validator: error.validator } : {}),
        ...(error.itemIndex !== undefined ? { item_index: error.itemIndex } : {}) };
}
/** Keep a batch item's diagnostics while adding its location; input values never become diagnostic fields. */
export function quoteErrorAt(error, index) {
    return new QuoteError(error.code, `inputs[${index}]: ${error.message}`, error.param, error.origin, error.check, error.validator, index);
}
/** Attribute the token calculators' reviewed checks without guessing from an English error message. */
export function reservationErrorOrigin(error, entry, input) {
    if (error.code !== 'invalid_quote_parameter' || error.origin || !error.check)
        return error;
    const parts = (error.param ?? '').split('.');
    let value = input, spec;
    for (let i = 0; i < parts.length; i++) {
        value = value && typeof value === 'object' && !Array.isArray(value) ? value[parts[i]] : undefined;
        spec = i === 0 ? entry.spec?.params[parts[i]] : spec?.properties?.[parts[i]];
    }
    // The gateway also reads some image settings from model_params.
    if (value === undefined && parts.length === 1 && input.model_params && typeof input.model_params === 'object' && !Array.isArray(input.model_params)) {
        value = input.model_params[parts[0]];
        spec = entry.spec?.params.model_params?.properties?.[parts[0]] ?? spec;
    }
    if (value === undefined && error.param === 'video_urls')
        value = input.video_url ?? input.video;
    if (value === undefined && error.param === 'image_urls')
        value = input.image_url ?? input.image_start ?? input.image_end ?? input.image;
    const documented = error.check === 'enum' && spec?.enum?.some(option => option === value) === true;
    const origin = error.param === 'model' ? 'service' : documented ? 'documented'
        : value === undefined && ['enum', 'type', 'shape'].includes(error.check) ? 'service' : 'caller';
    return new QuoteError(error.code, error.message, error.param, origin, error.check, error.validator, error.itemIndex);
}
/** The model's documentation pins this setting to listed values or bounds, which input validation enforces. */
function documentedLimits(spec) {
    return !!spec && ((spec.enum?.length ?? 0) > 0 || spec.minimum !== undefined || spec.maximum !== undefined
        || spec.exclusiveMinimum !== undefined || spec.exclusiveMaximum !== undefined);
}
function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
            .filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
    return JSON.stringify(value);
}
export function quoteRequestHash(model, input, mediaSeconds, pricingParameters = {}) {
    return createHash('sha256').update(canonical({ model: model.toLowerCase(), input, media_seconds: mediaSeconds,
        pricing_parameters: pricingParameters })).digest('hex');
}
function fail(code, message, param, origin, check) {
    throw new QuoteError(code, message, param, origin, check);
}
const aliases = { duration_seconds: ['duration'], output_seconds: ['duration'], image_count: ['n', 'count'],
    video_count: ['n', 'count'], resolution: ['quality'], quality: ['resolution'] };
const measured = /(?:tokens|input_seconds|output_seconds|source_output_seconds|first_input_video_seconds|search_count)$/;
/** A rule parameter that measures usage (tokens, seconds, searches, a derived rate) rather than a setting. */
export const isUsageParameter = (model, name) => measured.test(name) || derivedUsage(model, name);
// One media_seconds value cannot describe several clips. Never infer a sum from the longest clip.
// Bounds are gateway precharge limits, independent of catalog defaults.
const multiVideoLimits = new Map([
    ['kling-v4-reference-to-video', 30], ['kling-v4-flash-reference-to-video', 20],
    ['pixverse-v7-reference-to-video', 30], ['muse-video-2-video-edit', 34], ['magi-2.5-reference-to-video', 30],
]);
// GroAPI service.Magi25InputSeconds: each clip is 2–30 seconds; the lengths are added up, then rounded to the millisecond, 30 at most.
const toMilliseconds = (seconds) => Math.round(seconds * 1000) / 1000;
function magi25Seconds(clips) {
    const total = toMilliseconds(clips.reduce((a, b) => a + b, 0));
    if (!clips.every(seconds => seconds >= 2 && seconds <= 30) || total > 30) {
        fail('invalid_quote_parameter', 'MAGI-2.5 requires 2 to 30 seconds per reference video and at most 30 seconds in total.', 'input_seconds');
    }
    return total;
}
// Use the canonical route, not a documentation alias. Standard 2.5/2.6 accept up to ten clips.
export function seedanceVideoPolicy(model) {
    if (/^seedance-2\.0-(?:(?:fast|mini)-)?reference-to-video$/.test(model)) {
        return { limit: 15, maxItems: 3, edit: false };
    }
    if (/^seedance-2\.[56]-(?:flash-)?(?:reference-to-video|video-edit|video-extend)$/.test(model)) {
        return { limit: 30, maxItems: model.includes('-flash-') ? 5 : 10, edit: model.endsWith('video-edit') };
    }
    return undefined;
}
const isAsset = (url) => typeof url === 'string' && /^asset:\/\//i.test(url.trim());
export function multipleVideoLimit(model, input) {
    const videos = input.video_urls;
    if (!Array.isArray(videos) || videos.length <= 1)
        return undefined;
    return seedanceVideoPolicy(model)?.limit ?? multiVideoLimits.get(model);
}
// The gateway adds all measured input durations. For edits it also reserves output using the first
// video. A single media_seconds value cannot describe multiple videos. Asset URLs cannot be probed.
function seedanceClipSeconds(policy, videos, declared, pricing, media) {
    const { limit, maxItems, edit } = policy;
    if (videos.length > maxItems)
        fail('invalid_quote_parameter', 'Provide at most ' + maxItems + ' clips for this model.', 'video_urls');
    if (!declared.has('input_seconds') || (edit && (!declared.has('first_input_video_seconds') || !declared.has('duration_seconds')))) {
        fail('pricing_rules_unavailable', 'Refresh the pricing rules for the input videos.', 'input_seconds');
    }
    const clips = pricing.input_seconds;
    let total = limit, first = limit;
    if (clips !== undefined && videos.length > 1) {
        if (!Array.isArray(clips) || clips.length !== videos.length ||
            !clips.every((value, index) => typeof value === 'number' && Number.isFinite(value) && value >= (edit && index === 0 ? 4 : 2))) {
            fail('invalid_quote_parameter', 'Provide one exact duration per video_urls item in order. Clips must be at least 2 seconds, and the first video of an edit at least 4 seconds.', 'input_seconds');
        }
        if (media !== undefined)
            fail('conflicting_quote_parameter', 'Use the clip lengths without media_seconds.', 'media_seconds');
        const sum = clips.reduce((a, b) => a + b, 0);
        if (sum > limit)
            fail('invalid_quote_parameter', 'Input videos must total at most ' + limit + ' seconds.', 'input_seconds');
        if (edit && pricing.first_input_video_seconds !== undefined && Number(pricing.first_input_video_seconds) !== clips[0]) {
            fail('conflicting_quote_parameter', 'The first video length must match input_seconds[0]. Omit first_input_video_seconds.', 'first_input_video_seconds');
        }
        if (!videos.some(isAsset))
            total = sum;
        if (!isAsset(videos[0]))
            first = clips[0];
    }
    else if (Array.isArray(clips)) {
        fail('invalid_quote_parameter', 'Use a single duration for one clip.', 'input_seconds');
    }
    return { pricing: { ...pricing, input_seconds: total, ...(edit ? { first_input_video_seconds: first } : {}) }, media: undefined };
}
export function seedanceVideoReservation(model, input) {
    const videos = input.video_urls;
    if (Array.isArray(videos) && (videos.length > 1 || videos.some(isAsset)))
        return seedanceVideoPolicy(model);
    return undefined;
}
// GroAPI service.MuseVideo2BillableSegmentSeconds rounds each clip before summation.
function museClipSeconds(seconds) {
    const whole = Math.floor(seconds);
    return seconds - whole <= 0.1 + 1e-9 ? whole : Math.ceil(seconds);
}
function videoSeconds(model, input, declared, pricing, media) {
    const policy = seedanceVideoReservation(model, input);
    if (policy)
        return seedanceClipSeconds(policy, input.video_urls, declared, pricing, media);
    const limit = multipleVideoLimit(model, input);
    const clips = pricing.input_seconds;
    if (limit === undefined) {
        if (Array.isArray(clips))
            fail('invalid_quote_parameter', 'This input requires a single input_seconds value.', 'input_seconds');
        if ((model === 'kling-v4-reference-to-video' || model === 'kling-v4-flash-reference-to-video')
            && Array.isArray(input.video_urls) && input.video_urls.length === 1 && (media !== undefined || clips !== undefined)) {
            if (media !== undefined && clips !== undefined && Number(clips) !== media) {
                fail('conflicting_quote_parameter', 'input_seconds differs from media_seconds.', 'input_seconds');
            }
            const seconds = media ?? Number(clips), cap = multiVideoLimits.get(model);
            if (!Number.isFinite(seconds) || seconds < 3 - 0.05 || seconds > cap + 0.05) {
                fail('invalid_quote_parameter', 'Kling requires a clip between 3 and ' + cap + ' seconds.', 'input_seconds');
            }
            if (seconds > cap)
                return { pricing: { ...pricing, input_seconds: cap }, media: undefined };
        }
        if (model === 'magi-2.5-reference-to-video' && Array.isArray(input.video_urls) && input.video_urls.length === 1 && (media !== undefined || clips !== undefined)) {
            // Both values are checked as given: rounding must not turn 1.9999 or 30.0001 into an allowed length.
            const [seconds, repeated = seconds] = [media, clips].filter(value => value !== undefined).map(value => magi25Seconds([Number(value)]));
            if (repeated !== seconds)
                fail('conflicting_quote_parameter', 'input_seconds differs from media_seconds.', 'input_seconds');
            return { pricing: { ...pricing, input_seconds: seconds }, media: undefined };
        }
        if ((model === 'muse-video-2-video-edit' || model === 'muse-video-2-video-extend') && (media !== undefined || clips !== undefined)) {
            if (media !== undefined && clips !== undefined && Number(clips) !== media) {
                fail('conflicting_quote_parameter', 'input_seconds differs from media_seconds.', 'input_seconds');
            }
            const seconds = media ?? Number(clips);
            if (!Number.isFinite(seconds) || seconds < 4 || seconds > 30)
                fail('invalid_quote_parameter', 'Muse input must be 4–30 seconds.', 'media_seconds');
            const rounded = museClipSeconds(seconds);
            return clips === undefined ? { pricing, media: rounded } : { pricing: { ...pricing, input_seconds: rounded }, media: undefined };
        }
        return { pricing, media };
    }
    if (!declared.has('input_seconds'))
        fail('pricing_rules_unavailable', 'Refresh pricing to include all video clips.', 'input_seconds');
    const count = input.video_urls.length;
    if (count > 5 && model !== 'magi-2.5-reference-to-video')
        fail('invalid_quote_parameter', 'Provide at most five clips.', 'video_urls');
    if (clips === undefined)
        return { pricing: { ...pricing, input_seconds: limit }, media: undefined };
    if (!Array.isArray(clips) || clips.length !== count || !clips.every(s => typeof s === 'number' && Number.isFinite(s) && s > 0)) {
        fail('invalid_quote_parameter', 'Provide one duration in seconds per video_urls item, in order, as pricing_parameters.input_seconds, or omit it to reserve the maximum.', 'input_seconds');
    }
    if (media !== undefined)
        fail('conflicting_quote_parameter', 'Use the clip lengths without media_seconds.', 'media_seconds');
    if (model === 'magi-2.5-reference-to-video')
        return { pricing: { ...pricing, input_seconds: magi25Seconds(clips) }, media: undefined };
    const sum = clips.reduce((a, b) => a + b, 0);
    const muse = model === 'muse-video-2-video-edit';
    if (muse && (clips.some(s => s < 4) || sum > 30 + 1e-9))
        fail('invalid_quote_parameter', 'Muse clips must each be at least 4 seconds and total at most 30 seconds.', 'input_seconds');
    if (model.startsWith('kling-v4-')) {
        // The gateway tolerates 50 ms of container padding but never bills above the limit.
        if (clips.some(seconds => seconds < 3 - 0.05) || sum > limit + 0.05) {
            fail('invalid_quote_parameter', 'Kling requires at least 3 seconds per clip and a combined length of at most ' + limit + ' seconds.', 'input_seconds');
        }
        return { pricing: { ...pricing, input_seconds: Math.min(sum, limit) }, media: undefined };
    }
    const seconds = muse ? clips.reduce((a, b) => a + museClipSeconds(b), 0)
        : model === 'pixverse-v7-reference-to-video' ? Math.min(30, sum) : sum;
    return { pricing: { ...pricing, input_seconds: seconds }, media: undefined };
}
// The edit routes use -1 to select editing, with a separate first-video duration rule.
export function seedanceEditRoute(model) {
    return /^seedance-2\.[56]-(?:flash-)?video-edit$/.test(model);
}
export function automaticSeedance(model, duration) {
    return String(duration) === '-1'
        && /^seedance-2\.[56]-(?:flash-)?(?:(?:text|image|reference)-to-video|video-extend)$/.test(model);
}
/** The rule bills input video seconds and the model takes its videos in video_urls, but this input has none: a given length is not a video's. */
export function lacksInputVideo(declared, entry, input) {
    return declared.has('input_seconds') && !!entry.spec?.params.video_urls && !(Array.isArray(input.video_urls) && input.video_urls.length);
}
const KEEP_ONE_LENGTH = 'Remove pricing_parameters.output_seconds or set input.duration to a supported value';
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** Expected seconds are a length, so "5.0" is the default of 5, as 1.20.0 priced and approved it. */
const isDefaultLength = (length, seconds) => DECIMAL.test(String(seconds)) && compareDecimal(String(length), String(seconds)) === 0;
/**
 * skip_estimate submits without prepareQuoteParameters when no price can be read, so expected seconds for an omitted
 * duration are checked here against the documented default. Where only the price rules name a default, they cannot be
 * checked and are refused. A default of 0, -1 or "auto" is not a length and refuses nothing. index names a batch item.
 */
export function checkExpectedSeconds(entry, input, pricingParameters = {}, index) {
    const duration = entry.spec?.params.duration, seconds = pricingParameters.output_seconds;
    if (!duration || input.duration !== undefined || seconds === undefined)
        return;
    if (duration.default !== undefined && (!(Number(duration.default) > 0) || isDefaultLength(duration.default, seconds)))
        return;
    const error = new QuoteError('conflicting_quote_parameter', `${duration.default !== undefined ? `This model defaults to ${duration.default} seconds.`
        : 'The default duration of this model could not be read, so pricing_parameters.output_seconds could not be checked.'} ${KEEP_ONE_LENGTH}, then try again.`, 'output_seconds');
    throw index === undefined ? error : quoteErrorAt(error, index);
}
/**
 * For a call that ends because its prices could not be read: what checkExpectedSeconds would refuse once they can be, so
 * the error names it now. Only a documented default confirms it, and a cancelled call gets nothing to correct.
 */
export function expectedSecondsCorrection(entry, inputs, pricingParameters, batch = false) {
    if (entry.spec?.params.duration?.default === undefined || currentRequestCredentials()?.http?.signal?.aborted)
        return undefined;
    try {
        inputs.forEach((input, index) => checkExpectedSeconds(entry, input, pricingParameters, batch ? index : undefined));
        return undefined;
    }
    catch (error) {
        return error.message;
    }
}
/**
 * Map only declared billing parameters. Prompts and asset URLs stay in generation input. defaultLength false leaves an
 * omitted duration as 1.20.0 did: only explicitPricingParameters asks for that.
 */
export function prepareQuoteParameters(rule, entry, input, pricingParameters = {}, mediaSeconds, allowMissingUsage = false, defaultLength = true) {
    const declared = new Map((rule.parameters ?? []).map(p => [p.name, p]));
    for (const name of Object.keys(pricingParameters))
        if (!declared.has(name)) {
            fail('unsupported_quote_parameter', `The pricing policy does not declare parameter ${name}.`, name);
        }
    const parameters = {};
    const searches = searchUsage(entry, input);
    // Midjourney documents speed and upscale type inside model_params. A setting is read there only where the
    // documentation puts it, so another model's model_params never changes its price.
    const nestedSpec = entry.spec?.params.model_params?.properties ?? {};
    const nestedInput = input.model_params && typeof input.model_params === 'object' && !Array.isArray(input.model_params)
        ? input.model_params : {};
    const documented = (key) => entry.spec?.params[key] ?? nestedSpec[key];
    const given = (key) => input[key] !== undefined ? input[key] : nestedSpec[key] ? nestedInput[key] : undefined;
    const model = entry.id ?? '';
    // Another input_seconds stays in conflict with media_seconds below, so the lower of the two never becomes the price.
    if (lacksInputVideo(declared, entry, input) && !Number(pricingParameters.input_seconds ?? 0))
        mediaSeconds = undefined;
    if (/^seedance-2\.6-(?:flash-)?(?:(?:text|image|reference)-to-video|video-edit|video-extend)$/.test(model)
        && input.content_filter === false && !declared.has('content_filter')) {
        fail('pricing_rules_unavailable', 'Refresh pricing to include the content filter setting.', 'content_filter');
    }
    const video = videoSeconds(model, input, declared, pricingParameters, mediaSeconds);
    pricingParameters = video.pricing;
    mediaSeconds = video.media;
    const kling = /^kling-v4-(?:flash-)?(?:text-to-video|image-to-video|reference-to-video|video-edit)$|^kling-v4\.5-preview-(?:text-to-video|image-to-video)$/.test(model);
    const auto = kling && input.duration === 'auto';
    if (auto && !model.endsWith('video-edit') && !declared.has('duration_auto')) {
        fail('pricing_rules_unavailable', 'Refresh pricing to quote automatic duration.', 'duration');
    }
    const smartSeedance = automaticSeedance(model, input.duration);
    const hasSmartVideo = smartSeedance && Array.isArray(input.video_urls) && input.video_urls.length > 0;
    if (smartSeedance && (!declared.has('duration') || !declared.has('duration_seconds') || (hasSmartVideo && !declared.has('input_seconds')))) {
        fail('pricing_rules_unavailable', 'Refresh the Seedance rules to include automatic duration and video inputs.', 'duration');
    }
    const editRoute = seedanceEditRoute(model);
    if (editRoute && ['input_seconds', 'first_input_video_seconds', 'duration_seconds'].some(name => !declared.has(name))) {
        fail('pricing_rules_unavailable', 'Refresh the Seedance editing rules to include the first video duration.', 'first_input_video_seconds');
    }
    const hasEditReferences = kling && model.endsWith('video-edit') && Array.isArray(input.reference_video_urls) && input.reference_video_urls.length > 0;
    if (hasEditReferences && !declared.has('reference_video_seconds')) {
        fail('pricing_rules_unavailable', 'Refresh pricing to include the reference videos.', 'reference_video_urls');
    }
    const usage = (key) => isUsageParameter(model, key);
    for (const [name, p] of declared) {
        const search = searches.find(item => item.parameter === name);
        // A declared duration and duration_seconds have different meanings (smart duration).
        // A Seedance 2.5 or 2.6 video edit's duration=-1 is an operation setting, never expected output seconds.
        const expectedEditDuration = name === 'duration_seconds' && (isSeedanceEdit(entry) || editRoute);
        const generationNames = [name, ...(aliases[name] ?? []).filter(alias => !declared.has(alias) && !(expectedEditDuration && alias === 'duration'))];
        // A documented word for the rule's own default (Kling 4.0 edit duration "auto") prices as that default.
        const asRule = (value) => (auto && !model.endsWith('video-edit') && name === 'duration_seconds' && value === 'auto') || isRuleDefaultWord(model, name, value)
            ? p.default ?? value : value;
        const supplied = generationNames.map(given).filter(value => value !== undefined).map(asRule);
        if (supplied.some(value => String(value) !== String(supplied[0]))) {
            fail('conflicting_quote_parameter', `Conflicting generation values for ${name}.`, name);
        }
        let value = supplied[0];
        // Whose value this is, so a rejection below can say so (never the value itself): see QuoteValueOrigin.
        let origin;
        if (value !== undefined) {
            const key = generationNames.find(k => given(k) !== undefined);
            origin = asRule(given(key)) !== given(key) ? 'service' : documentedLimits(documented(key)) ? 'documented' : 'caller';
        }
        const fill = (candidate, from) => {
            if (value === undefined && candidate !== undefined)
                [value, origin] = [candidate, from];
        };
        // A promptless Midjourney V7 edit runs and bills as fast whatever speed was requested.
        if (kling && name === 'duration_auto')
            fill(auto, 'service');
        if (kling && name === 'reference_video_seconds' && !hasEditReferences)
            fill(0, 'service');
        if (value === undefined && name === 'prompt_present')
            fill(typeof input.prompt === 'string' && effectiveMjV7EditPrompt(input.prompt) !== '', 'service');
        // Some rule parameters come from differently named request fields, as the gateway pre-deducts them.
        if (value === undefined)
            fill(derivedQuoteParameter(model, name, input, nestedInput), 'service');
        if (value === undefined && name === 'input_images') {
            if (Array.isArray(input.image_urls))
                fill(input.image_urls.length, 'caller');
            else if (typeof input.image_url === 'string')
                fill(1, 'caller');
            else
                fill(0, 'caller');
        }
        // Expected usage cannot change settings or references the model will actually receive.
        if (value === undefined && pricingParameters[name] !== undefined && !usage(name)
            && generationNames.some(key => documented(key) !== undefined)) {
            fill(asRule(generationNames.map(key => documented(key)?.default).find(v => v !== undefined) ?? p.default), 'service');
        }
        // The gateway fills an omitted duration with the model's default, so expected seconds never replace it.
        const omitted = defaultLength && name === 'output_seconds' && value === undefined ? documented('duration') : undefined;
        const defaultSeconds = omitted && Number(omitted.default ?? p.default) > 0 ? omitted.default ?? p.default : undefined;
        fill(defaultSeconds, 'service');
        if (pricingParameters[name] !== undefined) {
            if (value !== undefined && !(defaultSeconds !== undefined ? isDefaultLength(value, pricingParameters[name])
                : String(value) === String(pricingParameters[name]))) {
                fail('conflicting_quote_parameter', defaultSeconds !== undefined
                    ? `This model defaults to ${defaultSeconds} seconds. ${KEEP_ONE_LENGTH}, then estimate again.`
                    : `Pricing parameter ${name} differs from the generation input.`, name);
            }
            // Repeating a generation value or default keeps where it came from; only a value nothing else gave is the caller's.
            if (value === undefined)
                origin = 'caller';
            value = pricingParameters[name];
        }
        if (name === 'input_seconds' && value !== undefined && mediaSeconds !== undefined
            && String(value) !== String(mediaSeconds)) {
            fail('conflicting_quote_parameter', 'input_seconds differs from media_seconds.', name);
        }
        // media_seconds describes measured input length, never an unknown generated output.
        if (value === undefined && name === 'input_seconds' && mediaSeconds !== undefined)
            fill(mediaSeconds, 'caller');
        if (value === undefined && name === 'first_input_video_seconds' && mediaSeconds !== undefined
            && !(editRoute && Array.isArray(input.video_urls) && input.video_urls.length > 1))
            fill(mediaSeconds, 'caller');
        if (smartSeedance && name === 'duration_seconds')
            fill(30, 'service');
        if (smartSeedance && name === 'input_seconds') {
            // The gateway bills at least the output length for a video input. The non-video multiplier differs.
            fill(hasSmartVideo ? 30 : 0, 'service');
            if ((Number(value) > 0) !== hasSmartVideo) {
                fail('conflicting_quote_parameter', 'Input seconds must match the presence of input videos.', name);
            }
        }
        if (value === undefined && ['output_seconds', 'duration_seconds'].includes(name) && mediaSeconds !== undefined && entry.spec && !entry.spec.params.duration && !declared.has('duration') && entry.spec?.constraints?.outputDuration !== 'unknown')
            fill(mediaSeconds, 'caller');
        if (value === undefined && name === 'duration_seconds' && declared.has('duration') && String(input.duration ?? pricingParameters.duration ?? entry.spec?.params.duration?.default ?? declared.get('duration')?.default) === '-1') {
            if (allowMissingUsage)
                continue;
            fail('quote_usage_required', 'Provide expected generated duration_seconds for automatic duration in pricing_parameters.', name);
        }
        if (value === undefined && ['duration_seconds', 'output_seconds'].includes(name) && entry.spec?.constraints?.outputDuration === 'unknown') {
            if (allowMissingUsage)
                continue;
            fail('quote_usage_required', `Provide expected generated ${name} in pricing_parameters.`, name);
        }
        if (hasEditReferences && name === 'reference_video_seconds' && !(Number(value) > 0)) {
            if (value === undefined && allowMissingUsage)
                continue;
            fail('quote_usage_required', 'Provide total reference video seconds separately in pricing_parameters.reference_video_seconds.', name);
        }
        if (value === undefined && !usage(name)) {
            const defaults = generationNames.map(key => documented(key)?.default).filter(v => v !== undefined).map(asRule);
            fill(defaults[0], 'service');
        }
        const references = Array.isArray(input.video_urls) && input.video_urls.length > 0
            || typeof input.video_url === 'string' && input.video_url.trim().length > 0
            || typeof input.source_task_id === 'string' && input.source_task_id.trim().length > 0;
        // Zero is an illustration for enabled search, never measured usage or an execution limit.
        // The rules evaluator separately records the missing actual/expected search count.
        if (value === undefined && search?.enabled && allowMissingUsage)
            fill('0', 'service');
        if (value === undefined && usage(name) && (p.required || references || /tokens$/.test(name) || search?.enabled || (name === 'search_count' && input.web_search === true) || p.default === undefined)) {
            if (allowMissingUsage)
                continue;
            fail('quote_usage_required', `Provide measured or expected usage for ${name} in pricing_parameters.`, name);
        }
        if (value === undefined)
            fill(CONSERVATIVE_QUOTE_PARAMETERS[`${model.toLowerCase()} ${name}`]?.value, 'service');
        if (value === undefined)
            fill(p.default, 'service');
        if (value === undefined) {
            if (p.required)
                fail('quote_parameter_required', `Pricing parameter ${name} is required.`, name);
            continue;
        }
        const reject = (problem, check) => fail('invalid_quote_parameter', `Pricing parameter ${name} ${problem}`, name, origin, check);
        if (!['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
            reject('must be a finite scalar.', 'scalar');
        }
        if (typeof value === 'string' && value.length > 128)
            reject('is too long.', 'length');
        if (p.type === 'integer' || p.type === 'decimal') {
            if (typeof value === 'number' && String(value).includes('e')) {
                const negative = value < 0, [mantissa, exponent] = String(Math.abs(value)).split('e');
                const [whole, part = ''] = mantissa.split('.'), digits = whole + part, point = whole.length + Number(exponent);
                value = (negative ? '-' : '') + (point <= 0 ? '0.' + '0'.repeat(-point) + digits
                    : point >= digits.length ? digits + '0'.repeat(point - digits.length) : digits.slice(0, point) + '.' + digits.slice(point));
                if (String(value).length > 128)
                    reject('is too long.', 'length');
            }
            if (typeof value === 'boolean' || !DECIMAL.test(String(value))
                || (p.type === 'integer' && !/^-?(?:0|[1-9]\d*)$/.test(String(value)))) {
                reject(`must be ${p.type}.`, 'type');
            }
            if ((p.minimum !== undefined && compareDecimal(String(value), p.minimum) < 0)
                || (p.maximum !== undefined && compareDecimal(String(value), p.maximum) > 0)) {
                reject('is outside the published range.', 'range');
            }
        }
        else if (p.type === 'boolean' && typeof value !== 'boolean') {
            reject('must be boolean.', 'boolean');
        }
        // Published enums may spell numbers as strings ("5") while the generation input carries a number (5);
        // lookup expressions compare by text, so the allowed-value check does the same.
        const allowed = p.values ?? p.enum;
        if (allowed && !allowed.some(candidate => String(candidate) === String(value)))
            reject('is not an allowed value.', 'enum');
        if (search && !search.enabled
            && compareDecimal(String(value), '0') !== 0) {
            fail('conflicting_quote_parameter', `${name} must be zero when ${search.input_parameter} is not enabled.`, name);
        }
        parameters[name] = value;
    }
    if (editRoute) {
        const first = Number(parameters.first_input_video_seconds), total = Number(parameters.input_seconds);
        const single = Array.isArray(input.video_urls) && input.video_urls.length === 1;
        if (total === 0 || first > total || (single && first > 0 && first < total)) {
            fail('conflicting_quote_parameter', 'Use the exact length of the first clip and the combined length of all input videos.', 'first_input_video_seconds');
        }
    }
    return parameters;
}
function decimalFraction(value) {
    const negative = value.startsWith('-');
    const [mantissa, exponent = '0'] = (negative ? value.slice(1) : value).toLowerCase().split('e');
    const [whole, part = ''] = mantissa.split('.');
    const scale = part.length - Number(exponent);
    const numerator = (negative ? -1n : 1n) * BigInt(whole + part);
    return scale >= 0 ? [numerator, 10n ** BigInt(scale)] : [numerator * 10n ** BigInt(-scale), 1n];
}
export function compareDecimal(left, right) {
    const [l, ld] = decimalFraction(left), [r, rd] = decimalFraction(right);
    return l * rd < r * ld ? -1 : l * rd > r * ld ? 1 : 0;
}
export function validateAccountQuote(raw, request, now = Date.now()) {
    const parsed = AccountQuoteSchema.safeParse(raw);
    if (!parsed.success)
        fail('invalid_account_quote', 'The account quote response is incomplete or invalid.');
    const quote = parsed.data;
    if (quote.model_id !== request.model_id || quote.operation !== request.operation)
        fail('mismatched_account_quote', 'The account quote belongs to a different model or operation.');
    if (Date.parse(quote.expires_at) <= now)
        fail('expired_account_quote', 'The account quote has expired. Request a fresh quote.');
    if (!/^\d+$/.test(quote.amounts.uc) || !Number.isSafeInteger(Number(quote.amounts.uc))
        || compareDecimal(quote.amount, quote.amounts.usd) !== 0)
        fail('invalid_account_quote', 'The account quote has inconsistent amounts.');
    let total = 0n;
    const ids = new Set();
    for (const item of quote.components) {
        if (ids.has(item.id) || !/^\d+$/.test(item.subtotal_amounts.uc)
            || compareDecimal(item.subtotal, item.subtotal_amounts.usd) !== 0
            || compareDecimal(item.unit_price, item.unit_price_amounts.usd) !== 0) {
            fail('invalid_account_quote', 'The account quote component amounts are inconsistent.');
        }
        ids.add(item.id);
        total += BigInt(item.subtotal_amounts.uc);
    }
    if (total !== BigInt(quote.amounts.uc))
        fail('invalid_account_quote', 'The account quote components do not sum to its total.');
    return quote;
}
export async function createAccountQuote(config, entry, input, options = {}) {
    const { body } = await getPricingRules({ model: entry.id.toLowerCase(), view: 'full' }, { fresh: true });
    const rule = 'model' in body ? body.model : body.models[0];
    if (!rule || rule.modality !== entry.kind || rule.policy_source !== 'published' || rule.pricing_status !== 'available') {
        fail('account_quote_unavailable', 'This model has no available published media pricing policy.');
    }
    const parameters = prepareQuoteParameters(rule, entry, input, options.pricingParameters, options.mediaSeconds);
    const request = { model_id: rule.model_id, operation: rule.operation, parameters, expected_usage: {} };
    const quote = validateAccountQuote(await requestAccountQuote(config, request), request);
    if (quote.policy_version !== rule.policy_version || quote.policy_checksum !== rule.policy_checksum
        || quote.product_id !== rule.product_id || quote.settlement_basis !== rule.settlement_basis) {
        fail('quote_policy_changed', 'The published policy changed while quoting. Request another quote.');
    }
    for (const component of quote.components) {
        const policyComponent = rule.components.find(item => item.id === component.id);
        if (!policyComponent || policyComponent.role !== component.role || policyComponent.unit !== component.unit
            || ![policyComponent.sku_id, ...policyComponent.tiers.map(item => item.sku_id)].includes(component.sku_id)) {
            fail('mismatched_account_quote', 'The account quote components do not match the published policy.');
        }
    }
    const approval = { quote, parameters,
        request_hash: quoteRequestHash(entry.id, input, options.mediaSeconds, options.pricingParameters) };
    return { quote, approval, estimate: accountCostEstimate(quote) };
}
export function accountCostEstimate(quote) {
    return { status: 'estimated', min_usd: Number(quote.amount), max_usd: Number(quote.amount),
        min_credits: Number(quote.amounts.credits), max_credits: Number(quote.amounts.credits),
        basis: ['Authenticated account Quote using the published policy.'], possible_extras: [],
        notes: [quote.settlement_basis === 'request_only'
                ? 'Estimated for the requested settings; the task reports the final charge when it finishes.'
                : 'Final cost depends on actual billed usage and may differ from this estimate.'] };
}
export function checkApprovedAccountQuote(approval, model, input, mediaSeconds, pricingParameters, cap) {
    const quote = validateAccountQuote(approval.quote, { model_id: model.toLowerCase(), operation: approval.quote.operation });
    if (approval.request_hash !== quoteRequestHash(model, input, mediaSeconds, pricingParameters)) {
        fail('quote_input_changed', 'The generation input differs from the approved account quote. Request a new quote.');
    }
    if (cap !== undefined && compareDecimal(quote.amount, String(cap)) > 0)
        fail('cost_exceeds_cap', 'The account estimate exceeds max_cost_usd.');
    return quote;
}
