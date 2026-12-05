import path from 'node:path';
import { hash } from './state.mjs';
import { checkAsset } from './ad-clone.mjs';
import { upload, download } from './files.mjs';
import { CliError, requireThat } from './errors.mjs';

const quoteId = /^aq_[a-f0-9]{24}$/;
const runId = /^ar_[a-f0-9]{24}$/;
const languages = ['en', 'zh', 'es', 'id', 'ms', 'th', 'ar', 'pt', 'vi', 'ja', 'ko'];
export const hookStyles = ['gift-recipient', 'specific-problem', 'talking-hook', 'mechanism-first', 'observable-proof',
  'package-reveal', 'gift-handoff', 'product-cold-open', 'contrast-use', 'action-in-progress'];
const validUc = n => Number.isSafeInteger(n) && n > 0;
const validLine = line => line?.trim() && line.length <= 160 && !/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Cc}\uFE0F\u20E3]/u.test(line);

export async function adRefresh(action, id, options, context) {
  const { workflows, server, state, signal, ask } = context;
  const savedId = quote => hash([server.href, 'ad-refresh', quote]);
  const call = (name, args) => workflows.call('ad_refresh_' + name, args, signal);
  if (action === 'quote') {
    const mode = options.mode;
    const versions = Number(options.versions ?? 1);
    const {language, resolution} = options;
    const styles = options['hook-style'];
    const prompt = options.prompt?.trim();
    const from = options['keep-from'], to = options['keep-to'];
    let keep;
    if (from !== undefined || to !== undefined) {
      requireThat(typeof from === 'string' && from.trim() && typeof to === 'string' && to.trim(), 'invalid_option',
        'Supply both --keep-from and --keep-to in seconds.');
      keep = {from:Number(from), to:Number(to)};
      requireThat(Number.isFinite(keep.from) && Number.isFinite(keep.to) && keep.from >= 0 && keep.from < keep.to, 'invalid_option',
        'Choose a nonnegative start and a later end in seconds.');
    }
    requireThat(styles === undefined || (Array.isArray(styles) && styles.length <= versions &&
      new Set(styles).size === styles.length && styles.every(style => hookStyles.includes(style))), 'invalid_option',
      'Choose up to one different hook style per version, in version order.');
    requireThat(resolution === undefined || ['480p','720p','1080p'].includes(resolution), 'invalid_option', 'Choose 480p, 720p or 1080p.');
    requireThat(!prompt || [...prompt].length <= 2000, 'invalid_option', 'Keep the prompt within 2,000 characters.');
    requireThat(['hook_only', 'hook_and_end_card'].includes(mode), 'invalid_mode', 'Choose hook_only or hook_and_end_card.');
    requireThat(Number.isInteger(versions) && versions >= 1 && versions <= 3 && (language === undefined || languages.includes(language)), 'invalid_option',
      'Choose 1–3 versions and a supported two-letter voice language.');
    const photos = options.photo ?? [];
    requireThat(photos.length >= 1 && photos.length <= 3, 'invalid_material', 'Supply 1–3 product photos with --photo.');
    const first = options['end-card-line1'], second = options['end-card-line2'];
    // End card text is optional. Without it, the service makes the end card from the ad.
    requireThat(mode === 'hook_and_end_card' || (first === undefined && second === undefined),
      'invalid_end_card', 'End card text needs --mode hook_and_end_card.');
    requireThat(first === undefined ? second === undefined : validLine(first) && (second === undefined || validLine(second)),
      'invalid_end_card', 'Use --end-card-line2 only with --end-card-line1. Each line can have up to 160 characters, without emoji.');
    requireThat((options['selling-points']?.length ?? 0) <= 1200 && (options.recipient?.length ?? 0) <= 240,
      'invalid_option', 'Keep selling points within 1,200 characters and the gift recipient within 240.');
    const assets = await Promise.all([checkAsset(options.ad, true), ...photos.map(p => checkAsset(p, false))]);
    const urls = [];
    for (const asset of assets) urls.push(asset.url ?? (await upload(asset.file, { ...context, maxMiB: 100 })).file_url);
    const q = await call('quote', { mode, versions, reference_url: urls[0], product_urls: urls.slice(1),
      ...(language && {language}), ...(styles && {hook_style:styles}), ...(prompt !== undefined && {prompt}),
      ...(keep && {keep}), ...(resolution && {resolution}),
      ...(first && { end_card: { line1: first, ...(second && {line2: second}) } }),
      ...(options['selling-points'] && {selling_points: options['selling-points']}), ...(options.recipient && {recipient: options.recipient}) });
    requireThat(quoteId.test(q.quote_id) && validUc(q.estimate_uc) && q.versions === versions && typeof q.summary === 'string',
      'unsupported_response', 'The service did not return a complete estimate.');
    await state.write('ad-refresh', savedId(q.quote_id), { estimate_uc: q.estimate_uc, versions });
    return { ...q, text: q.summary + '\nQuote ID: ' + q.quote_id };
  }
  if (action === 'generate') {
    const quote = options.quote;
    requireThat(quoteId.test(quote), 'invalid_id', 'Supply the quote ID returned with the estimate.');
    const journal = savedId(quote);
    const saved = await state.read('ad-refresh', journal);
    requireThat(validUc(saved?.estimate_uc), 'quote_not_found', 'Get the estimate on this device before confirming.');
    const count = saved.versions + (saved.versions === 1 ? ' version' : ' versions');
    const prompt = 'Generate ' + count + ' for an estimated ' + saved.estimate_uc / 10000 + ' credits? Billed on actual usage; the final amount may differ from this estimate.';
    const approved = options.confirm || (!options.json && !options['token-stdin'] && await ask?.(prompt));
    requireThat(approved, 'confirmation_required', prompt + ' Use --confirm after you approve.');
    // A quote has exactly one confirmation, even after reconnecting or concurrent local retries.
    const request_id = journal;
    try {
      return await call('generate', {quote_id: quote, confirmed_uc: saved.estimate_uc, confirmed: true, request_id});
    } catch (e) {
      if (!['submission_unknown','connection_failed','interrupted','workflow_unavailable','unsupported_response'].includes(e.code)) throw e;
      const run = e.details?.run_id;
      throw new CliError('submission_unknown', runId.test(run) ? 'Check the existing project with evolink ad-refresh status ' + run + '.' :
        'Retry the same ad-refresh generate command. It reuses the original request ID.', {quote_id: quote, request_id, ...(runId.test(run) && {run_id: run})}, e.exitCode);
    }
  }
  requireThat(runId.test(id), 'invalid_id', 'Supply the project ID returned by Generate.');
  if (action === 'status' || action === 'resume') {
    const row = await call('status', {run_id: id});
    if (row.status === 'paused' && quoteId.test(row.new_quote?.quote_id) && validUc(row.new_quote.estimate_uc)) {
      await state.write('ad-refresh', savedId(row.new_quote.quote_id), { estimate_uc: row.new_quote.estimate_uc, versions: row.new_quote.versions });
    }
    if (action === 'resume' && !row.new_quote && ['paused','awaiting_grant'].includes(row.status)) {
      const journal = savedId(id);
      const request = await state.lock('refresh-' + journal.slice(0, 48), async () => {
        const prior = await state.read('ad-refresh', journal);
        if (row.status === 'awaiting_grant') return prior?.request_id;
        requireThat(['insufficient_balance','key_limit_exceeded','access_paused'].includes(row.error?.code), 'not_resumable', 'Check the project status before continuing.');
        const request_id = hash([journal, row.quote_id, row.resume_until]);
        await state.write('ad-refresh', journal, { request_id });
        return request_id;
      });
      if (request) return call('resume', { run_id: id, request_id: request });
    }
    return row;
  }
  requireThat(options.index === undefined || options.output, 'invalid_option', 'Use --index with --output FILE.');
  const index = Number(options.index ?? 1);
  requireThat(Number.isInteger(index) && index >= 1 && index <= 3, 'invalid_option', 'Choose a version from 1 to 3.');
  const row = await call('result', {run_id: id});
  if (!options.output) return row;
  const failures = row.failed_versions ?? [];
  const hooks = (row.hook_clips ?? []).filter(clip => Number.isInteger(clip.version) && clip.version >= 1 && clip.version <= 3
    && failures.includes(clip.version) && (options.index === undefined || clip.version === index));
  const version = row.versions?.find(v => v.version === index);
  const targets = [];
  if (version?.video_url) targets.push({kind:'video', version:index, url:version.video_url, path:options.output});
  const completedHooks = (row.versions ?? []).filter(v => v.hook_video_url && (options.index === undefined || v.version === index))
    .map(v => ({version:v.version, video_url:v.hook_video_url}));
  for (const clip of [...completedHooks, ...hooks]) {
    if (clip.video_url) targets.push({kind:'hook', version:clip.version, url:clip.video_url,
      path:path.join(path.dirname(options.output), `Ad-Refresh-${id}-v${clip.version}-hook.mp4`)});
  }
  let summary = row.text || failures.map(n => `Version ${n} couldn't be completed.`).join('\n');
  if (!targets.length) {
    if (version && !version.video_url) return {...row,ok:false,downloaded:false,text:summary,
      error:{code:'result_expired',message:summary || 'This video can no longer be downloaded.'}};
    if (hooks.length) return {...row,ok:false,downloaded:false,text:summary,
      error:row.error ?? {code:'version_failed',message:`Version ${index} couldn't be completed.`}};
    if (row.status === 'failed') throw new CliError(row.error?.code ?? 'result_not_found', summary,
      {run_id:id, failed_versions:failures});
    requireThat(!failures.includes(index), 'version_failed', summary);
    throw new CliError('result_not_found', 'This project has no such version.');
  }
  const paths = targets.map(target => path.resolve(target.path).toLowerCase());
  requireThat(new Set(paths).size === paths.length, 'duplicate_output_path', 'Choose a finished video filename different from the standalone hook filename.');
  const saved = [], errors = [];
  for (const target of targets) {
    try {
      const file = await download(id,target.path,{server,signal,task:{status:'completed',results:[{kind:'video',url:target.url}]}});
      saved.push({kind:target.kind, version:target.version, path:file.path, size_bytes:file.size_bytes, sha256:file.sha256});
      if (target.kind === 'hook') {
        summary = [summary, 'Saved the hook on its own: ' + file.path].join('\n');
      } else if (failures.length || version?.hook_video_url || version?.hook_expires_at || version?.hook_task_id)
        summary = [`Downloaded V${index} to ${file.path}.`,summary].join('\n');
    } catch (error) {
      if (targets.length === 1 || signal?.aborted) throw error;
      errors.push({kind:target.kind,version:target.version,code:error.code ?? 'download_failed'});
    }
  }
  if (errors.length) {
    const message = errors.map(e => `Could not save V${e.version} (${e.kind}): ${e.code}. Retry that version with --index ${e.version}.`).join('\n');
    return {ok:false, run_id:id,saved_files:saved,download_errors:errors,text:[summary,message].join('\n'),
      error:{code:'download_incomplete',message}};
  }
  const receipt = saved[0];
  const hasHookDetails = !!(version?.hook_video_url || version?.hook_expires_at || version?.hook_task_id || completedHooks.length);
  return {ok:true,run_id:id, version:receipt.version,path:receipt.path,size_bytes:receipt.size_bytes,sha256:receipt.sha256,
    ...(failures.length > 0 && {status:row.status,failed_versions:failures,charged_uc:row.charged_uc,pending_uc:row.pending_uc}),
    ...(hooks.length > 0 && {hook_clips:hooks}),
    ...((hasHookDetails || hooks.length > 0) && {saved_files:saved}),
    ...(hasHookDetails && {versions:row.versions}),
    ...((hasHookDetails || failures.length > 0) && {text:summary})};
}
