// The three MAGI-2.5 video models, through the CLI: saved quotes, generation without a quote, batches and the evolink command.
// Prices are what the gateway holds: 5.44 credits per output second, and 0.625 of that per second of input video. Every
// submission is counted at a local gateway. The shared checks themselves are tested in the MCP repository.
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

const rules = JSON.parse(readFileSync(new URL('./fixtures/pricing-rules-magi-25-20261230.json', import.meta.url)));
const T2V = 'magi-2.5-text-to-video', I2V = 'magi-2.5-image-to-video', R2V = 'magi-2.5-reference-to-video', ids = [T2V, I2V, R2V];
const rows = ids.map(id => ({ model_id: id, aliases: [], display_name: id, capabilities: ['video'], protocols: ['evolink-video-generations'], lifecycle: 'active' }));
const image = 'https://files.example/still.png', video = n => `https://files.example/clip-${n}.mp4`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 7)]).toString('base64');
const walk = (clips, more = {}) => ({ prompt: 'The host walks as in video 1', video_urls: Array.from({ length: clips }, (_, n) => video(n)), ...more });
const good = id => ({ prompt: 'A lighthouse at dusk', ...(id === T2V ? {} : { image_urls: [image] }) });

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-magi-25-')), f = { sent: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const { pathname } = new URL(req.url, 'http://local'), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const meta = { ...rules.meta, fresh_until: new Date(Date.now() + 300_000).toISOString() };
    if (pathname === '/v1/catalog/models') return send(200, { models: rows });
    if (pathname === '/v1/catalog/health') return send(200, { models: ids.map(id => ({ model_id: id, status: 'available' })) });
    if (pathname === '/v1/models') return send(200, { data: ids.map(id => ({ id })) });
    if (pathname.endsWith('/pricing-rules')) {
      const id = pathname.split('/')[4];
      return send(200, id ? { meta, model: rules.models.find(model => model.model_id === id) } : { meta, models: rules.models });
    }
    if (pathname === '/v1/credits') return send(200, { success: true, data: { user: { remaining_credits: 1_000_000 }, token: { unlimited_credits: true } } });
    if (pathname === '/v1/videos/generations') {
      f.sent.push(body);
      return send(200, { id: `task-magi-${f.sent.length}`, model: body.model, type: 'video', status: 'pending', usage: { credits_reserved: 1 } });
    }
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`, endpoint = new URL(`${origin}/mcp`), state = new State(home);
  const client = new Api(new Credentials({ state, server: endpoint, token: 'fixture-cli-token' }));
  f.media = new Media({ client, state, server: endpoint });
  f.run = async args => {
    const bin = process.env.EVOLINK_CLI_TEST_BIN ?? fileURLToPath(new URL('../bin/evolink.mjs', import.meta.url));
    const child = spawn(process.execPath, [bin, ...args, '--server', endpoint.href, '--token-stdin', '--json'], {
      env: { ...process.env, EVOLINK_CLI_HOME: home, EVOLINK_CLI_UPDATE_CHECK: '0', EVOLINK_API_KEY: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('fixture-cli-token\n');
    let output = '', stderr = ''; child.stdout.on('data', data => output += data); child.stderr.on('data', data => stderr += data);
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.ok(output.trim(), stderr); return { status, output, data: JSON.parse(output) };
  };
  /** The request is refused with a quote, without one, alone and as the second input of a batch, and nothing is sent. */
  f.refused = async (model, input, options, message, label = JSON.stringify([model, input, options]).slice(0, 200)) => {
    // A length belongs to every input of a batch, so the first one then has the same videos.
    const first = Object.keys(options).length ? { ...input, prompt: 'Another scene' } : good(model);
    for (const given of [{ input }, { inputs: [first, input] }]) for (const work of [args => f.media.estimate(args), args => f.media.direct('video', args)]) {
      const error = await work({ model, ...given, ...options }).then(() => assert.fail(`Not refused: ${label}`), error => error);
      assert.match(`${error.message} ${JSON.stringify(error.details)}`, message, label);
    }
    assert.deepEqual(f.sent, [], label);
  };
  /** The request gets this price and is submitted as given, with a quote and without one, alone and in a batch. */
  f.accepted = async (model, input, options, credits, label = JSON.stringify([model, input, options]).slice(0, 200)) => {
    for (const inputs of [[input], [input, { ...input, prompt: 'Another scene' }]]) {
      const args = { model, ...(inputs.length === 1 ? { input } : { inputs }), ...options }, body = inputs.map(one => ({ ...one, model }));
      const quote = await f.media.estimate(args);
      assert.equal(Math.round(Number((quote.total_amounts ?? quote.amounts).credits) * 100), Math.round(credits * 100) * inputs.length, label);
      await f.media.generate('video', quote.quote_id, { confirmed: true }); assert.deepEqual(f.sent.splice(0), body, label);
      await f.media.direct('video', args); assert.deepEqual(f.sent.splice(0), body, label);
    }
  };
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await fs.rm(home, { recursive: true, force: true }); });
  resetPricingRulesCacheForTests(); resetCatalogCacheForTests();
  return f;
}
const lengths = (media, listed) => ({ ...(media === undefined ? {} : { media_seconds: media }), ...(listed === undefined ? {} : { pricing_parameters: { input_seconds: listed } }) });

test('evolink models show lists the parameters of each MAGI-2.5 model', async t => {
  const f = await setup(t);
  for (const { status, output, data } of await Promise.all(ids.map(id => f.run(['models', 'show', id])))) {
    assert.equal(status, 0, output);
    assert.match(output, /- duration \(integer\): default 5; range 4–30/); assert.match(output, /- aspect_ratio \(/);
    assert.equal(/- video_urls \(/.test(output), JSON.stringify(data).includes(R2V)); assert.doesNotMatch(output, /- seed/);
  }
});

test('a MAGI-2.5 request the gateway refuses gets no quote and is never sent', async t => {
  const f = await setup(t);
  for (const id of ids) {
    for (const [change, message] of [[{ duration: 31 }, /duration/], [{ quality: '720p' }, /quality/], [{ aspect_ratio: '2:3' }, /aspect_ratio/], [{ resolution: '1080p' }, /resolution/], [{ prompt: ' \n' }, /non-whitespace/], [{ prompt: 'x'.repeat(20_001) }, /20,000 characters/]])
      await f.refused(id, { ...good(id), ...change }, {}, message);
  }
  await f.refused(R2V, { prompt: 'x' }, {}, /at least one reference image, video or audio/);
  for (const link of ['http://files.example/a.png', 'blob:https://files.example/a', '//files.example/a.png', 'https://', ' ', 'data:text/plain;base64,aGVsbG8=', PNG.slice(0, 220)])
    for (const id of [I2V, R2V]) await f.refused(id, { prompt: 'x', image_urls: [image, link] }, {}, /image_urls\[1\].{0,40}must be a public https URL/);
  // Only images can be given as data.
  for (const data of [`data:video/mp4;base64,${PNG}`, `data:image/png;base64,${PNG}`, PNG]) await f.refused(R2V, walk(1, { video_urls: [data] }), lengths(5), /video_urls\[0\].{0,40}must be a public https URL/);
});

test('an image given as data is quoted like a link and sent as given', async t => {
  const f = await setup(t);
  for (const data of [`data:image/png;base64,${PNG}`, PNG]) for (const id of [I2V, R2V]) await f.accepted(id, { prompt: 'x', image_urls: [data] }, {}, 27.2);
});

test('reference videos are priced as the gateway holds them: the length of one, a length for each of several, or the maximum', async t => {
  const f = await setup(t);
  await f.accepted(T2V, { ...good(T2V), duration: 8 }, {}, 43.52);
  for (const [clips, options, credits] of [[1, lengths(5), 44.2], [1, lengths(undefined, 5), 44.2], [3, lengths(undefined, [5, 5, 5]), 78.2],
    [3, lengths(5), 129.2], [3, {}, 129.2], [6, lengths(undefined, Array(6).fill(5)), 129.2]]) await f.accepted(R2V, walk(clips), options, credits);
  for (const clips of [[1.999, 5], [16, 15], [15, 15.001]])
    await f.refused(R2V, walk(2), lengths(undefined, clips), /2 to 30 seconds per reference video and at most 30 seconds in total/);
});

test('two lengths of one reference video are both checked as given; the same length written to the millisecond is accepted', async t => {
  const f = await setup(t);
  for (const pair of [[2, 1.9999], [30, 30.0001], [5, 31]]) for (const [media, listed] of [pair, pair.toReversed()])
    await f.refused(R2V, walk(1), lengths(media, listed), /2 to 30 seconds per reference video/);
  await f.refused(R2V, walk(1), lengths(5, 6), /input_seconds differs from media_seconds/);
  for (const [media, listed] of [[2.5, 2.5], [2.0004, 2], [2, 2.0004]]) await f.accepted(R2V, walk(1), lengths(media, listed), 27.2 + Math.round(media * 1000) / 1000 * 3.4);
});

test('the evolink command: one guessed length for three videos does not pass a budget below the hold; the listed lengths do', async t => {
  const f = await setup(t), input = ['estimate', '--model', R2V, '--input', JSON.stringify(walk(3))];
  // 78.2 credits are held, 1.15 USD. Five seconds in all would be 44.2 credits, 0.65 USD.
  const list = [...input, '--pricing-parameters', '{"input_seconds":[5,5,5]}'];
  const [guess, low, enough] = await Promise.all([[...input, '--media-seconds', '5', '--max-cost-usd', '0.80'], [...list, '--max-cost-usd', '0.80'], [...list, '--max-cost-usd', '1.20']].map(f.run));
  for (const answer of [guess, low]) { assert.equal(answer.data.error.code, 'cost_exceeds_cap'); assert.notEqual(answer.status, 0); }
  assert.equal(enough.data.amounts.credits, '78.2');
  const sent = await f.run(['generate', 'video', '--quote', enough.data.quote_id, '--confirm']);
  assert.equal(sent.status, 0, sent.output); assert.deepEqual(f.sent, [{ ...walk(3), model: R2V }]);
});

test('a request with a seed is quoted at the same price, told the seed has no effect, and submitted', async t => {
  const f = await setup(t);
  for (const id of ids) {
    const input = { ...good(id), seed: 42 }, quote = await f.media.estimate({ model: id, input });
    assert.equal(quote.amounts.credits, '27.2', id); assert.match(JSON.stringify(quote), /seed.{0,40}is accepted but has no effect/, id);
    await f.media.generate('video', quote.quote_id, { confirmed: true }); assert.deepEqual(f.sent.splice(0), [{ ...input, model: id }], id);
  }
});
