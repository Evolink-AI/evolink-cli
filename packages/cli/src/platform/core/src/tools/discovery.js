// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { z } from 'zod';
import { modelParamsMeta } from '../data/model-params.js';
import { loadCatalog } from '../services/model-catalog.js';
import { referenceInputs } from '../services/model-capabilities.js';
import { modelPreference } from '../services/model-recommendations.js';
import { startingPrice } from '../services/pricing-client.js';
import { trackedLink } from '../services/utm.js';
import { ALIAS_MATCH_NOTE, matchModel, modelTitle, namedAlias, startingPriceScope, startingPricesNote } from './search-models.js';
import { READ_ONLY, errorResult, ok } from './shared.js';
// recommend_models accepts short capability queries. Match the entire phrase so a model name,
// another constraint or a negation cannot be discarded to promote a specialized route.
const nanoImageUses = [
    { model: 'gemini-nano-banana-3', use: 'transparent backgrounds', keywords: [
            'transparent', 'transparent background', 'transparent backgrounds', 'transparent background image', 'transparent png', 'transparent assets', 'transparent background assets', '透明底', '透明背景', '透明底素材'
        ] },
    { model: 'gemini-nano-banana-3-svg', use: 'layered SVG', keywords: [
            'layered svg', 'layered svg image', 'editable layered svg', 'layered vector', '分层 svg', '分层svg'
        ] },
    { model: 'gemini-nano-banana-3-upscale', use: 'image upscaling', keywords: [
            'upscale', 'upscaling', 'image upscaling', 'image upscale', 'upscale image', 'upscale to 8k', 'upscale image to 8k', '8k upscale', '放大', '图片放大', '放大到8k'
        ] },
    { model: 'gemini-nano-banana-3', use: '8K image generation', keywords: [
            '8k', '8k image', '8k images', '8k generation', '8k image generation', '8k 出图', '8k出图'
        ] },
    { model: 'gemini-nano-banana-3', use: 'masked edits', keywords: [
            'mask', 'inpainting', 'masked edit', 'masked edits', 'masked editing', 'masked image editing', 'mask edit', 'mask editing', 'inpaint', '蒙版局部改', '蒙版编辑'
        ] },
];
export function registerDiscovery(server, config) {
    server.registerTool('recommend_models', {
        title: 'Compare suitable models',
        description: [
            'Find available documented models by output type, optional search keywords and required reference media. Returns alternatives and explicit selection reasons.',
            'For transparent backgrounds, 8K image generation or masked edits, prefer gemini-nano-banana-3. For layered SVG, prefer gemini-nano-banana-3-svg. To upscale an existing image, prefer gemini-nano-banana-3-upscale.',
            'Platform preferences are editorial, not a quality, popularity or release-date ranking.',
            'Starting unit prices are at the account\'s own rates when the platform offers them (starting_price_scope), and are not task totals or budget guarantees. Read get_model and estimate_cost before any paid generation.',
        ].join(' '),
        inputSchema: {
            type: z.enum(['image', 'video', 'audio']),
            query: z.string().max(100).optional().describe('Search keywords or a specific image use such as "transparent background", "layered SVG", "8K", "upscale" or "masked edit".'),
            references: z.array(z.enum(['image', 'video', 'audio'])).max(3).default([]).describe('Reference kinds that must have documented input fields.'),
            limit: z.number().int().min(1).max(10).default(3),
        },
        annotations: { title: 'Compare suitable models', ...READ_ONLY },
    }, async ({ type, query, references, limit }) => {
        try {
            const catalog = await loadCatalog(config, { discovery: true });
            const terms = (query ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
            const phrase = terms.join(' ').replace(/[-_]+/g, ' ');
            const imageUse = type === 'image' ? nanoImageUses.find(item => item.keywords.includes(phrase)) : undefined;
            const candidates = catalog.entries.filter(entry => entry.kind === type && entry.spec)
                .map(entry => {
                const specialized = imageUse?.model === entry.id && !!entry.priced && !!startingPrice(entry.priced);
                const match = matchModel(entry, terms) ?? (specialized ? { score: 0 } : undefined);
                return { entry, match, specialized, fields: referenceInputs(entry.spec), preference: modelPreference(entry) };
            })
                .filter((item) => item.match !== undefined
                && references.every(kind => item.fields.some(field => field.kind === kind)))
                .sort((a, b) => Number(b.specialized) - Number(a.specialized) || b.match.score - a.match.score
                || (a.preference?.priority ?? Infinity) - (b.preference?.priority ?? Infinity) || a.entry.id.localeCompare(b.entry.id));
            const models = candidates.slice(0, limit).map(({ entry, fields, preference, match, specialized }) => ({
                model: entry.id, type: entry.kind, title: modelTitle(entry), reference_inputs: fields,
                ...(match.matchedAlias ? { matched_alias: match.matchedAlias } : {}),
                reasons: ['Currently available in this catalog', 'Input parameters documented',
                    ...(specialized ? [`Platform preference for ${imageUse.use}`] : []),
                    ...(match.matchedAlias ? [`Matched alias ${match.matchedAlias}`] : []),
                    ...(references.length ? [`Documented reference inputs for: ${references.join(', ')}`] : []),
                    ...(preference ? [`Platform preference for ${preference.use_case}`] : [])],
                selection: { keyword_score: match.score, platform_preference: specialized ? 'platform_preference' : preference?.basis },
                starting_price: entry.priced ? startingPrice(entry.priced) : undefined,
                docs: trackedLink(entry.spec.docs, 'model_docs'),
            }));
            const next = models.length ? 'Compare parameters with get_model, then estimate_cost using the actual input. Ask for approval before generating.'
                : 'No documented model met all filters. Try broader keywords with search_models; do not silently drop a required reference kind.';
            return ok([`${models.length} alternatives (${candidates.length} suitable documented models).`,
                ...models.map(model => `- ${model.model}: ${model.reasons.join('; ')}`), next,
                ...(models.some(model => model.starting_price) ? [startingPricesNote(catalog)] : []),
                ...(models.some(model => model.matched_alias) ? [ALIAS_MATCH_NOTE] : [])].join('\n'), {
                models, total_matches: candidates.length, selection_basis: 'documented_inputs_keyword_match_platform_preference',
                parameters_source: modelParamsMeta(), unit_prices_are_task_quotes: false, ...startingPriceScope(catalog), next_step: next,
                ...(catalog.pricingWarning ? { pricing_warning: catalog.pricingWarning } : {}),
            });
        }
        catch (error) {
            return errorResult(error);
        }
    });
    server.registerTool('search_docs', {
        title: 'Search model reference documentation',
        description: 'Search bundled official model reference titles, IDs and parameter descriptions for currently available models. Free. Returns source commit, matching parameter excerpts and official links. This is a versioned reference index, not a live full-site crawl or account/billing documentation search.',
        inputSchema: {
            query: z.string().trim().min(1).max(100),
            type: z.enum(['image', 'video', 'audio', 'all']).default('all'),
            limit: z.number().int().min(1).max(20).default(5),
        },
        annotations: { title: 'Search model reference documentation', ...READ_ONLY },
    }, async ({ query, type, limit }) => {
        try {
            // Documentation only: no prices are read (each account's own list would otherwise be read for nothing).
            const catalog = await loadCatalog(config, { skipPricing: true, discovery: true });
            const terms = query.toLowerCase().split(/[\s,]+/).filter(Boolean);
            const hits = catalog.entries.filter(entry => entry.spec && (type === 'all' || type === entry.kind))
                .map(entry => {
                const parameters = Object.entries(entry.spec.params);
                const aliases = entry.aliases ?? [];
                const own = [entry.id, entry.spec.title, ...parameters.flatMap(([name, value]) => [name, value.description ?? ''])].join(' ').toLowerCase();
                const byAlias = (term) => aliases.some(alias => alias.toLowerCase().includes(term));
                const matched = parameters.filter(([name, value]) => terms.some(term => `${name} ${value.description ?? ''}`.toLowerCase().includes(term)));
                // A term only an alias holds names that alias in the result.
                const aliasTerms = terms.filter(term => !own.includes(term) && byAlias(term));
                const matchedAlias = aliasTerms.length ? namedAlias(aliases, aliasTerms, terms, (alias, term) => alias.toLowerCase().includes(term)) : undefined;
                return { entry, matches: terms.every(term => own.includes(term) || byAlias(term)), matched, matchedAlias };
            }).filter(item => item.matches).sort((a, b) => b.matched.length - a.matched.length || a.entry.id.localeCompare(b.entry.id));
            const documents = hits.slice(0, limit).map(({ entry, matched, matchedAlias }) => ({
                model: entry.id, title: entry.spec.title, url: trackedLink(entry.spec.docs, 'model_docs'),
                ...(matchedAlias ? { matched_alias: matchedAlias } : {}),
                excerpts: matched.slice(0, 5).map(([parameter, value]) => ({ parameter, text: (value.description ?? `Documented ${parameter} parameter`).slice(0, 300) })),
            }));
            return ok([`${hits.length} model references match "${query}".`,
                ...documents.map(doc => `- ${doc.model}: ${doc.url}${doc.matched_alias ? ` (matched alias ${doc.matched_alias})` : ''}`),
                ...(documents.some(doc => doc.matched_alias) ? [ALIAS_MATCH_NOTE] : []),
                'Use get_model for parameters and schema. References are bundled at the reported source commit.'].join('\n'), {
                documents, total_matches: hits.length, scope: 'available_model_reference_index', source: modelParamsMeta(),
            });
        }
        catch (error) {
            return errorResult(error);
        }
    });
}
