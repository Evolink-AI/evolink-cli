// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { z } from 'zod';
import { loadCatalog } from '../services/model-catalog.js';
import { textModelHint } from './text-model.js';
import { formatPrice, startingPrice } from '../services/pricing-client.js';
import { trackedLink } from '../services/utm.js';
import { MODEL_SELECTION_GUIDANCE, modelPreference } from '../services/model-recommendations.js';
import { referenceInputs } from '../services/model-capabilities.js';
import { READ_ONLY, errorResult, ok } from './shared.js';
// Assistant-facing text is English by default; a catalog name in Chinese, Japanese or Korean is left out and the ID shown.
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const english = (text) => text && !CJK.test(text) ? text : undefined;
export function modelTitle(entry) {
    const title = entry.spec?.title?.replace(/\s+(interface|api)$/i, '').trim();
    return title || english(entry.title) || english(entry.priced?.description?.slice(0, 120)) || undefined;
}
/**
 * The alias a result names when some search terms matched only an alias (not the ID, title or description): the alias
 * holding the most of the query's terms, then the shortest, then the first published.
 */
export function namedAlias(aliases, aliasTerms, terms, holds) {
    let best;
    for (const alias of aliases) {
        if (!aliasTerms.some(term => holds(alias, term)))
            continue;
        const hits = terms.filter(term => holds(alias, term)).length;
        if (!best || hits > best.hits || hits === best.hits && alias.length < best.alias.length)
            best = { alias, hits };
    }
    return best?.alias;
}
/** Said with results found by an alias. */
export const ALIAS_MATCH_NOTE = 'A model marked "matched alias" was found by that alias, such as a former ID; the alias still works, and the model\'s own ID is the one shown and submitted.';
/** Search punctuation is ignored inside model names: wan-3, wan3.0 and wan_3 find the same models. */
const squash = (value) => value.toLowerCase().replace(/[.\-_\s]/g, '');
/**
 * Every term must appear somewhere; matches in the model ID count most. `matchedAlias` names the alias a term matched
 * when nothing else held it, so a result found by an older name (a model's former ID) says so.
 */
export function matchModel(entry, terms) {
    if (terms.length === 0)
        return { score: 0 };
    const id = entry.id.toLowerCase();
    const aliases = entry.aliases ?? [];
    const haystack = [id, modelTitle(entry), entry.priced?.description, entry.priced?.vendor, entry.kind]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    let total = 0;
    const aliasTerms = [];
    for (const term of terms) {
        const normalized = term.replace(/[.\-_]/g, '');
        if (id === term)
            total += 10;
        else if (id.startsWith(term))
            total += 6;
        else if (id.includes(term))
            total += 4;
        else if (normalized && squash(id).includes(normalized))
            total += 3;
        else if (normalized && aliases.some(alias => squash(alias).includes(normalized))) {
            total += 3;
            // A term the title or description also holds is not found by the alias alone.
            if (!haystack.includes(term))
                aliasTerms.push(normalized);
        }
        else if (haystack.includes(term))
            total += 1;
        else
            return undefined;
    }
    const matchedAlias = aliasTerms.length
        ? namedAlias(aliases, aliasTerms, terms.map(term => term.replace(/[.\-_]/g, '')).filter(Boolean), (alias, term) => squash(alias).includes(term))
        : undefined;
    return { score: total, ...(matchedAlias ? { matchedAlias } : {}) };
}
export function scoreModel(entry, terms) {
    return matchModel(entry, terms)?.score;
}
/** Whose rates a catalog's starting prices are, for search and recommendation results. */
export function startingPriceScope(catalog) {
    return { starting_price_scope: catalog.pricingScope ?? 'public_default',
        ...(catalog.accountPricing ? { account_pricing: catalog.accountPricing } : {}) };
}
/** The sentence that says whose rates the starting prices are. */
export function startingPricesNote(catalog) {
    if (catalog.pricingScope === 'account')
        return 'Starting prices are your account\'s own rates.';
    if (catalog.accountPricing === 'unavailable')
        return 'Your account\'s own prices could not be read just now, so starting prices are public default rates; get_model and estimate_cost read your account\'s rates again.';
    return 'Starting prices are public default rates; get_model and estimate_cost use your account\'s rates when the platform offers them.';
}
export function registerSearchModels(server, config) {
    server.registerTool('search_models', {
        title: 'Search models',
        description: [
            'Find EvoLink image, video and audio models by type and keywords. Free.',
            'Returns model IDs with a starting price, at the rates of the signed-in or API-key account when the platform offers them (starting_price_scope: account), otherwise at public default rates; call get_model for a model\'s parameters and full pricing before generating.',
            'Prices are in USD (68 credits ≈ $1).',
            MODEL_SELECTION_GUIDANCE,
        ].join(' '),
        inputSchema: {
            type: z.enum(['image', 'video', 'audio', 'all']).default('all').describe('Kind of output to look for.'),
            query: z.string().max(100).optional().describe('Keywords, e.g. "seedance", "image-to-video", "kling", "music".'),
            limit: z.number().int().min(1).max(50).default(20).describe('Maximum number of models to return (1–50, default 20).'),
            page: z.number().int().min(1).max(100_000).default(1).describe('Page number for this search (default 1); live availability may change between pages.'),
        },
        annotations: { title: 'Search models', ...READ_ONLY },
    }, async ({ type, query, limit, page }) => {
        try {
            const catalog = await loadCatalog(config, { discovery: true });
            const terms = (query ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
            const matches = catalog.entries
                .filter(entry => type === 'all' || entry.kind === type)
                .map(entry => ({ entry, match: matchModel(entry, terms), start: entry.priced ? startingPrice(entry.priced) : undefined, preference: modelPreference(entry) }))
                .filter((item) => item.match !== undefined)
                .sort((a, b) => b.match.score - a.match.score || Number(!!b.start) - Number(!!a.start)
                || (a.preference?.priority ?? Infinity) - (b.preference?.priority ?? Infinity)
                || a.entry.id.localeCompare(b.entry.id));
            const shown = matches.slice((page - 1) * limit, page * limit);
            const models = shown.map(({ entry, match, start, preference }) => ({
                id: entry.id,
                aliases: entry.aliases,
                ...(match.matchedAlias ? { matched_alias: match.matchedAlias } : {}),
                type: entry.kind,
                title: modelTitle(entry),
                from_usd: start?.min_usd,
                from_unit: start?.unit,
                parameters_documented: !!entry.spec,
                reference_inputs: referenceInputs(entry.spec),
                docs: entry.spec ? trackedLink(entry.spec.docs, 'model_docs') : undefined,
                ...(preference ? { recommendation: { basis: preference.basis, family: preference.family, use_case: preference.use_case } } : {}),
            }));
            const lines = [
                `${matches.length} model${matches.length === 1 ? '' : 's'} match${terms.length ? ` "${query}"` : ''}${type !== 'all' ? ` (${type})` : ''}${matches.length > shown.length ? `; showing ${shown.length}` : ''}:`,
                ...shown.map(({ entry, match, start, preference }) => {
                    const parts = [`- ${entry.id} [${entry.kind}]`];
                    const title = modelTitle(entry);
                    if (title)
                        parts.push(title);
                    parts.push(start ? `from ${formatPrice(start)}` : 'pricing data unavailable in this catalog');
                    if (match.matchedAlias)
                        parts.push(`matched alias ${match.matchedAlias}`);
                    if (!entry.spec)
                        parts.push('parameters not documented');
                    if (preference)
                        parts.push(`platform preference for ${preference.use_case}`);
                    return parts.join(' · ');
                }),
            ];
            const textOnly = matches.length === 0 ? textModelHint(catalog, query) : undefined;
            if (matches.length === 0)
                lines.push(textOnly?.guidance ?? 'No model matched. Try fewer or broader keywords, or type "all".');
            else
                lines.push('', `Next: compare suitable models with get_model. Keyword relevance comes first; platform preferences break ties after price availability. Search order is not a quality or popularity ranking, and a unit starting price is not the task total. ${startingPricesNote(catalog)}`);
            if (shown.some(item => item.match.matchedAlias))
                lines.push(ALIAS_MATCH_NOTE);
            if (catalog.pricingWarning)
                lines.push(`Note: ${catalog.pricingWarning}`);
            return ok(lines.join('\n'), {
                models,
                total_matches: matches.length,
                ...(textOnly ? { text_model: textOnly } : {}),
                page, page_size: limit, next_page: page * limit < matches.length ? page + 1 : null,
                availability_source: 'live_catalog_and_health', ordering: 'keyword_relevance_then_price_availability_then_platform_preference_then_id',
                ...startingPriceScope(catalog),
                ...(catalog.pricingWarning ? { pricing_warning: catalog.pricingWarning } : {}),
            });
        }
        catch (error) {
            return errorResult(error);
        }
    });
}
