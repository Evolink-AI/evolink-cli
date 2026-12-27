// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { currentLinkCampaign } from '../request-context.js';
import { DASHBOARD_URL } from './http-policy.js';
/** Official clients sign in with a fixed client ID metadata document: its host and path name the client. */
const CLIENT_ID_SOURCES = {
    'claude.ai/oauth/claude-code-client-metadata': 'claude_code',
    'claude.ai/oauth/mcp-oauth-client-metadata': 'claude',
    'chatgpt.com/oauth/codex/client.json': 'codex',
    'chatgpt.com/oauth/client.json': 'chatgpt',
};
/** Otherwise the client's own name, case-insensitive, first match wins ("claude code" before "claude"). */
const NAME_SOURCES = [
    [/claude[ -]code/i, 'claude_code'],
    [/claude/i, 'claude'],
    [/codex/i, 'codex'],
    [/chatgpt|openai/i, 'chatgpt'],
    [/cursor/i, 'cursor'],
    [/openclaw/i, 'openclaw'],
    [/hermes/i, 'hermes'],
];
function clientIdSource(clientId) {
    if (!clientId)
        return undefined;
    try {
        const url = new URL(clientId);
        return url.protocol === 'https:' ? CLIENT_ID_SOURCES[`${url.hostname}${url.pathname}`] : undefined;
    }
    catch {
        return undefined;
    }
}
/** Which assistant this is, from a verified OAuth client_id first and then the client's name. */
export function utmSource(client) {
    const name = client.clientName ?? '';
    return clientIdSource(client.clientId) ?? NAME_SOURCES.find(([pattern]) => pattern.test(name))?.[1] ?? 'mcp_other';
}
/** What utm_source says for each edition (UTM convention v1.4): one short tag per link, the same on every page. */
const LINK_SOURCES = { mcp_remote: 'mcp', mcp_local: 'mcp_local', cli: 'cli' };
/**
 * Adds the edition's utm_source to an https://evolink.ai link, before any #fragment
 * and after any query it already has. Other hosts, and links that already carry
 * utm_ tags, come back unchanged.
 */
export function withUtm(link, campaign) {
    let url;
    try {
        url = new URL(link);
    }
    catch {
        return link;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'evolink.ai')
        return link;
    if ([...url.searchParams.keys()].some((key) => key.toLowerCase().startsWith('utm_')))
        return link;
    const hashAt = link.indexOf('#');
    const base = hashAt === -1 ? link : link.slice(0, hashAt);
    const fragment = hashAt === -1 ? '' : link.slice(hashAt);
    const separator = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
    return `${base}${separator}utm_source=${LINK_SOURCES[campaign]}${fragment}`;
}
/** A link for the assistant to show, tagged with the edition this call came through. */
export function trackedLink(link) {
    return withUtm(link, currentLinkCampaign());
}
/**
 * What our own sentences say before the Dashboard link. They are written, and
 * may be stored for a replay, with the plain link; tagDashboard adds the tag on
 * the way out, so a stored pause names whoever asks this time.
 */
export const RECORDS_AT = 'Check your task and account records in the EvoLink Dashboard: ';
export const CHARGES_AT = 'Check the original tasks and charges with the same EvoLink account at ';
const OWN_LINES = [RECORDS_AT, CHARGES_AT].map((lead) => `${lead}${DASHBOARD_URL}.`);
/** Tags the Dashboard link of our own sentences. Any other text, such as a gateway message with the same link, stays as it is. */
export function tagDashboard(text) {
    return OWN_LINES.reduce((out, line) => out.replaceAll(line, () => line.replace(DASHBOARD_URL, () => trackedLink(DASHBOARD_URL))), text);
}
