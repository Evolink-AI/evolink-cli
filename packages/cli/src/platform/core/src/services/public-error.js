// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { DASHBOARD_URL } from './http-policy.js';
import { tagDashboard, trackedLink } from './utm.js';
/** Only bounded public primitives may cross an error boundary. Result URLs use a separate delivery contract. */
export function publicIdentifier(value) {
    return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
        && !/^(sk-|evup_|eyJ)/i.test(value) ? value : undefined;
}
export function publicText(value) {
    const ids = [];
    const protectedText = value.slice(0, 2000).replace(/client_request_id "([A-Za-z0-9._-]{16,96})"/g, (match, id) => {
        if (!publicIdentifier(id))
            return match;
        ids.push(id);
        return `client_request_id "PUBLICCORRELATION${ids.length - 1}"`;
    });
    return protectedText
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/\b(?:sk-|evup_)[a-zA-Z0-9_-]+/g, '[redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
        .replace(/https?:\/\/[^\s"'<>]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?(?![A-Za-z0-9_.-])/gi, value => {
        if (/^(input|params|parameters|task|usage|billing|quote|estimate)\.[A-Za-z_][A-Za-z0-9_.]*$/.test(value))
            return value;
        const suffix = /[.,;:!?)]+$/.exec(value)?.[0] ?? '';
        const candidate = suffix ? value.slice(0, -suffix.length) : value;
        try {
            const url = new URL(candidate);
            if (url.origin === 'https://evolink.ai' && !url.username && !url.password && !url.hash
                && ['/dashboard', '/dashboard/credits', '/dashboard/keys', '/dashboard/mcp'].includes(url.pathname)
                && url.searchParams.getAll('key').length <= 1
                && [...url.searchParams].every(([key, v]) => (key === 'key' && url.pathname === '/dashboard/keys'
                    && /^[1-9]\d{0,15}$/.test(v) && Number.isSafeInteger(Number(v))) || key.startsWith('utm_') && /^[a-z0-9_-]{1,80}$/i.test(v) || key === 'tab' && v === 'mcp'))
                return value;
            // Official documentation pages, which gateway task errors link to (for example the upload guide).
            if (url.origin === 'https://evolink.ai' && !url.username && !url.password
                && /^\/docs\/[A-Za-z0-9_.\/-]*$/.test(url.pathname) && !url.pathname.includes('//') && /^(#[A-Za-z0-9_-]{1,80})?$/.test(url.hash)
                && [...url.searchParams].every(([key, v]) => key.startsWith('utm_') && /^[a-z0-9_-]{1,80}$/i.test(v)))
                return value;
        }
        catch { }
        return '[service address]';
    })
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .replace(/PUBLICCORRELATION(\d+)/g, (match, n) => ids[Number(n)] ?? match);
}
export function publicNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e12 ? value : undefined;
}
/** Reject prose in identifiers/names rather than letting remote text become an instruction. */
export function publicLabel(value) {
    if (typeof value !== 'string' || !/^[\p{L}\p{N} _()/-]{1,80}$/u.test(value))
        return undefined;
    return publicText(value) === value ? value : undefined;
}
/**
 * What the EvoLink API returned is passed on exactly as returned (2026-12-10): api_error (a refused request's HTTP
 * status and JSON error response), api_task (a task as returned) and the text lines that carry them are never cleaned or cut.
 */
const PASSED_ON_KEYS = new Set(['api_error', 'api_task']);
const PASSED_ON_LINE = /^\s*(All task fields|All fields|Error response) from the EvoLink API/;
/** The longest a failure's own text gets, as publicText cuts one string. */
export const TOOL_TEXT_MAX = 2000;
function passedOn(value) {
    try {
        return JSON.parse(JSON.stringify(value));
    }
    catch {
        return undefined;
    }
}
/** A failure's text: its own lines cleaned like any public text (2,000 characters in all), the API's response lines as they are. */
export function publicToolText(text) {
    let left = TOOL_TEXT_MAX;
    const lines = [];
    for (const line of text.split('\n')) {
        if (PASSED_ON_LINE.test(line)) {
            lines.push(line);
            continue;
        }
        if (left <= 0)
            continue;
        const cleaned = publicText(line).slice(0, left);
        left -= cleaned.length + 1;
        lines.push(cleaned);
    }
    return lines.join('\n');
}
/**
 * A tool's own text with its Dashboard link tagged; the API's response lines stay as they are. A failure's text is
 * tagged after the cut above, and only when its own lines still fit: the tag never pushes out words the user needs.
 */
export function tagOwnText(text, max = Infinity) {
    const lines = text.split('\n').map(line => PASSED_ON_LINE.test(line) ? line : tagDashboard(line));
    return lines.filter(line => !PASSED_ON_LINE.test(line)).join('\n').length <= max ? lines.join('\n') : text;
}
/** The same for structured content: the Dashboard as action_url, and our own sentences in any field. dashboardCheck tags dashboard_url itself. */
export function tagOwnFields(value, key = '') {
    if (PASSED_ON_KEYS.has(key))
        return value;
    if (typeof value === 'string') {
        return (value === DASHBOARD_URL && key === 'action_url' ? trackedLink(value) : tagDashboard(value));
    }
    if (Array.isArray(value))
        return value.map(item => tagOwnFields(item, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([name, nested]) => [name, tagOwnFields(nested, name)]));
    }
    return value;
}
export function publicErrorDetails(value, depth = 0, seen = new WeakSet(), key = '') {
    if (PASSED_ON_KEYS.has(key))
        return passedOn(value);
    if (depth > 8)
        return '[truncated]';
    if (typeof value === 'string')
        return ['client_request_id', 'task_id', 'quote_id', 'request_id'].includes(key) ? publicIdentifier(value) : publicText(value);
    if (value && typeof value === 'object') {
        if (seen.has(value))
            return '[truncated]';
        seen.add(value);
        if (Array.isArray(value))
            return value.slice(0, 100).map(v => publicErrorDetails(v, depth + 1, seen, key));
        return Object.fromEntries(Object.entries(value).slice(0, 100)
            .filter(([key]) => !/^(authorization|access_token|refresh_token|api_key|secret|password|client_secret)$/i.test(key))
            .map(([key, nested]) => [publicText(key), publicErrorDetails(nested, depth + 1, seen, key)]));
    }
    return typeof value === 'number' && !Number.isFinite(value) ? undefined : value;
}
