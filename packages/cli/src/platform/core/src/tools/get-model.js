// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { z } from 'zod';
import { modelParamsMeta } from '../data/model-params.js';
import { ambiguousModels, aliasResolution, pricedFromRule, resolveModel, suggestModels } from '../services/model-catalog.js';
import { billedByMediaLength, formatPrice } from '../services/pricing-client.js';
import { getPricingRules } from '../services/pricing-rules-client.js';
import { accountRulesAccess, billingUsageHelp, tokenReferenceHelp } from '../services/pricing-rules-estimate.js';
import { formatUsd } from '../services/error-handler.js';
import { trackedLink } from '../services/utm.js';
import { READ_ONLY, errorResult, failure, ok } from './shared.js';
import { textModelRefusal } from './text-model.js';
import { modelTitle } from './search-models.js';
import { referenceInputs } from '../services/model-capabilities.js';
import { seedanceInputRules } from '../services/seedance-input.js';
import { conditionText, shapeText } from '../services/param-validator.js';
import { catalogIdOf, findRule } from '../services/public-model-ids.js';
function value(v) {
    return JSON.stringify(v);
}
export function describeParam(name, spec, indent = '') {
    const facts = [spec.type, spec.required ? 'required' : undefined].filter(Boolean);
    const details = [];
    if (spec.enum?.length)
        details.push(`one of ${spec.enum.map(value).join(', ')}`);
    if (spec.default !== undefined)
        details.push(`default ${value(spec.default)}`);
    if (spec.minimum !== undefined || spec.maximum !== undefined)
        details.push(`range ${spec.minimum ?? '…'}–${spec.maximum ?? '…'}`);
    if (spec.minItems !== undefined || spec.maxItems !== undefined)
        details.push(`${spec.minItems ?? 0}–${spec.maxItems ?? '…'} items`);
    if (spec.maxLength !== undefined)
        details.push(`up to ${spec.maxLength} characters`);
    if (spec.items?.enum?.length)
        details.push(`each one of ${spec.items.enum.map(value).join(', ')}`);
    if (spec.anyOf?.length)
        details.push(`one of ${spec.anyOf.map(option => option.enum ? option.enum.join(', ') : `${option.minimum ?? '…'}–${option.maximum ?? '…'}`).join(' or ')}`);
    const head = `${indent}- ${name}${facts.length ? ` (${facts.join(', ')})` : ''}${details.length ? `: ${details.join('; ')}` : ''}`;
    const lines = [spec.description ? `${head} — ${spec.description}` : head];
    for (const [child, childSpec] of Object.entries(spec.properties ?? spec.items?.properties ?? {})) {
        lines.push(...describeParam(child, childSpec, `${indent}  `));
    }
    return lines;
}
/**
 * The rules name the usage a total needs. With the account's own rule (`own`) its rates are named; otherwise the
 * catalog's own list (the account's prices or the public default ones, as the catalog says) is used, so get_model asks
 * the platform for nothing more; without it, estimate_cost still reports missing usage itself.
 */
function billingUsage(entry, catalog, own) {
    const rule = own ?? (catalog.rules ? findRule(catalog.rules, entry) : undefined);
    const ruleScope = own ? 'account' : catalog.pricingScope ?? 'public_default';
    return rule?.policy_source === 'published' && rule.pricing_status === 'available'
        ? { usage: billingUsageHelp(rule, entry, ruleScope), reference: tokenReferenceHelp(rule, entry, ruleScope) } : { usage: [] };
}
/**
 * The rule and unit prices this request's own account is billed for the model, when it carries a credential and the
 * platform offers account prices; otherwise nothing, and the catalog's public default prices are shown.
 */
async function accountPrices(config, entry) {
    const account = accountRulesAccess(config);
    if (!account)
        return undefined;
    try {
        // Rules are read by the catalog model_id, as every estimate reads them.
        const { body } = await getPricingRules({ model: catalogIdOf(entry).toLowerCase(), view: 'full' }, { reuseUntilFresh: true, account });
        return 'model' in body ? { priced: pricedFromRule(entry, body.model), rule: body.model } : undefined;
    }
    catch {
        return undefined;
    }
}
function priceLine(price) {
    const minimum = price.min_charge_usd !== undefined ? ` (minimum $${formatUsd(price.min_charge_usd)} per task)` : '';
    const factors = price.multipliers ? ` (resolution factors ${Object.entries(price.multipliers).map(([k, v]) => `${k} ×${v}`).join(', ')})` : '';
    return `${price.name}: ${formatPrice(price)}${minimum}${factors}`;
}
export function registerGetModel(server, config) {
    server.registerTool('get_model', {
        title: 'Get model parameters and pricing',
        description: [
            'Show what one model accepts and what it costs: every input parameter (required, allowed values, ranges, defaults), the published prices and an example input. Free.',
            'Prices are the rates of the signed-in or API-key account when the platform offers them (pricing_scope: account), otherwise public default rates (pricing_scope: public_default).',
            'Read this before calling generate_image, generate_video or generate_audio, and quote the price to the user.',
        ].join(' '),
        inputSchema: {
            model: z.string().min(1).max(128).describe('Model ID from search_models, e.g. "seedance-2.0-text-to-video".'),
        },
        annotations: { title: 'Get model parameters and pricing', ...READ_ONLY },
    }, async ({ model }) => {
        try {
            const { catalog, entry } = await resolveModel(model, config, { discovery: true });
            if (!entry) {
                const matches = ambiguousModels(catalog, model);
                if (matches.length)
                    return failure('This alias matches multiple models. Choose a specific model ID from ' + matches.join(', ') + '. Nothing was submitted or charged.', { error: { category: 'invalid_request', param: 'model' }, suggestions: matches, charged: 'no' });
                const textOnly = textModelRefusal(catalog, model);
                if (textOnly)
                    return textOnly;
                const suggestions = suggestModels(catalog, model);
                return failure(`Unknown model "${model}".${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''} Use search_models to find model IDs.`, { error: { category: 'not_found', param: 'model' }, suggestions });
            }
            const { spec } = entry;
            const own = await accountPrices(config, entry);
            const priced = own?.priced ?? entry.priced;
            const modelRules = seedanceInputRules(entry);
            const title = modelTitle(entry);
            const alias = aliasResolution(model, entry);
            const lines = [...(alias ? [alias.line] : []), `${entry.id} (${entry.kind})${title ? ` — ${title}` : ''}`, `Generate with: generate_${entry.kind}`];
            const structured = {
                model: entry.id,
                ...(alias ? { requested_model: alias.requested_model } : {}),
                type: entry.kind,
                tool: `generate_${entry.kind}`,
            };
            if (spec) {
                const docs = trackedLink(spec.docs, 'model_docs');
                lines.push(`Docs: ${docs}`, '', 'Input parameters (pass them in input):');
                const names = Object.keys(spec.params).sort((a, b) => Number(!!spec.params[b].required) - Number(!!spec.params[a].required));
                for (const name of names)
                    lines.push(...describeParam(name, spec.params[name]));
                if (spec.example)
                    lines.push('', `Example input: ${JSON.stringify(spec.example)}`);
                if (spec.constraints?.mutuallyExclusive)
                    lines.push(...spec.constraints.mutuallyExclusive.map(group => `Input constraint: ${group.join(' and ')} are mutually exclusive.`));
                if (spec.requestShapes?.length)
                    lines.push(`Request shapes (pass exactly one): ${spec.requestShapes.map((shape, index) => `${index + 1}) ${shapeText(shape)}`).join('; ')}.`);
                for (const condition of spec.conditions ?? [])
                    lines.push(`Input condition: when ${conditionText(condition.if)}, then ${conditionText(condition.then)}.`);
                const sizeRule = spec.constraints?.imageSize;
                if (sizeRule)
                    lines.push(sizeRule.allowPixels
                        ? `Pixel size constraint: edges ${sizeRule.minEdge}–${sizeRule.maxEdge}, divisible by ${sizeRule.step}; ${sizeRule.minPixels}–${sizeRule.maxPixels} total pixels; aspect ratio at most ${sizeRule.maxRatio}:1.`
                        : `Size constraint: only auto or the documented ratios; explicit pixels are not supported. Ratio resolution: ${sizeRule.ratioResolution}.`);
                Object.assign(structured, {
                    endpoint: spec.path,
                    docs,
                    required: spec.required,
                    parameters: spec.params,
                    ...(spec.requestShapes ? { request_shapes: spec.requestShapes } : {}),
                    ...(spec.conditions ? { input_conditions: spec.conditions } : {}),
                    constraints: spec.constraints,
                    example_input: spec.example,
                    parameters_source: modelParamsMeta(entry.id),
                    input_schema: modelRules && spec.inputSchema ? { ...spec.inputSchema.schema, 'x-evolink-model-rules': modelRules } : spec.inputSchema?.schema,
                    ...(modelRules ? { model_input_rules: modelRules } : {}),
                    response_schema: spec.responseSchema?.schema,
                    schema_info: {
                        dialect: spec.inputSchema?.dialect,
                        unresolved_input_refs: spec.inputSchema?.unresolved_refs,
                        unresolved_response_refs: spec.responseSchema?.unresolved_refs,
                        response_scope: 'generation_submission_response_not_final_task_result',
                        omitted_fields: { input: ['model', 'callback_url'], response: ['task_info.can_cancel'] },
                        additional_runtime_constraints: spec.constraints,
                        source: modelParamsMeta(entry.id),
                        validation_scope: 'documented_schema_plus_runtime_constraints',
                        runtime_constraints_source: 'reviewed_gateway_supplements',
                    },
                    reference_inputs: referenceInputs(spec),
                });
                lines.push('Schemas are versioned official OpenAPI references. response_schema describes submission, not necessarily the final task output. Apply the additional runtime constraints above.');
                // Seedance 2.5 Flash has no draft mode: its rules are the blocking checks alone.
                if (modelRules)
                    lines.push(`Model-specific rules: ${modelRules.conditional_defaults ? 'draft=true uses quality=480p when omitted and rejects another quality' : modelRules.blocking.join('; ')}. These rules apply only to this resolved model and generation endpoint.`, ...(modelRules.search_usage ? [modelRules.search_usage] : []), ...(modelRules.duration_usage ? [modelRules.duration_usage] : []));
            }
            else {
                lines.push('', 'Parameters for this model are not documented here; the gateway checks the input when you submit.');
            }
            // The account's own rule when it was read; otherwise whatever the catalog's prices are (its list may be the
            // account's own too).
            const scope = own ? 'account' : catalog.pricingScope ?? 'public_default';
            lines.push('', `${scope === 'account' ? 'Your account\'s' : 'Public default'} component base prices (USD; 68 credits ≈ $1). Tiers, quantities and minimum charges affect totals; use estimate_cost with the actual input.`);
            structured.pricing_source = 'pricing_rules';
            structured.pricing_scope = scope;
            if (priced && priced.prices.length > 0) {
                const groups = [['output', 'Main charge'], ['add_on', 'Extra charges'], ['token', 'Usage-based']];
                for (const [role, label] of groups) {
                    const prices = priced.prices.filter(price => price.role === role);
                    if (prices.length === 0)
                        continue;
                    lines.push(`${label}:`);
                    for (const price of prices)
                        lines.push(`- ${priceLine(price)}`);
                }
                if (billedByMediaLength(priced, spec)) {
                    lines.push(spec?.constraints?.outputDuration === 'unknown'
                        ? 'This model bills the generated audio duration, which is unknown before it runs. There is no input.duration. media_seconds can illustrate the cost of an expected output length, but cannot establish a spending cap.'
                        : 'This model has no duration parameter: EvoLink measures the billed seconds when the task runs (usually the length of the input video or audio). For an estimate before generating, pass that length as media_seconds to estimate_cost.');
                    structured.billed_by_media_length = true;
                }
                else {
                    lines.push('Use estimate_cost with your input for a total before generating.');
                }
                structured.prices = priced.prices;
            }
            else {
                lines.push(catalog.pricingWarning ?? 'Pricing data is unavailable in this catalog.');
            }
            const { usage, reference } = billingUsage(entry, catalog, own?.rule);
            if (usage.length) {
                lines.push('Billing usage (estimate_cost needs these for a total and names any that are missing):', ...usage.map(line => `- ${line}`));
                structured.billing_usage = usage;
            }
            if (reference) {
                lines.push(`Token billing: ${reference}`);
                structured.token_billing = reference;
            }
            if (catalog.pricingWarning)
                structured.pricing_warning = catalog.pricingWarning;
            return ok(lines.join('\n'), structured);
        }
        catch (error) {
            return errorResult(error);
        }
    });
}
