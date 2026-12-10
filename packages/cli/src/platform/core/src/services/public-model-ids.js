// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
/**
 * Public model IDs. A catalog model can publish, as one of its aliases, the ID customers are asked to use (EvoLink AI
 * Music: `evolink-ai-music-v6-beta` for the catalog model `suno-v6`). The tools show, quote and submit that ID, and the
 * gateway answers with the ID it was sent; availability, health and pricing rules stay keyed by the catalog's own
 * model_id, and the old names stay usable as aliases. The gateway recognizes these IDs by the same prefix (GroAPI
 * common/model_alias.go).
 */
export const PUBLIC_ID_PREFIXES = ['evolink-ai-music-'];
export const isPublicId = (name) => PUBLIC_ID_PREFIXES.some(prefix => name.toLowerCase().startsWith(prefix));
/** The public ID a catalog model publishes as an alias, or undefined when it has none or its model_id already is one. */
export function publicIdOf(model) {
    return isPublicId(model.model_id) ? undefined : model.aliases.find(isPublicId);
}
/** The name the platform's availability, health and pricing rules use for an entry: its catalog model_id. */
export function catalogIdOf(entry) {
    return entry.catalogId ?? entry.id;
}
/**
 * An entry's rule in a list of pricing rules: the row whose model_id is the entry's catalog model_id or its ID;
 * otherwise the one row that publishes either name as an alias. A name that several rows publish matches none here
 * (the single-model read resolves it), never the first in list order.
 */
export function findRule(rules, entry) {
    const names = [catalogIdOf(entry), entry.id].map(name => name.trim().toLowerCase());
    for (const name of names) {
        const exact = rules.find(rule => rule.model_id.toLowerCase() === name);
        if (exact)
            return exact;
    }
    const aliased = rules.filter(rule => rule.aliases?.some(alias => names.includes(alias.toLowerCase())));
    return aliased.length === 1 ? aliased[0] : undefined;
}
/**
 * Whether a rule read for an entry is the entry's own: its model_id is the entry's catalog model_id, or its ID (a
 * single-model read by a public ID answers with that ID). Rules of any other model are never used for its price.
 */
export function ruleIsFor(rule, entry) {
    const id = rule.model_id.toLowerCase();
    return id === catalogIdOf(entry).toLowerCase() || id === entry.id.toLowerCase();
}
