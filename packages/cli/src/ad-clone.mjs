import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError, localFile, requireThat } from './errors.mjs';
import { upload } from './files.mjs';
import { hash } from './state.mjs';

const quoteId = /^aq_[0-9a-f]{24}$/;
const runId = /^ar_[0-9a-f]{24}$/;
const uncertain = new Set(['submission_unknown', 'connection_failed', 'workflow_unavailable', 'unsupported_response', 'interrupted']);
const hosts = new Set(['files.evolink.ai', 'cdn.evolink.ai', 'media.evolink.ai']);

// Earlier hosted quotes appended upload terms after the result-retention line.
function paymentSummary(summary) {
  const lastLine = '\nResults are available for up to 7 days. The completed run shows their exact expiry.';
  const at = summary.lastIndexOf(lastLine);
  return at < 0 ? summary : summary.slice(0, at + lastLine.length);
}

export async function confirmHostedRun(summary, io, signal) {
  if (!io.stdin.isTTY || !io.stderr.isTTY) return false;
  const terminal = createInterface({ input: io.stdin, output: io.stderr });
  try {
    const answer = await terminal.question(summary + '\nApprove this run? [y/N] ', { signal });
    return /^(yes|y)$/i.test(answer.trim());
  } finally { terminal.close(); }
}

export async function checkAsset(value, video) {
  requireThat(typeof value === 'string' && value.trim(), 'missing_material', 'Supply a reference video and a product photo.');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url;
    try { url = new URL(value); } catch {}
    requireThat(url?.protocol === 'https:' && hosts.has(url.hostname) && !url.port && !url.username && !url.password && !url.hash,
      'invalid_material', 'Use a local file or an uploaded EvoLink HTTPS file URL.');
    return { url: value };
  }
  const info = await localFile(() => stat(value), { file: value });
  const extensions = video ? ['.mp4', '.mov'] : ['.jpg', '.jpeg', '.png', '.webp'];
  requireThat(info.isFile() && extensions.includes(extname(value).toLowerCase()) && info.size > 0 && info.size <= (video ? 100 : 30) * 1024 * 1024,
    'invalid_material', video ? 'Use an MP4 or MOV reference up to 100 MB.' : 'Use a JPG, PNG or WebP photo up to 30 MB.');
  return { file: value };
}

async function waitForRun(call, lookup, seconds, signal) {
  const deadline = Date.now() + seconds * 1000;
  const timer = AbortSignal.timeout(seconds * 1000);
  const stop = signal ? AbortSignal.any([signal, timer]) : timer;
  for (;;) {
    try {
      const value = await call('ad_clone_get_run', lookup, stop);
      if (value.run && !value.run.next_actions?.includes('wait') || value.status === 'not_submitted') return value;
      await delay(Math.min(3000, Math.max(1, deadline - Date.now())), undefined, { signal: stop });
    } catch (error) {
      if (!stop.aborted) throw error;
      const hint = lookup.run_id ? 'evolink ad-clone wait ' + lookup.run_id : 'evolink ad-clone get --quote ' + lookup.quote_id;
      throw new CliError(signal?.aborted ? 'interrupted' : 'wait_timeout',
        'Stopped waiting locally. A confirmed run continues after logout. Check it with ' + hint + '.', lookup, signal?.aborted ? 130 : 1);
    }
  }
}

export async function adClone(action, id, options, context) {
  const { state, server, credentials, workflows, signal, ask } = context;
  const call = (tool, args, stop) => workflows.call(tool, args, stop);
  const get = args => call('ad_clone_get_run', args);
  if (action === 'list') return get({ ...(options.limit && { limit: Number(options.limit) }), ...(options.after && { after: options.after }) });
  if (id?.startsWith('wfr-')) throw new CliError('workflow_run', 'Look up a wfr- run with the workflow commands.');
  if (action === 'get' || action === 'wait') {
    const lookup = options.quote ? { quote_id: options.quote } : { run_id: id };
    requireThat(options.quote ? quoteId.test(options.quote) : runId.test(id), 'invalid_id', 'Use the original run ID or --quote with the original quote ID.');
    return action === 'get' ? get(lookup) : waitForRun(call, lookup, Number(options.timeout ?? 1800), signal);
  }
  const { binding } = await credentials.access();
  const account = hash([server.href, binding]);
  if (action === 'quote') {
    requireThat(['480p', '720p', '1080p'].includes(options.resolution ?? '720p') && Array.from(options.prompt ?? '').length <= 2000,
      'invalid_option', 'Choose 480p, 720p or 1080p and keep production instructions within 2,000 characters.');
    const assets = await Promise.all([checkAsset(options.reference, true), checkAsset(options.product, false),
      ...(options.character ? [checkAsset(options.character, false)] : [])]);
    const urls = [];
    for (const asset of assets) urls.push(asset.url ?? (await upload(asset.file, { ...context, maxMiB: 100 })).file_url);
    const quoted = await call('ad_clone_quote', { reference_url: urls[0], product_url: urls[1], ...(urls[2] && { character_url: urls[2] }),
      resolution: options.resolution ?? '720p', ...(options.prompt && { prompt: options.prompt }), ...(options.locale && { locale: options.locale }) });
    requireThat(quoteId.test(quoted.quote_id) && typeof quoted.quote_receipt === 'string' && typeof quoted.summary === 'string',
      'unsupported_response', 'The service did not return a complete quote.');
    const { quote_receipt, terms_required, terms_summary, terms_version, ...display } = quoted;
    const summary = paymentSummary(quoted.summary);
    await state.write('ad-clone', hash([account, quoted.quote_id]), { quote_receipt, summary });
    return { ...display, summary, text: summary };
  }

  const generating = action === 'generate';
  requireThat(generating ? quoteId.test(options.quote) : runId.test(id), 'invalid_id', 'Use the original quote ID to generate or the run ID to continue.');
  const current = await get(generating ? { quote_id: options.quote } : { run_id: id });
  const quote = generating ? options.quote : current.run?.quote_id ?? current.quote_id;
  requireThat(quoteId.test(quote), 'unsupported_response', 'The service did not return the original quote ID.');
  const finish = value => options.wait ? waitForRun(call, value.run?.id ? { run_id: value.run.id } : { quote_id: quote },
    Number(options.timeout ?? 1800), signal) : value;
  if (generating && current.run || !generating && current.run && !current.run.next_actions?.includes('resume')) return finish(current);
  const journalId = hash([account, quote]);
  const stored = await state.read('ad-clone', journalId);
  const field = generating ? 'generate' : 'resume';
  const replay = current.status === 'awaiting_grant' && stored?.[field]?.request_id;
  if (current.status === 'awaiting_grant' && !replay) return finish(current);
  if (generating) requireThat(stored?.quote_receipt && typeof stored.summary === 'string', 'quote_not_found', 'Use the CLI login and device that saved this quote.');
  const round = current.status === 'awaiting_grant' ? stored?.resume?.round : current.round;
  if (!generating && !Number.isInteger(round)) return finish(current);
  const summary = generating ? paymentSummary(stored.summary) : 'Continue run ' + id + ' under quote ' + quote + '? The whole run is capped at ' + current.approved_credits + ' credits, including completed steps already charged.';
  if (!generating) requireThat(typeof current.approved_credits === 'string' && Number(current.approved_credits) > 0,
    'unsupported_response', 'The service did not return a verified spending cap.');
  const approved = replay || options.confirm || (!options.json && !options['token-stdin'] && await ask?.(summary));
  requireThat(approved, 'confirmation_required', summary + '\nExplicit approval is required. Use --confirm only after approving this quote.');
  const request = await state.lock('ad-' + journalId, async () => {
    const record = await state.read('ad-clone', journalId) ?? {};
    if (record[field] && (generating || record[field].round === round)) return record[field];
    const entry = { request_id: randomUUID(), ...(generating ? {} : { round }) };
    await state.write('ad-clone', journalId, { ...record, [field]: entry });
    return entry;
  });
  let result;
  try {
    result = generating ? await call('ad_clone_generate', { quote_id: quote, quote_receipt: stored.quote_receipt, request_id: request.request_id, confirmed: true })
      : await call('ad_clone_resume', { run_id: id, expected_round: round, request_id: request.request_id, confirmed: true });
  } catch (error) {
    if (!generating && error.code === 'reservation_expired') {
      await state.lock('ad-' + journalId, async () => {
        const record = await state.read('ad-clone', journalId);
        if (record?.resume?.request_id === request.request_id) {
          delete record.resume;
          await state.write('ad-clone', journalId, record);
        }
      });
    }
    if (!uncertain.has(error.code)) throw error;
    const lookup = await get({ quote_id: quote }).catch(() => undefined);
    if (lookup?.run && (generating || lookup.round > round)) return finish(lookup);
    throw new CliError('submission_unknown', 'Submission status unknown. Look up the original run with "evolink ad-clone get --quote ' + quote + '".',
      { quote_id: quote, request_id: request.request_id, lookup_status: lookup?.status ?? lookup?.run?.status ?? 'unknown' }, error.exitCode);
  }
  return finish(result);
}
