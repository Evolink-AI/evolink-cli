// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { findModelParams } from '../data/model-params.js';
import { currentRequestCredentials } from '../request-context.js';
import { getAvailableModelIds } from './api-client.js';
import { currentModels } from './catalog-client.js';
import { closestMatches } from './param-validator.js';
import { getPricingRules } from './pricing-rules-client.js';
import { accountPricingStatus, accountRulesAccess, readAccountRulesFirst } from './pricing-rules-estimate.js';
import { catalogIdOf, findRule, publicIdOf } from './public-model-ids.js';
function isMediaKind(value) {
    return value === 'image' || value === 'video' || value === 'audio';
}
/** A model's unit prices as its rules give them: the catalog's public default ones, or one account's own. */
export function pricedFromRule(entry, rule) {
    return { id: entry.id, kind: entry.kind, pricingIncomplete: rule.pricing_status !== 'available',
        prices: rule.components.map(c => ({ sku_id: c.sku_id, name: c.id,
            unit: c.unit.includes('token') ? c.unit : c.unit.includes('second') ? 'second' : c.unit.includes('image') ? 'image' : c.unit,
            min_usd: Number(c.rate.usd), max_usd: Number(c.rate.usd), min_charge_usd: Number(c.minimum_charge.usd),
            role: c.unit.includes('token') ? 'token' : c.role.includes('output') || c.role === 'request' || c.role === 'output' ? 'output' : 'add_on' })) };
}
/** Live available IDs are authoritative; their published aliases join documentation and prices. */
export async function loadCatalog(config, pricingOptions = {}) {
    const live = await currentModels();
    // /v1/models is credential-specific. OAuth currently allows only media/task/credit
    // routes, so its catalog uses public health (enabled abilities/channels), not a rejected call.
    let allowed;
    if (config && !currentRequestCredentials()?.serviceChannel) {
        allowed = new Set((await getAvailableModelIds(config)).map(id => id.toLowerCase()));
    }
    const entries = new Map();
    for (const model of live.models) {
        // Availability and health are keyed by the catalog model_id, whatever ID the model is shown under.
        if (model.lifecycle === 'retired' || !live.available.has(model.model_id.toLowerCase()))
            continue;
        // A model that publishes a public ID is shown, documented and submitted under it; its catalog model_id joins the aliases.
        const publicId = publicIdOf(model);
        const id = publicId ?? model.model_id;
        const aliases = publicId ? [model.model_id, ...model.aliases.filter(alias => alias !== publicId)] : model.aliases;
        const names = [id, ...aliases];
        if (allowed && !names.some(name => allowed.has(name.toLowerCase())))
            continue;
        const spec = names.map(findModelParams).find(Boolean);
        const kind = model.capabilities.find(isMediaKind);
        if (!kind || (spec && spec.kind !== kind))
            continue;
        const protocol = { image: 'openai-images', video: 'evolink-video-generations', audio: 'openai-audio' }[kind];
        if (!spec && !model.protocols.includes(protocol))
            continue;
        entries.set(model.model_id, { id, ...(publicId ? { catalogId: model.model_id } : {}), kind, aliases, title: model.display_name,
            ...(spec ? { spec: { ...spec, model: id } } : {}) });
    }
    if (pricingOptions.skipPricing)
        return { entries: [...entries.values()] };
    let pricingWarning;
    let priced = {};
    try {
        // Signed in (or with an API key), the list is read at the account's own prices first; when the platform does not
        // serve them, or they cannot be read just now, the public default list is used and accountPricing says why.
        const account = accountRulesAccess(config);
        const { body, accountFallback } = await readAccountRulesFirst(account, from => getPricingRules({ view: 'full' }, { fresh: pricingOptions.fresh, ...(from ? { account: from } : {}) }));
        const rules = 'models' in body ? body.models : [body.model];
        const { account_pricing: accountPricing } = accountPricingStatus(account, body.meta.price_scope, accountFallback);
        priced = { pricingScope: body.meta.price_scope, rules, ...(accountPricing ? { accountPricing } : {}) };
        // Rules left out of the list only matter here when they belong to a model this catalog shows.
        const rejected = new Set(('models' in body ? body.rejected_models ?? [] : []).map(id => id.toLowerCase()));
        const unreadable = [];
        for (const entry of entries.values()) {
            // Rows are keyed by the catalog model_id and list its published aliases, the public ID among them.
            const rule = findRule(rules, entry);
            if (!rule) {
                if (rejected.has(catalogIdOf(entry).toLowerCase()) || rejected.has(entry.id.toLowerCase()))
                    unreadable.push(entry.id);
                continue;
            }
            entry.priced = pricedFromRule(entry, rule);
        }
        if (unreadable.length > 0) {
            pricingWarning = `Prices for ${unreadable.length} listed model${unreadable.length === 1 ? ' are' : 's are'} unavailable right now because their published pricing rules could not be read: ${unreadable.slice(0, 10).join(', ')}${unreadable.length > 10 ? `, and ${unreadable.length - 10} more` : ''}. Other prices are unaffected.`;
        }
    }
    catch (error) {
        pricingWarning = `Prices are unavailable right now (${error instanceof Error ? error.message : 'unknown error'}).`;
    }
    return { entries: [...entries.values()], pricingWarning, ...priced };
}
export function findEntry(catalog, id) {
    const lower = id.trim().toLowerCase();
    return catalog.entries.find(entry => entry.id.toLowerCase() === lower)
        ?? catalog.entries.find(entry => entry.aliases?.some(alias => alias.toLowerCase() === lower));
}
/**
 * A model asked for by one of its aliases (a former ID, or the catalog model_id behind a public ID): the line a result
 * starts with, as get_pricing_rules says it, and the name as asked. Undefined when the model's own ID was asked for.
 */
export function aliasResolution(requested, entry) {
    const asked = requested.trim();
    if (asked.toLowerCase() === entry.id.toLowerCase())
        return undefined;
    return { line: `Requested model ${asked} resolves to ${entry.id} through a published alias.`, requested_model: asked };
}
export function suggestModels(catalog, id, kind) {
    const pool = catalog.entries.filter(entry => !kind || entry.kind === kind).map(entry => entry.id);
    return closestMatches(id, pool, 5);
}
/** Looks a model up for one request; prices are best effort. */
export async function resolveModel(id, config, pricingOptions = {}) {
    const catalog = await loadCatalog(config, pricingOptions);
    const entry = findEntry(catalog, id);
    return { catalog, entry };
}
