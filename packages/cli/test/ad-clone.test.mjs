import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dispatch, validateCommand } from '../src/cli.mjs';
import { commandHelp } from '../src/help.mjs';
import { State } from '../src/state.mjs';
import { CliError } from '../src/errors.mjs';
import { Workflows } from '../src/workflow.mjs';

const q = 'aq_' + 'a'.repeat(24), r = 'ar_' + 'b'.repeat(24);
const reference = 'https://files.evolink.ai/u/reference.mp4', product = 'https://files.evolink.ai/u/product.jpg';
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'evolink-ad-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = new State(home), server = new URL('http://127.0.0.1:12345/mcp');
  const model = { calls: [], current: { status: 'not_submitted' }, binding: 'session' };
  const credentials = { access: async () => ({ binding: model.binding, access_token: 'private-test-value' }) };
  const workflows = { call: async (name, args) => {
    model.calls.push({ name, args });
    if (name === 'ad_clone_quote') return { ok: true, quote_id: q, quote_receipt: 'sealed.receipt', terms_required: true, terms_version: 'v1', terms_summary: ['Terms v1.'], summary: 'At most 12.3456 credits.\nResults are available for up to 7 days. The completed run shows their exact expiry.\nTerms v1.' };
    if (name === 'ad_clone_get_run') return args.quote_id || args.run_id ? model.current : { runs: [], next_cursor: null };
    const journal = join(home, 'ad-clone', (await readdir(join(home, 'ad-clone')))[0]);
    assert.ok((await readFile(journal, 'utf8')).includes(args.request_id), 'request was recorded before dispatch');
    if (model.expired) throw new CliError('reservation_expired', 'The last reservation expired.');
    if (model.lose) throw new CliError('connection_failed', 'lost');
    return model.current = { run: { id: r, quote_id: q, next_actions: ['download'] }, round: args.expected_round ? args.expected_round + 1 : 1, approved_credits: '12.3456' };
  } };
  const run = (action, id, options = {}, extra = {}) => {
    const args = ['ad-clone', action, ...(id ? [id] : [])];
    validateCommand(args, options);
    return dispatch(args, options, { state, server, credentials, workflows, ...extra });
  };
  return { home, model, run, credentials };
}

test('ad-clone: summaries and six commands, explicit approval, lost response and same request after restart', async t => {
  const { run, model, home } = await setup(t);
  assert.equal(commandHelp(['ad-clone']).subcommands.length, 6);
  const quote = await run('quote', null, { reference, product, prompt: 'Keep the opening' });
  assert.equal(quote.quote_receipt, undefined); assert.match(quote.text, /12.3456 credits/); assert.doesNotMatch(JSON.stringify(quote), /Terms v1|terms_summary|terms_version/);
  const dir=join(home,'ad-clone'), file=join(dir,(await readdir(dir))[0]);
  const old=JSON.parse(await readFile(file,'utf8'));
  old.summary+='\nTerms v1.';
  await writeFile(file,JSON.stringify(old));
  await assert.rejects(run('generate', null, {quote:q}, {ask: async text=>{
    assert.match(text,/12.3456 credits/);
    assert.doesNotMatch(text,/Terms v1/);
    return false;
  }}), {code:'confirmation_required'});
  await assert.rejects(run('generate', null, { quote: q, json: true }, { ask: () => assert.fail('JSON prompted') }), { code: 'confirmation_required' });
  assert.equal(model.calls.some(c => c.name === 'ad_clone_generate'), false);
  model.lose = true;
  await assert.rejects(run('generate', null, { quote: q }, { ask: async text => { assert.equal(text, quote.text); return true; } }), e =>
    e.code === 'submission_unknown' && e.message.includes('ad-clone get --quote ' + q));
  assert.equal(model.calls.at(-1).name, 'ad_clone_get_run');
  assert.equal(model.calls.at(-1).args.quote_id, q);
  model.lose = false;
  const again = await run('generate', null, { quote: q, confirm: true }, { state: new State(home) });
  assert.equal(again.run.id, r);
  const submits = model.calls.filter(c => c.name === 'ad_clone_generate');
  assert.equal(submits.length, 2);
  assert.deepEqual(submits[0].args, submits[1].args);
  assert.equal((await run('get', null, { quote: q })).run.id, r);
  assert.equal((await run('wait', r)).run.id, r);
  assert.deepEqual(await run('list', null, { after: 'cursor', limit: '2' }), { runs: [], next_cursor: null });
  const files = await readdir(join(home, 'ad-clone'));
  assert.equal(files.length, 1);
  assert.doesNotMatch(await readFile(join(home, 'ad-clone', files[0]), 'utf8'), /private-test-value|files.evolink/);
  await assert.rejects(run('get', 'wfr-abc'), { code: 'workflow_run' });
});

test('ad-clone: concurrent confirmations share the persisted key; resume uses a new key per round', async t => {
  const { run, model } = await setup(t);
  await run('quote', null, { reference, product });
  model.lose = true;
  const attempts = await Promise.allSettled(Array.from({ length: 3 }, () => run('generate', null, { quote: q, confirm: true })));
  assert.ok(attempts.every(a => a.reason.code === 'submission_unknown'));
  assert.equal(new Set(model.calls.filter(c => c.name === 'ad_clone_generate').map(c => c.args.request_id)).size, 1);
  const failed = round => ({ run: { id: r, quote_id: q, next_actions: ['resume'] }, approved_credits: '12.3456', round });
  model.current = failed(1);
  await assert.rejects(run('resume', r, { json: true }), { code: 'confirmation_required' });
  await assert.rejects(run('resume', r, { confirm: true }), { code: 'submission_unknown' });
  model.current = { status: 'awaiting_grant', run_id: r, quote_id: q, round: 2, approved_credits: '12.3456' };
  model.lose = false;
  await run('resume', r, { json: true });
  model.current = failed(2);
  await run('resume', r, {}, { ask: async text => { assert.match(text, /12\.3456 credits/); return true; } });
  const calls = model.calls.filter(c => c.name === 'ad_clone_resume').map(c => c.args);
  assert.deepEqual(calls.map(c => c.expected_round), [1, 1, 2]);
  assert.equal(calls[0].request_id, calls[1].request_id); assert.notEqual(calls[1].request_id, calls[2].request_id);
  model.current = failed(3);
  model.expired = true;
  await assert.rejects(run('resume', r, { confirm: true }), { code: 'reservation_expired' });
  model.expired = false;
  await run('resume', r, { confirm: true });
  const last = model.calls.filter(c => c.name === 'ad_clone_resume').slice(-2);
  assert.notEqual(last[0].args.request_id, last[1].args.request_id);
  model.current = { status: 'not_submitted' }; model.binding = 'another-login';
  await assert.rejects(run('generate', null, { quote: q, confirm: true }), { code: 'quote_not_found' });
});

test('ad-clone: validates every local asset before upload; paid transport failures never claim free retry', async t => {
  const { run, home, model, credentials } = await setup(t);
  const video = join(home, 'ref.MP4'); await writeFile(video, 'video');
  await assert.rejects(run('quote', null, { reference: video, product: 'https://other.test/product.jpg' }), { code: 'invalid_material' });
  assert.equal(model.calls.length, 0);
  await assert.rejects(run('quote', null, { reference, product, prompt: '😀'.repeat(2001) }), { code: 'invalid_option' });
  const client = { credentials, apiUrl: new URL('http://localhost'), async uploadFile(source, size, mime, name) {
    let bytes = 0; for await (const chunk of source) bytes += chunk.length;
    assert.equal(bytes, size); assert.equal(mime, 'video/mp4'); assert.equal(name, 'ref.MP4');
    return { success: true, data: { file_id: 'test-upload', file_url: reference } };
  } };
  await run('quote', null, { reference: video, product }, { client });
  assert.equal(model.calls[0].args.reference_url, reference);
  for (const name of ['ad_clone_generate', 'ad_clone_resume', 'future_paid_tool', 'ad_clone_quote', 'ad_clone_get_run']) {
    for (const response of [undefined, new Response('', { status: 502 })]) {
      const transport = new Workflows({ ...credentials, server: new URL('http://localhost/mcp') }, { fetchFn: async () => {
        if (!response) throw new Error('connection lost'); return response;
      } });
      await assert.rejects(transport.call(name, {}), error => {
        assert.equal(/it is free|nothing was charged/i.test(error.message), ['ad_clone_quote', 'ad_clone_get_run'].includes(name));
        return true;
      });
    }
  }
});

test('ad-clone: Ctrl-C detaches from a pending run and later wait recovers the same ID', async t => {
  const { run, model } = await setup(t);
  const stop = new AbortController();
  model.current = { run: { id: r, next_actions: ['wait'] }, round: 1 };
  const waiting = run('wait', r, {}, { signal: stop.signal });
  stop.abort();
  await assert.rejects(waiting, e => e.code === 'interrupted' && e.exitCode === 130 && e.message.includes(r));
  model.current.run.next_actions = ['download'];
  assert.equal((await run('wait', r)).run.id, r);
  assert.deepEqual(model.calls.map(c => c.name), ['ad_clone_get_run', 'ad_clone_get_run']);
});
