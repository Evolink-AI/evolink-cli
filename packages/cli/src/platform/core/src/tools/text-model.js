// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { currentRequestCredentials } from '../request-context.js';
import { trackedLink } from '../services/utm.js';
import { failure } from './shared.js';
/** Only suggest models already visible to this request. A hint is not an alias or an access grant. */
export function textModelHint(catalog, query) {
    const name = query?.trim().toLowerCase();
    if (!name || !catalog.textModels)
        return;
    const exact = catalog.textModels.find(row => row.id.toLowerCase() === name);
    const matches = exact ? [exact] : catalog.textModels.filter(row => row.aliases.some(alias => alias.toLowerCase() === name)
        || (row.id === 'gemini-helium' && /^(?:helium|gemini[- ](?:4[- ])?helium)$/.test(name)));
    if (matches.length !== 1 || !/^[a-z0-9][a-z0-9._-]*$/i.test(matches[0].id))
        return;
    const id = matches[0].id;
    const pricing = currentRequestCredentials()?.http?.client === 'cli'
        ? 'evolink models pricing --model ' + id : 'get_pricing_rules with model "' + id + '"';
    return { model_id: id, modality: 'text', guidance: id + ' is a text model. This tool supports images, video and audio. '
            + 'Use ' + pricing + ' for rates. If no pricing rule is available, check ' + trackedLink('https://evolink.ai/pricing', 'pricing') + ' for this model. '
            + 'Use a compatible EvoLink text API for generation.' };
}
export function textModelRefusal(catalog, model) {
    const hint = textModelHint(catalog, model);
    if (hint)
        return failure(hint.guidance, {
            error: { category: 'invalid_request', param: 'model', code: 'text_model_requires_text_api' },
            text_model: hint, charged: 'no',
        });
}
