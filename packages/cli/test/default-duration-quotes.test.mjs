// Reference-to-video requests that leave duration out: the model makes its default 5 seconds and the gateway holds that
// price. Up to 0.22.0 an output_seconds in --pricing-parameters was priced instead, and never sent. The saved quotes here
// are the files 0.22.0 itself wrote (see `source` in the fixture), and every submission is counted at a local gateway.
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

const fixture = JSON.parse(readFileSync(new URL('./fixtures/default-duration-quotes-20261230.json', import.meta.url)));
const refusalText = /This model defaults to 5 seconds\. Remove pricing_parameters\.output_seconds or set input\.duration to a supported value/;
/** The price of one saved input at 5 seconds, in credits. */
const FIVE = { 'happywan-1.0-prime-reference-video': 58.2624, 'wan2.6-reference-video': 38.08 };
/** A saved batch is bound to its gateway's address, so replay uses the recorded one and forwards to the local port. */
const ORIGIN = 'http://127.0.0.1:12998';
const ids = fixture.models.map(model => model.model_id);
const row = ({ model_id: id }) => ({ model_id: id, aliases: [], display_name: id, capabilities: ['video'], protocols: ['evolink-video-generations'], lifecycle: 'active' });

/** One test sets the clock more than once, so every setting starts from the real one. */
const clock = Date.now;
/** A local gateway and a CLI home, with the quotes 0.22.0 saved for `saved`, read a minute after they were written. */
async function setup(t, saved) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-default-duration-'));
  Date.now = clock;
  if (saved) { const offset = Date.parse(saved.recorded_at ?? fixture.recorded_at) + 60_000 - clock(); Date.now = () => clock() + offset; }
  const f = { bodies: [], prices: 200, models: fixture.models }, tasks = new Map();
  const accept = (id, model) => { const task = { id, model, type: 'video', status: 'pending', usage: { credits_reserved: 1 } }; tasks.set(id, task); return task; };
  if (saved?.task) accept(saved.task, saved.model);
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const { pathname } = new URL(req.url, f.origin), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const meta = { ...fixture.meta, fresh_until: new Date(Date.now() + 300_000).toISOString() };
    if (pathname === '/v1/catalog/models') return send(200, { models: f.models.map(row) });
    if (pathname === '/v1/catalog/health') return send(200, { models: f.models.map(model => ({ model_id: model.model_id, status: 'available' })) });
    if (pathname === '/v1/models') return send(200, { data: f.models.map(model => ({ id: model.model_id })) });
    if (pathname.endsWith('/pricing-rules')) {
      if (f.prices === 'drop') return req.socket.destroy();
      if (f.prices !== 200) return send(f.prices, {});
      const id = pathname.split('/')[4];
      return send(200, id ? { meta, model: f.models.find(model => model.model_id === id) } : { meta, models: f.models });
    }
    if (pathname === '/v1/credits') return send(200, { success: true, data: { user: { remaining_credits: 1_000_000 }, token: { unlimited_credits: true } } });
    if (pathname === '/v1/videos/generations') { f.bodies.push(body); return send(200, accept(`task-new-${f.bodies.length}`, body.model)); }
    if (pathname === '/v1/tasks/batch') return send(200, { data: body.task_ids.flatMap(id => tasks.has(id) ? [tasks.get(id)] : []) });
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.origin = `http://127.0.0.1:${server.address().port}`;
  const endpoint = new URL(`${f.origin}/mcp`), recorded = new URL(`${ORIGIN}/mcp`), state = new State(home);
  for (const [id, quote] of Object.entries(saved?.quotes ?? {})) await state.write('quotes', id, quote);
  const client = new Api(new Credentials({ state, server: recorded, token: 'fixture-cli-token' }), { fetchFn: (url, init) => fetch(String(url).replace(ORIGIN, f.origin), init) });
  f.media = new Media({ client, state, server: recorded, now: () => Date.now() });
  f.run = async (args, { json = true } = {}) => {
    const bin = process.env.EVOLINK_CLI_TEST_BIN ?? fileURLToPath(new URL('../bin/evolink.mjs', import.meta.url));
    const child = spawn(process.execPath, [bin, ...args, '--server', endpoint.href, '--token-stdin', ...(json ? ['--json'] : [])], {
      env: { ...process.env, EVOLINK_CLI_HOME: home, EVOLINK_CLI_UPDATE_CHECK: '0', EVOLINK_API_KEY: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('fixture-cli-token\n');
    let output = '', stderr = ''; child.stdout.on('data', data => output += data); child.stderr.on('data', data => stderr += data);
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.ok(output.trim(), stderr); return { status, data: json ? JSON.parse(output) : output };
  };
  t.after(async () => { Date.now = clock; server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await fs.rm(home, { recursive: true, force: true }); });
  resetPricingRulesCacheForTests(); resetCatalogCacheForTests();
  return f;
}
const refusal = async work => { try { await work(); } catch (error) { return error; } assert.fail('Expected a refusal'); };

for (const saved of fixture.cases)
test(`a quote of 0.22.0 for other seconds sends nothing after the upgrade: ${saved.model}, ${saved.kind}`, async t => {
  const f = await setup(t, saved), { args } = saved.quotes[saved.quote];
  const error = await refusal(() => saved.kind === 'partial' ? f.media.resume(saved.quote) : f.media.generate('video', saved.quote, { confirmed: true }));
  assert.equal(error.details.error.code, 'conflicting_quote_parameter'); assert.match(error.message, refusalText); assert.deepEqual(f.bodies, []);
  // One input already has its task: the user is sent to look before generating again.
  if (saved.kind === 'partial') assert.match(error.message, /evolink tasks list/);
  // Without the expected seconds, the same inputs get a new quote at the price that is held.
  const { pricing_quote, pricing_parameters, ...request } = args;
  assert.equal(Number((await f.media.estimate(request)).amounts.credits), Number((FIVE[saved.model] * (args.inputs?.length ?? 1)).toFixed(4)));
});

for (const saved of fixture.same_price)
test(`a quote of 0.22.0 at the price that is held submits as approved, and not once it costs more or expired: ${saved.model}, ${saved.kind}`, async t => {
  const { args } = saved.quotes[saved.quote], inputs = args.inputs ?? [args.input], generate = f => f.media.generate('video', saved.quote, { confirmed: true });
  const risen = await setup(t, saved); risen.models = structuredClone(fixture.models);
  for (const { components } of risen.models) for (const { rate } of components) for (const unit of Object.keys(rate)) rate[unit] = String(Number((Number(rate[unit]) * 2).toFixed(8)));
  assert.equal((await refusal(() => generate(risen))).code, 'price_changed'); assert.deepEqual(risen.bodies, []);
  const late = await setup(t, { ...saved, recorded_at: new Date(Date.parse(saved.recorded_at) + 86_400_000).toISOString() });
  assert.equal((await refusal(() => generate(late))).code, 'quote_expired'); assert.deepEqual(late.bodies, []);
  const f = await setup(t, saved); await generate(f);
  assert.deepEqual(f.bodies.sort((a, b) => a.prompt < b.prompt ? -1 : 1), inputs.map(input => ({ ...input, model: saved.model })));
});

test('an omitted duration is quoted and capped at 5 seconds, other expected seconds are refused, and the request stays as given', async t => {
  const f = await setup(t);
  for (const model of ids) for (const count of [1, 2]) {
    const one = n => ({ prompt: `The host in video 1 waves, take ${n}`, video_urls: ['https://files.example/clip.mp4'], quality: '720p' });
    const request = { model, media_seconds: 3, ...(count === 1 ? { input: one(1) } : { inputs: [one(1), one(2)] }) }, inputs = request.inputs ?? [request.input];
    const label = `${model} ${count}`, total = Number((FIVE[model] * count).toFixed(4)), usd = total / 68;
    for (const seconds of [3, '3', 0, 10, '5.001']) {
      const expected = { ...request, pricing_parameters: { output_seconds: seconds } };
      for (const error of [await refusal(() => f.media.estimate(expected)), await refusal(() => f.media.direct('video', expected)),
        await refusal(() => f.media.direct('video', { ...expected, max_cost_usd: 1000 }))]) assert.match(error.message, refusalText, `${label} ${seconds}`);
    }
    // A cap between the price of 3 seconds and what is held.
    const capped = { ...request, max_cost_usd: Math.floor(usd * 100 - 1) / 100 };
    assert.equal((await refusal(() => f.media.estimate(capped))).code, 'cost_exceeds_cap', label);
    assert.match((await refusal(() => f.media.direct('video', capped))).message, /above max_cost_usd/, label);
    assert.deepEqual(f.bodies, [], label);
    const quotes = [];
    for (const given of [request, { ...request, pricing_parameters: { output_seconds: 5 } },
      { ...request, ...(request.inputs ? { inputs: inputs.map(input => ({ ...input, duration: 5 })) } : { input: { ...request.input, duration: 5 } }) }]) quotes.push(await f.media.estimate(given));
    assert.deepEqual(quotes.map(quote => Number(quote.amounts.credits)), [total, total, total], label);
    await f.media.generate('video', quotes[0].quote_id, { confirmed: true });
    assert.deepEqual(f.bodies.splice(0).sort((a, b) => a.prompt < b.prompt ? -1 : 1), inputs.map(input => ({ ...input, model })), label);
  }
});

test('when no price can be read, generating without an estimate still refuses expected seconds the model would not run at', async t => {
  const f = await setup(t); f.prices = 503;
  for (const model of ids) for (const count of [1, 2]) {
    const one = n => ({ prompt: `The host in video 1 waves, take ${n}`, video_urls: ['https://files.example/clip.mp4'], quality: '720p' }), label = `${model} ${count}`;
    const request = { model, media_seconds: 3, ...(count === 1 ? { input: one(1) } : { inputs: [one(1), one(2)] }) }, inputs = request.inputs ?? [request.input];
    const direct = (output_seconds, extra) => { resetPricingRulesCacheForTests(); return f.media.direct('video', { ...request, ...(output_seconds ? { pricing_parameters: { output_seconds } } : {}), ...extra }); };
    // The documentation of Wan 2.6 names no default, so even 5 cannot be checked there.
    const known = model !== 'wan2.6-reference-video';
    for (const seconds of known ? [2, '3'] : [2, '3', 5]) assert.match((await refusal(() => direct(seconds))).message, known ? /This model defaults to 5 seconds\. Remove pricing_parameters\.output_seconds or set input\.duration to a supported value, then try again/
      : /The default duration of this model could not be read, so pricing_parameters\.output_seconds could not be checked\. Remove pricing_parameters\.output_seconds or set input\.duration to a supported value, then try again/, `${label} ${seconds}`);
    assert.match((await refusal(() => direct(undefined, { max_cost_usd: 1000 }))).message, /max_cost_usd cannot be checked/, label);
    assert.deepEqual(f.bodies, [], label);
    for (const seconds of known ? [undefined, 5, '5.0'] : [undefined]) {
      await direct(seconds);
      assert.deepEqual(f.bodies.splice(0).sort((a, b) => a.prompt < b.prompt ? -1 : 1), inputs.map(input => ({ ...input, model })), label);
    }
  }
});

test('when a price cannot be read and the command ends there, its error also names the seconds to correct', async t => {
  const [model] = ids, one = n => ({ prompt: `The host in video 1 waves, take ${n}`, video_urls: ['https://files.example/clip.mp4'], quality: '720p' });
  // A saved quote whose prices cannot be refreshed, one input or three: refused as before. The documentation of Wan 2.6 names no default to correct to.
  for (const saved of fixture.cases.filter(({ kind }) => kind !== 'partial')) {
    const f = await setup(t, saved); f.prices = 503;
    const error = await refusal(() => f.media.generate('video', saved.quote, { confirmed: true })), named = saved.model === model;
    assert.equal(error.code, 'estimate_unavailable'); assert.match(error.message, /^The model pricing rules could not be verified\. No estimate or generation was created\./);
    assert.equal(refusalText.test(error.message), named, error.message); assert.deepEqual(f.bodies, []);
  }
  const f = await setup(t); f.prices = 'drop';
  for (const request of [{ input: one(1) }, { inputs: [one(1), one(2)] }]) for (const extra of [{}, { max_cost_usd: 18 }]) {
    const direct = pricing_parameters => { resetPricingRulesCacheForTests(); return refusal(() => f.media.direct('video', { model, media_seconds: 3, ...request, ...extra, ...(pricing_parameters ? { pricing_parameters } : {}) })); };
    const plain = await direct(), both = await direct({ output_seconds: 3 });
    assert.equal(both.code, plain.code); assert.ok(both.message.startsWith(`${plain.message} `), both.message); assert.match(both.message, refusalText); assert.doesNotMatch(plain.message, refusalText);
  }
  assert.deepEqual(f.bodies, []);
});

test('the evolink command says how to correct expected seconds', async t => {
  const f = await setup(t), [model] = ids;
  const args = ['estimate', '--model', model, '--input', JSON.stringify({ prompt: 'The host in video 1 waves', video_urls: ['https://files.example/clip.mp4'], quality: '720p' }), '--media-seconds', '3'];
  const refused = await f.run([...args, '--pricing-parameters', '{"output_seconds":3}']);
  assert.notEqual(refused.status, 0); assert.match(JSON.stringify(refused.data), refusalText);
  const quoted = await f.run(args);
  assert.equal(quoted.status, 0, JSON.stringify(quoted.data)); assert.equal(Number(quoted.data.amounts.credits), FIVE[model]); assert.deepEqual(f.bodies, []);
  f.prices = 503;
  const unpriced = await f.run(['generate', 'video', ...args.slice(1), '--pricing-parameters', '{"output_seconds":3}', '--skip-estimate']);
  assert.notEqual(unpriced.status, 0); assert.match(JSON.stringify(unpriced.data), refusalText); assert.deepEqual(f.bodies, []);
});

const lengthNote = seconds => `For inputs without duration, the default is ${seconds} seconds. To request a different length, set duration in seconds before submitting; the resolution must also support that length.`;
const aboutLength = /duration not set|without duration|default is|by default/i;
test('the evolink command says which default length an estimate without a duration assumed', async t => {
  const f = await setup(t), published = JSON.parse(readFileSync(new URL('./fixtures/pricing-rules-public-20261010.json', import.meta.url))).models;
  // The documentation of the last two names no default, only their price rules do: [default, another length].
  const reference = { video_urls: ['https://files.example/clip.mp4'] }, seconds = { ...Object.fromEntries(ids.map(id => [id, [5, 10, reference]])), 'wan2.6-text-to-video': [5, 10], 'veo-3.1-fast-generate-preview': [4, 8] };
  f.models = [...fixture.models, ...published.filter(model => !ids.includes(model.model_id) && seconds[model.model_id])];
  for (const [model, [assumed, other, extra]] of Object.entries(seconds)) {
    const one = duration => ({ prompt: 'The host in video 1 waves', quality: '720p', ...extra, ...(duration ? { duration } : {}) }), note = lengthNote(assumed), media = extra ? ['--media-seconds', '3'] : [];
    for (const [duration, shown] of [[undefined, 1], [assumed, 0], [other, 0]]) {
      const args = ['estimate', '--model', model, '--input', JSON.stringify(one(duration)), ...media];
      const quoted = await f.run(args), said = await f.run(args, { json: false }), label = `${model} ${duration}`;
      assert.deepEqual([quoted.status, said.status], [0, 0], `${label} ${said.data}`);
      assert.deepEqual(quoted.data.estimate.notes.filter(line => aboutLength.test(line)), Array(shown).fill(note), label);
      assert.equal(said.data.split(note).length - 1, shown, `${label} ${said.data}`);
    }
    // A batch says it once, in words that leave out the inputs with a duration.
    for (const [lengths, shown] of [[[other, undefined, assumed], 1], [[assumed, undefined, other], 1], [[undefined, undefined], 1], [[other, assumed], 0]]) {
      const batch = await f.media.estimate({ model, ...(extra ? { media_seconds: 3 } : {}), inputs: lengths.map(one) });
      assert.deepEqual(batch.estimate.notes.filter(line => aboutLength.test(line)), Array(shown).fill(note), `${model} ${lengths}`);
    }
  }
  assert.deepEqual(f.bodies, []);
});
