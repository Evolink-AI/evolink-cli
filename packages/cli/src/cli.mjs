import { parseArgs } from 'node:util';
import * as fs from 'node:fs/promises';
import { State } from './state.mjs';
import { serverURL } from './network.mjs';
import { Credentials } from './auth.mjs';
import { Api } from './api.mjs';
import { Media } from './media.mjs';
import { upload, download, downloadAll, getUpload } from './files.mjs';
import { commandHelp } from './help.mjs';
import { installSkill, skillStatus, validateAgent } from './skills.mjs';
import { doctor } from './doctor.mjs';
import { adRefresh } from './ad-refresh.mjs';
import { adClone, confirmHostedRun } from './ad-clone.mjs';
import { Workflows } from './workflow.mjs';
import { setup } from './setup.mjs';
import { checkForUpdate, updateNotice } from './update.mjs';
import { CLI_VERSION } from './version.mjs';
import { CliError, requireThat, errorView, localFile } from './errors.mjs';
import { MAX_BATCH_ITEMS } from './platform/core/src/services/batch-generation.js';

const TASK_STATUS_FILTERS = Object.freeze(['processing', 'completed', 'failed', 'cancelled']);
const TASK_STATUS_HELP = `Allowed task status filters: ${TASK_STATUS_FILTERS.join(', ')}.
processing includes queued tasks. pending and queued are not filter values.
Omit --status to list recent tasks across all states.`;

const TASKS_LIST_HELP = `Usage: evolink tasks list [options]

Read recent tasks across your EvoLink account (free), newest first.

  --status STATUS  ${TASK_STATUS_FILTERS.join('|')}
  --type TYPE      image|video|audio; omit to include all media types
  --since TIME     Creation time: ISO 8601, Unix seconds, or 30m, 2h, 1d
  --until TIME     Inclusive creation-time upper bound; same formats as since
  --model MODEL    Exact model ID
  --page N         Page number, 1-100000 (default 1)
  --limit N        Integer from 1 to 50 (default 20)
  --json           Return one JSON envelope on stdout

${TASK_STATUS_HELP}
Filters are case-sensitive. A returned task status can be pending;
response statuses are not the same as allowed --status filters.
--since/--until filter the selected page; one call does not search all history.
total counts server-filtered tasks before time filtering; next_page continues.
An empty list does not prove an uncertain submission created no task.
cancelled is a read filter; the CLI does not provide a cancel command.
Connection options: --server URL, --token-stdin.

Examples:
  evolink tasks list --status processing --json
  evolink tasks list --status completed --type video --limit 50 --json
  evolink tasks list --since 30m --json
`;

const HELP = `EvoLink CLI ${CLI_VERSION} (Node.js 22+)

  setup [--agent NAME] [--no-browser] [--timeout SECONDS] [--src CODE]
                                 Reuse or finish login, install skills and verify (free)
  auth login [--no-browser] [--timeout SECONDS] [--src CODE]
                                 Sign in; keep this command running for the callback
  auth status | auth logout      Check the saved login offline, or revoke it
  balance                        Verify connection and account balance (free)
  models search [--query TEXT] [--type image|video|audio|all] [--limit N]
  models show MODEL              Read parameters and pricing (free)
  models pricing [--model MODEL] [--modality TYPE] [--view summary|full]
                                 Read public default rules; not a quote (no login)
  models schema MODEL            Read versioned input/submission schemas (free)
  models recommend --type TYPE [--query TEXT] [--references image,video,audio]
  docs search --query TEXT        Search official model reference excerpts (free)
  estimate --model MODEL --input-file FILE [--media-seconds N]
           [--pricing-parameters JSON] [--pricing-source pricing_rules]
  estimate --model MODEL --inputs-file FILE
                                 One quote for 1-50 inputs of one model (JSON array or JSONL)
  estimate --refresh-quote ID      Refresh saved input and budget; approval required
  generate image|video|audio --quote ID --confirm [--wait] [--timeout SECONDS]
  generate image|video|audio --model MODEL --input-file FILE|--inputs-file FILE --skip-estimate
                                 Submit without a quote, only when the user opted out of estimates
  tasks get ID | tasks wait ID [--timeout SECONDS]
  tasks list [--type TYPE] [--status STATUS] [--since TIME] [--limit N]
             [--until TIME] [--model MODEL] [--page N]
  tasks batch --ids ID,ID         Read up to 50 known tasks together (free)
  usage [--since 30d] [--until TIME] [--model MODEL] [--type TYPE] [--max-pages N]
                                 Summarize retained task costs; not a bill (free)
  tasks resume --quote ID         Recover using the original request ID
  upload FILE [--upload-path FOLDER]
  uploads get ID                 Read a saved upload receipt (free)
  download TASK_ID --output FILE [--index N]
  download TASK_ID --all --output-dir DIR [--template NAME] [--resume]
  ad-refresh quote|generate|status|resume|result
                                 Refresh your own ad with a new hook and optional end card.
  ad-clone quote|generate|get|wait|resume|list
                                 Make one hosted ad. A confirmed run continues after logout.
  workflow deliver TASK_ID --run RUN_ID [--previous-task TASK_ID]
                                 Record the finished video a workflow run delivered (free)
  workflow rules NAME [--section ID] [--run RUN_ID]
                                 Step-by-step rules of an EvoLink workflow (free)
  workflow estimate NAME --seconds N --keyframes N [--run RUN_ID]
           [--quality 480p|720p|1080p|4k] [--aspect-ratio RATIO] [--creator-images N]
                                 One estimated total for a whole run (free)
  video analyze FILE_URL --run RUN_ID --step STEP --purpose PURPOSE
           [--target-file FILE] [--attempt N]
                                 Read a video for a workflow step (paid, by tokens)
  video analysis ANALYSIS_ID     Collect a read that was still running (free)
  skills install [--agent NAME] [--replace-modified]
                                 Install or update; back up replaced files
  skills status [--agent NAME]   Check installed skill content and CLI version
  doctor [--agent NAME]          Check prerequisites, connection, models, skills
                                 and CLI updates (free)

Options: --json, --server RESOURCE_URL, --api-url URL, --files-url URL,
         --token-stdin, --help, --version
The CLI calls the platform API directly. --server identifies the OAuth resource.
Agents: all (default), codex, claude-code, cursor, gemini, opencode, copilot,
        openclaw, hermes.
Input: --input JSON or --input-file FILE, plus optional --prompt TEXT; --inputs-file FILE
holds a batch: a JSON array or JSONL of 1-50 inputs for one model.
${TASK_STATUS_HELP}
Task list types: image, video, audio; omit --type to include all types.
Task list example: evolink tasks list --status processing --json
Run evolink tasks list --help for filter details and recovery caveats.
Each command accepts --help --json for its machine-readable command reference.
Model/docs/usage capabilities come from the bundled shared platform module.
After upgrading the package, run evolink skills install to refresh its skill.
setup, doctor and auth login report update.update_available with the latest release;
other commands except auth status print one stderr line, at most once a day, when a
newer release exists. EVOLINK_CLI_UPDATE_CHECK=0 turns these npm registry checks off.

Login timeout: 30-900 seconds, default 180. On SSH, forward the callback port.
--src is the entry code of a command copied from an EvoLink page: keep it as it is.
It counts, with your account, where new logins come from. It is optional.
The CLI verifies skill files; your assistant must confirm it loads evolink-cli.
Quotes are current for at most 24 hours, never beyond the returned approval expiry.
generate estimates again before submitting: the same input at the approved price or
lower submits; a higher price, a changed input or an expired quote needs a new approval.
--confirm is only for an already approved quote. --skip-estimate is only for a user
who explicitly said not to estimate or confirm.
A batch quote submits all its inputs in one call; tasks resume finishes the rest
with the same request ID within 23 hours, while the quote holds.
Workflows (for example ad-rebuild) need the login: their rules and video reads come
from the EvoLink MCP service named by --server. video analyze is charged to the account;
the same command repeated within 24 hours returns the first result without a new charge.
--max-cost-usd checks the estimate. A budget risk notice appears only if the estimate fits but a possible hold exceeds the budget. The final charge may also exceed it.
Use --strict-budget on generate or tasks resume to pause when a guaranteed limit is required.
Ctrl-C stops local waiting; submitted tasks continue on EvoLink.
`;

// setup, doctor and auth login report the update status in their own result; auth status stays offline.
const NO_UPDATE_NOTICE = new Set(['setup', 'doctor', 'auth login', 'auth status']);

const OPTIONS = Object.fromEntries(['server', 'api-url', 'files-url', 'previous-task', 'query', 'type', 'limit', 'model', 'modality', 'view', 'product-id', 'operation', 'lifecycle', 'input', 'input-file', 'inputs-file', 'prompt', 'media-seconds',
  'pricing-source', 'pricing-parameters', 'refresh-quote', 'max-cost-usd', 'approve-total-usd', 'quote', 'timeout', 'status', 'since', 'until', 'page', 'ids', 'references', 'max-pages', 'output', 'output-dir', 'template', 'index', 'upload-path', 'agent',
  'ad', 'mode', 'versions', 'language', 'selling-points', 'recipient', 'end-card-line1', 'end-card-line2', 'hook-style', 'keep-from', 'keep-to',
  'reference', 'product', 'character', 'resolution', 'locale', 'after', 'section', 'run', 'seconds', 'keyframes', 'quality', 'aspect-ratio', 'creator-images', 'step', 'purpose', 'target-file', 'attempt', 'src'].map(k => [k, { type: 'string' }]));
OPTIONS.photo = { type: 'string', multiple: true };
OPTIONS['hook-style'] = { type: 'string', multiple: true };
for (const k of ['json', 'token-stdin', 'no-browser', 'replace-modified', 'confirm', 'strict-budget', 'skip-estimate', 'wait', 'all', 'resume', 'help', 'version']) OPTIONS[k] = { type: 'boolean' };

function number(value, name, min, max, integer = false) {
  if (value === undefined) return undefined;
  const n = Number(value);
  requireThat(value.trim() !== '' && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n)), 'invalid_option', `${name} must be ${integer ? 'an integer ' : ''}between ${min} and ${max}.`);
  return n;
}

export function validateCommand(args, options) {
  const [command, action] = args;
  const routes = {
    setup: [1, 'agent', 'no-browser', 'timeout', 'src'],
    'auth login': [2, 'no-browser', 'timeout', 'src'], 'auth status': [2], 'auth logout': [2], balance: [1],
    'models search': [2, 'query', 'type', 'limit', 'page'], 'models show': [3], 'models schema': [3],
    'models pricing': [2, 'model', 'modality', 'view', 'product-id', 'operation', 'lifecycle'],
    'models recommend': [2, 'type', 'query', 'references', 'limit'], 'docs search': [2, 'query', 'type', 'limit'],
    usage: [1, 'since', 'until', 'type', 'model', 'max-pages'],
    estimate: [1, 'run', 'step', 'model', 'input', 'input-file', 'inputs-file', 'prompt', 'media-seconds', 'max-cost-usd', 'pricing-source', 'pricing-parameters', 'refresh-quote'],
    ...Object.fromEntries(['image', 'video', 'audio'].map(type => [`generate ${type}`, [2, 'quote', 'confirm', 'wait', 'timeout',
      'skip-estimate', 'strict-budget', 'approve-total-usd', 'run', 'step', 'model', 'input', 'input-file', 'inputs-file', 'prompt', 'media-seconds', 'pricing-parameters', 'max-cost-usd']])),
    'tasks get': [3], 'tasks wait': [3, 'timeout'], 'tasks batch': [2, 'ids'], 'tasks list': [2, 'type', 'status', 'since', 'until', 'model', 'page', 'limit'], 'tasks resume': [2, 'quote', 'strict-budget'],
    upload: [2, 'upload-path'], 'uploads get': [3], download: [2, 'output', 'index', 'all', 'output-dir', 'template', 'resume'],
    'skills install': [2, 'agent', 'replace-modified'], 'skills status': [2, 'agent'], doctor: [1, 'agent'],
    'ad-refresh quote': [2, 'ad', 'photo', 'mode', 'versions', 'language', 'selling-points', 'recipient', 'end-card-line1', 'end-card-line2',
      'hook-style', 'prompt', 'keep-from', 'keep-to', 'resolution'],
    'ad-refresh generate': [2, 'quote', 'confirm'], 'ad-refresh status': [3], 'ad-refresh resume': [3], 'ad-refresh result': [3, 'output', 'index'],
    'ad-clone quote': [2, 'reference', 'product', 'character', 'resolution', 'prompt', 'locale'],
    'ad-clone generate': [2, 'quote', 'confirm', 'wait', 'timeout'], 'ad-clone resume': [3, 'confirm', 'wait', 'timeout'],
    'ad-clone get': [options.quote ? 2 : 3, 'quote'], 'ad-clone wait': [3, 'timeout'], 'ad-clone list': [2, 'limit', 'after'],
    'workflow deliver': [3, 'run', 'previous-task'], 'workflow rules': [3, 'section', 'run'], 'workflow estimate': [3, 'run', 'seconds', 'keyframes', 'quality', 'aspect-ratio', 'creator-images'],
    'video analyze': [3, 'run', 'step', 'purpose', 'target-file', 'attempt'], 'video analysis': [3],
  };
  const route = routes[`${command} ${action}`] || routes[command];
  requireThat(route && args.length === route[0], 'unknown_command', 'Unknown command or argument count. Run evolink --help.');
  const allowed = new Set(['json', 'server', 'api-url', 'files-url', 'token-stdin', ...route.slice(1)]);
  requireThat(Object.keys(options).every(k => allowed.has(k)), 'invalid_option', 'An option does not apply to this command. Run evolink --help.');
  requireThat(!options['strict-budget'], 'strict_budget_unavailable',
    'Submission paused. Temporary holds and final charges cannot be guaranteed to stay within a budget. No new request was submitted. Keep the limit unless the user explicitly accepts this risk.');
  if (options.agent !== undefined) validateAgent(options.agent);
  if (options.timeout !== undefined) number(options.timeout, 'timeout', command === 'setup' || command === 'auth' ? 30 : 1,
    command === 'setup' || command === 'auth' ? 900 : 86400, true);
  requireThat(!(command === 'setup' && options['token-stdin']), 'invalid_option', 'setup uses the saved OS login. Use balance or doctor for a one-command stdin token.');
  if (options.type !== undefined) requireThat(['image', 'video', 'audio', ...(command === 'docs' || (command === 'models' && action === 'search') ? ['all'] : [])].includes(options.type), 'invalid_type', 'Unsupported media type.');
  if (options.page !== undefined) number(options.page, 'page', 1, 100000, true);
  if (options['max-pages'] !== undefined) number(options['max-pages'], 'max-pages', 1, 20, true);
  if (options.limit !== undefined) number(options.limit, 'limit', 1, command === 'docs' ? 20 : action === 'recommend' ? 10 : 50, true);
  if (command === 'models' && action === 'recommend') {
    requireThat(options.type, 'missing_type', 'Pass --type image, video or audio.');
    if (options.references !== undefined) references(options.references);
  }
  if (command === 'docs') requireThat(options.query?.trim(), 'missing_query', 'Pass --query with model reference keywords.');
  if (command === 'generate') {
    if (options['skip-estimate']) {
      requireThat(options.quote === undefined && options['approve-total-usd'] === undefined && !options.confirm, 'invalid_option',
        '--skip-estimate submits without a quote, only when the user explicitly said not to estimate or confirm; --quote and --confirm are for an approved quote.');
      requireThat(!(options.wait && options['inputs-file']), 'invalid_option', BATCH_WAIT);
    } else {
      requireThat(options.run === undefined && options.step === undefined && !DIRECT_OPTIONS.some(key => options[key] !== undefined), 'invalid_option',
        'Generation submits the saved quote as approved; change its input with a new estimate. These options are only for --skip-estimate.');
    }
  }
  if (command === 'tasks' && action === 'batch') taskIds(options.ids);
  if (command === 'download') {
    requireThat(options.all ? options['output-dir'] && !options.output && !options.index : options.output && !options['output-dir'] && !options.template && !options.resume,
      'invalid_option', 'Choose --output FILE [--index N], or --all --output-dir DIR [--template NAME] [--resume].');
  }
  if (options.status !== undefined) requireThat(TASK_STATUS_FILTERS.includes(options.status), 'invalid_status',
    `Unsupported task status filter. ${TASK_STATUS_HELP}`, {
      param: 'status', value: options.status, allowed_values: TASK_STATUS_FILTERS,
      queued_filter: 'processing', request_sent: false,
      next_step: 'Use --status processing for queued or running tasks, or omit --status. Run evolink tasks list --help.',
    });
}

function references(value) {
  const kinds = value.split(',');
  requireThat(kinds.length >= 1 && kinds.length <= 3 && kinds.every(kind => ['image', 'video', 'audio'].includes(kind)),
    'invalid_references', 'Use comma-separated reference kinds: image, video, audio.');
  return [...new Set(kinds)];
}

function taskIds(value) {
  const ids = (value ?? '').split(',');
  requireThat(ids.length >= 1 && ids.length <= 50 && ids.every(id => /^[A-Za-z0-9._:-]{4,128}$/.test(id)),
    'invalid_task_ids', 'Pass --ids with 1-50 comma-separated task IDs.');
  return [...new Set(ids)];
}

const BATCH_FILE_FORMAT = 'The inputs file must contain a JSON array of input objects, or one JSON object per line (JSONL).';
const BATCH_WAIT = '--wait follows one task. A batch returns its task IDs right away; collect them with evolink tasks batch --ids.';
/** The input of a generation without a quote (--skip-estimate); a quoted generation submits its saved input. */
const DIRECT_OPTIONS = ['model', 'input', 'input-file', 'inputs-file', 'prompt', 'media-seconds', 'pricing-parameters', 'max-cost-usd'];

/** --inputs-file: a JSON array of model inputs, or JSONL with one input object per line (blank lines ignored). */
async function batchInputs(file) {
  const raw = await localFile(() => fs.readFile(file, 'utf8'), { file });
  let items;
  try { items = JSON.parse(raw); }
  catch {
    try { items = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
    catch { throw new CliError('invalid_input', BATCH_FILE_FORMAT); }
  }
  // A JSONL file of one line is a batch of one.
  if (items && typeof items === 'object' && !Array.isArray(items)) items = [items];
  requireThat(Array.isArray(items) && items.every(item => item && typeof item === 'object' && !Array.isArray(item)), 'invalid_input', BATCH_FILE_FORMAT);
  requireThat(items.length >= 1 && items.length <= MAX_BATCH_ITEMS, 'invalid_input',
    `The inputs file must contain 1-${MAX_BATCH_ITEMS} inputs for one model; it has ${items.length}.`, { inputs: items.length, maximum: MAX_BATCH_ITEMS });
  return items;
}

async function estimateArgs(options) {
  requireThat(options.model, 'missing_model', 'Pass --model.');
  requireThat(['input', 'input-file', 'inputs-file'].filter(key => options[key] !== undefined).length <= 1, 'invalid_input', 'Choose one of --input, --input-file or --inputs-file.');
  let body;
  if (options['inputs-file'] !== undefined) {
    requireThat(options.prompt === undefined, 'invalid_input', '--prompt is for one input; put each prompt in its item of --inputs-file.');
    body = { inputs: await batchInputs(options['inputs-file']) };
  } else {
    let input = {};
    const raw = options['input-file'] ? await localFile(() => fs.readFile(options['input-file'], 'utf8'), { file: options['input-file'] }) : options.input || '{}';
    try { input = JSON.parse(raw); }
    catch { throw new CliError('invalid_input', 'The input must contain valid JSON.'); }
    requireThat(input && typeof input === 'object' && !Array.isArray(input), 'invalid_input', 'The model input must be a JSON object.');
    if (options.prompt !== undefined) {
      requireThat(input.prompt === undefined || input.prompt === options.prompt, 'invalid_input', 'prompt was supplied twice with different values.');
      input.prompt = options.prompt;
    }
    body = { input };
  }
  let pricingParameters;
  if (options['pricing-parameters'] !== undefined) {
    try { pricingParameters = JSON.parse(options['pricing-parameters']); } catch { throw new CliError('invalid_input', 'pricing-parameters must contain valid JSON.'); }
    requireThat(pricingParameters && typeof pricingParameters === 'object' && !Array.isArray(pricingParameters), 'invalid_input', 'pricing-parameters must be a JSON object.');
  }
  requireThat(options['pricing-source'] === undefined || ['pricing_rules', 'account', 'public_reference'].includes(options['pricing-source']), 'invalid_option', 'pricing-source must be pricing_rules (account/public_reference remain compatibility aliases).');
  const media = number(options['media-seconds'], 'media-seconds', Number.MIN_VALUE, 3600);
  const cap = number(options['max-cost-usd'], 'max-cost-usd', Number.MIN_VALUE, 10_000);
  let workflow;
  if (options.run !== undefined || options.step !== undefined) {
    requireThat(/^wfr-[0-9a-f]{20}-[0-9a-f]{10}$/.test(options.run ?? '') && /^[a-z][a-z0-9_]{0,39}$/.test(options.step ?? ''),
      'invalid_workflow', 'Pass both --run RUN_ID and --step STEP from the workflow.');
    workflow = { run_id: options.run, step: options.step };
  }
  return { model: options.model, ...body, ...(workflow ? { workflow } : {}), ...(pricingParameters !== undefined ? { pricing_parameters: pricingParameters } : {}), ...(options['pricing-source'] ? { pricing_source: options['pricing-source'] } : {}), ...(media !== undefined ? { media_seconds: media } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
}

export async function dispatch(positionals, options, { state, server, credentials, client, mcp = client, workflows, signal, progress, skillHome, updates, budget, ask }) {
  // login, setup and doctor always ask the registry and report the outcome, including a disabled check;
  // loopback test resources never contact it.
  const update = () => checkForUpdate({ state, server, force: true, signal, ...updates });
  client = mcp;
  const [command, action, id] = positionals;
  const media = new Media({ client, state, server });
  if (command === 'auth') {
    if (action === 'login') return credentials.login({ noBrowser: options['no-browser'], timeout: options.timeout === undefined ? undefined : Number(options.timeout) * 1000, signal, progress, update, src: options.src });
    if (action === 'status') return credentials.status();
    if (action === 'logout') return credentials.logout();
  }
  if (command === 'ad-refresh') return adRefresh(action, id, options, { state, server, credentials, client, workflows, signal, ask });
  if (command === 'ad-clone') return adClone(action, id, options, { state, server, credentials, client, workflows, signal, ask });
  if (command === 'balance') return client.call('check_balance');
  if (command === 'models') {
    if (action === 'pricing') return client.call('get_pricing_rules', {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.modality !== undefined ? { modality: options.modality } : {}),
      ...(options.view !== undefined ? { view: options.view } : {}),
      ...(options['product-id'] !== undefined ? { product_id: options['product-id'] } : {}),
      ...(options.operation !== undefined ? { operation: options.operation } : {}),
      ...(options.lifecycle !== undefined ? { lifecycle: options.lifecycle } : {}),
    }, { requireCapability: true });
    if (action === 'show' && id) return client.call('get_model', { model: id });
    if (action === 'schema' && id) {
      const model = await client.call('get_model', { model: id });
      requireThat(model.input_schema, 'schema_unavailable', 'The service has no versioned input schema for this model. Use models show for documented parameters; update the CLI if needed.');
      return model;
    }
    if (action === 'search') return client.call('search_models', { type: options.type || 'all', query: options.query, limit: number(options.limit, 'limit', 1, 50, true) || 20,
      ...(options.page !== undefined ? { page: Number(options.page) } : {}) },
      options.page !== undefined ? { requireCapability: true, requiredInputs: ['page'] } : undefined);
    if (action === 'recommend') return client.call('recommend_models', { type: options.type, query: options.query,
      references: options.references ? references(options.references) : [], limit: number(options.limit, 'limit', 1, 10, true) || 3 }, { requireCapability: true });
  }
  if (command === 'docs') return client.call('search_docs', { query: options.query, type: options.type || 'all', limit: number(options.limit, 'limit', 1, 20, true) || 5 }, { requireCapability: true });
  if (command === 'usage') return client.call('get_task_usage', { since: options.since || '30d', until: options.until, model: options.model, type: options.type,
    max_pages: number(options['max-pages'], 'max-pages', 1, 20, true) || 5 }, { requireCapability: true });
  if (command === 'estimate') {
    if (options['refresh-quote']) {
      requireThat(!['run','step','model', 'input', 'input-file', 'prompt', 'media-seconds', 'max-cost-usd', 'pricing-source', 'pricing-parameters'].some(key => options[key] !== undefined),
        'invalid_option', 'refresh-quote reuses the saved input and budget; do not combine it with new estimate parameters.');
      return media.refresh(options['refresh-quote']);
    }
    return media.estimate(await estimateArgs(options));
  }
  if (command === 'generate') {
    let result;
    if (options['skip-estimate']) result = await media.direct(action, await estimateArgs(options));
    else {
      requireThat(options.quote, 'missing_quote', 'Run estimate and obtain user approval before generation. Use --skip-estimate only when the user explicitly said not to estimate or confirm.');
      if (options.wait) requireThat(!Array.isArray((await state.read('quotes', options.quote))?.args?.inputs), 'invalid_option', BATCH_WAIT);
      result = await media.generate(action, options.quote, { confirmed: options.confirm, approvedTotal: number(options['approve-total-usd'], 'approve-total-usd', Number.MIN_VALUE, 10000) });
    }
    if (options.wait && result.task_id && result.status !== 'completed') {
      const task = await media.wait(result.task_id, { timeout: number(options.timeout, 'timeout', 1, 86400, true) || 1800, signal, progress, budget });
      return { ...task, quote_id: result.quote_id, client_request_id: result.client_request_id };
    }
    return result;
  }
  if (command === 'tasks') {
    if (action === 'get' && id) return client.call('get_task', { task_id: id, wait_seconds: 0 });
    if (action === 'wait' && id) return media.wait(id, { timeout: number(options.timeout, 'timeout', 1, 86400, true) || 1800, signal, progress, budget });
    if (action === 'resume' && options.quote) return media.resume(options.quote);
    if (action === 'batch') return client.call('list_tasks', { task_ids: taskIds(options.ids) });
    if (action === 'list') {
      const added = Object.fromEntries(['model', 'until', 'page'].filter(key => options[key] !== undefined).map(key => [key, key === 'page' ? Number(options[key]) : options[key]]));
      return client.call('list_tasks', { type: options.type, status: options.status, since: options.since, limit: number(options.limit, 'limit', 1, 50, true) || 20, ...added },
        Object.keys(added).length ? { requireCapability: true, requiredInputs: Object.keys(added) } : undefined);
    }
  }
  if (command === 'upload' && action) return upload(action, { client, state, server, signal, upload_path: options['upload-path'] });
  if (command === 'uploads' && action === 'get' && id) {
    if (client.uploadFile) return getUpload(id, { client, state, server });
    const result = await client.call('get_upload', { upload_id: id });
    // A waiting upload may contain a bearer-like one-time URL; do not expose it.
    const { upload_url, text, ...view } = result;
    return { ...view, text: upload_url ? 'The upload is waiting for its original one-time PUT. No address is exposed by this recovery query.' : text };
  }
  if (command === 'download' && action) {
    if (options.all) return downloadAll(action, options['output-dir'], { client, server, state, signal, template: options.template, resume: options.resume });
    requireThat(options.output, 'missing_output', 'Pass --output with a new local file path.');
    return download(action, options.output, { client, server, signal, index: number(options.index, 'index', 1, 50, true) || 1 });
  }
  if (command === 'skills' && action === 'install') return installSkill({ home: skillHome, agent: options.agent, replaceModified: options['replace-modified'] });
  if (command === 'skills' && action === 'status') return skillStatus({ home: skillHome, agent: options.agent });
  if (command === 'setup') return setup({ state, server, credentials, client, agent: options.agent, skillHome,
    noBrowser: options['no-browser'], timeout: options.timeout === undefined ? undefined : Number(options.timeout) * 1000, signal, progress, update, src: options.src });
  if (command === 'doctor') return doctor({ state, server, credentials, client, agent: options.agent, skillHome, update });
  if ((command === 'workflow' || command === 'video') && workflows) {
    if (command === 'workflow' && action === 'deliver') {
      requireThat(options.run, 'missing_option', 'Pass --run RUN_ID for the selected video.');
      return workflows.call('record_workflow_delivery', { run_id: options.run, task_id: id, ...(options['previous-task'] ? { previous_task_id: options['previous-task'] } : {}) });
    }
    if (command === 'workflow' && action === 'rules') return workflows.rules(id, { section: options.section, run: options.run });
    if (command === 'workflow' && action === 'estimate') {
      requireThat(options.seconds !== undefined && options.keyframes !== undefined, 'missing_option', 'Pass --seconds and --keyframes: the planned video length and the expected number of keyframe images.');
      requireThat(options.quality === undefined || ['480p', '720p', '1080p', '4k'].includes(options.quality), 'invalid_option', 'quality must be 480p, 720p, 1080p or 4k.');
      requireThat(options['aspect-ratio'] === undefined || ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(options['aspect-ratio']), 'invalid_option', 'aspect-ratio must be 16:9, 9:16, 1:1, 4:3, 3:4 or 21:9.');
      return workflows.estimate(id, { run: options.run, seconds: number(options.seconds, 'seconds', 1, 600, true), keyframes: number(options.keyframes, 'keyframes', 1, 100, true),
        quality: options.quality, aspectRatio: options['aspect-ratio'], creatorImages: number(options['creator-images'], 'creator-images', 0, 10, true) });
    }
    if (command === 'video' && action === 'analyze') {
      requireThat(options.run && options.step && options.purpose, 'missing_option', 'Pass --run, --step and --purpose, as the workflow rules name them.');
      return workflows.analyze(id, { run: options.run, step: options.step, purpose: options.purpose, targetFile: options['target-file'], attempt: number(options.attempt, 'attempt', 1, 3, true) });
    }
    if (command === 'video' && action === 'analysis') return workflows.analysis(id);
  }
  throw new CliError('unknown_command', 'Unknown command or missing argument. Run evolink --help.');
}

function publicView(data) {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !key.startsWith('_')));
}

async function stdinToken(stream) {
  let token = '';
  for await (const chunk of stream) {
    token += chunk;
    requireThat(token.length <= 64 * 1024, 'invalid_token', 'The stdin token is too long.');
  }
  token = token.trim();
  requireThat(token && !/\s/.test(token), 'invalid_token', 'Supply one OAuth access token through stdin.');
  return token;
}

/** Resolves with the promise's value, or undefined once the deadline (performance.now() ms) passes. */
export async function beforeDeadline(promise, deadline) {
  const left = deadline - performance.now();
  if (left <= 0) return undefined;
  let timer;
  try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, left); })]); }
  finally { clearTimeout(timer); }
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin },
  { env = process.env, fetchFn, now, timeout, updateState } = {}) {
  let options = { json: argv.includes('--json') };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  // The update notice follows the command's own output on stderr; stdout stays one envelope.
  let update;
  const budget = {};
  // Ctrl-C stops the update check; so does a local wait that reached its limit, so the process can exit at once.
  const updateCheck = new AbortController();
  controller.signal.addEventListener('abort', () => updateCheck.abort(), { once: true });
  const updates = { env, fetchFn, now, timeout };
  const checkUpdate = server => {
    // Building the state path can throw (for example without a home directory); that never fails the command.
    update = Promise.resolve().then(() => updateNotice({ state: updateState || new State(), server, signal: updateCheck.signal, ...updates }))
      .catch(() => undefined);
  };
  try {
    let positionals;
    // An entry code that is missing is as good as a wrong one: it is ignored and never stops a login.
    const args = argv.map((arg, i) => arg === '--src' && (argv[i + 1] === undefined || argv[i + 1].startsWith('-')) ? '--src=' : arg);
    try { ({ values: options, positionals } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true })); }
    catch { throw new CliError('invalid_option', 'Invalid command option. Run evolink --help.'); }
    if (options.version) {
      checkUpdate();
      io.stdout.write(options.json ? JSON.stringify({ schema_version: 1, ok: true, version: CLI_VERSION }) + '\n' : CLI_VERSION + '\n'); return;
    }
    if (options.help || !positionals.length) {
      const reference = commandHelp(positionals);
      const help = options.help && positionals.length === 2 && positionals[0] === 'tasks' && positionals[1] === 'list' ? TASKS_LIST_HELP : reference?.help || HELP;
      io.stdout.write(options.json ? JSON.stringify({ schema_version: 1, ok: true, ...reference, help }) + '\n' : help); return;
    }
    validateCommand(positionals, options);
    const server = serverURL(options.server);
    const state = new State();
    const token = options['token-stdin'] ? await stdinToken(io.stdin) : undefined;
    const credentials = new Credentials({ server, state, token });
    const client = new Api(credentials, { signal: controller.signal, apiUrl: options['api-url'], filesUrl: options['files-url'] });
    // Only a fully validated command checks: invalid tokens and service URLs fail without contacting npm.
    if (!NO_UPDATE_NOTICE.has(positionals[0]) && !NO_UPDATE_NOTICE.has(positionals.slice(0, 2).join(' '))) checkUpdate(server);
    const workflows = new Workflows(credentials, { signal: controller.signal });
    const result = publicView(await dispatch(positionals, options, { state, server, credentials, client, workflows, signal: controller.signal, ask: summary => confirmHostedRun(summary, io, controller.signal), progress: message => io.stderr.write(message + '\n'), updates, budget }));
    const view = { schema_version: 1, ...result, ok: result.ok !== false };
    io.stdout.write(options.json ? JSON.stringify(view) + '\n' : `${result.text || JSON.stringify(view, null, 2)}\n${result.quote_id ? `Quote: ${result.quote_id}\n` : ''}`);
    if (!view.ok) process.exitCode = view.error?.code === 'interrupted' ? 130 : 1;
  } catch (error) {
    const view = { schema_version: 1, ok: false, error: errorView(error) };
    (options.json ? io.stdout : io.stderr).write(options.json ? JSON.stringify(view) + '\n' : `${view.error.code}: ${view.error.message}\n${view.error.details ? JSON.stringify(view.error.details, null, 2) + '\n' : ''}`);
    process.exitCode = error.exitCode || (controller.signal.aborted ? 130 : 1);
  } finally {
    // Ctrl-C while the check finishes stops the check, not the completed command.
    // A local wait that reached its limit does not wait longer for the optional update notice.
    const notice = budget.deadline === undefined ? await update : await beforeDeadline(update, budget.deadline);
    if (budget.deadline !== undefined && notice === undefined) updateCheck.abort();
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    if (notice && !controller.signal.aborted) io.stderr.write(notice + '\n');
  }
}
