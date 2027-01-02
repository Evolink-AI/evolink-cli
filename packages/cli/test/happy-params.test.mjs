// HappyHorse 1.1 at 480p, HappyWan 1.0 Prime at 4K, HDR, UHD and DCI, through the CLI: saved quotes, generation without a quote,
// batches and the evolink command. Prices are what the gateway holds, in credits. Every submission is counted at a local gateway.
// The shared checks themselves are tested in the MCP repository.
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

const rules = JSON.parse(readFileSync(new URL('./fixtures/pricing-rules-happy-20270102.json', import.meta.url)));
const HORSE = ['text-to-video', 'image-to-video', 'reference-to-video'].map(mode => `happyhorse-1.1-${mode}`);
const WAN = ['text-to-video', 'image-to-video', 'reference-video', 'video-edit', 'video-extend'].map(mode => `happywan-1.0-prime-${mode}`);
const [T2V, I2V, R2V, EDIT, EXTEND] = WAN, ids = [...HORSE, ...WAN];
const rows = ids.map(id => ({ model_id: id, aliases: [], display_name: id, capabilities: ['video'], protocols: ['evolink-video-generations'], lifecycle: 'active' }));
const reads = id => [EDIT, EXTEND].includes(id), length = id => reads(id) ? { media_seconds: 4 } : {};
const good = id => ({ prompt: 'A lighthouse at dusk', ...(reads(id) ? { video_urls: ['https://files.example/clip.mp4'] } : id.endsWith('text-to-video') ? {} : { image_urls: ['https://files.example/still.png'] }) });

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-happy-')), f = { sent: [] };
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
      return send(200, { id: `task-happy-${f.sent.length}`, model: body.model, type: 'video', status: 'pending', usage: { credits_reserved: 1 } });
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
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await fs.rm(home, { recursive: true, force: true }); });
  resetPricingRulesCacheForTests(); resetCatalogCacheForTests();
  return f;
}

test('evolink models show lists 480p for HappyHorse 1.1, and 4k and dynamic_range for HappyWan 1.0 Prime', async t => {
  const f = await setup(t);
  for (const { id, status, output, data } of await Promise.all(ids.map(async id => ({ id, ...await f.run(['models', 'show', id]) })))) {
    assert.equal(status, 0, output);
    assert.deepEqual(data.parameters.quality.enum, ['480p', '720p', '1080p', ...(WAN.includes(id) ? ['4k'] : [])], id);
    assert.deepEqual(data.parameters.dynamic_range?.enum, WAN.includes(id) ? ['sdr', 'hdr'] : undefined, id);
    assert.match(data.text, HORSE.includes(id) ? /^- quality \(.*480p/m : /^- dynamic_range \(.*hdr/m, id);
  }
});

test('the new options are quoted at what the gateway holds and sent as given, with a quote and without one, alone and in a batch', async t => {
  const f = await setup(t);
  const cases = [...HORSE.map(id => [id, { quality: '480p' }, 19.04]), [T2V, { quality: '4k' }, 156.06], [T2V, { quality: '4k', dynamic_range: 'hdr' }, 180.54], [I2V, { quality: '4k', dynamic_range: 'hdr' }, 180.54],
    [R2V, { quality: '4k', aspect_ratio: 'uhd' }, 156.06], [T2V, { quality: '4k', aspect_ratio: 'dci', output_format: 'mp4' }, 156.06],
    // Four seconds of video are read at 18.972 credits each; an edit makes as many, an extension the default five.
    [EDIT, { quality: '4k' }, 200.736], [EXTEND, { quality: '4k', dynamic_range: 'hdr' }, 256.428]];
  for (const [model, settings, credits] of cases) {
    const input = { ...good(model), ...settings }, label = JSON.stringify([model, settings]);
    for (const inputs of [[input], [input, { ...input, prompt: 'Another scene' }]]) {
      const args = { model, ...(inputs.length === 1 ? { input } : { inputs }), ...length(model) }, body = inputs.map(one => ({ ...one, model }));
      const quote = await f.media.estimate(args);
      assert.equal(Math.round(Number((quote.total_amounts ?? quote.amounts).credits) * 1000), Math.round(credits * 1000) * inputs.length, label);
      await f.media.generate('video', quote.quote_id, { confirmed: true }); assert.deepEqual(f.sent.splice(0), body, label);
      await f.media.direct('video', args); assert.deepEqual(f.sent.splice(0), body, label);
    }
  }
});

test('a combination the gateway refuses gets no quote and is never sent, and the answer names the field to change', async t => {
  const f = await setup(t);
  const wrong = [...HORSE.map(id => [id, { quality: '4k' }, 'quality']),
    ...WAN.flatMap(id => [[id, { dynamic_range: 'hdr' }, 'quality'], [id, { quality: '1080p', dynamic_range: 'hdr' }, 'quality'], [id, { quality: '4k', output_format: 'mov' }, 'output_format'], [id, { quality: '4k', dynamic_range: 'hlg' }, 'dynamic_range']]),
    ...[T2V, R2V].flatMap(id => ['uhd', 'dci'].map(aspect_ratio => [id, { quality: '1080p', aspect_ratio }, 'quality'])), ...[I2V, EDIT, EXTEND].map(id => [id, { quality: '4k', aspect_ratio: 'uhd' }, 'aspect_ratio'])];
  for (const [model, settings, field] of wrong) {
    const input = { ...good(model), ...settings }, label = JSON.stringify([model, settings]);
    for (const given of [{ input }, { inputs: [good(model), input] }]) for (const work of [args => f.media.estimate(args), args => f.media.direct('video', args)]) {
      const error = await work({ model, ...given, ...length(model) }).then(() => assert.fail(`Not refused: ${label}`), error => error);
      assert.match(`${error.message} ${JSON.stringify(error.details)}`, new RegExp(`\\b${field}\\b.{0,60}(must be one of|is required)`), label);
    }
    assert.deepEqual(f.sent, [], label);
  }
});

test('the evolink command: HDR without 4k is refused with what to change; with 4k it is quoted, confirmed and sent', async t => {
  const f = await setup(t), ask = input => ['estimate', '--model', T2V, '--input', JSON.stringify(input)], input = { ...good(T2V), dynamic_range: 'hdr' };
  const [wrong, right] = await Promise.all([f.run(ask(input)), f.run(ask({ ...input, quality: '4k' }))]);
  assert.notEqual(wrong.status, 0); assert.match(wrong.output, /quality/);
  assert.equal(right.data.amounts.credits, '180.54', right.output);
  const sent = await f.run(['generate', 'video', '--quote', right.data.quote_id, '--confirm']);
  assert.equal(sent.status, 0, sent.output); assert.deepEqual(f.sent, [{ ...input, quality: '4k', model: T2V }]);
});
