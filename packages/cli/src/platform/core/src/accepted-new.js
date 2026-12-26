// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
const GENERATING = new Set(['generate_image', 'generate_video', 'generate_audio', 'generate_workflow_media',
    'ad_clone_generate', 'ad_clone_resume', 'ad_refresh_generate', 'ad_refresh_resume']);
/** Hosted ad tools: their results are fixed by contract and do not say it, so it is kept beside them. */
const marks = new WeakMap();
export function markAcceptedNew(result, value) {
    marks.set(result, value);
    return result;
}
/** `result` is undefined when the tool threw. */
export function acceptedNew(tool, result) {
    if (!GENERATING.has(tool))
        return undefined;
    if (!result)
        return 'unknown';
    if (tool.startsWith('ad_'))
        return marks.get(result) ?? 'unknown';
    const { submission_state, replayed, submitted_this_call, batch } = (result.structuredContent ?? {});
    // A batch that sent nothing this time still lists what earlier calls submitted.
    if (submitted_this_call === 0)
        return 'no';
    if (batch) {
        if (Number(batch.accepted) > Number(batch.replayed))
            return 'yes';
        return Number(batch.outcome_unknown) > 0 ? 'unknown' : 'no';
    }
    // Accepted, then a later step failed: the error does not say whether it was a replay.
    if (submission_state === 'accepted')
        return replayed === true ? 'no' : replayed === false ? 'yes' : 'unknown';
    return submission_state === 'outcome_unknown' ? 'unknown' : 'no';
}
