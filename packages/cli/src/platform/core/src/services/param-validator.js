// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
/** Parameters an assistant may not set through MCP, with the reason shown to it. */
const BLOCKED_PARAMS = {
    callback_url: 'callbacks are not available through MCP; use get_task to wait for the result',
};
/**
 * MAGI-2.5 (GroAPI controller/unified_videos_magi25.go at 805621d4f). The gateway takes a `seed` of any kind and drops it,
 * so requests written for other models keep working; the docs leave it out and so does get_model.
 */
const MAGI_25 = new Set(['magi-2.5-text-to-video', 'magi-2.5-image-to-video', 'magi-2.5-reference-to-video']);
const blank = (text) => !/\P{White_Space}/u.test(text);
const httpsLink = (text) => /^https:\/\/[^/\\?#]/i.test(text) && URL.canParse(text);
/**
 * Image data the gateway stores first and replaces by an https link (GroAPI service/base64_preprocessor.go at 805621d4f): a
 * data URI, or bare base64 of more than 500 characters that starts like a PNG, JPEG, GIF or WebP file. As there, only the
 * first 88 characters are decoded, padded to whole groups of four.
 */
function imageData(text) {
    const header = /^data:(?:image\/|application\/octet-stream)[^,]*,/.exec(text)?.[0];
    if (header === undefined && text.length <= 500)
        return false;
    const start = text.slice(header?.length ?? 0).slice(0, 88);
    const groups = start.padEnd(Math.ceil(start.length / 4) * 4, '=').replace(/[\r\n]/g, '');
    if (!/^(?=.)(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}==|[a-z0-9+/]{3}=)?$/i.test(groups))
        return false;
    return header !== undefined || /^(?:\x89PNG|\xff\xd8\xff|GIF|RIFF[^]{4}WEBP)/.test(Buffer.from(start.slice(0, 24), 'base64').toString('latin1'));
}
/** What the gateway refuses for MAGI-2.5 before charging, and the docs state only in words. */
function checkMagi25(model, input, errors) {
    const { prompt } = input;
    if (typeof prompt === 'string') {
        if (blank(prompt))
            errors.push({ param: 'prompt', problem: 'must contain non-whitespace characters.' });
        if ([...prompt].length > 20_000 || Buffer.byteLength(prompt, 'utf8') > 60_000) {
            errors.push({ param: 'prompt', problem: 'use at most 20,000 characters and 60,000 bytes of UTF-8 text.' });
        }
    }
    const fields = ['image_urls', 'video_urls', 'audio_urls'];
    for (const field of fields) {
        for (const [index, link] of (Array.isArray(input[field]) ? input[field] : []).entries()) {
            if (typeof link !== 'string')
                continue; // the documented item type already refuses it
            if (!httpsLink(link.trim()) && !(field === 'image_urls' && imageData(link)))
                errors.push({ param: `${field}[${index}]`, problem: 'must be a public https URL.' });
        }
    }
    if (model === 'magi-2.5-reference-to-video' && !fields.some(field => Array.isArray(input[field]) && input[field].length > 0)) {
        errors.push({ param: 'image_urls', problem: 'provide at least one reference image, video or audio file (image_urls, video_urls or audio_urls).' });
    }
}
/** Levenshtein distance, capped for long strings. */
function distance(a, b) {
    if (a === b)
        return 0;
    const rows = a.length + 1;
    const cols = b.length + 1;
    let previous = Array.from({ length: cols }, (_, j) => j);
    for (let i = 1; i < rows; i++) {
        const current = [i];
        for (let j = 1; j < cols; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[cols - 1];
}
/** Up to `limit` candidates that look like `value`, best first. */
export function closestMatches(value, candidates, limit = 3) {
    const needle = value.toLowerCase();
    return candidates
        .map(candidate => {
        const lower = candidate.toLowerCase();
        const contains = lower.includes(needle) || needle.includes(lower);
        const score = distance(needle, lower) / Math.max(needle.length, lower.length, 1) - (contains ? 0.5 : 0);
        return { candidate, score };
    })
        .filter(item => item.score <= 0.45)
        .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
        .slice(0, limit)
        .map(item => item.candidate);
}
function describeType(type) {
    return type.split('|').map(part => (part === 'integer' ? 'a whole number' : part === 'array' ? 'a list' : `a ${part}`)).join(' or ');
}
function matchesType(type, value) {
    if (!type)
        return true;
    return type.split('|').some(part => {
        switch (part) {
            case 'string': return typeof value === 'string';
            case 'integer': return typeof value === 'number' && Number.isInteger(value);
            case 'number': return typeof value === 'number' && Number.isFinite(value);
            case 'boolean': return typeof value === 'boolean';
            case 'array': return Array.isArray(value);
            case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
            case 'null': return value === null;
            default: return true;
        }
    });
}
function show(value) {
    const json = JSON.stringify(value);
    return json && json.length > 60 ? `${json.slice(0, 57)}…` : json ?? String(value);
}
function checkValue(name, spec, value, result) {
    if (value === undefined)
        return;
    if (spec.anyOf?.length) {
        const alternatives = spec.anyOf.map(option => {
            const branch = { errors: [], warnings: [] };
            checkValue(name, option, value, branch);
            return branch;
        });
        if (alternatives.every(branch => branch.errors.length > 0)) {
            result.errors.push({ param: name, problem: `must match one of the documented alternatives (${alternatives.map(branch => branch.errors.map(issue => issue.problem).join(' ')).join(' OR ')}).` });
            return;
        }
    }
    if (!matchesType(spec.type, value)) {
        const numericString = typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value));
        const hint = numericString && /integer|number/.test(spec.type ?? '') ? ` Use ${Number(value)} (a number), not "${value}".` : '';
        result.errors.push({ param: name, problem: `must be ${describeType(spec.type)}, got ${show(value)}.${hint}` });
        return;
    }
    if (spec.enum && spec.enum.length > 0 && (typeof value !== 'object' || value === null)) {
        if (!spec.enum.some(option => option === value)) {
            const caseMatch = typeof value === 'string'
                ? spec.enum.find(option => typeof option === 'string' && option.toLowerCase() === value.toLowerCase())
                : undefined;
            result.errors.push({
                param: name,
                problem: caseMatch !== undefined
                    ? `use ${show(caseMatch)} (values are case-sensitive), got ${show(value)}.`
                    : `must be one of ${spec.enum.map(show).join(', ')}; got ${show(value)}.`,
            });
            return;
        }
    }
    if (typeof value === 'number') {
        if (spec.minimum !== undefined && value < spec.minimum)
            result.errors.push({ param: name, problem: `must be at least ${spec.minimum}, got ${value}.` });
        if (spec.maximum !== undefined && value > spec.maximum)
            result.errors.push({ param: name, problem: `must be at most ${spec.maximum}, got ${value}.` });
        if (spec.exclusiveMinimum !== undefined && value <= spec.exclusiveMinimum)
            result.errors.push({ param: name, problem: `must be greater than ${spec.exclusiveMinimum}, got ${value}.` });
        if (spec.exclusiveMaximum !== undefined && value >= spec.exclusiveMaximum)
            result.errors.push({ param: name, problem: `must be less than ${spec.exclusiveMaximum}, got ${value}.` });
    }
    if (typeof value === 'string') {
        if (spec.maxLength !== undefined && value.length > spec.maxLength) {
            result.warnings.push({ param: name, problem: `is ${value.length} characters; the documented limit is ${spec.maxLength}. The gateway may reject it.` });
        }
        if (spec.minLength !== undefined && value.length < spec.minLength) {
            result.errors.push({ param: name, problem: `must be at least ${spec.minLength} characters.` });
        }
    }
    if (Array.isArray(value)) {
        if (spec.maxItems !== undefined && value.length > spec.maxItems)
            result.errors.push({ param: name, problem: `allows at most ${spec.maxItems} items, got ${value.length}.` });
        if (spec.minItems !== undefined && value.length < spec.minItems)
            result.errors.push({ param: name, problem: `needs at least ${spec.minItems} items, got ${value.length}.` });
        const items = spec.items;
        if (items) {
            value.forEach((item, position) => {
                checkValue(`${name}[${position}]`, { type: items.type, enum: items.enum, properties: items.properties }, item, result);
            });
        }
    }
    if (spec.properties && value && typeof value === 'object' && !Array.isArray(value)) {
        checkObject(name, spec.properties, value, result);
    }
}
function checkObject(prefix, properties, value, result) {
    const known = Object.keys(properties);
    for (const [key, nested] of Object.entries(value)) {
        const spec = properties[key];
        const path = prefix ? `${prefix}.${key}` : key;
        if (!spec) {
            const suggestions = closestMatches(key, known);
            result.errors.push({
                param: path,
                problem: `is not a parameter here.${suggestions.length ? ` Did you mean ${suggestions.map(s => `"${s}"`).join(' or ')}?` : ''} Allowed: ${known.join(', ') || 'none'}.`,
            });
            continue;
        }
        checkValue(path, spec, nested, result);
    }
    for (const [key, spec] of Object.entries(properties)) {
        if (spec.required && value[key] === undefined) {
            result.errors.push({ param: prefix ? `${prefix}.${key}` : key, problem: 'is required.' });
        }
    }
}
/**
 * Checks a generation input against the documented parameters before
 * anything is sent: unknown names, wrong types, values outside the documented
 * choices or ranges. The gateway still validates the request in full.
 */
export function validateInput(spec, input) {
    const result = { errors: [], warnings: [] };
    const rest = {};
    for (const [key, value] of Object.entries(input)) {
        if (key === 'model') {
            if (value !== undefined && value !== spec.model) {
                result.errors.push({ param: 'model', problem: `set the model with the model argument, not inside input (input has ${show(value)}).` });
            }
            continue;
        }
        if (BLOCKED_PARAMS[key]) {
            result.errors.push({ param: key, problem: `${BLOCKED_PARAMS[key]}.` });
            continue;
        }
        if (key === 'seed' && MAGI_25.has(spec.model)) {
            if (value !== undefined)
                result.warnings.push({ param: 'seed', problem: 'is accepted but has no effect on this model: it changes neither the result nor the price.' });
            continue;
        }
        rest[key] = value;
    }
    checkObject('', spec.params, rest, result);
    for (const group of spec.constraints?.mutuallyExclusive ?? []) {
        const present = group.filter(name => Array.isArray(rest[name]) ? rest[name].length > 0 : rest[name] !== undefined && rest[name] !== null && rest[name] !== '');
        if (present.length > 1)
            result.errors.push({ param: present.join(', '), problem: 'are mutually exclusive; pass only one reference type.' });
    }
    // A documented condition: an input that matches its `if` must also meet its `then`.
    for (const condition of spec.conditions ?? []) {
        const meets = (name, limits) => {
            const check = { errors: [], warnings: [] };
            checkValue(name, limits, rest[name], check);
            return check.errors.length === 0;
        };
        const matches = (condition.if.required ?? []).every(name => rest[name] !== undefined)
            && Object.entries(condition.if.properties ?? {}).every(([name, limits]) => rest[name] === undefined || meets(name, limits));
        if (!matches)
            continue;
        const then = { errors: [], warnings: [] };
        for (const name of condition.then.required ?? [])
            if (rest[name] === undefined)
                then.errors.push({ param: name, problem: 'is required.' });
        for (const [name, limits] of Object.entries(condition.then.properties ?? {}))
            checkValue(name, limits, rest[name], then);
        for (const issue of then.errors)
            result.errors.push({ param: issue.param, problem: `${issue.problem.replace(/\.$/, '')} (documented condition: when ${conditionText(condition.if)}).` });
    }
    // A body documented as one of several shapes: the given parameters must fit one, with everything it requires.
    if (spec.requestShapes?.length) {
        const given = Object.keys(rest).filter(name => spec.params[name] && rest[name] !== undefined && rest[name] !== null && rest[name] !== '');
        const fits = spec.requestShapes.some(shape => shape.required.every(name => given.includes(name)) && given.every(name => shape.params.includes(name)));
        if (!fits)
            result.errors.push({ param: given.join(', ') || 'input', problem: `must fit one of the documented request shapes: ${spec.requestShapes.map(shapeText).join('; or ')}.` });
    }
    const count = (key) => Array.isArray(rest[key]) ? rest[key].length : 0;
    if (typeof rest.prompt === 'string') {
        const prompt = rest.prompt;
        if (/^pixverse-v7-(?:text|image|reference)-to-video$/.test(spec.model)) {
            const image = spec.model === 'pixverse-v7-image-to-video', max = image ? 2048 : 5000;
            if ((!image || prompt.length > 0) && !/\P{White_Space}/u.test(prompt)) {
                result.errors.push({ param: 'prompt', problem: 'must contain non-whitespace characters.' });
            }
            if ([...prompt].length > max)
                result.errors.push({ param: 'prompt', problem: 'use at most ' + max + ' characters.' });
            if (spec.model === 'pixverse-v7-reference-to-video') {
                for (const match of prompt.matchAll(/@(image|video|audio)(\d+)/ig)) {
                    const kind = match[1], index = match[2], next = prompt.slice(match.index + match[0].length);
                    if (kind !== kind.toLowerCase() || index.startsWith('0') || Number(index) > count(kind + '_urls')
                        || (next && !/^\p{White_Space}/u.test(next))) {
                        result.errors.push({ param: 'prompt', problem: 'Use lowercase references such as @image1 with a valid one-based index, followed by whitespace or the end of the prompt.' });
                        break;
                    }
                }
            }
        }
        if (/^(?:muse-video-2-|kling-v4\.5-preview-)/.test(spec.model) && Buffer.byteLength(prompt, 'utf8') > 60_000) {
            result.warnings.push({ param: 'prompt', problem: 'exceeds the 60,000-byte UTF-8 limit. Shorten the prompt.' });
        }
    }
    if (MAGI_25.has(spec.model))
        checkMagi25(spec.model, rest, result.errors);
    const frame = (key) => typeof rest[key] === 'string' && rest[key].trim() ? 1 : 0;
    if (spec.model === 'kling-v4-image-to-video' && !frame('image_start') && !count('keyframes')) {
        result.errors.push({ param: 'image_start', problem: 'provide a first frame or at least one keyframe.' });
    }
    if (/^kling-v4-(?:flash-)?(?:image-to-video|reference-to-video|video-edit)$/.test(spec.model)
        && frame('image_start') + frame('image_end') + count('keyframes') + count('image_urls') > 10) {
        result.errors.push({ param: 'image_urls', problem: 'use at most 10 images including first and last frames and keyframes.' });
    }
    if (spec.model === 'pixverse-v7-reference-to-video' && !count('image_urls') && !count('video_urls')) {
        result.errors.push({ param: 'image_urls', problem: 'provide at least one reference image or video.' });
    }
    const size = spec.constraints?.imageSize;
    const value = size ? rest[size.param] : undefined;
    const frames = size?.frames && rest.output_format === size.frames.outputFormat ? size.frames : undefined;
    if (frames && typeof value === 'string' && value !== 'auto') {
        const pixels = /^(\d+)[x×](\d+)$/.exec(value), width = Number(pixels?.[1]), height = Number(pixels?.[2]);
        if (!pixels || width < frames.minEdge || height < frames.minEdge || width > frames.maxEdge || height > frames.maxEdge
            || width % frames.step !== 0 || height % frames.step !== 0) {
            result.errors.push({ param: size.param, problem: `with output_format ${frames.outputFormat} is each frame's size: auto, or WxH with edges ${frames.minEdge}–${frames.maxEdge} in multiples of ${frames.step}.` });
        }
    }
    else if (size && typeof value === 'string' && !size.allowed.includes(value)) {
        const pixels = /^(\d+)[x×](\d+)$/.exec(value);
        if (!pixels || !size.allowPixels) {
            result.errors.push({ param: size.param, problem: `must be one of ${size.allowed.join(', ')}${size.allowPixels ? ', or a valid WxH pixel size' : ''}.` });
        }
        else {
            const width = Number(pixels[1]), height = Number(pixels[2]), total = width * height;
            if (!Number.isSafeInteger(total) || width < size.minEdge || height < size.minEdge || width > size.maxEdge || height > size.maxEdge
                || width % size.step !== 0 || height % size.step !== 0 || total < size.minPixels || total > size.maxPixels
                || Math.max(width, height) > size.maxRatio * Math.min(width, height)) {
                result.errors.push({ param: size.param, problem: `requires edges ${size.minEdge}–${size.maxEdge}, multiples of ${size.step}, ${size.minPixels}–${size.maxPixels} pixels, and an aspect ratio at most ${size.maxRatio}:1.` });
            }
        }
    }
    if (size?.ratioResolution && typeof value === 'string' && value !== 'auto' && rest.resolution !== undefined
        && String(rest.resolution).toUpperCase() !== size.ratioResolution) {
        result.errors.push({ param: 'resolution', problem: `must be ${size.ratioResolution} when size is a ratio.` });
    }
    return result;
}
/** One side of a documented condition in words, e.g. "image_urls minItems 2" or "duration minimum 11". */
export function conditionText(part) {
    const limits = Object.entries(part.properties ?? {}).map(([name, limit]) => `${name} ${Object.entries(limit)
        .filter(([key]) => key !== 'type' && key !== 'description').map(([key, value]) => `${key} ${show(value)}`).join(', ')}`.trim());
    const present = (part.required ?? []).filter(name => !(part.properties ?? {})[name]).map(name => `${name} is given`);
    return [...limits, ...present].join(' and ');
}
/** One request shape in words: what it requires, then what else it accepts. */
export function shapeText(shape) {
    const optional = shape.params.filter(name => !shape.required.includes(name));
    return `${shape.required.join(', ')}${optional.length ? ` (optional: ${optional.join(', ')})` : ''}`;
}
export function formatIssues(issues) {
    return issues.map(issue => `- ${issue.param} ${issue.problem}`);
}
