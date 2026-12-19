// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
// Rule parameters the gateway derives from differently named request fields. Each mapping mirrors the gateway's
// pre-deduction code (GroAPI feat/task-microservice-split); without it the published default quotes the cheaper case.
const proTiers = { '1K': '1K', '1.5K': '1.5K', '2K': '2K' };
const proTier = (value) => typeof value === 'string' ? proTiers[value.trim().toUpperCase()] : undefined;
// service/multi_sku_billing_service.go seedDreamProOutputTierThresholdPixels. Every 1K and 1.5K ratio preset is
// below it and every 2K preset above it, so a ratio follows quality.
const SEEDREAM_PRO_2K_PIXELS = 2_610_000;
// ResolveSeedDreamProOutput uses two tiers. Seedream 5.5 has its own upper tier below.
function seedreamProTier(input) {
    const size = typeof input.size === 'string' ? input.size.trim() : '';
    if (size === '' || size === 'auto' || size.includes(':'))
        return proTier(input.quality) ?? '1K';
    const named = proTier(size);
    if (named)
        return named;
    const pixels = /^(\d+)\s*x\s*(\d+)$/.exec(size.toLowerCase().replace(/\u00d7/g, 'x'));
    return pixels && Number(pixels[1]) * Number(pixels[2]) > SEEDREAM_PRO_2K_PIXELS ? '2K' : '1K';
}
// Only ordinary Seedream 5.5 uses the 3K presets and the third pixel tier.
// The gateway gives a named or explicit pixel size precedence over quality.
const seedream55Ratios = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '9:21']);
export function seedream55Tier(input) {
    const size = typeof input.size === 'string' ? input.size.trim().toUpperCase() : input.size ?? '';
    if (typeof size !== 'string')
        return undefined;
    if (size === '' || size === 'AUTO' || seedream55Ratios.has(size)) {
        const quality = typeof input.quality === 'string' ? input.quality.trim().toUpperCase() : input.quality;
        if (quality === '3K')
            return '3k';
        // The gateway trims ratios and normalizes AUTO only in its 3K preprocessor.
        if (typeof input.size === 'string' && input.size !== '' && input.size !== 'auto' && !seedream55Ratios.has(input.size))
            return undefined;
        if (quality && !proTier(quality))
            return undefined;
        return quality === '2K' ? '2k' : 'standard';
    }
    if (size === '3K')
        return '3k';
    if (proTier(size))
        return size === '2K' ? '2k' : 'standard';
    const match = /^(\d+)\s*[X×]\s*(\d+)$/.exec(size);
    if (!match)
        return undefined;
    const width = Number(match[1]), height = Number(match[2]), pixels = width * height;
    if (width <= 14 || height <= 14 || pixels < 921_600 || pixels > 8_294_400 || width > 16 * height || height > 16 * width)
        return undefined;
    return pixels > 4_624_220 ? '3k' : pixels > SEEDREAM_PRO_2K_PIXELS ? '2k' : 'standard';
}
/**
 * service/seedream_55.go EstimateSeedDream55LayerizePreBilling: a Seedream 5.5 layer split reserves one input image and
 * n layers (2–100; 30 when n is not given, or 0 as NormalizeSeedDream55LayerizeMaxImages reads it), every layer at the
 * 2K price, since how many it makes is known only afterwards.
 */
const SEEDREAM_55_DEFAULT_LAYERS = 30;
const layerCount = (input) => input.n === undefined || input.n === null || input.n === 0
    ? SEEDREAM_55_DEFAULT_LAYERS : input.n;
/** service/minimax_h3_models.go MiniMaxH3CountInputImages: first frame, last frame and references all count. */
function inputImageCount(input) {
    const filled = (value) => typeof value === 'string' && value.trim() !== '';
    return ['image_start', 'image_end'].filter(key => filled(input[key])).length
        + (Array.isArray(input.image_urls) ? input.image_urls.filter(filled).length : 0);
}
const derived = {
    'doubao-seedream-5.0-pro output_images_2k': input => seedreamProTier(input) === '2K' ? 1 : 0,
    'doubao-seedream-5.0-pro output_images_standard': input => seedreamProTier(input) === '2K' ? 0 : 1,
    'doubao-seedream-5.5 output_images_3k': input => seedream55Tier(input) === '3k' ? 1 : 0,
    'doubao-seedream-5.5 output_images_2k': input => seedream55Tier(input) === '2k' ? 1 : 0,
    'doubao-seedream-5.5 output_images_standard': input => seedream55Tier(input) === 'standard' ? 1 : 0,
    // Nano Banana 3 bills a mask as one more input image alongside the references.
    'gemini-nano-banana-3 input_images': input => typeof input.mask_url === 'string' && input.mask_url.trim()
        ? (Array.isArray(input.image_urls) ? input.image_urls.length : 0) + 1 : undefined,
    'doubao-seedream-5.5-layerize input_images': () => 1,
    'doubao-seedream-5.5-layerize output_images_2k': layerCount,
    'doubao-seedream-5.5-layerize output_images_standard': () => 0,
    'minimax-h3-reference-to-video image_count': inputImageCount,
    'minimax-h3-max-reference-to-video image_count': inputImageCount,
    // service/tencent_video_upscale.go: the output keeps the source frame rate up to max_fps (120 when unset),
    // so only a 30 fps cap fixes the price tier before the source is measured.
    'tencent-video-upscale output_fps': (_input, modelParams) => String(modelParams.max_fps).trim() === '30' ? 30 : undefined,
};
/** Keys ("model parameter") the generation input decides; a different pricing_parameters value conflicts. */
export const DERIVED_QUOTE_PARAMETERS = new Set(Object.keys(derived));
export function derivedQuoteParameter(model, name, input, modelParams) {
    return derived[`${model.toLowerCase()} ${name}`]?.(input, modelParams);
}
/** Settings the generation input cannot carry: without measured usage the higher-priced value is quoted. */
export const CONSERVATIVE_QUOTE_PARAMETERS = {
    // controller/unified_videos.go rejects content_filter on a draft conversion; the draft's own setting is kept.
    'seedance-2.5-draft-to-video content_filter': { value: false,
        note: 'Assumes the source draft was generated without the content filter (10% more); if it kept the default content_filter=true, pass pricing_parameters.content_filter=true.' },
};
/**
 * A documented setting value that stands for the rule's own default. Kling 4.0 and 4.0 Flash video edit document
 * duration "auto" (as long as the input video); their rules read duration_seconds 0 as the input length.
 */
const RULE_DEFAULT_WORDS = { 'kling-v4-video-edit duration_seconds': 'auto', 'kling-v4-flash-video-edit duration_seconds': 'auto' };
export function isRuleDefaultWord(model, name, value) {
    const word = RULE_DEFAULT_WORDS[`${model.toLowerCase()} ${name}`];
    return word !== undefined && typeof value === 'string' && value.trim().toLowerCase() === word;
}
/** Usage the request cannot state: quoting it needs pricing_parameters unless a mapping above fixes it. */
export function derivedUsage(model, name) {
    return model.toLowerCase() === 'tencent-video-upscale' && name === 'output_fps'
        || /^kling-v4-(?:flash-)?video-edit$/.test(model) && name === 'reference_video_seconds';
}
