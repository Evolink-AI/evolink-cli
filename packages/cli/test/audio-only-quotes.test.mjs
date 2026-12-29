// Reference-to-video requests without an input video: --media-seconds, or an input_seconds given alone, is then no video's
// length and is not priced as video seconds. Up to 0.21.0 it was, so quotes saved by 0.21.0 meet other prices after an
// upgrade. The saved quotes here are the files 0.21.0 itself wrote (see `source` in the fixture), the prices are what the
// gateway holds for these inputs, and every submission is counted at a local gateway.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api } from '../src/api.mjs';
import { Credentials } from '../src/auth.mjs';
import { Media } from '../src/media.mjs';
import { State } from '../src/state.mjs';
import { resetPricingRulesCacheForTests } from '../src/platform/core/src/services/pricing-rules-client.js';
import { resetCatalogCacheForTests } from '../src/platform/core/src/services/catalog-client.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/audio-only-quotes-20261228.json', import.meta.url)));
const WAN = 'wan2.7-reference-video', SEEDANCE = 'seedance-2.5-reference-to-video';
/** What the gateway holds for one input of the saved quotes, in credits. */
const HOLD = { [WAN]: 81.6, [SEEDANCE]: 100.45 };
/** What the saved request gave as a length, for the test names. */
const given = saved => saved.given ? `${saved.given} alone` : 'media_seconds';
/** A saved batch is bound to its gateway's address, so replay uses the recorded one and forwards to the local port. */
const ORIGIN = 'http://127.0.0.1:12998';
const ids = fixture.models.map(model => model.model_id);
const rows = ids.map(id => ({ model_id: id, aliases: [], display_name: id, capabilities: ['video'], protocols: ['evolink-video-generations'], lifecycle: 'active' }));

function rule(id, raised) {
  const copy = structuredClone(fixture.models.find(model => model.model_id === id));
  if (raised) for (const component of copy.components) for (const part of [component, ...component.tiers]) {
    const uc = Number(part.rate.uc) + 40_000;
    part.rate = { uc: String(uc), credits: String(uc / 10_000), cny: String(uc / 100_000), usd: String(uc / 680_000) };
  }
  return copy;
}

/** A local gateway and a CLI home, with the quotes 0.21.0 saved for `saved`, read a minute after they were written. */
async function setup(t, saved) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-audio-only-')), clock = Date.now;
  if (saved) { const offset = Date.parse(saved.recorded_at ?? fixture.recorded_at) + 60_000 - clock(); Date.now = () => clock() + offset; }
  const f = { prompts: [], home }, tasks = new Map();
  const accept = (id, model) => { const task = { id, model, type: 'video', status: 'pending', usage: { credits_reserved: HOLD[model] } }; tasks.set(id, task); return task; };
  if (saved?.task) accept(saved.task, saved.model);
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const { pathname } = new URL(req.url, f.origin), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const meta = { ...fixture.meta, fresh_until: new Date(Date.now() + 300_000).toISOString() };
    if (pathname === '/v1/catalog/models') return send(200, { models: rows });
    if (pathname === '/v1/catalog/health') return send(200, { models: ids.map(id => ({ model_id: id, status: 'available' })) });
    if (pathname === '/v1/models') return send(200, { data: ids.map(id => ({ id })) });
    if (pathname.endsWith('/pricing-rules')) {
      const id = pathname.split('/')[4];
      return send(200, id ? { meta, model: rule(id, saved?.raised) } : { meta, models: ids.map(model => rule(model, saved?.raised)) });
    }
    if (pathname === '/v1/credits') return send(200, { success: true, data: { user: { remaining_credits: 1_000_000 }, token: { unlimited_credits: true } } });
    if (pathname === '/v1/videos/generations') { f.prompts.push(body.prompt); return send(200, accept(`task-new-${f.prompts.length}`, body.model)); }
    if (pathname === '/v1/tasks/batch') return send(200, { data: body.task_ids.flatMap(id => tasks.has(id) ? [tasks.get(id)] : []) });
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.origin = `http://127.0.0.1:${server.address().port}`;
  const endpoint = new URL(`${f.origin}/mcp`), recorded = new URL(`${ORIGIN}/mcp`), state = new State(home);
  for (const [id, quote] of Object.entries(saved?.quotes ?? {})) await state.write('quotes', id, quote);
  const client = new Api(new Credentials({ state, server: recorded, token: 'fixture-cli-token' }), { fetchFn: (url, init) => fetch(String(url).replace(ORIGIN, f.origin), init) });
  f.media = new Media({ client, state, server: recorded, now: () => Date.now() });
  f.run = async args => {
    const bin = process.env.EVOLINK_CLI_TEST_BIN ?? fileURLToPath(new URL('../bin/evolink.mjs', import.meta.url));
    const child = spawn(process.execPath, [bin, ...args, '--server', endpoint.href, '--token-stdin', '--json'], {
      env: { ...process.env, EVOLINK_CLI_HOME: home, EVOLINK_CLI_UPDATE_CHECK: '0', EVOLINK_API_KEY: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('fixture-cli-token\n');
    let output = '', stderr = ''; child.stdout.on('data', data => output += data); child.stderr.on('data', data => stderr += data);
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.ok(output.trim(), stderr); return { status, data: JSON.parse(output) };
  };
  t.after(async () => { Date.now = clock; server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await fs.rm(home, { recursive: true, force: true }); });
  resetPricingRulesCacheForTests(); resetCatalogCacheForTests();
  return f;
}
const refusal = async work => { try { await work(); } catch (error) { return error; } assert.fail('Expected a refusal'); };
const approved = offer => ({ confirmed: true, ...(offer.budget.increase_usd ? { approvedTotal: offer.budget.minimum_total_usd } : {}) });
const inputsOf = args => args.inputs ?? [args.input];

for (const saved of fixture.cases.filter(item => item.kind === 'unsent'))
test(`a quote of 0.21.0 submits after the upgrade unless its price rose: ${saved.model}, inputs ${saved.count}, ${given(saved)}`, async t => {
  const f = await setup(t, saved), { args } = saved.quotes[saved.quote];
  const { pricing_quote, ...request } = args, now = await f.media.estimate(request), old = Number(pricing_quote.total_uc);
  assert.equal(now.amounts.credits, String(HOLD[saved.model] * saved.count));
  assert.equal(Number(now.amounts.uc) > old, saved.model === WAN); assert.notEqual(Number(now.amounts.uc), old);
  const submit = () => f.media.generate('video', saved.quote, { confirmed: true });
  if (saved.model === WAN) {
    assert.equal((await refusal(submit)).code, 'price_changed'); assert.deepEqual(f.prompts, []);
  } else {
    await submit(); assert.deepEqual(f.prompts.sort(), inputsOf(args).map(input => input.prompt).sort());
  }
});

for (const saved of fixture.cases.filter(item => item.kind !== 'unsent'))
test(`a batch 0.21.0 submitted in part finishes after the upgrade without repeating an input: ${saved.model}, ${saved.kind}, ${given(saved)}`, async t => {
  const f = await setup(t, saved), [, ...rest] = saved.quotes[saved.quote].args.inputs.map(input => input.prompt);
  if (saved.kind === 'partial' && saved.model === SEEDANCE) {
    // The other inputs now cost less than was approved.
    const done = await f.media.resume(saved.quote);
    assert.equal(done.task_ids.length, 3); assert.equal(done.task_ids[0], saved.task); assert.deepEqual(f.prompts, rest);
    return;
  }
  if (saved.kind === 'replacement') {
    // The offer for the other inputs carries the old total: refused at a higher and at a lower price alike.
    const old = saved.quotes[saved.replacement], error = await refusal(() => f.media.generate('video', old.id, approved(old)));
    assert.equal(error.code, 'price_changed'); assert.equal(error.details.charged, 'no');
    assert.match(error.details.next_step, new RegExp(`evolink tasks resume --quote ${saved.quote}`)); assert.deepEqual(f.prompts, []);
  }
  const { replacement } = (await refusal(() => f.media.resume(saved.quote))).details;
  assert.deepEqual(f.prompts, []); assert.notEqual(replacement.quote_id, saved.replacement); assert.deepEqual(replacement.original_indices, [1, 2]);
  assert.equal(replacement.estimate.max_credits, saved.raised ? 240.9 : 2 * HOLD[saved.model]);
  assert.equal((await f.media.generate('video', replacement.quote_id, approved(replacement))).task_ids.length, 2);
  assert.deepEqual(f.prompts, rest);
  await f.media.resume(saved.quote).catch(() => {}); assert.deepEqual(f.prompts, rest);
});

test('two different lengths without a video conflict; no spelling lets a price below the hold pass the budget', async t => {
  const f = await setup(t);
  const input = { prompt: 'The host in image 1 speaks', image_urls: ['https://files.example/still.png'], audio_urls: ['https://files.example/voice.mp3'], quality: '720p', duration: 15 };
  for (const count of [1, 2]) {
    const request = { model: WAN, media_seconds: 3, ...(count === 1 ? { input } : { inputs: [input, { ...input, prompt: 'The host in image 1 hums' }] }) };
    // What was written as input_seconds next to 3 media seconds, and whether that is another length.
    for (const [seconds, another] of [[2, true], ['2', true], ['3.0', true], [1.125, true], [4, true], [3, false], ['3', false], [0, false], ['0', false], [undefined, false]]) {
      const given = { ...request, ...(seconds === undefined ? {} : { pricing_parameters: { input_seconds: seconds } }) }, label = JSON.stringify([count, seconds]);
      const capped = { ...given, max_cost_usd: 1.1 * count };
      const refused = [await refusal(() => f.media.estimate(capped)), await refusal(() => f.media.direct('video', capped))];
      if (another) {
        refused.push(await refusal(() => f.media.estimate(given)));
        for (const error of refused) assert.match(error.message, /input_seconds differs from media_seconds/, label);
      } else {
        assert.equal(refused[0].code, 'cost_exceeds_cap', label); assert.match(refused[1].message, /above max_cost_usd/, label);
      }
      assert.deepEqual(f.prompts, [], label);
      if (another) continue;
      const quote = await f.media.estimate(given);
      assert.equal(Number(quote.amounts.credits), HOLD[WAN] * count, label);
      await f.media.generate('video', quote.quote_id, { confirmed: true });
      assert.equal(f.prompts.splice(0).length, count, label);
    }
  }
});

test('the evolink command prices an audio length as no video, and refuses another input_seconds or a low budget', async t => {
  const f = await setup(t);
  const input = duration => ['--model', WAN, '--input', JSON.stringify({ prompt: 'The host in image 1 speaks', image_urls: ['https://files.example/still.png'], audio_urls: ['https://files.example/voice.mp3'], quality: '720p', duration })];
  const [short, plain, long, over, conflict] = await Promise.all([
    [...input(5), '--media-seconds', '6'], input(5), [...input(15), '--media-seconds', '3'], [...input(15), '--media-seconds', '3', '--max-cost-usd', '1.10'],
    [...input(15), '--media-seconds', '3', '--max-cost-usd', '1.10', '--pricing-parameters', '{"input_seconds":2}'],
  ].map(args => f.run(['estimate', ...args])));
  assert.equal(short.data.amounts.credits, '27.2'); assert.deepEqual(short.data.estimate, plain.data.estimate); assert.equal(long.data.amounts.credits, '81.6');
  assert.equal(over.data.error.code, 'cost_exceeds_cap'); assert.match(conflict.data.error.message, /input_seconds differs from media_seconds/);
  assert.notEqual(over.status, 0); assert.notEqual(conflict.status, 0);
  const sent = await f.run(['generate', 'video', '--quote', long.data.quote_id, '--confirm']);
  assert.equal(sent.status, 0, JSON.stringify(sent.data)); assert.equal(f.prompts.length, 1);
});

test('an input_seconds given alone without a video never lets a price below the hold pass the budget, and a wrong one submits nothing', async t => {
  const f = await setup(t);
  const input = { prompt: 'The host in image 1 speaks', image_urls: ['https://files.example/still.png'], audio_urls: ['https://files.example/voice.mp3'], quality: '720p', duration: 15 };
  for (const inputs of [[input], [input, { ...input, prompt: 'The host in image 1 hums' }]]) {
    const count = inputs.length, request = (model, change = {}) => ({ model, ...(count === 1 ? { input: { ...input, ...change } } : { inputs: inputs.map(value => ({ ...value, ...change })) }) });
    for (const [seconds, change] of [[1], [2], ['3.0'], [2, { video_urls: [] }]]) {
      const args = { ...request(WAN, change), pricing_parameters: { input_seconds: seconds } }, label = JSON.stringify([count, seconds, change]);
      const short = { ...args, max_cost_usd: 1.1 * count }, enough = { ...args, max_cost_usd: 1.2 * count };
      assert.equal((await refusal(() => f.media.estimate(short))).code, 'cost_exceeds_cap', label);
      assert.match((await refusal(() => f.media.direct('video', short))).message, /above max_cost_usd/, label);
      assert.deepEqual(f.prompts, [], label);
      for (const accepted of [enough, args]) {
        const quote = await f.media.estimate(accepted); assert.equal(Number(quote.amounts.credits), HOLD[WAN] * count, label);
        await f.media.generate('video', quote.quote_id, { confirmed: true }); assert.equal(f.prompts.splice(0).length, count, label);
        await f.media.direct('video', accepted); assert.equal(f.prompts.splice(0).length, count, label);
      }
    }
    const auto = { ...request(SEEDANCE, { duration: -1 }), media_seconds: 3 };
    assert.equal((await f.media.estimate({ ...auto, pricing_parameters: { input_seconds: 3 } })).amounts.uc,
      (await f.media.estimate(auto)).amounts.uc);
    for (const [model, change, seconds, message] of [
      ...[-1, 'three', true, [3, 4]].map(wrong => [WAN, {}, wrong, /input_seconds/]), [SEEDANCE, { duration: -1 }, 3, /must match the presence of input videos/],
    ]) {
      const args = { ...request(model, change), pricing_parameters: { input_seconds: seconds } }, label = JSON.stringify([count, model, seconds]);
      for (const work of [() => f.media.estimate(args), () => f.media.direct('video', args)]) assert.match((await refusal(work)).message, message, label);
      assert.deepEqual(f.prompts, [], label);
    }
  }
});

test('the evolink command prices an input_seconds given alone as no video, and refuses it over the budget', async t => {
  const f = await setup(t);
  const args = ['--model', WAN, '--input', JSON.stringify({ prompt: 'The host in image 1 speaks', image_urls: ['https://files.example/still.png'], audio_urls: ['https://files.example/voice.mp3'], quality: '720p', duration: 15 }), '--pricing-parameters', '{"input_seconds":2}'];
  const [priced, over] = await Promise.all([args, [...args, '--max-cost-usd', '1.10']].map(each => f.run(['estimate', ...each])));
  assert.equal(priced.data.amounts.credits, '81.6'); assert.equal(over.data.error.code, 'cost_exceeds_cap'); assert.notEqual(over.status, 0);
  const sent = await f.run(['generate', 'video', '--quote', priced.data.quote_id, '--confirm']);
  assert.equal(sent.status, 0, JSON.stringify(sent.data)); assert.equal(f.prompts.length, 1);
});
