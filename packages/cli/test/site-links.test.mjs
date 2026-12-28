// Every EvoLink site link the CLI writes itself is tagged ?utm_source=cli, in the JSON and in the text it prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CliError, errorView } from '../src/errors.mjs';
import { Media, RECOVERY_WINDOW_MS } from '../src/media.mjs';
import { installSkill } from '../src/skills.mjs';
import { State, hash } from '../src/state.mjs';

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-26T00:00:00Z');
const SERVER = 'https://mcp.evolink.ai/mcp';
const DASHBOARD = 'https://evolink.ai/dashboard?utm_source=cli';
const GUIDANCE = `Sign in with the same EvoLink account at ${DASHBOARD}, then check the task and charges.`;

async function homeFor(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-site-links-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

/** A saved quote as an earlier command left it, and what the CLI prints when `run` fails on it. */
async function journal(t) {
  const state = new State(await homeFor(t));
  const answers = {};
  const client = {
    credentials: { access: async () => ({ binding: 'links-test' }) },
    async call(name, args) { assert.ok(answers[name], `unexpected call: ${name}`); return answers[name](args); },
  };
  const media = new Media({ client, state, server: new URL(SERVER), now: () => NOW });
  async function save(id, fields = {}) {
    const { args = { model: 'fixture-image', input: { prompt: id } }, ...rest } = fields;
    const quote = { id, server: SERVER, binding: 'links-test', type: 'image', args, args_hash: hash(args), state: 'quoted', skip_estimate: true,
      created_at: NOW - HOUR, expires_at: NOW + HOUR, client_request_id: `cli-${id}`, ...rest };
    await state.write('quotes', id, quote);
    return quote;
  }
  async function fails(run) {
    let error;
    try { await run(); } catch (e) { error = e; }
    assert.ok(error instanceof CliError, `expected a refusal, got ${error}`);
    return errorView(error);
  }
  return { media, state, answers, save, fails };
}

function linked(view, code) {
  assert.equal(view.code, code);
  assert.equal(view.details.dashboard_url, DASHBOARD);
  assert.equal(view.details.dashboard_guidance?.includes(DASHBOARD), true, view.details.dashboard_guidance);
  // Nothing else in the output still carries an untagged or differently tagged site link.
  for (const [link] of JSON.stringify(view).matchAll(/https:\/\/evolink\.ai\/[^\s"\\,)]*/g)) assert.match(link, /\?utm_source=cli\.?$/);
}

const BATCH = { model: 'fixture-image', inputs: [{ prompt: 'one' }, { prompt: 'two' }] };
/** A replacement the original batch really offered. */
async function replacement(j, child = {}, parent = {}) {
  await j.save('parent', { args: BATCH, state: 'partial', approved_at: NOW - HOUR, replacement: { quote_id: 'child', request_id: 'cli-child' },
    batch_record: { retired: { reason: 'quote_expired' }, items: [null, null] }, ...parent });
  return j.save('child', { args: BATCH, parent_quote: 'parent', history: { indices: [] }, budget: {}, ...child });
}

const CASES = {
  'an expired quote whose submission is unverified': ['quote_expired', async j => {
    await j.save('q', { state: 'outcome_unknown', skip_estimate: false, expires_at: NOW - 1 });
    return () => j.media.resume('q');
  }],
  'a quote replaced by a batch whose submission is unverified': ['quote_superseded', async j => {
    await j.save('q'); await j.save('newer', { args: BATCH, state: 'partial', intent_id: 'q' });
    await j.state.write('intents', 'q', { active_quote_id: 'newer' });
    return () => j.media.generate('image', 'q', { confirmed: true });
  }],
  'a replacement that lost its original batch': ['batch_check_required', async j => {
    await j.save('q', { args: BATCH, history: { indices: [] } });
    return () => j.media.generate('image', 'q', { confirmed: true });
  }],
  'a replacement its original batch does not know': ['batch_check_required', async j => {
    await replacement(j, {}, { replacement: { quote_id: 'another', request_id: 'cli-another' } });
    return () => j.media.generate('image', 'child', { confirmed: true });
  }],
  'a batch that changed while the command waited for it': ['batch_check_required', async j => {
    await j.save('q');
    const lock = j.state.lock.bind(j.state);
    j.state.lock = (name, work) => lock(name, async () => { await j.save('q', { intent_id: 'moved' }); return work(); });
    return () => j.media.generate('image', 'q', { confirmed: true });
  }],
  'a replacement past the recovery window': ['recovery_window_passed', async j => {
    await replacement(j, {}, { approved_at: NOW - RECOVERY_WINDOW_MS });
    return () => j.media.generate('image', 'child', { confirmed: true });
  }],
  'a replacement without its authorization': ['batch_check_required', async j => {
    await replacement(j, { budget: undefined });
    return () => j.media.generate('image', 'child', { confirmed: true });
  }],
  'a replacement whose budget cannot be verified': ['batch_check_required', async j => {
    await replacement(j, { budget: { confirmation_blocked: true } });
    return () => j.media.generate('image', 'child', { confirmed: true });
  }],
  'a refused replacement': ['submission_refused', async j => {
    await replacement(j, { state: 'refused', refusal_code: 'key_model_not_allowed' });
    return () => j.media.generate('image', 'child', { confirmed: true });
  }],
  'a batch that already started and cannot continue': ['submission_already_started', async j => {
    await j.save('q', { args: BATCH, state: 'outcome_unknown' });
    return () => j.media.generate('image', 'q', { confirmed: true });
  }],
  'a request ID older than the recovery window': ['recovery_window_passed', async j => {
    await j.save('q', { state: 'outcome_unknown', approved_at: NOW - RECOVERY_WINDOW_MS });
    return () => j.media.resume('q');
  }],
  'a batch interrupted while it was submitting': ['batch_check_required', async j => {
    await j.save('q', { args: BATCH, state: 'submitting', approved_at: NOW - HOUR, task_ids: ['task-1'] });
    return () => j.media.resume('q');
  }],
  'an accepted task whose receipt gave no link': ['task_response_invalid', async j => {
    await j.save('q');
    // The guidance comes from the platform with the link; without either, only the link is added.
    j.answers.generate_image = () => { throw new CliError('task_response_invalid', 'The receipt could not be read.',
      { submission_state: 'accepted', task_id: 'task-1', dashboard_guidance: GUIDANCE }); };
    return () => j.media.generate('image', 'q', { confirmed: true });
  }],
  'a replay the price no longer allows': ['price_changed', async j => {
    await j.save('q', { state: 'outcome_unknown', approved_at: NOW - HOUR });
    j.answers.generate_image = () => { throw new CliError('price_changed', 'The price rose.', { charged: 'no', submission_state: 'not_submitted', error: { code: 'price_changed' } }); };
    return () => j.media.resume('q');
  }],
  'an older batch without a record': ['batch_check_required', async j => {
    await j.save('q', { args: BATCH, state: 'partial', approved_at: NOW - HOUR });
    return () => j.media.resume('q');
  }],
};

for (const [name, [code, prepare]] of Object.entries(CASES)) test(`the Dashboard link is the CLI's: ${name}`, async t => {
  const j = await journal(t);
  linked(await j.fails(await prepare(j)), code);
});

test('a link the platform gave with an accepted task is shown as it is, and none adds no guidance', async t => {
  const j = await journal(t);
  const given = 'https://evolink.ai/dashboard/credits?utm_source=cli';
  for (const [id, details, expected] of [['given', { dashboard_url: given }, given], ['none', {}, DASHBOARD]]) {
    await j.save(id);
    j.answers.generate_image = () => { throw new CliError('task_response_invalid', 'The receipt could not be read.', { submission_state: 'accepted', task_id: 'task-1', ...details }); };
    const view = await j.fails(() => j.media.generate('image', id, { confirmed: true }));
    assert.equal(view.details.dashboard_url, expected);
    assert.equal('dashboard_guidance' in view.details, false);
  }
});

test('cleaning an error keeps the tagged links errors carry', () => {
  for (const page of ['/dashboard', '/dashboard/credits', '/dashboard/keys', '/docs/en/api-manual']) {
    const link = `https://evolink.ai${page}?utm_source=cli`;
    const view = errorView(new CliError('failed', `Open ${link} now.`, { action_url: link, dashboard_url: link, text: `Search ${link} for the task.` }));
    assert.deepEqual(view, { code: 'failed', message: `Open ${link} now.`, details: { action_url: link, dashboard_url: link, text: `Search ${link} for the task.` } });
  }
});

test('the installed skill tells the assistant to use the returned links, and its own site links are the CLI\'s', async t => {
  const installed = await installSkill({ home: await homeFor(t), agent: 'claude-code' });
  const dir = path.dirname(installed.path), files = (await fs.readdir(dir, { recursive: true })).filter(file => file.endsWith('.md'));
  assert.equal(files.length, 5);
  const links = [];
  for (const file of files) {
    const text = await fs.readFile(path.join(dir, file), 'utf8');
    for (const [link] of text.matchAll(/https:\/\/(?:[a-z0-9-]+\.)*evolink\.ai[^\s)`"'>]*/g)) links.push(`${file.replaceAll('\\', '/')} ${link}`);
  }
  assert.deepEqual(links.sort(), [
    'SKILL.md https://evolink.ai/dashboard/credits?utm_source=cli',
    'SKILL.md https://evolink.ai/dashboard/keys?utm_source=cli',
    'SKILL.md https://evolink.ai/mcp?utm_source=cli',
    'references/ad-rebuild.md https://evolink.ai/dashboard?utm_source=cli',
  ]);
  const skill = await fs.readFile(installed.path, 'utf8');
  assert.match(skill, /show the returned `dashboard_guidance` and use the Dashboard or logs link from that response exactly as returned/);
  assert.match(skill, /open the balance or key-limit link in the error exactly as returned\. If the error has no link, use the \[account balance\]/);
});
