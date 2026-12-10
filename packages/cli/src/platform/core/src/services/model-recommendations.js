// Copyright 2024 EvoLink AI. SPDX-License-Identifier: Apache-2.0
// Generated from Evolink-AI/evolink-mcp; adapted for direct REST operations. See platform/LICENSE and platform/NOTICE.
import { startingPrice } from './pricing-client.js';
/** Editorial platform preferences, not measured popularity or a quality ranking.
 * Only live catalog entries with documented inputs and published rates qualify.
 * Specialized editing routes remain searchable without a general-generation boost.
 */
const PREFERENCES = [
    { kind: 'image', pattern: /^gpt-image-2\.6-(flare|sunburst)$/, family: 'gpt-image-2.6', useCase: 'image_generation' },
    { kind: 'image', pattern: /^doubao-seedream-5\.5$/, family: 'seedream-5.5', useCase: 'image_generation' },
    { kind: 'video', pattern: /^seedance-2\.5-(text|image|reference)-to-video$/, family: 'seedance-2.5', useCase: 'video_generation' },
    { kind: 'video', pattern: /^seedance-2\.0-(?:(fast|mini)-)?(text|image|reference)-to-video$/, family: 'seedance-2.0', useCase: 'video_generation' },
    { kind: 'video', pattern: /^wan3\.0-(?:prime-)?(text-to-video|image-to-video|reference-video)$/, family: 'wan3.0', useCase: 'video_generation' },
    { kind: 'audio', pattern: /^evolink-ai-music-v6(?:-(mini|wild))?-beta$/, family: 'evolink-ai-music-v6', useCase: 'music' },
];
export function modelPreference(entry) {
    if (!entry.spec || !entry.priced || !startingPrice(entry.priced))
        return undefined;
    const priority = PREFERENCES.findIndex(item => item.kind === entry.kind && item.pattern.test(entry.id));
    if (priority < 0)
        return undefined;
    const item = PREFERENCES[priority];
    return { priority, basis: 'platform_preference', family: item.family, use_case: item.useCase };
}
export const MODEL_SELECTION_GUIDANCE = [
    'Respect the user\'s explicit model/provider choice, required capabilities and budget before platform preferences.',
    'Compare GPT Image 2.6 and Seedream 5.5 for general images, and use recommend_models for specialized image tasks.',
    'For an unspecified model, consider available Seedance 2.5/2.0 and Wan 3.0 for videos, and EvoLink AI Music V6 for music.',
    'Use speech models for narration/TTS; EvoLink AI Music is a music preference, not a speech default.',
    'Search the preferred families with search_models, then compare suitable candidates with get_model for reference inputs, output settings and billing; choose the correct text/image/reference/edit route.',
    'Explain briefly why the chosen model fits. Fall back to other available models when preferences do not fit the task or budget.',
    'Search order and platform_preference labels are editorial discovery hints, not measured popularity, release dates, quality rankings or the total task cost.',
    'Do not automatically select the first result or a Beta model. Prefer a suitable non-Beta route when comparable, and explain why if choosing Beta.',
    'The EvoLink AI Music V6 IDs (such as evolink-ai-music-v6-beta) end in -beta as part of the ID: use them; do not switch to an older suno-* ID to avoid -beta.',
    'Older suno-* IDs (for example suno-v6, suno-v5, suno-v4.5all, suno-persona) still work as aliases; prefer the evolink-ai-music-* IDs.',
    'Do not invent model IDs, availability, release dates, parameters or prices; missing documentation or rates must be resolved or disclosed before proposing a paid call.',
].join(' ');
