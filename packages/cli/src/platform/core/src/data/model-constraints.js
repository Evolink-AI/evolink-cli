// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { searchUsage } from '../services/search-usage.js';
/** Reviewed structured supplements for constraints still described only in OpenAPI prose.
 * Sources: GroAPI unified_videos_validation.go / common/gpt_image2_token.go,
 * and mintlify-docs en/api-manual/audio-series/doubao-seed-audio/*.json.
 * Kept outside generated data so rebuilding the docs index cannot erase them.
 */
export function withModelConstraints(model) {
    const searches = searchUsage({ id: model.model, kind: model.kind, spec: model }, {});
    if (searches.length) {
        const nested = model.params.model_params?.properties;
        for (const search of searches) {
            const key = search.role;
            if (nested?.[key])
                nested[key] = { ...nested[key], default: false,
                    description: `${nested[key].description ?? ''} Defaults to false. When enabled, actual searches are billed separately; one task may perform multiple searches.`.trim() };
        }
        // Default examples must not opt the caller into search. Keep explicit search examples in the docs.
        if (model.example?.model_params && typeof model.example.model_params === 'object') {
            const params = { ...model.example.model_params };
            delete params.web_search;
            delete params.image_search;
            if (Array.isArray(params.tools)) {
                params.tools = params.tools.filter(tool => !(tool && typeof tool === 'object' && tool.type === 'web_search'));
                if (!params.tools.length)
                    delete params.tools;
            }
            model.example = { ...model.example };
            if (Object.keys(params).length)
                model.example.model_params = params;
            else
                delete model.example.model_params;
        }
    }
    if (/^wan3\.0-(?:prime-)?(?:text-to-video|image-to-video|reference-video)$/.test(model.model)) {
        model.params.duration = { ...model.params.duration, anyOf: [
                { type: 'integer', minimum: 2, maximum: 30 }, { type: 'integer', enum: [-1] },
            ] };
        const properties = model.inputSchema?.schema.properties;
        if (properties)
            properties.duration = { type: 'integer', anyOf: model.params.duration.anyOf, description: model.params.duration.description, default: model.params.duration.default };
    }
    // fb5616c5, nanobanana-3-image-generate.json: dependentSchemas.mask_url.
    // The mask takes one of the 14 input slots. The first reference is the image to edit.
    // Keep the previously published input for existing callers. It is not a price selector on this route.
    if (model.model === 'nano-banana-2-beta' && !model.params.model_params) {
        const thinking = { type: 'string', enum: ['auto', 'min', 'high'], description: 'Accepted for compatibility and ignored. It does not affect the result or price.' };
        model.params.model_params = { type: 'object', properties: { thinking_level: thinking } };
        const properties = model.inputSchema?.schema.properties;
        if (properties)
            properties.model_params = model.params.model_params;
    }
    // keep_ratio belongs to legacy model names. The request always uses the resolved Mini ID.
    if (model.model === 'seedance-2.0-mini-text-to-video' || model.model === 'seedance-2.0-mini-image-to-video') {
        const ratio = model.params.aspect_ratio;
        if (ratio?.enum) {
            ratio.enum = ratio.enum.filter(value => value !== 'keep_ratio');
            ratio.description = 'Output aspect ratio. Use adaptive to let the model choose.';
            const schema = model.inputSchema?.schema;
            const properties = schema?.properties;
            if (properties?.aspect_ratio)
                Object.assign(properties.aspect_ratio, { enum: ratio.enum, description: ratio.description });
        }
    }
    if (model.model === 'gemini-nano-banana-3') {
        model.conditions = [...(model.conditions ?? []), { if: { required: ['mask_url'] },
                then: { required: ['image_urls'], properties: { image_urls: { type: 'array', minItems: 1, maxItems: 13 } } } }];
    }
    if (/^seedance-2\.6-(?:text-to-video|image-to-video|reference-to-video|video-extend)$/.test(model.model)) {
        model.params.duration = { ...model.params.duration, anyOf: [{ type: 'integer', enum: [-1] }, { type: 'integer', minimum: 4, maximum: 30 }] };
    }
    if (model.model === 'kling-v4.5-preview-draft-to-video') {
        model.constraints = { ...model.constraints, outputDuration: 'unknown' };
    }
    if (/^kling-v4-(?:flash-)?reference-to-video$/.test(model.model)) {
        model.conditions = [...(model.conditions ?? []), { if: { required: ['keep_original_sound'], properties: { keep_original_sound: { enum: [true] } } },
                then: { required: ['video_urls'], properties: { video_urls: { type: 'array', minItems: 1 } } } }];
    }
    // The four standard Kling 4.0 OpenAPI pages at fb5616c5 document these two fields.
    // Other inputs still follow the version recorded in the model's original snapshot.
    if (/^kling-v4-(text-to-video|image-to-video|reference-to-video|video-edit)$/.test(model.model)) {
        const quality = { ...model.params.quality, enum: ['720p', '1080p', '4k'],
            description: 'Output resolution. Choose 720p, 1080p or 4k.' };
        const dynamicRange = { type: 'string', enum: ['sdr', 'hdr'], default: 'sdr',
            description: 'Output dynamic range. HDR requires 1080p or 4k. The default resolution is 720p.' };
        const hdr = { if: { required: ['dynamic_range'], properties: { dynamic_range: { enum: ['hdr'] } } },
            then: { required: ['quality'], properties: { quality: { enum: ['1080p', '4k'] } } } };
        model.params.quality = quality;
        model.params.dynamic_range = dynamicRange;
        model.conditions = [...(model.conditions ?? []), hdr];
        const schema = model.inputSchema?.schema;
        if (schema?.properties) {
            Object.assign(schema.properties, { quality, dynamic_range: dynamicRange });
            schema.allOf = [...(Array.isArray(schema.allOf) ? schema.allOf : []), hdr];
        }
    }
    // The simplified mixed union would otherwise accept any string in place of "auto".
    if (/^kling-v4-(?:flash-)?(?:text-to-video|image-to-video|reference-to-video|video-edit)$|^kling-v4\.5-preview-(?:text-to-video|image-to-video)$/.test(model.model)) {
        const duration = model.params.duration;
        const anyOf = [{ type: 'integer', minimum: 3, maximum: duration.maximum }, { type: 'string', enum: ['auto'] }];
        model.params.duration = { ...duration, anyOf };
        const properties = model.inputSchema?.schema.properties;
        if (properties)
            properties.duration = { anyOf, description: duration.description, default: duration.default };
    }
    if (['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2-beta'].includes(model.model)) {
        model.constraints = { ...model.constraints, imageSize: {
                param: 'size', allowed: ['auto', '1:1', '1:2', '2:1', '1:3', '3:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '9:21', '21:9'],
                allowPixels: model.model !== 'gpt-image-2-beta', step: 16, minEdge: 16, maxEdge: 3840,
                minPixels: 655360, maxPixels: 8294400, maxRatio: 3,
                ...(model.model === 'gpt-image-2-beta' ? { ratioResolution: '1K' } : {}),
                // GPT Image 2.6 GIF (unified_images_gpt_image26.go): size is each frame's, auto or pixels, never a ratio.
                ...(model.model.startsWith('gpt-image-2.6') ? { frames: { outputFormat: 'gif', step: 16, minEdge: 16, maxEdge: 3840 } } : {}),
            } };
        const properties = model.inputSchema?.schema.properties;
        if (properties)
            properties.size = { type: 'string', anyOf: [
                    { enum: model.constraints.imageSize.allowed },
                    ...(model.constraints.imageSize.allowPixels ? [{ pattern: '^\\d+[x×]\\d+$' }] : []),
                ], default: model.params.size?.default, description: model.params.size?.description, 'x-evolink-image-size': model.constraints.imageSize };
    }
    if (model.model === 'doubao-seed-audio-1-0') {
        model.constraints = { ...model.constraints, outputDuration: 'unknown', mutuallyExclusive: [['audio_references', 'image_urls']] };
        if (model.inputSchema)
            model.inputSchema.schema['x-evolink-mutually-exclusive'] = model.constraints.mutuallyExclusive;
    }
    return model;
}
