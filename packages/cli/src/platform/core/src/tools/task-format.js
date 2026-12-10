// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { queryTask } from '../services/api-client.js';
import { MIN_READ_MS, TaskQueryTimeoutError, remainingMs } from '../services/http-policy.js';
import { publicIdentifier } from '../services/public-error.js';
import { publicTaskError } from '../services/error-handler.js';
import { LYRIC_SEGMENTS_MAX } from '../services/task-response.js';
import { taskBilling } from './task-billing.js';
import { DASHBOARD_CHECK_GUIDANCE, dashboardCheck, money, sleep, usdOf } from './shared.js';
/** Result links from the gateway stay downloadable for this long (results are kept 7 days; uploaded files are valid for 72 hours). */
export const RESULT_LINK_DAYS = 7;
/** The same in hours, for the structured links_expire_after_hours field. */
export const RESULT_LINK_HOURS = RESULT_LINK_DAYS * 24;
/** Generation permission does not also authorize the assistant to alter the output. */
export const RESULT_DELIVERY_INSTRUCTIONS = [
    'Deliver the original EvoLink result links immediately on completion, with clear view/download labels and the 7-day expiry notice. Use delivery_markdown as the primary reply when supplied.',
    'Do not delay delivery for inspection or post-processing. A generation request alone does not authorize local editing, compositing, repair or re-encoding; do that only when the user explicitly requests or authorizes post-processing.',
    'Report quality issues and offer options. Keep the original links and label any authorized edited version separately.',
    'Default to ordinary Markdown links for all media, including images; do not automatically add inline remote images or thumbnail placeholders. Only add an image preview when the user requests it and a supported working client preview route is available; otherwise keep the links.',
    'The server may supply small embedded MCP image thumbnails or video cover frames alongside the original links. These optional previews are not edited replacements; let the client display them and keep delivery_markdown and the original download links in the reply. Do not turn preview metadata into remote Markdown images.',
    'Use ordinary Markdown links for video/audio, never image syntax for a video URL. Inline previews depend on the client; do not promise them.',
    'When a requested local download uses Python urllib, explicitly set a truthful product User-Agent (for example EvoLinkClient/1.0) with urllib.request.Request instead of its default Python UA. Do not forward API keys or Authorization headers to media URLs. If 403/1010 persists, report it rather than regenerating or retrying blindly; client-controlled previews may need a separate fix. Downloading is optional and must not delay original-link delivery.',
].join(' ');
/** Compact tool description; the full contract is sent in server instructions and completed results. */
export const RESULT_DELIVERY_GUIDANCE = 'On completion, promptly deliver original links with the 7-day expiry and delivery_markdown. Edit only when the user explicitly requests or authorizes post-processing. Keep original links alongside optional embedded MCP thumbnails; do not add remote-image Markdown or use image syntax for video/audio.';
export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
/** The gateway charges nothing for a failed task and releases its reservation (refund, or expiry as a backstop). */
export const FAILED_TASK_BILLING = 'The task failed, so it is not charged. The credits reserved at submission are returned automatically.';
const MEDIA_EXTENSIONS = {
    png: { kind: 'image', mimeType: 'image/png' },
    jpg: { kind: 'image', mimeType: 'image/jpeg' },
    jpeg: { kind: 'image', mimeType: 'image/jpeg' },
    webp: { kind: 'image', mimeType: 'image/webp' },
    gif: { kind: 'image', mimeType: 'image/gif' },
    bmp: { kind: 'image', mimeType: 'image/bmp' },
    mp4: { kind: 'video', mimeType: 'video/mp4' },
    mov: { kind: 'video', mimeType: 'video/quicktime' },
    webm: { kind: 'video', mimeType: 'video/webm' },
    m4v: { kind: 'video', mimeType: 'video/x-m4v' },
    mp3: { kind: 'audio', mimeType: 'audio/mpeg' },
    wav: { kind: 'audio', mimeType: 'audio/wav' },
    m4a: { kind: 'audio', mimeType: 'audio/mp4' },
    flac: { kind: 'audio', mimeType: 'audio/flac' },
    ogg: { kind: 'audio', mimeType: 'audio/ogg' },
    aac: { kind: 'audio', mimeType: 'audio/aac' },
    srt: { kind: 'file', mimeType: 'application/x-subrip' },
    vtt: { kind: 'file', mimeType: 'text/vtt' },
    jsonl: { kind: 'file', mimeType: 'application/jsonl' },
};
/** Infer metadata from the path only: a signed query or fragment is not a file extension. */
function mediaOfUrl(url) {
    try {
        const extension = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1].toLowerCase();
        return extension && Object.prototype.hasOwnProperty.call(MEDIA_EXTENSIONS, extension) ? MEDIA_EXTENSIONS[extension] : undefined;
    }
    catch {
        return undefined;
    }
}
function kindOfUrl(url, taskType, hint) {
    const media = mediaOfUrl(url);
    if (media)
        return media.kind;
    if (hint)
        return hint;
    if (taskType.includes('image'))
        return 'image';
    if (taskType.includes('video'))
        return 'video';
    if (taskType.includes('audio') || taskType.includes('music'))
        return 'audio';
    return 'file';
}
export function resultLinks(task) {
    const seen = new Set();
    const links = [];
    const add = (url, kind) => {
        if (typeof url !== 'string' || !/^https?:\/\//.test(url) || seen.has(url))
            return;
        seen.add(url);
        links.push({ url, kind: kindOfUrl(url, task.type ?? '', kind) });
    };
    for (const url of task.results ?? [])
        add(url);
    if (task.result_data) {
        const items = Array.isArray(task.result_data) ? task.result_data : [task.result_data];
        for (const item of items) {
            if (!item || typeof item !== 'object')
                continue;
            add(item.video_url, 'video');
            add(item.image_url, 'image');
            add(item.audio_url, 'audio');
        }
    }
    for (const link of apiTaskLinks(task)) {
        if (seen.has(link.url))
            continue;
        seen.add(link.url);
        links.push(link);
    }
    return links;
}
/** Fields whose link is media of a known kind when its path gives no extension. */
const LINK_FIELD_KINDS = {
    video_url: 'video', image_url: 'image', audio_url: 'audio', stream_audio_url: 'audio',
};
const LINK_KEY = /^[A-Za-z0-9_]{1,64}$/;
const LINK_FORMAT = /^[A-Za-z0-9._-]{1,16}$/;
/** A link as get_task passes it on: http(s), without credentials in it. */
function isResultLink(value) {
    if (value.length > 16384 || !/^https?:\/\//i.test(value))
        return false;
    try {
        const parsed = new URL(value);
        return !parsed.username && !parsed.password;
    }
    catch {
        return false;
    }
}
/**
 * Every link in api_task.result_data beyond the usual media fields, in order: whatever links a model returns (subtitles,
 * extra tracks, a stream) are delivered like the others. The label names the field and the format given beside it.
 */
function apiTaskLinks(task) {
    const found = [];
    const visit = (value, path, names, parent, depth) => {
        if (depth > 16 || found.length >= 100)
            return;
        if (typeof value === 'string') {
            if (!isResultLink(value))
                return;
            const key = names[names.length - 1] ?? '';
            const name = [...names].reverse().find(part => part !== 'url' && part !== '?') ?? 'result';
            const format = typeof parent?.format === 'string' && LINK_FORMAT.test(parent.format) ? parent.format.toUpperCase() : undefined;
            found.push({ url: value, kind: mediaOfUrl(value)?.kind ?? LINK_FIELD_KINDS[key] ?? 'file', field: path,
                label: format ? `${name} (${format})` : name });
            return;
        }
        if (Array.isArray(value)) {
            value.forEach((item, index) => visit(item, `${path}[${index}]`, names, undefined, depth + 1));
        }
        else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                const name = LINK_KEY.test(key) ? key : '?';
                visit(child, `${path}.${name}`, [...names, name], value, depth + 1);
            }
        }
    };
    visit(task.api_task?.result_data, 'result_data', ['result_data'], undefined, 0);
    return found;
}
/** How a link is named to the user: its kind and number, and for a link beyond the usual media fields, its label. */
function linkName(link, index) {
    return `original ${link.kind} ${index + 1}${link.label ? `: ${link.label}` : ''}`;
}
/** A timestamped-lyrics result as parseTaskReceipt keeps it (an object with a words list), or undefined for any other result. */
export function timestampedLyricsOf(task) {
    const data = task.result_data;
    return data && !Array.isArray(data) && Array.isArray(data.words) ? data : undefined;
}
/** Its documented fields only; without `segments` (a page of tasks) just how many there are, so the page stays small. */
function lyricsOutput(lyrics, segments) {
    const words = lyrics.words ?? [], total = lyrics.words_total ?? words.length;
    return {
        ...(lyrics.source_task_id ? { source_task_id: lyrics.source_task_id } : {}),
        ...(lyrics.result_id ? { result_id: lyrics.result_id } : {}),
        ...(lyrics.alignment_error_rate !== undefined ? { alignment_error_rate: lyrics.alignment_error_rate } : {}),
        words_total: total,
        ...(total > LYRIC_SEGMENTS_MAX ? { words_truncated: true } : {}),
        ...(segments ? { words: words.map(({ text, start, end, aligned }) => ({ text, start, end, aligned })) } : {}),
    };
}
/** The segments as text as well: some clients give the assistant only the text of a result. */
function lyricLines(lyrics) {
    const words = lyrics.words ?? [], total = lyrics.words_total ?? words.length, kept = Math.min(total, LYRIC_SEGMENTS_MAX);
    const rate = typeof lyrics.alignment_error_rate === 'number' ? `alignment error rate ${lyrics.alignment_error_rate}` : 'no alignment error rate given';
    const lines = [`Timestamped lyrics${lyrics.result_id ? ` of song ${lyrics.result_id}` : ''}${lyrics.source_task_id ? ` from task ${lyrics.source_task_id}` : ''}: ${total} segment${total === 1 ? '' : 's'}, ${rate}.`];
    if (total > LYRIC_SEGMENTS_MAX)
        lines.push(`Only the first ${LYRIC_SEGMENTS_MAX} of the ${total} segments are shown here; the other ${total - LYRIC_SEGMENTS_MAX} are left out.`);
    if (words.length < kept)
        lines.push(`${kept - words.length} segment${kept - words.length === 1 ? '' : 's'} could not be read and ${kept - words.length === 1 ? 'is' : 'are'} left out.`);
    if (words.length) {
        lines.push('Segments in the returned order: [start, end] in seconds from the start of the song, aligned or not aligned, then the text. Aligned means the times were checked against the audio, not that the word was sung; the times of a segment that is not aligned are not reliable.', ...words.map(word => `- [${word.start}, ${word.end}] ${word.aligned ? 'aligned' : 'not aligned'} ${JSON.stringify(word.text)}`));
    }
    return lines;
}
/**
 * Return reusable public result fields without forwarding provider metadata or account details. A timestamped-lyrics
 * result gives its segments too, unless `lyricSegments` is false.
 */
export function taskOutputs(task, options = {}) {
    const lyrics = timestampedLyricsOf(task);
    if (lyrics)
        return [lyricsOutput(lyrics, options.lyricSegments !== false)];
    const items = Array.isArray(task.result_data) ? task.result_data : task.result_data ? [task.result_data] : [];
    const identifiers = new Set(['voice', 'voice_id', 'persona_id', 'result_id', 'id']);
    const textFields = new Set(['title', 'tags']);
    const urls = new Set(['video_url', 'image_url', 'audio_url', 'stream_audio_url']);
    return items.slice(0, 100).flatMap(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            return [];
        const output = {};
        for (const [key, value] of Object.entries(item)) {
            if (identifiers.has(key) && typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value))
                output[key] = value;
            else if (textFields.has(key) && typeof value === 'string')
                output[key] = value.slice(0, 1000);
            else if (urls.has(key) && typeof value === 'string' && /^https?:\/\//.test(value))
                output[key] = value;
            else if ((key === 'duration' || key === 'seed') && typeof value === 'number' && Number.isFinite(value) && value >= 0)
                output[key] = value;
        }
        return Object.keys(output).length ? [output] : [];
    });
}
/** Typed links complement the text fallback; they do not guarantee a client preview.
 * Never fetch or transform media here, and never wrap a video URL in ImageContent.
 * Unknown extensions deliberately omit MIME instead of guessing a container.
 */
export function resultResources(taskId, links) {
    return links.map((link, index) => {
        const media = mediaOfUrl(link.url);
        return {
            type: 'resource_link',
            uri: link.url,
            name: `View/download ${linkName(link, index)} (${taskId})`,
            description: `Original EvoLink generated ${link.kind}. View or download; result links expire after ${RESULT_LINK_DAYS} days. Inline preview depends on the client.`,
            ...(media ? { mimeType: media.mimeType } : {}),
        };
    });
}
/** A ready-to-send reply avoids triggering a client's remote-image fallback by default.
 * Angle brackets keep parentheses in signed URLs inside the link destination.
 * Resource URIs remain untouched; encode only characters unsafe in a Markdown destination.
 */
export function resultDeliveryMarkdown(taskId, links) {
    return [
        `EvoLink task ${taskId} completed.`,
        ...links.map((link, index) => {
            const destination = link.url.replace(/[\u0000-\u0020<>\\]/g, char => encodeURIComponent(char));
            return `[View/download ${linkName(link, index)}](<${destination}>)`;
        }),
        `Result links expire after ${RESULT_LINK_DAYS} days; save them promptly.`,
    ].join('\n\n');
}
/** One task as text lines and the same facts as structured content. */
export function describeTask(task, statusCheck = 'verified') {
    const status = statusCheck === 'unverified' ? undefined : task.status;
    const links = resultLinks(task);
    const lines = [
        `Task ${task.id}: ${status ?? 'accepted; latest status unverified'}${status && status !== 'completed' && status !== 'failed' && task.progress !== undefined ? ` (${task.progress}%)` : ''}`,
    ];
    if (task.model)
        lines.push(`Model: ${task.model}`);
    const structured = {
        task_id: task.id,
        ...(status ? { status } : {}),
        status_check: status ? statusCheck : 'unverified',
        ...(task.progress !== undefined && status ? { progress: task.progress } : {}),
        model: task.model,
        type: task.type,
        billing: taskBilling(task),
    };
    if (!status && task.status)
        structured.last_known_status = task.status;
    if (task.response_warnings?.length) {
        structured.response_warnings = task.response_warnings;
        lines.push(`Some optional response fields were unavailable or invalid and were omitted: ${task.response_warnings.join(', ')}. Missing values do not mean zero.`);
    }
    if (!status)
        lines.push('The task was accepted, but its latest status could not be verified. This does not mean the generation failed, was free, or was refunded. Query the original task ID; do not submit another generation.');
    const lyrics = timestampedLyricsOf(task);
    const outputs = taskOutputs(task);
    const reusableResource = outputs.some(output => ['voice', 'voice_id', 'persona_id', 'result_id', 'id'].some(key => typeof output[key] === 'string'));
    // Timestamped lyrics are the result itself: no media links are expected, so there is nothing to look for in the dashboard.
    if (!status || status === 'failed' || status === 'cancelled' || task.response_warnings?.length
        || status === 'completed' && links.length === 0 && !reusableResource && !lyrics) {
        Object.assign(structured, dashboardCheck());
        lines.push(DASHBOARD_CHECK_GUIDANCE);
    }
    if (outputs.length) {
        structured.outputs = outputs;
        lines.push(...(lyrics ? lyricLines(lyrics) : [`Public output metadata: ${JSON.stringify(outputs)}`]));
    }
    if (links.length > 0) {
        lines.push(`Results (download links expire after ${RESULT_LINK_DAYS} days; save them now):`);
        for (const link of links)
            lines.push(`- ${link.kind}${link.label ? `, ${link.label}` : ''}: ${link.url}`);
        structured.results = links;
        structured.links_expire_after_hours = RESULT_LINK_HOURS;
    }
    if (task.api_task) {
        structured.api_task = task.api_task;
        lines.push(`All task fields from the EvoLink API (GET /v1/tasks/${task.id}): ${JSON.stringify(task.api_task)}`);
    }
    const used = task.usage?.credits_used ?? task.usage?.cost?.credits;
    if (status === 'completed' && typeof used === 'number') {
        lines.push(`Charged: ${money(used)}`);
        structured.charged_credits = used;
        structured.charged_usd = task.usage?.cost?.usd ?? usdOf(used);
    }
    const reserved = task.usage?.credits_reserved;
    if (status !== 'completed' && status !== 'failed' && typeof reserved === 'number' && reserved > 0) {
        lines.push(`Reserved: ${money(reserved)} (the final charge is settled when the task finishes)`);
        structured.reserved_credits = reserved;
        structured.reserved_usd = usdOf(reserved);
    }
    if (typeof task.duration === 'number' && task.duration > 0 && status && TERMINAL_STATUSES.has(status)) {
        lines.push(`Took: ${task.duration} s`);
        structured.took_seconds = task.duration;
    }
    if (status === 'completed' && task.draft_expires_at) {
        lines.push(`Draft: it can be converted with seedance-2.5-draft-to-video until ${task.draft_expires_at}; after that it can no longer be converted.`);
        structured.draft_expires_at = task.draft_expires_at;
    }
    if (task.source_task_id) {
        lines.push(`Converted from draft task ${task.source_task_id}.`);
        structured.source_task_id = task.source_task_id;
    }
    if (status === 'failed' || status === 'cancelled') {
        const info = publicTaskError(task.error ?? { code: status === 'cancelled' ? 'request_cancelled' : 'unknown_error' });
        const billing = taskBilling(task);
        structured.billing = billing;
        lines.push(`Error: ${info.code} — ${info.message}`);
        let verify = ' Query get_task again to verify billing.';
        if (billing.refund_status === 'completed') {
            lines.push(`Account balance refund completed: ${money(billing.refunded_credits)}. Key limit restoration is unknown.`);
            structured.refunded = true;
        }
        else if (billing.refund_status === 'pending') {
            lines.push('Account balance refund is pending; it has not been confirmed.');
        }
        else if (billing.refund_status === 'failed') {
            lines.push('Account balance refund processing failed; completion has not been confirmed. Contact EvoLink support with this task ID.');
        }
        else if (billing.refund_status === 'not_required') {
            lines.push('The billing record reports no account balance refund required. Check the recorded charge before requesting another generation.');
        }
        else if (status === 'failed' && billing.charge_status !== 'charged') {
            lines.push(FAILED_TASK_BILLING);
            structured.billing_note = FAILED_TASK_BILLING;
            verify = '';
        }
        else {
            lines.push('Charge and refund completion cannot be verified from the available billing evidence. Query this task again or contact EvoLink support.');
        }
        const next = `${info.suggestion}${verify} Do not generate again automatically. Another generation is a separately paid task: obtain a fresh estimate and explicit user approval first.`;
        lines.push(`Next step: ${next}`);
        structured.error = { ...info, suggestion: next };
    }
    else if (status === 'completed') {
        if (links.length > 0) {
            const delivery = resultDeliveryMarkdown(task.id, links);
            structured.delivery_markdown = delivery;
            lines.push(`Suggested reply (plain links; no automatic inline previews):\n${delivery}`);
        }
        lines.push(links.length > 0
            ? `Next step: ${RESULT_DELIVERY_INSTRUCTIONS}`
            : lyrics
                ? 'Next step: the task completed with the timestamped lyrics above; give them to the user. This result has no download links. Do not generate again automatically.'
                : reusableResource
                    ? 'Next step: the task completed with reusable resource identifiers in outputs. Deliver these identifiers to the user; no download links were returned. Do not generate again automatically.'
                    : 'Next step: the task completed but returned no result links. Tell the user; use get_task or list_tasks to recover them. Do not generate again automatically.');
    }
    else {
        const eta = task.task_info?.estimated_time;
        if (eta) {
            lines.push(`Estimated time left: ~${eta} s`);
            structured.estimated_seconds = eta;
        }
        lines.push(`Next step: call get_task with task_id "${task.id}" again (it can wait up to 45 s). Do not call generate again to check progress: that starts and charges a new task.`);
    }
    const requestId = publicIdentifier(task.request_id);
    if (requestId) {
        lines.push(`Request ID: ${requestId}`);
        structured.request_id = requestId;
    }
    return { lines, structured, resources: resultResources(task.id, links) };
}
let pollIntervalOverrideMs;
/** Tests only: shorten the pause between task reads. */
export function setPollIntervalForTests(ms) {
    pollIntervalOverrideMs = ms;
}
/** Pause between task reads: each read of an unfinished task makes the gateway ask the provider. */
export function pollIntervalMs(type) {
    if (pollIntervalOverrideMs !== undefined)
        return pollIntervalOverrideMs;
    if (type?.includes('video'))
        return 8_000;
    if (type?.includes('audio') || type?.includes('music'))
        return 6_000;
    return 3_000;
}
/** A progress notification may not hold the wait; it continues on its own if slow. */
const PROGRESS_SEND_LIMIT_MS = 1_000;
const callDeadlines = new WeakMap();
/** Records the wait deadline of one tool call, so optional work after it (previews) stays inside the call's window. */
export function setCallDeadline(extra, deadline) {
    if (extra && typeof extra === 'object')
        callDeadlines.set(extra, deadline);
}
export function callDeadline(extra) {
    return extra && typeof extra === 'object' ? callDeadlines.get(extra) : undefined;
}
/** A late timer still leaves a planned read twice the hard minimum, so the read's own check never sees a shorter window. */
const READ_START_MS = 2 * MIN_READ_MS;
/**
 * A later read is planned only when at least this much of the wait is left after its pause. A read of an unfinished
 * task syncs with the provider and can take a second or more; started with less time, it would likely be cut at the
 * deadline and only turn the verified snapshot into an unverified one. The first read of a wait is not limited by it.
 */
export const NEXT_READ_MIN_MS = 2_000;
async function boundedPoll(pending, limitMs) {
    if (!pending)
        return;
    let timer;
    await Promise.race([pending.catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, Math.min(PROGRESS_SEND_LIMIT_MS, limitMs))); })]);
    clearTimeout(timer);
}
/**
 * Reads a task until it finishes or its wait ends, pacing reads by task type.
 * One deadline covers every read, retry, pause and poll: nothing starts that cannot finish before it, and a later read
 * needs NEXT_READ_MIN_MS. The first read's failure is thrown; a later failure returns the last valid snapshot as unverified.
 */
export async function waitForTask(config, taskId, options) {
    const read = () => queryTask(config, taskId, options.tool, { deadline: options.deadline, signal: options.signal, ...(options.singleRead ? { retries: 0 } : {}) });
    let task = options.initial ?? await read();
    let readAt = new Date().toISOString();
    for (;;) {
        if (TERMINAL_STATUSES.has(task.status))
            return { task, statusCheck: 'verified', readAt, ended: 'terminal' };
        if (options.signal?.aborted)
            return { task, statusCheck: 'verified', readAt, ended: 'cancelled' };
        const interval = pollIntervalMs(task.type);
        if (options.singleRead || remainingMs(options.deadline) < interval + NEXT_READ_MIN_MS) {
            return { task, statusCheck: 'verified', readAt, ended: 'deadline' };
        }
        await boundedPoll(options.onPoll?.(task), remainingMs(options.deadline) - interval - NEXT_READ_MIN_MS);
        await sleep(interval, options.signal);
        if (options.signal?.aborted)
            return { task, statusCheck: 'verified', readAt, ended: 'cancelled' };
        // Only a late timer gets here with little time left. No read was attempted, so the snapshot is still verified.
        if (remainingMs(options.deadline) < READ_START_MS)
            return { task, statusCheck: 'verified', readAt, ended: 'deadline' };
        try {
            task = await read();
            readAt = new Date().toISOString();
        }
        catch (error) {
            // Never present the earlier snapshot as freshly read.
            const ended = options.signal?.aborted ? 'cancelled' : error instanceof TaskQueryTimeoutError ? 'deadline' : 'read_failed';
            return { task, statusCheck: 'unverified', readAt, ended, readError: error };
        }
    }
}
