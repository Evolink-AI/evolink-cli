// Generation without a quote (--skip-estimate), quote expiry and price changes, and batches (--inputs-file), through the shared core
// against a fake gateway that keeps request IDs the way EvoLink does: the same ID and body replay the first answer, a
// different body under that ID is refused (409 idempotency_conflict), and rate limits (429) and balance refusals (402)
// release the ID. Expected values come from rule functions and the published rules of 2026-10-23, not from the code.
import test from 'node:test';
import { RequestTimeoutError } from '../src/platform/core/src/services/http-policy.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api } from '../src/api.mjs';
import { Credentials } from '../src/auth.mjs';
import { CliError } from '../src/errors.mjs';
import { Media, RECOVERY_WINDOW_MS } from '../src/media.mjs';
import { State } from '../src/state.mjs';
import { amountsForUC, calculateRulesEstimate, APPROVAL_TTL_MS } from '../src/platform/core/src/services/pricing-rules-estimate.js';
import { resetPricingRulesCacheForTests } from '../src/platform/core/src/services/pricing-rules-client.js';
import { resetCatalogCacheForTests } from '../src/platform/core/src/services/catalog-client.js';
import { findModelParams } from '../src/platform/core/src/data/model-params.js';
import { MAX_BATCH_ITEMS } from '../src/platform/core/src/services/batch-generation.js';

const snapshot = JSON.parse(readFileSync(new URL('./fixtures/pricing-rules-usage-20261023.json', import.meta.url)));
const SEED = 20261107;
/** What `tasks resume` says first unless everything was accepted. */
const CHECK_FIRST = 'If this is a retry or you are unsure, check evolink tasks list in the same account first. If you cannot verify the outcome, ask the user before generating again. Any statement that nothing was charged applies only to this attempt.';
const SEEDREAM = 'doubao-seedream-4.5';
/** One model per estimate status in the 10-23 rules, and its minimal valid input. */
const MODELS = {
  [SEEDREAM]: { kind: 'image', status: 'estimated', input: prompt => ({ prompt }) },
  'gemini-3-pro-image-preview': { kind: 'image', status: 'partial', input: prompt => ({ prompt }) },
  'gpt-image-2': { kind: 'image', status: 'token_billed', input: prompt => ({ prompt, size: '1:1' }) },
  'seedance-2.5-video-edit': { kind: 'video', status: 'needs_input', input: prompt => ({ prompt, video_urls: ['https://example.test/source.mp4'] }) },
};
const BY_STATUS = Object.fromEntries(Object.entries(MODELS).map(([id, model]) => [model.status, id]));
const meta = () => ({ ...snapshot.meta, fresh_until: new Date(Date.now() + 300_000).toISOString() });

/** A model's rule with every component rate, tier and minimum charge moved by `delta` UC; `version` publishes it again. */
function rule(id, delta = 0, version = false) {
  const copy = structuredClone(snapshot.models.find(row => row.model_id === id));
  if (version) { copy.policy_version += 1; copy.policy_checksum = createHash('sha256').update(copy.policy_checksum).digest('hex'); }
  if (!delta) return copy;
  const move = rate => amountsForUC(String(BigInt(rate.uc.split('.')[0]) + BigInt(delta)));
  for (const component of copy.components) {
    component.rate = move(component.rate);
    for (const tier of component.tiers) tier.rate = move(tier.rate);
    // A minimum equal to the rate would hold a lower rate up.
    if (component.minimum_charge && component.minimum_charge.uc !== '0') component.minimum_charge = move(component.minimum_charge);
  }
  return copy;
}
/** Pricing-rules answers that leave no price to compute, and the reason the shared core gives for setting them aside. */
const RULE_FAILURES = {
  rate_limited: { reason: 'rules_rate_limited', answer: () => [429, { error: { code: 'rate_limit_exceeded' } }, { 'Retry-After': '20' }] },
  server_error: { reason: 'rules_unavailable', answer: () => [500, { error: 'boom' }] },
  not_found: { reason: 'no_published_rule', answer: () => [404, { error: 'missing' }] },
  unavailable: { reason: 'no_published_rule', answer: id => [200, { meta: meta(), model: { ...rule(id), pricing_status: 'unavailable' } }] },
};
const CAPS = { absent: undefined, generous: 1000, tiny: 0.000001 };

/** Runs `work` with the clock (Date.now) moved forward by `ms`, for the CLI and the shared core alike. */
async function later(ms, work) {
  const now = Date.now; Date.now = () => now() + ms;
  try { return await work(); } finally { Date.now = now; }
}
/** Runs `work` with the CLI's clock stopped at `time`, for exact expiry boundaries, and the shared core's moved there. */
async function at(f, time, work) {
  const cli = f.media.now; f.media.now = () => time;
  try { return await later(time - Date.now(), work); } finally { f.media.now = cli; }
}

function rng(seed) {
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function shuffle(list, random) {
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

/**
 * A gateway answering from the 10-23 rules. A generation's prompt tag picks its answer: [ratelimit] 429 and [balance]
 * 402 until `recovered`, both releasing the ID; [invalid] a 400 kept for the ID; [lost] a task whose reply never
 * arrives (twice, so the shared core's retry is lost too) until `recovered`; anything else is accepted.
 */
async function gateway(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-direct-batch-'));
  const f = { delta: 0, version: false, rulesFailure: undefined, ledger: new Map(), tasks: new Map(), keyTasks: new Map(), posts: [], recovered: false, inFlight: 0, maxInFlight: 0 };
  const rows = Object.entries(MODELS).map(([id, model]) => ({ model_id: id, aliases: [], display_name: id, capabilities: [model.kind],
    protocols: [model.kind === 'image' ? 'openai-images' : 'evolink-video-generations'], lifecycle: 'active' }));
  async function submit(req, res, url, body, send) {
    const key = req.headers['idempotency-key'], hash = createHash('sha256').update(`${url.pathname}\0${body}`).digest('hex');
    const data = JSON.parse(body), tag = /\[(\w+)\]/.exec(data.prompt ?? '')?.[1] ?? 'accept';
    f.posts.push({ key, body: data, tag, expected: req.headers['x-evo-expected-billing-key'] });
    f.inFlight++; f.maxInFlight = Math.max(f.maxInFlight, f.inFlight);
    try {
      // Long enough for the submissions of a batch to overlap.
      await new Promise(resolve => setTimeout(resolve, f.delay?.(data.prompt) ?? 20));
      const kept = f.ledger.get(key);
      if (kept) {
        if (kept.hash !== hash) return send(409, { error: { code: 'idempotency_conflict', message: 'The Idempotency-Key was already used for a different paid request.' } });
        if (kept.drops > 0) { kept.drops--; req.socket.destroy(); return; }
        return send(kept.status, kept.value, { 'Idempotency-Replayed': 'true' });
      }
      if (tag === 'ratelimit' && !f.recovered) return send(429, { error: { code: 'rate_limit_exceeded', message: 'Too many requests.' } });
      if (tag === 'balance' && !f.recovered) return send(402, { error: { code: 'insufficient_quota', message: 'The account balance is insufficient.' } });
      if (tag === 'probe' && f.probe) return send(f.probe[0], { error: { code: f.probe[1], message: 'Check the saved request.' } });
      if (tag === 'denied') return send(403, { error: { code: 'key_model_not_allowed', message: 'Rejected' } });
      if (tag === 'unknown') return send(409, { error: { code: 'paid_outcome_unknown', message: 'Check receipts' } });
      if (tag === 'invalid') {
        const value = { error: { code: 'invalid_parameters', message: 'The prompt was refused.' } };
        f.ledger.set(key, { hash, status: 400, value, drops: 0 });
        return send(400, value);
      }
      const id = `task-${f.tasks.size + 1}`, type = url.pathname.split('/')[2].replace(/s$/, '');
      const task = { id, model: data.model, type, status: 'completed', progress: 100, results: [`${f.origin}/out-${id}.png`], usage: { credits_reserved: f.videoReserve ?? (data.model === SEEDREAM ? (20400 + f.delta) / 10000 : 34) } };
      f.tasks.set(id, task); f.keyTasks.set(key, (f.keyTasks.get(key) ?? 0) + 1);
      const lost = tag === 'lost' && !f.recovered;
      f.ledger.set(key, { hash, status: 200, value: task, drops: lost ? 1 : 0 });
      if (lost) { req.socket.destroy(); return; }
      return send(200, task);
    } finally { f.inFlight--; }
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, f.origin);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const send = (status, value, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    if ((f.refusal === true || f.refusal && body.includes(f.refusal)) && url.pathname.endsWith('/generations')) {
      f.posts.push({ tag: 'retained' });
      return send(403, { error: { code: 'key_model_not_allowed', message: 'Rejected' } });
    }
    if (f.scope && url.pathname.startsWith('/v1/pricing-rules/')) {
      if (f.scope === 'failed') return send(503, { error: { code: 'service_unavailable' } });
      return send(200, { meta: { ...meta(), price_scope: 'account' }, model: rule(f.accountModel ?? SEEDREAM, f.accountModel ? f.delta : 0) });
    }
    if (url.pathname === '/v1/catalog/models') return send(200, { models: rows });
    if (url.pathname === '/v1/catalog/health') return send(200, { models: rows.map(row => ({ model_id: row.model_id, status: 'available' })) });
    if (url.pathname === '/v1/models') return send(200, { data: rows.map(row => ({ id: row.model_id })) });
    if (url.pathname.endsWith('/pricing-rules')) {
      f.ruleReads = (f.ruleReads ?? 0) + 1;
      const id = decodeURIComponent(url.pathname.split('/')[4] ?? '');
      if (f.rulesFailure) { const [status, value, headers] = f.rulesFailure.answer(id); return send(status, value, headers); }
      return send(200, id ? { meta: meta(), model: rule(id, f.delta, f.version) } : { meta: meta(), models: Object.keys(MODELS).map(model => rule(model, f.delta, f.version)) });
    }
    if (url.pathname === '/v1/credits' && f.creditFault === 'disconnect') return req.socket.destroy();
    if (url.pathname === '/v1/credits' && typeof f.creditFault === 'number')
      return send(f.creditFault, { error: { code: 'service_unavailable' } }, { 'Retry-After': '0' });
    if (url.pathname === '/v1/credits' && f.offline) return send(503, { error: { code: 'service_unavailable' } });
    if (url.pathname === '/v1/credits') return send(200, { success: true, data: { user: { remaining_credits: f.balance ?? 1_000_000 }, token: { unlimited_credits: true, ...(req.headers['x-evo-batch-identity'] === 'v1' ? { billing_key_ref: f.ref } : {}) } } });
    if (f.readFault === 'disconnect' && url.pathname.startsWith('/v1/tasks/')) return req.socket.destroy();
    if (f.readFault && url.pathname.startsWith('/v1/tasks/'))
      return send(f.readFault, { error: { code: 'read_fault', message: 'The task could not be read.' } }, { 'Retry-After': '0' });
    if (url.pathname === '/v1/tasks/batch') return send(200, { data: JSON.parse(body).task_ids.flatMap(id => f.tasks.has(id) ? [f.tasks.get(id)] : []) });
    if (url.pathname.startsWith('/v1/tasks/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/tasks/'.length));
      return f.tasks.has(id) ? send(200, f.tasks.get(id)) : send(404, { error: { code: 'task_not_found', message: 'Task not found.' } });
    }
    if (req.method === 'POST' && /^\/v1\/(images|videos|audios)\/generations$/.test(url.pathname)) return submit(req, res, url, body, send);
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.origin = `http://127.0.0.1:${server.address().port}`;
  f.server = new URL(`${f.origin}/mcp`); f.home = home; f.state = new State(home);
  f.client = new Api(new Credentials({ state: f.state, server: f.server, token: 'fixture-cli-token' }));
  const fetch = f.client.fetchFn;
  f.client.fetchFn = async (url, init) => {
    if (new URL(url).pathname === '/v1/credits' && f.creditFault === 'timeout') throw new RequestTimeoutError(1);
    return fetch(url, init);
  };
  // Read at each use, so later() moves the CLI's clock together with the shared core's.
  f.media = new Media({ client: f.client, state: f.state, server: f.server, now: () => Date.now() });
  f.run = async args => {
    const bin = process.env.EVOLINK_CLI_TEST_BIN ?? fileURLToPath(new URL('../bin/evolink.mjs', import.meta.url));
    const child = spawn(process.execPath, [bin, ...args, '--server', f.server.href, '--token-stdin', '--json'], {
      env: { ...process.env, EVOLINK_CLI_HOME: home, EVOLINK_CLI_UPDATE_CHECK: '0', EVOLINK_API_KEY: '' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end('fixture-cli-token\n');
    let output = '', stderr = ''; child.stdout.on('data', data => output += data); child.stderr.on('data', data => stderr += data);
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.ok(output.trim(), stderr); return { status, data: JSON.parse(output) };
  };
  f.file = async (name, content) => { const file = path.join(home, name); await fs.writeFile(file, content); return file; };
  f.reset = () => { resetPricingRulesCacheForTests(); resetCatalogCacheForTests(); };
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await fs.rm(home, { recursive: true, force: true }); });
  f.reset();
  return f;
}

/** What --skip-estimate does: the estimate is set aside, never invalid input or an explicit budget the price cannot meet. */
function expectedDirect(c) {
  if (!c.valid) return { refused: 'invalid' };
  const failure = RULE_FAILURES[c.scenario], status = failure ? undefined : c.scenario;
  if (c.cap !== 'absent' && (failure || status === 'partial' || status === 'needs_input' || c.cap === 'tiny')) return { refused: 'cap' };
  return { reason: failure ? failure.reason : status === 'needs_input' ? 'needs_input' : 'none' };
}

test(`seed ${SEED}: --skip-estimate x estimate outcome and unreadable rules x budget x valid input`, async t => {
  const f = await gateway(t), random = rng(SEED);
  const cases = [];
  for (const scenario of [...Object.keys(BY_STATUS), ...Object.keys(RULE_FAILURES)]) for (const cap of Object.keys(CAPS)) for (const valid of [true, false]) cases.push({ scenario, cap, valid });
  shuffle(cases, random);
  assert.equal(cases.length, 8 * 3 * 2);
  let submitted = 0, refused = 0;
  for (const [i, c] of cases.entries()) {
    f.reset(); f.rulesFailure = RULE_FAILURES[c.scenario];
    const label = JSON.stringify(c), model = BY_STATUS[c.scenario] ?? SEEDREAM, { kind } = MODELS[model];
    const input = { ...MODELS[model].input(`seed ${SEED} case ${i}: a red bicycle`), ...(c.valid ? {} : { bogus_parameter: 1 }) };
    const before = f.posts.length, want = expectedDirect(c);
    let result, error;
    try { result = await f.media.direct(kind, { model, input, ...(CAPS[c.cap] !== undefined ? { max_cost_usd: CAPS[c.cap] } : {}) }); } catch (e) { error = e; }
    if (want.refused) {
      assert.ok(error, `${label} must be refused`); assert.equal(f.posts.length, before, label);
      assert.equal(error.details.charged, 'no', label);
      if (want.refused === 'invalid') assert.ok(error.details.problems?.length, label);
      else assert.equal(error.details.error.param, 'max_cost_usd', `${label} ${error.message}`);
      const saved = await f.state.read('quotes', error.details.quote_id);
      assert.equal(saved.state, 'refused', label); assert.equal(saved.skip_estimate, true, label);
      refused++; continue;
    }
    assert.ifError(error);
    assert.equal(f.posts.length, before + 1, label);
    const post = f.posts.at(-1), saved = await f.state.read('quotes', result.quote_id);
    assert.deepEqual(post.body, { ...result.submitted.input, model }, label);
    assert.equal(post.key, saved.client_request_id, label); assert.equal(saved.state, 'submitted', label); assert.equal(saved.task_id, result.task_id, label);
    assert.equal(result.estimate_skipped, true, label); assert.equal(result.estimate_skip_reason, want.reason, label);
    assert.match(result.text, /skip_estimate/, label);
    submitted++;
  }
  f.rulesFailure = undefined;
  assert.ok(submitted >= 10 && refused >= 20, `${submitted} submitted, ${refused} refused`);
});

test('a direct submission whose reply is lost recovers with its own request ID and creates one task', async t => {
  const f = await gateway(t);
  let quoteId;
  await assert.rejects(f.media.direct('image', { model: SEEDREAM, input: { prompt: 'direct [lost]' } }), error => {
    quoteId = error.details.quote_id;
    return error.details.submission_state === 'outcome_unknown' && error.details.recovery === `evolink tasks resume --quote ${quoteId}`;
  });
  const saved = await f.state.read('quotes', quoteId);
  assert.equal(saved.state, 'outcome_unknown'); assert.equal(saved.skip_estimate, true);
  assert.ok(f.posts.every(post => post.key === saved.client_request_id));
  const recovered = await f.media.resume(quoteId);
  assert.equal(recovered.task_id, 'task-1'); assert.equal(f.tasks.size, 1); assert.equal(f.keyTasks.get(saved.client_request_id), 1);
  assert.equal((await f.state.read('quotes', quoteId)).state, 'submitted');
});

test('a quote holds for 24 hours from the estimate at the approved price or lower, also under later rules; from its expiry on it needs a new estimate', async t => {
  const f = await gateway(t);
  const quote = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'held for a day' } });
  const saved = await f.state.read('quotes', quote.quote_id), expiry = new Date(saved.expires_at).toISOString();
  assert.ok(Math.abs(saved.expires_at - saved.created_at - APPROVAL_TTL_MS) < 5_000);
  // At expires_at and later nothing is submitted, whatever the price, and the quote stays unsubmitted.
  for (const [offset, delta] of [[0, 0], [1, 0], [3 * 86_400_000, 0], [1, -1000], [1, 1000]]) {
    f.delta = delta; f.reset();
    await assert.rejects(at(f, saved.expires_at + offset, () => f.media.generate('image', quote.quote_id, { confirmed: true })), error => {
      assert.equal(error.code, 'quote_expired', `${offset} ${delta}`);
      assert.equal(error.message, `This quote expired at ${expiry}. Refresh it with evolink estimate --refresh-quote ${quote.quote_id} and obtain the user's approval again. Nothing was submitted.`);
      assert.equal(error.details.next_step, `evolink estimate --refresh-quote ${quote.quote_id}`); assert.equal(error.details.submission_allowed, false);
      return true;
    });
  }
  assert.equal(f.posts.length, 0); assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'quoted');
  // A millisecond before, a lower price under a later policy version submits, and the result says nothing about expiry.
  f.delta = -1000; f.version = true; f.reset();
  const lower = await at(f, saved.expires_at - 1, () => f.media.generate('image', quote.quote_id, { confirmed: true }));
  assert.ok(lower.task_id); assert.equal(f.posts.length, 1);
  assert.equal(lower.approval_expired, undefined); assert.doesNotMatch(lower.text ?? '', /expired/);
  const sent = await f.state.read('quotes', quote.quote_id);
  assert.equal(sent.state, 'submitted'); assert.ok(BigInt(sent.args.pricing_quote.total_uc) < BigInt(saved.args.pricing_quote.total_uc));
  // Before expiry a higher price needs a new approval; the same price under a later policy version does not.
  f.delta = 0; f.version = false; f.reset();
  const dearer = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'one credit dearer' } });
  const same = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'same price, new rules' } });
  f.delta = 1; f.reset();
  await assert.rejects(f.media.generate('image', dearer.quote_id, { confirmed: true }),
    error => error.code === 'price_changed' && error.message === 'The price rose since the quote was approved. Estimate again and obtain approval for the new quote.');
  assert.equal((await f.state.read('quotes', dearer.quote_id)).state, 'quoted');
  f.delta = 0; f.version = true; f.reset();
  assert.ok((await f.media.generate('image', same.quote_id, { confirmed: true })).task_id);
  assert.equal(f.posts.length, 2);
  f.version = false;
});

test('tasks resume replays the original request ID only within 23 hours of its first submission', async t => {
  const f = await gateway(t);
  let now = Date.now(); f.media.now = () => now;
  for (const [offset, allowed] of [[RECOVERY_WINDOW_MS - 1, true], [RECOVERY_WINDOW_MS, false], [RECOVERY_WINDOW_MS + 60_000, false]]) {
    now = Date.now();
    const quote = await f.media.estimate({ model: SEEDREAM, input: { prompt: `recover after ${offset} [lost]` } });
    // Submitted an hour after the estimate: the window counts from the submission.
    now += 3_600_000;
    await assert.rejects(f.media.generate('image', quote.quote_id, { confirmed: true }), error => error.details.submission_state === 'outcome_unknown');
    const saved = await f.state.read('quotes', quote.quote_id);
    assert.equal(saved.state, 'outcome_unknown'); assert.equal(saved.approved_at, now);
    const tasks = f.tasks.size, posts = f.posts.length;
    now = saved.approved_at + offset;
    if (allowed) {
      const recovered = await f.media.resume(quote.quote_id);
      assert.ok(recovered.task_id); assert.equal(f.tasks.size, tasks, 'the original task, not a new one');
      assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'submitted');
    } else {
      await assert.rejects(f.media.resume(quote.quote_id), error => error.code === 'recovery_window_passed' && error.details.submission_allowed === false);
      assert.equal(f.posts.length, posts); assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'outcome_unknown');
    }
  }
});

test('tasks resume follows the same rule: at a higher price or past the expiry nothing is sent, and the user checks what went through first', async t => {
  const f = await gateway(t);
  const quote = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'resume under the quote [lost]' } });
  const saved = await f.state.read('quotes', quote.quote_id), expiry = new Date(saved.expires_at).toISOString();
  // Submitted two hours after the estimate, so its recovery window (23 hours from then) outlasts the quote.
  await assert.rejects(at(f, saved.created_at + 2 * 3_600_000, () => f.media.generate('image', quote.quote_id, { confirmed: true })),
    error => error.details.submission_state === 'outcome_unknown');
  const unknown = await f.state.read('quotes', quote.quote_id);
  assert.equal(unknown.state, 'outcome_unknown'); assert.ok(saved.expires_at < unknown.approved_at + RECOVERY_WINDOW_MS);
  const tasks = f.tasks.size, posts = f.posts.length;
  // A higher price: the shared core refuses to replay the approval, before anything is sent.
  f.delta = 1000; f.reset();
  await assert.rejects(at(f, saved.created_at + 3 * 3_600_000, () => f.media.resume(quote.quote_id)), error => {
    assert.equal(error.code, 'price_changed'); assert.equal(error.details.charged, 'unknown'); assert.equal(error.details.submission_state, 'outcome_unknown');
    assert.equal(error.details.next_step, `${CHECK_FIRST} evolink tasks list --since 2d`); assert.equal(error.details.submission_allowed, false); assert.equal(error.details.dashboard_url, 'https://evolink.ai/dashboard?utm_source=cli');
    assert.equal(error.message, CHECK_FIRST + '\nThe price rose since the quote was approved, so the replay was not sent, and the original submission remains unverified. Check evolink tasks list --since 2d first to see whether it went through; only if it did not, estimate it again and, after the user approves, submit it as a new generation.');
    return true;
  });
  // From the quote's expiry on, 22 hours after the submission and so inside the recovery window, whatever the price.
  for (const [offset, delta] of [[0, 0], [1, -1000], [1_800_000, 0]]) {
    f.delta = delta; f.reset();
    await assert.rejects(at(f, saved.expires_at + offset, () => f.media.resume(quote.quote_id)), error => {
      assert.equal(error.code, 'quote_expired', `${offset} ${delta}`);
      assert.equal(error.message, `${CHECK_FIRST}\nThis quote expired at ${expiry}, so its submission cannot be recovered with it. Check evolink tasks list --since 2d first to see whether it went through; only if it did not, estimate it again and, after the user approves, submit it as a new generation. Nothing was submitted.`);
      assert.equal(error.details.next_step, `${CHECK_FIRST} evolink tasks list --since 2d`); assert.equal(error.details.submission_allowed, false); assert.equal(error.details.dashboard_url, 'https://evolink.ai/dashboard?utm_source=cli');
      return true;
    });
  }
  // Past the recovery window the window's own refusal comes first, as before.
  await assert.rejects(at(f, unknown.approved_at + RECOVERY_WINDOW_MS, () => f.media.resume(quote.quote_id)), { code: 'recovery_window_passed' });
  assert.equal(f.posts.length, posts); assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'outcome_unknown');
  // A millisecond before the expiry, at a lower price, the replay finds the original task.
  f.delta = -1000; f.reset();
  const recovered = await at(f, saved.expires_at - 1, () => f.media.resume(quote.quote_id));
  assert.ok(recovered.task_id); assert.equal(f.tasks.size, tasks, 'the original task, not a new one');
  assert.equal(f.keyTasks.get(unknown.client_request_id), 1); assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'submitted');
  f.delta = 0;
});

test('finishing a batch with tasks resume follows the same rule: past the expiry nothing is sent; before it a lower total finishes the batch', async t => {
  const f = await gateway(t);
  const quote = await f.media.estimate({ model: SEEDREAM, inputs: [{ prompt: 'kept [accept]' }, { prompt: 'later [ratelimit]' }] });
  const saved = await f.state.read('quotes', quote.quote_id), expiry = new Date(saved.expires_at).toISOString();
  await at(f, saved.created_at + 2 * 3_600_000, () => f.media.generate('image', quote.quote_id, { confirmed: true }));
  const partial = await f.state.read('quotes', quote.quote_id), [kept] = partial.task_ids;
  assert.equal(partial.state, 'partial'); assert.equal(partial.task_ids.length, 1);
  f.recovered = true;
  const posts = f.posts.length;
  for (const [offset, delta] of [[0, 0], [1, -1000]]) {
    f.delta = delta; f.reset();
    await assert.rejects(at(f, saved.expires_at + offset, () => f.media.resume(quote.quote_id)), error => {
      assert.equal(error.code, 'quote_expired', `${offset} ${delta}`);
      assert.equal(error.message, `${CHECK_FIRST}\nThis quote expired at ${expiry}, so its batch cannot be finished with it. Check evolink tasks batch --ids ${kept} and evolink tasks list --since 2d first to see which inputs went through; use only the current replacement offered by the original batch. Do not start a separate batch. Nothing was submitted.`);
      assert.deepEqual(error.details.task_ids, [kept]);
      assert.deepEqual(error.details.replacement.original_indices,[1]);
      assert.match(error.details.next_step,/After the user approves/);
      return true;
    });
  }
  assert.equal(f.posts.length, posts); assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'partial');
  // Moving the clock backwards cannot reopen the original batch.
  const next = (await f.state.read('quotes', quote.quote_id)).replacement;
  await assert.rejects(at(f, saved.expires_at - 1, () => f.media.resume(quote.quote_id)), e => e.code === 'quote_expired');
  assert.equal(f.posts.length, posts);
  f.delta = -1000; f.reset();
  const finished = await at(f, saved.expires_at+5, () => f.media.generate('image', next.quote_id, { confirmed: true }));
  assert.deepEqual(finished.items.map(item => item.submission_state), ['accepted']);
  assert.ok([...f.keyTasks.values()].every(n => n === 1)); assert.equal(f.tasks.size, 2);
  f.delta = 0;
});

test('tasks resume says to check the original tasks first unless everything was accepted; a first submission does not', async t => {
  const f = await gateway(t), resume = quote => f.media.resume(quote.quote_id);
  const noticed = (message, details, label) => {
    assert.ok(message.startsWith(`${CHECK_FIRST}\n`), `${label}: ${message}`);
    assert.ok(details.next_step.startsWith(CHECK_FIRST), label);
    for (const step of [details.text, details.error?.next_step]) if (step) assert.ok(step.startsWith(CHECK_FIRST), `${label}: ${step}`);
    assert.equal(details.charged, 'unknown', label);
  };
  const batchOf = (...prompts) => f.media.estimate({ model: SEEDREAM, inputs: prompts.map(prompt => ({ prompt })) });
  const quiet = value => assert.ok(!JSON.stringify(value).includes(CHECK_FIRST));
  // One input was accepted and one can still be finished. Finishing it is refused, now and when the batch is read again.
  const batch = await batchOf('first', 'second [ratelimit]');
  const first = await f.media.generate('image', batch.quote_id, { confirmed: true });
  assert.equal(first.submission_state, 'partial'); quiet(first);
  f.refusal = 'second';
  for (const label of ['partial', 'partial, read again']) {
    const part = await resume(batch);
    noticed(part.text, part, label);
    assert.equal(part.submission_state, 'partial'); assert.deepEqual(part.task_ids, first.task_ids);
  }
  f.refusal = undefined;
  const other = await batchOf('third', 'fourth [ratelimit]');
  assert.equal((await f.media.generate('image', other.quote_id, { confirmed: true })).submission_state, 'partial');
  f.recovered = true;
  const whole = await resume(other);
  assert.equal(whole.submission_state, 'accepted'); assert.equal(whole.task_ids.length, 2); quiet(whole);
  const reread = await resume(other);
  assert.equal(reread.tasks.length, 2); quiet(reread);
  f.recovered = false;
  // Both answers were lost: nothing is sent again, and the refusal to continue carries the reminder too.
  const lost = await batchOf('fifth [lost]', 'sixth [lost]');
  await assert.rejects(f.media.generate('image', lost.quote_id, { confirmed: true }), error => (quiet([error.message, error.details]), true));
  const sent = f.posts.length;
  await assert.rejects(resume(lost), error => {
    noticed(error.message, error.details, 'lost'); assert.equal(error.code, 'batch_check_required');
    return true;
  });
  assert.equal(f.posts.length, sent); assert.equal(f.tasks.size, 5);

  const single = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'single [lost]' } });
  await assert.rejects(f.media.generate('image', single.quote_id, { confirmed: true }));
  f.refusal = true;
  const plain = await f.media.resumeQuote(single.quote_id).catch(error => error), posts = f.posts.length;
  await assert.rejects(resume(single), error => {
    noticed(error.message, error.details, 'single');
    assert.equal(error.message, `${CHECK_FIRST}\n${plain.message}`);
    assert.deepEqual([error.code, error.exitCode, error.details.submission_state], [plain.code, plain.exitCode, 'outcome_unknown']);
    return true;
  });
  assert.equal(f.posts.length, posts + 1);
  f.refusal = undefined;
  const recovered = await resume(single);
  assert.ok(f.tasks.has(recovered.task_id)); quiet(recovered); assert.equal(f.tasks.size, 6);

  // The replay found the original task and only reading it failed: that error names the task. An internal error stays itself too.
  const found = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'found [lost]' } });
  await assert.rejects(f.media.generate('image', found.quote_id, { confirmed: true }));
  const { load } = f.media, { call } = f.client, broken = new TypeError('unreadable');
  f.media.load = async () => { throw broken; };
  await assert.rejects(resume(found), error => error === broken && error.message === 'unreadable');
  f.media.load = async () => { throw new CliError('login_required', 'Sign in first.', {}, 77); };
  await assert.rejects(resume(found), error => {
    noticed(error.message, error.details, 'login'); assert.deepEqual([error.code, error.exitCode], ['login_required', 77]);
    return true;
  });
  f.media.load = load;
  f.client.call = async function (name, ...rest) {
    if (name === 'generate_image') throw new CliError('task_response_invalid', 'Accepted, but unread.', { submission_state: 'accepted', task_id: 'task-1', charged: 'unknown' });
    return call.call(this, name, ...rest);
  };
  await assert.rejects(resume(found), error => {
    assert.equal(error.message, 'Accepted, but unread.'); assert.equal(error.details.recovery, 'evolink tasks get task-1'); quiet(error.details);
    return true;
  });
  f.client.call = call;

  // The first submission has its own receipt and keeps its words, whether it was refused or not.
  const fresh = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'fresh [balance]' } });
  await assert.rejects(f.media.generate('image', fresh.quote_id, { confirmed: true }), error => {
    assert.equal(error.details.charged, 'no'); quiet([error.message, error.details]);
    return true;
  });
});

/** Reads a saved quote with `tasks resume` through every way a read can fail, with and without the reminder. Nothing may be submitted. */
function unreadable(f) {
  const { access } = f.client.credentials;
  const generate = quote => f.media.generate('image', quote.quote_id, { confirmed: true });
  const ask = (id, how = 'resume') => f.media[how](id).then(() => assert.fail('This must fail.'), error =>
    ({ code: error.code, message: error.message, exitCode: error.exitCode, details: error.details }));
  const kept = (error, original, label) => {
    assert.deepEqual(error, original, label); assert.equal(error.details?.submission_state, undefined, label);
  };
  const reminded = (error, original, label) => {
    assert.equal(error.message, `${CHECK_FIRST}\n${original.message}`, label);
    assert.deepEqual([error.code, error.exitCode, error.details.charged], [original.code, original.exitCode, 'unknown'], label);
  };
  async function reads(id, check, label, faults = [429, 401, 403, 503, 'login']) {
    const posts = f.posts.length;
    for (const fault of faults) {
      if (fault === 'login') f.client.credentials.access = async () => { throw new CliError('login_required', 'Sign in first.', {}, 77); };
      else f.readFault = fault;
      check(await ask(id), await ask(id, 'resumeQuote'), `${label} ${fault}`);
      f.client.credentials.access = access; f.readFault = undefined;
    }
    assert.equal(f.posts.length, posts, label);
  }
  return { generate, ask, kept, reminded, reads };
}

test('tasks resume keeps the original error when only reading fails, once every input has its task', async t => {
  const f = await gateway(t), { generate, ask, kept, reads } = unreadable(f);
  const single = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'one' } });
  assert.ok((await generate(single)).task_id);
  await reads(single.quote_id, kept, 'single', [429, 401, 403, 503, 'disconnect', 'login']);

  const whole = await f.media.estimate({ model: SEEDREAM, inputs: [{ prompt: 'two' }, { prompt: 'three' }] });
  assert.equal((await generate(whole)).submission_state, 'accepted');
  await reads(whole.quote_id, kept, 'batch');

  // CLI versions before 0.20 saved the task IDs of a batch without its receipts.
  const older = await f.state.read('quotes', whole.quote_id);
  delete older.batch_record;
  await f.state.write('quotes', older.id, older);
  await reads(whole.quote_id, kept, 'older record');

  // Replacements finish a batch the balance stopped, once and twice. Any of its quotes can be resumed later.
  for (const prompts of [['four', 'five'], ['six', 'seven', 'eight']]) {
    f.delta = 0; f.balance = 2.05; f.reset();
    const quotes = [await f.media.estimate({ model: SEEDREAM, inputs: prompts.map(prompt => ({ prompt })) })];
    assert.equal((await generate(quotes[0])).task_ids.length, 1);
    while (quotes.length < prompts.length) {
      f.balance = 100; f.delta += 10000; f.reset();
      const { details: { replacement } } = await ask(quotes.at(-1).quote_id);
      quotes.push(replacement);
      if (quotes.length < prompts.length) f.balance = 2.05 + f.delta / 10000;
      assert.equal((await generate(replacement)).batch_summary.all_accepted, quotes.length === prompts.length);
    }
    await reads(quotes.at(-1).quote_id, kept, `last of ${prompts.length}`);
    for (const [n, { quote_id }] of quotes.slice(0, -1).entries()) {
      const label = `quote ${n + 1} of ${prompts.length}`, answer = await ask(quote_id);
      assert.equal(answer.code, 'replacement_submitted', label);
      kept(answer, await ask(quote_id, 'resumeQuote'), label);
      await reads(quote_id, kept, label, ['login']);
    }
  }
});

test('tasks resume keeps the reminder when reading fails for a batch accepted in part or a quote it cannot read', async t => {
  const f = await gateway(t), { generate, ask, reminded, reads } = unreadable(f);
  const single = await f.media.estimate({ model: SEEDREAM, input: { prompt: 'zero [lost]' } });
  await assert.rejects(generate(single));
  await reads(single.quote_id, reminded, 'single', ['login']);

  // Closed for good with one input accepted and one refused: saved as submitted, but only part of it was accepted.
  const closed = await f.media.estimate({ model: SEEDREAM, inputs: [{ prompt: 'one' }, { prompt: 'two [denied]' }] });
  assert.equal((await generate(closed)).submission_state, 'partial');
  assert.equal((await f.state.read('quotes', closed.quote_id)).state, 'submitted');
  assert.ok((await f.media.resume(closed.quote_id)).text.startsWith(CHECK_FIRST));
  await reads(closed.quote_id, reminded, 'closed in part');

  // Three generations: the last was accepted whole, but the one before it still holds an input whose outcome is unknown.
  const root = await f.media.estimate({ model: 'gpt-image-2', inputs: ['three', 'four', 'five', 'six [lost]', 'seven'].map(prompt => ({ prompt, size: '1:1' })) });
  f.balance = 40;
  assert.deepEqual((await generate(root)).batch_summary.remaining_indices, [2, 3, 4]);
  f.balance = 1000; f.delta = 10000; f.reset();
  const { details: { replacement: second } } = await ask(root.quote_id);
  await reads(root.quote_id, reminded, 'replacement not approved', ['login']);
  assert.deepEqual((await generate(second)).batch_summary.unknown_indices, [3]);
  f.recovered = true;
  const { details: { replacement: third } } = await ask(second.quote_id);
  assert.deepEqual(third.original_indices, [4]);
  const last = await generate(third);
  assert.equal(last.task_ids.length, 1); assert.deepEqual(last.batch_summary.unknown_indices, [3]);
  assert.ok((await f.media.resume(third.quote_id)).text.startsWith(CHECK_FIRST));
  await reads(third.quote_id, reminded, 'third generation');
  for (const { quote_id } of [root, second]) {
    reminded(await ask(quote_id), await ask(quote_id, 'resumeQuote'), 'earlier generation');
    await reads(quote_id, reminded, 'earlier generation', ['login']);
  }
  // Without the record of an earlier generation nothing shows that every input was accepted.
  await fs.rm(f.state.file('quotes', root.quote_id));
  await reads(third.quote_id, reminded, 'lost record');

  // A damaged record that names itself as its replacement is not followed forever.
  await f.state.write('quotes', closed.quote_id, { ...await f.state.read('quotes', closed.quote_id), replacement: { quote_id: closed.quote_id } });
  const { read } = f.state;
  let count = 0;
  f.state.read = function (...args) { if (++count > 50) throw new Error('Too many reads.'); return read.apply(this, args); };
  await reads(closed.quote_id, reminded, 'damaged record', ['login']);
  f.state.read = read;
  assert.ok(count < 50);

  const missing = '00000000-0000-4000-8000-000000000000';
  reminded(await ask(missing), await ask(missing, 'resumeQuote'), 'missing');
  await fs.writeFile(f.state.file('quotes', closed.quote_id), '{');
  reminded(await ask(closed.quote_id), await ask(closed.quote_id, 'resumeQuote'), 'unreadable');
});

test(`seed ${SEED}: one batch quote prices each of 1-50 inputs and the total exactly, and approves only those inputs`, async t => {
  const f = await gateway(t), random = rng(SEED + 1), pick = list => list[Math.floor(random() * list.length)];
  const policy = id => ({ meta: meta(), model: rule(id) });
  for (const count of [1, 2, 10, MAX_BATCH_ITEMS]) for (const model of [SEEDREAM, 'gpt-image-2']) {
    f.reset();
    const inputs = Array.from({ length: count }, (_, i) => model === SEEDREAM
      ? { prompt: `seed ${SEED} ${count} ${i}`, ...(random() < 0.5 ? { n: 1 + Math.floor(random() * 4) } : {}), ...(random() < 0.5 ? { quality: pick(['2K', '4K']) } : {}) }
      : { prompt: `seed ${SEED} ${count} ${i}`, size: pick(['1:1', '16:9', '3:2']), quality: pick(['low', 'medium', 'high']), ...(random() < 0.3 ? { n: 2 } : {}) });
    const label = `${model} x${count}`;
    const entry = { id: model, kind: 'image', aliases: [], spec: findModelParams(model) };
    const expected = inputs.map(input => calculateRulesEstimate(policy(model), entry, input).amounts);
    const total = expected.reduce((sum, amounts) => sum + BigInt(amounts.uc), 0n);
    const view = await f.media.estimate({ model, inputs });
    assert.equal(view.batch.items, count, label); assert.deepEqual(view.inputs, inputs, label); assert.equal(view.input, undefined, label);
    assert.equal(view.items.length, count, label);
    view.items.forEach((item, i) => assert.deepEqual(item.amounts, expected[i], `${label} ${i}`));
    assert.equal(view.amounts.uc, String(total), label); assert.equal(view.pricing_quote.total_uc, String(total), label);
    assert.equal(view.pricing_quote.batch_items, count, label);
    assert.equal(view.estimate.status, model === SEEDREAM ? 'estimated' : 'token_billed', label);
    assert.equal(view.next_step, `After the user approves, run evolink generate image --quote ${view.quote_id} --confirm.`, label);
    const saved = await f.state.read('quotes', view.quote_id);
    assert.deepEqual(saved.args.inputs, inputs, label); assert.equal(saved.args.pricing_quote.batch_items, count, label);
  }
  assert.equal(f.posts.length, 0);
});

/** How the shared core reports a batch input the gateway answered with `tag`, before and after the cause is fixed. */
function expectedItem(tag, recovered) {
  if (tag === 'accept' || recovered && tag !== 'invalid') return { state: 'accepted' };
  if (tag === 'ratelimit') return { state: 'not_submitted', charged: 'no', finishable: true };
  if (tag === 'balance') return { state: 'rejected', charged: 'no', finishable: true };
  return { state: 'outcome_unknown', charged: 'unknown' };
}
// Unknown outcomes are no longer replayed. Separate them from the resumable permutations below.
test('a lost batch receipt blocks paid resume and preserves accepted tasks', async t => {
  const f = await gateway(t);
  const inputs = ['accept', 'invalid', 'lost'].map(tag => ({ prompt: 'unknown [' + tag + ']' }));
  const quote = await f.media.estimate({ model: SEEDREAM, inputs });
  const first = await f.media.generate('image', quote.quote_id, { confirmed: true });
  assert.deepEqual(first.items.map(i => i.submission_state), ['accepted', 'outcome_unknown', 'outcome_unknown']);
  assert.match(first.text, /check evolink tasks list --since 2d/);
  assert.equal(first.recovery, undefined);
  const posts = f.posts.length;
  await assert.rejects(f.media.resume(quote.quote_id), e => e.code === 'batch_check_required');
  assert.equal(f.posts.length, posts);
});

test('an approved batch can spend only the available balance and resume the remaining original indexes', async t => {
  const f = await gateway(t);
  f.balance = 4.1;
  const inputs = Array.from({ length: 5 }, (_, index) => ({ prompt: 'partial ' + index + ' [accept]' }));
  const quote = await f.media.estimate({ model: SEEDREAM, inputs });
  const first = await f.media.generate('image', quote.quote_id, { confirmed: true });
  assert.equal(first.paused, true);
  assert.equal(first.task_ids.length, 2);
  assert.equal(first.pause.reason, 'account_balance_insufficient');
  assert.match(first.action_url, /dashboard\/credits/);
  f.balance = 1000;
  const rest = await f.media.resume(quote.quote_id);
  assert.deepEqual(rest.task_ids.slice(0, 2), first.task_ids);
  assert.equal(rest.task_ids.length, 5);
  assert.equal(f.posts.length, 5);
});

for (const scope of ['account', 'public_default']) for (const cap of [11, 16]) {
  test('replacement video hold ' + scope + ' budget ' + cap, async t => {
    const f = await gateway(t), model = 'seedance-2.5-video-edit';
    if (scope === 'account') { f.scope = scope; f.accountModel = model; }
    const inputs = ['first', 'second'].map(prompt => ({ prompt, duration: -1, quality: '720p',
      video_urls: ['https://example.test/a.mp4', 'https://example.test/b.mp4'] }));
    const quote = await f.media.estimate({ model, inputs, pricing_parameters: { input_seconds: [6, 10] }, max_cost_usd: cap });
    assert.equal(quote.amounts.uc, '5383316');
    f.balance = 270;
    f.videoReserve = 269.1658;
    const first = await f.media.generate('video', quote.quote_id, { confirmed: true });
    assert.equal(first.task_ids.length, 1);
    f.tasks.get(first.task_ids[0]).usage.credits_used = f.videoReserve;
    f.balance = 2000;
    f.delta = 1; // Require a fresh replacement quote, still below the total budget.
    f.reset();
    let offer;
    await assert.rejects(f.media.resume(quote.quote_id), e => {
      offer = e.details?.replacement;
      return !!offer;
    });
    assert.equal(offer.pricing_scope, scope);
    assert.equal(offer.budget.prior_uc, '2691658');
    assert.equal(offer.budget.max_cost_usd, cap);
    assert.equal((await f.state.read('quotes', offer.quote_id)).args.max_cost_usd, cap);
    const notices = offer.estimate.notes.filter(n => n.startsWith('The final charge may exceed'));
    assert.equal(notices.length, Number(cap === 11));
    if (cap === 11) assert.match(notices[0], /may exceed the remaining \$7\.04 of your \$11 budget/);
    assert.equal(f.posts.length, 1);
    await f.media.generate('video', offer.quote_id, { confirmed: true });
    assert.deepEqual(f.posts.map(p => p.body.prompt), ['first', 'second']);
    assert.ok(f.posts.every(p => !('max_cost_usd' in p.body)));
  });
}

test('replacement approvals carry the cumulative budget and cannot be refreshed independently', async t => {
  const f = await gateway(t);
  const args = { model: SEEDREAM, inputs: [{prompt:'first'}, {prompt:'last'}], max_cost_usd:0.061 };
  const q = await f.media.estimate(args);
  f.balance = 2.1;
  const first = await f.media.generate('image', q.quote_id, {confirmed:true});
  assert.equal(first.task_ids.length, 1);
  f.balance = 100;
  f.delta = 1000;
  f.reset();
  let offer;
  await assert.rejects(f.media.resume(q.quote_id), e => {
    offer = e.details.replacement;
    return e.code === 'batch_budget_exceeded' && e.details.next_step.includes('--approve-total-usd');
  });
  const previous = f.tasks.get(first.task_ids[0]).usage.credits_reserved;
  const minimum = Math.ceil((Math.round(previous * 10000) + Number(offer.estimate.max_credits * 10000)) * 1e6 / 680000) / 1e6;
  assert.equal(offer.budget.minimum_total_usd, minimum);
  const submit = approvedTotal => f.media.generate('image', offer.quote_id, {confirmed:true, approvedTotal});
  for (const cap of [undefined, args.max_cost_usd, minimum - 0.000001]) {
    await assert.rejects(submit(cap), e => e.code === 'batch_budget_exceeded');
  }
  await assert.rejects(f.media.refreshable(offer.quote_id), e => e.code === 'replacement_bound');
  assert.equal(f.posts.length, 1);
  const approved = await f.run(['generate','image','--quote',offer.quote_id,'--confirm','--approve-total-usd',String(minimum)]);
  assert.equal(approved.status, 0, approved.data.error?.code);
  await submit(minimum);
  assert.equal(f.posts.length, 2);
});

for (const action of ['repriced', 'expired', 'interrupted', 'deadline', 'refund'])
test('replacement rotation: ' + action, async t => {
  const f = await gateway(t);
  const q = await f.media.estimate({ model: SEEDREAM, inputs: [{prompt:'paid'}, {prompt:'rest'}], max_cost_usd: 0.061 });
  f.balance = 2.1;
  const first = await f.media.generate('image', q.quote_id, {confirmed: true});
  if (action === 'refund') {
    const task = f.tasks.get(first.task_ids[0]);
    task.status = 'failed';
    delete task.usage;
  }
  f.balance = 100;
  f.delta = 1000;
  f.reset();
  const resume = async () => {
    let info;
    await assert.rejects(f.media.resume(q.quote_id), e => { info = e.details; return !!info; });
    return info;
  };
  const paused = await resume();
  assert.match(paused.next_step, /USD 0\.061.*USD 0\.\d+.*USD 0\.\d+ more/);
  if (action === 'refund') assert.match(paused.next_step, /without verified refunds/);
  const old = paused.replacement;
  assert.ok(old);
  const cached = await resume();
  assert.ok(cached.replacement);
  assert.equal(cached.replacement.quote_id, old.quote_id);
  const submit = (offer, approvedTotal = offer.budget.minimum_total_usd) =>
    f.media.generate('image', offer.quote_id, {confirmed: true, approvedTotal});
  if (action === 'deadline') {
    f.media.now = () => Date.now() + 23 * 3600000;
    await assert.rejects(submit(old), e => e.code === 'recovery_window_passed');
    assert.equal(f.posts.length, 1);
    return;
  }
  if (action === 'expired') {
    const row = await f.state.read('quotes', old.quote_id);
    row.expires_at = Date.now() - 1;
    await f.state.write('quotes', old.quote_id, row);
  } else {
    f.delta++;
    f.reset();
  }
  await assert.rejects(submit(old), e => ['price_changed', 'quote_expired'].includes(e.code));
  if (action === 'interrupted') {
    const write = f.state.write.bind(f.state);
    let orphan;
    f.state.write = async (kind, id, data) => {
      if (kind === 'quotes' && data.parent_quote === q.quote_id) orphan = data;
      if (id === q.quote_id && orphan) throw Error('injected interruption');
      await write(kind, id, data);
    };
    try {
      assert.equal((await resume()).replacement, undefined);
    } finally { f.state.write = write; }
    assert.ok(orphan);
    await assert.rejects(submit({quote_id: orphan.id, budget: orphan.budget}), e => e.code === 'batch_check_required');
    assert.equal((await f.state.read('quotes', q.quote_id)).replacement.quote_id, old.quote_id);
  }
  const next = (await resume()).replacement;
  assert.ok(next);
  assert.notEqual(next.quote_id, old.quote_id);
  assert.deepEqual(next.original_indices, [1]);
  assert.equal(next.budget.prior_uc, old.budget.prior_uc);
  assert.equal(next.budget.max_cost_usd, 0.061);
  const total = 41800 + (action === 'expired' ? 0 : 1);
  assert.equal(next.budget.minimum_total_usd, Math.ceil(total * 1e6 / 680000) / 1e6);
  await assert.rejects(submit(old), e => e.code === 'batch_check_required');
  await assert.rejects(submit(next, next.budget.minimum_total_usd - 0.000001));
  assert.equal(f.posts.length, 1);
  const results = await Promise.allSettled([submit(next), submit(next), resume()]);
  assert.ok(results.slice(0, 2).some(r => r.status === 'fulfilled'));
  const done = await resume();
  assert.equal(done.requires_confirmation, false);
  assert.equal(done.replacement, undefined);
  assert.equal(done.replacement_status.task_ids.length, 1);
  assert.deepEqual(f.posts.map(x => x.body.prompt), ['paid', 'rest']);
});

for (const scenario of ['spent', 'history', 'metered', 'fallback', 'new-key', 'relogin', 'same-key', 'other-owner',
  'unavailable', 'retained', 'outage', 'still-over', 'missing-link', 'interrupted-submit'])
test('replacement recovery: ' + scenario, async t => {
  const f = await gateway(t);
  const ref = (a, b) => 'v1.' + a.repeat(32) + '.' + b.repeat(32);
  if (['new-key', 'relogin', 'same-key', 'other-owner'].includes(scenario)) {
    f.login = 'first';
    f.client.credentials.token = undefined;
    f.client.credentials.access = async () => ({ binding: f.login, access_token: 'fixture' });
    f.ref = ref('a', 'b');
  }
  const metered = scenario === 'metered';
  const model = metered ? 'gpt-image-2' : SEEDREAM;
  const inputs = ['first', 'rest'].map(p => MODELS[model].input(p));
  if (scenario === 'fallback') f.scope = 'account';
  const q = await f.media.estimate({ model, inputs, max_cost_usd: metered ? 0.17 : 0.061 });
  f.balance = metered ? 34.01 : 2.1;
  const first = await f.media.generate('image', q.quote_id, { confirmed: true });
  assert.equal(first.task_ids.length, 1);
  const task = f.tasks.get(first.task_ids[0]);
  f.balance = 1000;
  f.delta = metered ? 0 : 1000;
  if (f.scope) f.scope = 'failed';
  f.reset();
  if (metered) {
    const parent = await f.state.read('quotes', q.quote_id);
    parent.expires_at = Date.now() - 1;
    await f.state.write('quotes', q.quote_id, parent);
  }
  const resume = id => f.media.resume(id).catch(e => ({ code: e.code, message: e.message, ...e.details }));
  const submit = offer => f.media.generate('image', offer.quote_id, { confirmed: true,
    approvedTotal: offer.budget.increase_usd ? offer.budget.minimum_total_usd : undefined });
  const original = await resume(q.quote_id);
  const old = original.replacement;
  assert.ok(old);
  if (old.budget.increase_usd)
    assert.doesNotMatch(original.next_step, /decreased|No increase|issued using|same amount/);
  if (scenario === 'still-over') {
    f.delta--;
    f.reset();
    const updated = await resume(q.quote_id);
    assert.ok(updated.replacement);
    assert.ok(updated.replacement.budget.minimum_total_usd < old.budget.minimum_total_usd);
    assert.ok(updated.replacement.budget.increase_usd > 0);
    assert.match(updated.next_step, /--approve-total-usd/);
    assert.doesNotMatch(updated.next_step, /decreased|No increase|issued using|same amount/);
    assert.equal(f.posts.length, 1);
    return;
  }
  const same = await resume(q.quote_id);
  assert.ok(same.replacement);
  assert.equal(same.replacement.quote_id, old.quote_id);
  if (scenario === 'missing-link' || scenario === 'interrupted-submit') {
    const row = await f.state.read('quotes', old.quote_id);
    if (scenario === 'missing-link') delete row.parent_quote;
    else row.state = 'submitting';
    await f.state.write('quotes', old.quote_id, row);
    assert.equal((await resume(q.quote_id)).replacement, undefined);
    await assert.rejects(submit(old));
    assert.equal(f.posts.length, 1);
    return;
  }
  if (scenario === 'fallback') {
    assert.equal(old.account_pricing, 'unavailable');
    assert.equal(old.pricing_scope, 'public_default');
    f.scope = 'account';
    f.delta = 0;
    f.reset();
  }
  if (['history', 'spent', 'metered'].includes(scenario)) task.usage.credits_used = task.usage.credits_reserved + 0.0001;
  if (['relogin', 'other-owner', 'same-key'].includes(scenario)) f.login = 'second';
  if (['relogin', 'new-key'].includes(scenario)) f.ref = ref('a', 'c');
  if (scenario === 'other-owner') {
    f.ref = ref('d', 'e');
    const result = await resume(q.quote_id);
    assert.equal(result.code, 'quote_session_changed');
    assert.equal(result.replacement, undefined);
    await assert.rejects(submit(old));
    assert.equal(f.posts.length, 1);
    return;
  }
  if (scenario === 'retained') f.refusal = true;
  if (scenario === 'unavailable') {
    const call = f.client.call.bind(f.client);
    f.client.call = async (name, ...args) => {
      if (name === 'generate_image') {
        f.rulesFailure = RULE_FAILURES.not_found;
        f.reset();
        f.client.call = call;
      }
      return call(name, ...args);
    };
  }
  if (scenario === 'outage') {
    f.offline = true;
    await submit(old).catch(e => e);
    assert.equal(f.posts.length, 1);
    f.offline = false;
    const zero = await resume(q.quote_id);
    assert.equal(zero.replacement_status?.status, 'not_submitted');
    assert.match(zero.message, /nothing was sent/i);
    assert.doesNotMatch(zero.message, /already started/i);
    assert.equal(zero.recovery, 'evolink tasks resume --quote ' + old.quote_id);
    assert.equal(f.posts.length, 1);
    const continued = await resume(old.quote_id);
    assert.deepEqual(continued.task_ids, ['task-2']);
    assert.equal(f.posts.length, 2);
    return;
  }
  if (['spent', 'metered', 'new-key', 'unavailable', 'retained'].includes(scenario)) {
    const result = await submit(old).catch(e => e);
    f.rulesFailure = undefined;
    f.reset();
    if (scenario === 'retained') {
      assert.equal(result.code, 'model_not_allowed');
      const root = await resume(q.quote_id);
      assert.equal(root.code, 'submission_refused');
      assert.equal(root.replacement, undefined);
      assert.equal(root.replacement_status.original_error, result.code);
      assert.doesNotMatch((await resume(old.quote_id)).message, /estimate again/i);
      await assert.rejects(submit(old), e => e.code === 'submission_refused');
      assert.equal(f.posts.length, 2);
      return;
    }
    if (scenario === 'unavailable') {
      assert.equal(result.code, 'estimate_unavailable');
      assert.match(result.details.next_step, /tasks resume/);
    } else {
      assert.ok(result.details.replacement);
      assert.equal((await resume(old.quote_id)).replacement.quote_id, result.details.replacement.quote_id);
    }
  }
  const current = await resume(q.quote_id);
  const fresh = current.replacement;
  assert.ok(fresh);
  assert.deepEqual(fresh.original_indices, [1]);
  if (scenario === 'same-key') assert.equal(fresh.quote_id, old.quote_id);
  else {
    assert.notEqual(fresh.quote_id, old.quote_id);
    await assert.rejects(submit(old));
  }
  if (['history', 'spent', 'metered'].includes(scenario))
    assert.equal(Number(fresh.budget.prior_uc), Number(old.budget.prior_uc) + 1);
  if (scenario === 'fallback') {
    assert.equal(current.code, 'replacement_ready');
    assert.equal(current.pricing_scope, 'account');
    assert.equal(current.account_pricing, 'used');
    assert.equal(fresh.budget.increase_usd, undefined);
    assert.equal(fresh.estimate.max_credits, 2.04);
  }
  assert.equal(f.posts.length, 1);
  await submit(fresh);
  const done = await resume(q.quote_id);
  assert.equal(done.code, 'replacement_submitted');
  assert.equal(done.requires_confirmation, false);
  assert.equal(done.replacement_status.task_ids.length, 1);
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].body.prompt, inputs[1].prompt);
  if (f.ref) assert.equal(f.posts[1].expected, f.ref);
});

for (const mode of ['lower', 'same-price', 'preflight', 'core'])
test('replacement recheck: ' + mode, async t => {
  const f = await gateway(t);
  const inputs = ['first', 'second'].map(prompt => ({ prompt }));
  const q = await f.media.estimate({ model: SEEDREAM, inputs, max_cost_usd: 0.061 });
  f.balance = 2.1;
  const initial = await f.media.generate('image', q.quote_id, { confirmed: true });
  const task = f.tasks.get(initial.task_ids[0]);
  task.usage.credits_used = 2.04;
  f.balance = 100;
  f.delta = 1000;
  f.reset();
  const recover = () => f.media.resume(q.quote_id).catch(e => e.details);
  const old = (await recover()).replacement;
  assert.ok(old);
  if (mode === 'same-price') {
    f.scope = 'account';
    f.delta = 0;
    f.reset();
    const account = (await recover()).replacement;
    f.scope = 'failed';
    f.reset();
    const fresh = await recover();
    assert.ok(account);
    assert.ok(fresh.replacement);
    assert.equal(fresh.replacement.quote_id, account.quote_id);
    assert.equal(fresh.replacement.issued_pricing_scope, 'account');
    assert.equal(fresh.pricing_scope, 'public_default');
    assert.match(fresh.next_step, /issued using account prices.*same amount/);
    assert.equal(f.posts.length, 1);
    return;
  }
  if (mode === 'preflight') { f.delta++; f.reset(); }
  if (mode === 'core') {
    const call = f.client.call.bind(f.client);
    f.client.call = async (name, ...args) => {
      if (name === 'generate_image') {
        f.rulesFailure = RULE_FAILURES.not_found;
        f.reset();
        f.client.call = call;
      }
      return call(name, ...args);
    };
  }
  if (mode === 'lower') task.usage.credits_used = 2.0399;
  const error = await f.media.generate('image', old.quote_id, { confirmed: true, approvedTotal: 0.08 }).catch(e => e);
  const saved = await f.state.read('quotes', old.quote_id);
  f.delta = 1000;
  f.rulesFailure = undefined;
  f.reset();
  const current = await recover();
  assert.ok(current.replacement);
  if (mode === 'lower') {
    assert.equal(error.code, 'batch_budget_changed');
    assert.equal(current.replacement.budget.prior_uc, '20399');
    assert.equal(current.replacement.budget.max_cost_usd, 0.08);
    assert.match(current.next_step, /decreased.*No increase/);
    assert.doesNotMatch(current.next_step, /approve-total-usd/);
  } else {
    assert.ok(error.details.next_step.includes(q.quote_id));
    assert.equal(!!saved.refresh_required, mode === 'core');
    assert.equal(current.replacement.quote_id === old.quote_id, mode === 'preflight');
  }
  assert.equal(f.posts.length, 1);
});

const keyRechecks = ['recheck-timeout', 'recheck-disconnect', 'recheck-offline', 'recheck-owner', 'recheck-write', 'recheck-expired'];
const brokenLinks = ['in-flight', 'lost-file', 'corrupt', 'bad-link', 'invalid-row'];
for (const mode of [...keyRechecks, ...brokenLinks, 'fees', 'key', 'owner', 'open', 'expired', 'unknown', 'conflict', 'denied', 'interrupted', 'legacy', 'missing', 'retained'])
test('family receipts: ' + mode, async t => {
  const f = await gateway(t);
  const oauth = [...keyRechecks, ...brokenLinks, 'fees', 'key', 'owner'].includes(mode);
  const ref = (key, owner = 'a') => 'v1.' + owner.repeat(32) + '.' + key.repeat(32);
  if (oauth) {
    f.login = 'first';
    f.client.credentials.token = undefined;
    f.client.credentials.access = async () => ({ binding: f.login, access_token: 'fixture' });
    f.ref = ref('b');
  }
  const mixed = ['conflict', 'denied', 'legacy'].includes(mode);
  const prompts = mode === 'unknown' ? ['0', '1 [unknown]'] :
    ['0', '1', (oauth || mode === 'open') ? '2 [unknown]' :
      ['denied', 'retained'].includes(mode) ? '2 [denied]' : '2', '3'];
  const inputs = prompts.map(prompt => ({ prompt }));
  const q = await f.media.estimate({ model: SEEDREAM, inputs, max_cost_usd: inputs.length === 4 ? 0.13 : 0.061 });
  const resume = id => f.media.resume(id).catch(e => ({ code: e.code, ...e.details }));
  const submit = offer => f.media.generate('image', offer.quote_id, { confirmed: true,
    ...(offer.budget.increase_usd ? { approvedTotal: 0.20 } : {}) }).catch(e => ({ code: e.code, ...e.details }));
  f.balance = 2.05;
  const first = await f.media.generate('image', q.quote_id, { confirmed: true });
  f.tasks.get(first.task_ids[0]).usage.credits_used = 2.04;
  f.delta = 10000;
  f.balance = 100;
  f.reset();
  const child = (await resume(q.quote_id)).replacement;
  assert.ok(child);
  if (mixed && mode !== 'denied')
    f.ledger.set(child.request_id + '.01', { hash: 'other', status: 200, value: { id: 'other' }, drops: 0 });
  if (!mixed) f.balance = 6.09;
  const result = await submit(child);
  const row = await f.state.read('quotes', child.quote_id);
  const before = f.posts.length;
  if (mode === 'legacy') {
    delete row.batch_record.refusals;
    delete row.items[1].refusal_code;
    delete row.batch_record.lastStop;
  }
  if (mode === 'expired') row.expires_at = Date.now() - 1;
  if (mode === 'interrupted') row.state = 'submitting';
  if (mode === 'missing') delete row.batch_record;
  await f.state.write('quotes', row.id, row);
  const root = await resume(q.quote_id);
  assert.equal(f.posts.length, before);
  if (mode === 'expired') {
    assert.ok(root.replacement);
    assert.deepEqual(root.replacement.original_indices, [3]);
    assert.equal(root.batch_summary.last_stop_reason, 'quote_expired');
    assert.equal(root.recovery, undefined);
    return;
  }
  if (mixed) {
    const expected = mode === 'denied' ? 'key_model_not_allowed' : mode === 'legacy' ? 'reason_unknown' : 'idempotency_conflict';
    assert.equal(result.items[1].submission_state, 'rejected');
    assert.equal(root.code, 'replacement_partially_refused');
    assert.equal(root.replacement_status.status, 'partially_refused');
    const parent = (await f.run(['tasks', 'resume', '--quote', q.quote_id])).data.error;
    assert.equal(parent.code, root.code);
    const direct = await f.run(['tasks', 'resume', '--quote', child.quote_id]);
    assert.equal(direct.status, 0);
    assert.equal(direct.data.submission_state, 'partial');
    for (const view of [parent.details, direct.data]) {
      assert.deepEqual(view.batch_summary.task_ids, ['task-1', 'task-2', 'task-3']);
      assert.deepEqual(view.batch_summary.rejected_indices, [2]);
      assert.equal(view.batch_summary.items[2].error_code, expected);
      assert.equal(view.recovery, undefined);
      assert.doesNotMatch(JSON.stringify(view), /\[truncated\]|tasks resume --quote/);
    }
    assert.equal(f.posts.length, before);
    return;
  }
  if (['interrupted', 'missing', 'retained', 'unknown'].includes(mode)) {
    assert.equal(root.recovery, undefined);
    assert.doesNotMatch(root.next_step, /tasks resume/);
    if (mode === 'unknown') assert.deepEqual(root.batch_summary.unknown_indices, [1]);
    if (mode === 'retained') assert.deepEqual(root.batch_summary.rejected_indices, [2]);
    await resume(child.quote_id);
    assert.equal(f.posts.length, before);
    return;
  }
  assert.deepEqual(root.batch_summary.unknown_indices, [2]);
  assert.equal(root.batch_summary.items[2].client_request_id, child.request_id + '.01');
  assert.deepEqual(root.batch_summary.remaining_indices, [3]);
  assert.deepEqual(root.batch_summary.task_ids, ['task-1', 'task-2']);
  assert.equal(root.recovery, 'evolink tasks resume --quote ' + child.quote_id);
  if (mode === 'open') {
    const active = await f.media.load(child.quote_id, true);
    const now = Date.now();
    const eligible = start => f.media.canContinue(active, root.batch_summary, start);
    const start = now - 23 * 3600000;
    f.media.now = () => now;
    active.expires_at = now + 1;
    assert.equal(await eligible(start + 1), true);
    assert.equal(await eligible(start), false);
    active.expires_at = now;
    assert.equal(await eligible(start + 1), false);
    active.expires_at++;
    active.batch_record.items[1] = 'blocked';
    assert.equal(await eligible(start + 1), false);
    f.media.now = Date.now;
    const read = (await f.run(['tasks', 'resume', '--quote', q.quote_id])).data.error.details;
    assert.equal(read.recovery, root.recovery);
    f.balance = 0;
    await resume(child.quote_id);
    assert.equal(f.posts.length, before);
    f.balance = 100;
    const continued = await f.run(['tasks', 'resume', '--quote', child.quote_id]);
    assert.equal(continued.status, 0);
  } else {
    f.ref = ref('c');
    f.balance = 100;
    f.reset();
    if (keyRechecks.includes(mode)) {
      const write = f.state.write.bind(f.state);
      if (mode === 'recheck-offline') f.offline = true;
      if (['recheck-timeout', 'recheck-disconnect'].includes(mode)) f.creditFault = mode.slice(8);
      if (mode === 'recheck-owner') f.ref = ref('c', 'd');
      if (mode === 'recheck-expired') f.media.now = () => Date.now() + 23 * 3600000;
      if (mode === 'recheck-write') f.state.write = async (group, id, value) => {
        if (id === child.quote_id && value.batch_record?.retired) throw Error('save interrupted');
        return write(group, id, value);
      };
      const blocked = await resume(q.quote_id);
      assert.equal(blocked.replacement, undefined);
      assert.equal(blocked.recovery, undefined);
      assert.equal(f.posts.length, before);
      if (['recheck-timeout', 'recheck-disconnect', 'recheck-offline'].includes(mode)) {
        assert.ok(blocked.batch_summary);
        assert.deepEqual(blocked.batch_summary.task_ids, ['task-1', 'task-2']);
        assert.deepEqual(blocked.batch_summary.unknown_indices, [2]);
        assert.equal(blocked.resume_allowed, false);
      }
      if (mode === 'recheck-owner') {
        assert.equal(blocked.code, 'quote_session_changed');
        assert.equal(blocked.batch_summary, undefined);
        assert.equal(blocked.task_ids, undefined);
      }
      if (mode === 'recheck-expired') assert.equal(blocked.code, 'recovery_window_passed');
      if (mode === 'recheck-write') {
        assert.equal((await f.state.read('quotes', child.quote_id)).batch_record.retired, undefined);
        f.state.write = write;
        const retry = await resume(q.quote_id);
        assert.ok(retry.replacement);
        assert.deepEqual(retry.replacement.original_indices, [3]);
        assert.equal(f.posts.length, before);
      }
      return;
    }
    const changed = await resume(q.quote_id);
    assert.equal(changed.recovery, undefined);
    assert.ok(changed.replacement);
    assert.deepEqual(changed.replacement.original_indices, [3]);
    assert.equal(f.posts.length, before);
    const second = (await resume(child.quote_id)).replacement;
    assert.ok(second);
    assert.equal(changed.replacement.quote_id, second.quote_id);
    assert.deepEqual(second.original_indices, [3]);
    if (brokenLinks.includes(mode)) {
      const next = await f.state.read('quotes', second.quote_id);
      const file = f.state.file('quotes', next.id);
      if (mode === 'lost-file') await fs.unlink(file);
      else if (mode === 'corrupt') await fs.writeFile(file, '{');
      else {
        if (mode === 'bad-link') next.parent_quote = q.quote_id;
        if (mode === 'in-flight') next.state = 'submitting';
        if (mode === 'invalid-row') {
          next.state = 'partial';
          next.batch_record = { items: [{}], history: next.history };
        }
        await f.state.write('quotes', next.id, next);
      }
      const view = await resume(q.quote_id);
      assert.equal(view.code, 'batch_check_required');
      assert.ok(view.batch_summary);
      assert.deepEqual(view.batch_summary.task_ids, ['task-1', 'task-2']);
      assert.deepEqual(view.batch_summary.unknown_indices, [2]);
      assert.deepEqual(view.batch_summary.unverified_indices, [3]);
      assert.equal(view.batch_summary.items[3].submission_state, 'unverified');
      assert.deepEqual(view.batch_summary.remaining_indices, []);
      assert.equal(view.replacement, undefined);
      assert.equal(view.recovery, undefined);
      assert.equal(view.resume_allowed, false);
      assert.equal(f.posts.length, before);
      return;
    }
    if (mode === 'fees') f.tasks.get(first.task_ids[0]).usage.credits_used = 2.0399;
    if (mode === 'key') f.ref = ref('d');
    if (mode === 'owner') { f.login = 'different'; f.ref = ref('d', 'e'); }
    const current = await resume(q.quote_id);
    if (mode === 'owner') {
      assert.equal(current.code, 'quote_session_changed');
      assert.equal(current.batch_summary, undefined);
      assert.equal(f.posts.length, before);
      return;
    }
    assert.equal(current.batch_summary.last_stop_reason, 'billing_key_changed');
    assert.deepEqual(current.batch_summary.unknown_indices, [2]);
    assert.deepEqual(current.remaining_indices, [3]);
    assert.ok(current.replacement);
    assert.notEqual(current.replacement.quote_id, second.quote_id);
    assert.equal(current.replacement.budget.prior_uc, mode === 'fees' ? '81199' : '81200');
    assert.equal(current.replacement.budget.max_cost_usd, 0.20);
    if (mode === 'fees') assert.match(current.next_step, /decreased.*No increase/);
    assert.equal(f.posts.length, before);
    await submit(current.replacement);
  }
  const done = await resume(q.quote_id);
  assert.deepEqual(done.batch_summary.unknown_indices, [2]);
  assert.deepEqual(done.batch_summary.task_ids, ['task-1', 'task-2', 'task-3']);
  assert.deepEqual(f.posts.slice(before).map(p => p.body.prompt), ['3']);
  assert.equal(done.recovery, undefined);
});

// Complete one input, then close the original approval with a higher quote for the remaining three.
function savedLogin(f) {
  f.login = 'first';
  f.client.credentials.token = undefined;
  f.client.credentials.access = async () => ({ binding: f.login, access_token: 'fixture' });
  f.ref = 'v1.' + 'a'.repeat(32) + '.' + 'b'.repeat(32);
}

async function prepareReplacement(t, third = '2', oauth = false) {
  const f = await gateway(t);
  if (oauth) savedLogin(f);
  const inputs = ['0', '1', third, '3'].map(prompt => ({ prompt }));
  const q = await f.media.estimate({ model: SEEDREAM, inputs, max_cost_usd: 0.13 });
  f.balance = 2.05;
  const first = await f.media.generate('image', q.quote_id, { confirmed: true });
  f.tasks.get(first.task_ids[0]).usage.credits_used = 2.04;
  f.delta = 10000;
  f.balance = 100;
  f.reset();
  const view = () => f.media.resume(q.quote_id).catch(e => ({ code: e.code, ...e.details }));
  const child = (await view()).replacement;
  assert.ok(child);
  return { f, q, child, view };
}

test('family closed outage: first quote refresh before any replacement exists', async t => {
  const f = await gateway(t);
  savedLogin(f);
  const q = await f.media.estimate({ model: SEEDREAM, inputs: ['0', '1 [unknown]', '2'].map(prompt => ({ prompt })) });
  f.balance = 4.09;
  const sent = await f.media.generate('image', q.quote_id, { confirmed: true });
  assert.deepEqual(sent.task_ids, ['task-1']);
  const original = await f.state.read('quotes', q.quote_id);
  assert.equal(original.replacement, undefined);
  original.expires_at = Date.now() - 1;
  await f.state.write('quotes', original.id, original);
  const view = () => f.media.resume(q.quote_id).catch(e => e.details);
  f.creditFault = 503;
  const read = await view();
  assert.ok(read?.batch_summary);
  assert.deepEqual(read.task_ids, ['task-1']);
  assert.deepEqual(read.batch_summary.unknown_indices, [1]);
  assert.equal(read.resume_allowed, false);
  assert.equal(read.recovery, undefined);
  assert.equal(read.replacement, undefined);
  f.creditFault = undefined;
  f.balance = 100;
  const next = await view();
  assert.ok(next.replacement);
  assert.deepEqual(next.replacement.original_indices, [2]);
  assert.equal(f.posts.length, 2);
});

for (const fault of [429, 503, 'timeout', 'disconnect', 401, 'plain', 'missing', 'other', 'relogin'])
test('family closed outage: ' + fault, async t => {
  const { f, view } = await prepareReplacement(t, '2', fault !== 'plain');
  if (fault === 'missing') f.ref = undefined;
  if (fault === 'other') f.ref = 'v1.' + 'e'.repeat(32) + '.' + 'd'.repeat(32);
  if (fault === 'relogin') f.login = 'second';
  f.creditFault = ['plain', 'relogin'].includes(fault) ? 503 : fault;
  const read = await view();
  assert.equal(read.replacement, undefined);
  assert.equal(read.recovery, undefined);
  assert.notEqual(read.resume_allowed, true);
  if ([429, 503, 'timeout', 'disconnect'].includes(fault)) {
    assert.ok(read.batch_summary);
    assert.deepEqual(read.batch_summary.task_ids, ['task-1']);
    assert.deepEqual(read.task_ids, ['task-1']);
    assert.match(read.next_step, /temporarily unavailable/i);
    assert.equal(read.resume_allowed, false);
    f.creditFault = undefined;
    assert.ok((await view()).replacement);
  } else {
    assert.equal(read.task_ids, undefined);
    assert.equal(read.batch_summary, undefined);
    if (fault !== 'relogin') assert.equal(read.dashboard_url, 'https://evolink.ai/dashboard?utm_source=cli');
  }
  assert.equal(f.posts.length, 1);
});

for (const kind of ['original', 'replacement'])
for (const fault of ['disconnect', 'timeout', 'missing', 503, 401, 'other', 'switch'])
test('family after save: ' + kind + ' ' + fault, async t => {
  const root = kind === 'original';
  let f, id;
  if (root) {
    f = await gateway(t);
    savedLogin(f);
    id = (await f.media.estimate({ model: SEEDREAM, inputs: ['0', '1', '2'].map(prompt => ({ prompt })) })).quote_id;
  } else {
    const prepared = await prepareReplacement(t, '2', true);
    f = prepared.f;
    id = prepared.child.quote_id;
  }
  f.balance = root ? 2.05 : 3.05;
  const write = f.state.write.bind(f.state);
  let saved;
  f.state.write = async (group, key, value) => {
    await write(group, key, value);
    if (key !== id || value.state !== 'partial') return;
    saved = value.task_ids;
    if (fault === 'missing') f.ref = undefined;
    if (fault === 'other') f.ref = 'v1.' + 'd'.repeat(32) + '.' + 'e'.repeat(32);
    if (fault === 'switch') f.login = 'second';
    f.creditFault = fault;
  };
  const result = await f.media.generate('image', id, { confirmed: true, ...(!root ? { approvedTotal: 0.20 } : {}) })
    .catch(e => ({ failed: e.code, ...e.details }));
  assert.deepEqual(saved, [root ? 'task-1' : 'task-2']);
  assert.equal(f.posts.length, root ? 1 : 2);
  if ([401, 'switch', 'other'].includes(fault)) {
    assert.equal(result.failed, 'quote_session_changed');
    assert.equal(result.task_ids, undefined);
    assert.equal(result.batch_summary, undefined);
  } else {
    assert.equal(result.failed, undefined);
    assert.deepEqual(result.task_ids, saved);
    assert.ok(result.batch_summary);
    assert.equal(result.resume_allowed, false);
    assert.equal(result.recovery, undefined);
    assert.doesNotMatch(result.text, /tasks resume --quote|reply .Continue/);
  }
});

test('family after save: renewed login followed by 503', async t => {
  const f = await gateway(t);
  savedLogin(f);
  const q = await f.media.estimate({ model: SEEDREAM, inputs: ['0', '1', '2'].map(prompt => ({ prompt })) });
  f.balance = 2.05;
  await f.media.generate('image', q.quote_id, { confirmed: true });
  f.login = 'renewed';
  const write = f.state.write.bind(f.state);
  f.state.write = async (group, id, value) => {
    await write(group, id, value);
    if (id === q.quote_id && value.state === 'partial') f.creditFault = 503;
  };
  const result = await f.media.resume(q.quote_id).catch(e => ({ failed: e.code, ...e.details }));
  assert.equal(result.failed, undefined);
  assert.deepEqual(result.task_ids, ['task-1', 'task-2']);
  assert.equal(result.resume_allowed, false);
  assert.equal(result.recovery, undefined);
  assert.equal(f.posts.length, 2);
});

for (const fault of [503, 401, 'missing'])
test('family before dispatch: ' + fault, async t => {
  const { f, child, view } = await prepareReplacement(t, '2', true);
  const ref = f.ref;
  if (fault === 'missing') f.ref = undefined;
  f.creditFault = fault;
  const result = await f.media.generate('image', child.quote_id, { confirmed: true, approvedTotal: 0.20 })
    .catch(e => ({ message: e.message, ...e.details }));
  assert.equal(result.submission_state, 'not_submitted');
  assert.equal(result.resume_allowed, false);
  assert.equal(result.task_ids, undefined);
  const during = await view();
  assert.equal(during.recovery, undefined);
  assert.equal(during.replacement, undefined);
  if (fault !== 503) assert.equal(during.batch_summary, undefined);
  f.ref = ref;
  f.creditFault = undefined;
  const ready = await view();
  assert.equal(ready.replacement_status?.status, 'not_submitted');
  assert.equal(ready.recovery, 'evolink tasks resume --quote ' + child.quote_id);
  assert.equal(f.posts.length, 1);
  const submitted = await f.media.resume(child.quote_id);
  assert.equal(submitted.task_ids.length, 3);
  assert.equal(f.posts.length, 4);
});

test('family pause: stale balance action after a rate limit', async t => {
  const { f, child, view } = await prepareReplacement(t, '2 [probe]');
  f.probe = [402, 'insufficient_user_quota'];
  await f.media.generate('image', child.quote_id, { confirmed: true, approvedTotal: 0.20 });
  const paused = await view();
  assert.match(paused.action_url, /dashboard\/credits/);
  f.probe = [429, 'rate_limit_exceeded'];
  await f.media.resume(child.quote_id).catch(e => e);
  const current = await view();
  assert.ok(current.batch_summary);
  assert.deepEqual(current.batch_summary.remaining_indices, [2]);
  assert.equal(current.batch_summary.last_stop_reason, 'account_balance_insufficient');
  assert.equal(current.batch_summary.current_pause_reason, undefined);
  assert.equal(current.action_url, undefined);
  assert.notEqual(current.replacement_status.status, 'paused');
  assert.equal(f.posts.filter(p => p.tag !== 'probe').length, 3);
});

for (const [status, code, expected, page] of [
  [402, 'insufficient_quota', 'account_balance_insufficient', 'credits'],
  [402, 'insufficient_user_quota', 'account_balance_insufficient', 'credits'],
  [402, 'quota_not_enough', 'account_balance_insufficient', 'credits'],
  [402, 'account_balance_insufficient', 'account_balance_insufficient', 'credits'],
  [402, 'insufficient_token_quota', 'mcp_limit_reached', 'keys'],
  [402, 'key_quota_exhausted', 'mcp_limit_reached', 'keys'],
  [402, 'token_daily_quota_exceeded', 'mcp_daily_limit_reached', 'keys'],
  [402, 'key_daily_quota_exhausted', 'mcp_daily_limit_reached', 'keys'],
  [429, 'wallet_cooldown', 'wallet_cooldown', 'credits'],
  [401, 'key_expired', 'mcp_key_expired'],
  [401, 'key_disabled', 'mcp_paused'],
]) test('family pause: ' + code, async t => {
  const { f, child, view } = await prepareReplacement(t, '2 [probe]');
  f.probe = [status, code];
  const result = await f.media.generate('image', child.quote_id, { confirmed: true, approvedTotal: 0.20 });
  const n = f.posts.length;
  assert.equal(result.items[1].original_index, 2);
  const root = await view();
  assert.ok(root.batch_summary);
  assert.equal(root.batch_summary.items[2].error_code, expected);
  assert.notEqual(root.code, 'replacement_partially_refused');
  assert.equal(f.posts.length, n);
  if (!page) {
    assert.equal(root.recovery, undefined);
    assert.equal(root.resume_allowed, false);
    assert.doesNotMatch(root.next_step, /tasks resume/);
    return;
  }
  assert.equal(root.replacement_status.status, 'paused');
  assert.ok(root.action_url, 'A paused replacement must link to the corresponding dashboard page');
  assert.equal(root.action_url, `https://evolink.ai/dashboard/${page}?utm_source=cli`);
  assert.equal(root.recovery, 'evolink tasks resume --quote ' + child.quote_id);
  f.probe = undefined;
  await f.media.resume(child.quote_id);
  const done = await view();
  assert.equal(done.batch_summary.all_accepted, true);
  assert.equal(done.action_url, undefined);
  assert.equal(done.recovery, undefined);
  assert.deepEqual(f.posts.slice(n).map(p => p.body.prompt), ['2 [probe]']);
});

for (const event of ['login-changed', 'save-failed']) test('family saved receipt: ' + event, async t => {
  const { f, child } = await prepareReplacement(t);
  const write = f.state.write.bind(f.state);
  const access = f.client.credentials.access.bind(f.client.credentials);
  f.state.write = async (group, id, value) => {
    if (id === child.quote_id && value.state === 'submitted') {
      if (event === 'save-failed') throw Error('receipt write failed');
      f.client.credentials.access = async () => ({ binding: 'different', access_token: 'fixture' });
    }
    return write(group, id, value);
  };
  const submit = f.media.generate('image', child.quote_id, { confirmed: true, approvedTotal: 0.20 });
  if (event === 'save-failed') {
    await assert.rejects(submit, /receipt write failed/);
    assert.equal((await f.state.read('quotes', child.quote_id)).state, 'submitting');
    await assert.rejects(f.media.resume(child.quote_id), e => e.code === 'batch_check_required');
  } else {
    await assert.rejects(submit, e => e.code === 'quote_session_changed' && /may already have been accepted/.test(e.message) &&
      !e.details?.task_ids && !e.details?.batch_summary && !e.details?.recovery &&
      e.details.dashboard_url === 'https://evolink.ai/dashboard?utm_source=cli');
    await assert.rejects(f.media.resume(child.quote_id), e => e.code === 'quote_session_changed' && !e.details?.task_ids);
    f.client.credentials.access = access;
    const recovered = await f.media.resume(child.quote_id);
    assert.deepEqual([...recovered.task_ids].sort(), ['task-2', 'task-3', 'task-4']);
  }
  assert.equal(f.posts.length, 4);
});

for (const event of ['healthy', 'missing', 'corrupt']) test('family CLI process ' + event, async t => {
  const { f, q, child } = await prepareReplacement(t);
  const root = await f.state.read('quotes', q.quote_id);
  const file = f.state.file('quotes', q.quote_id);
  // Invalidate the parent after the request reached the gateway, before the receipt is returned.
  let fault;
  f.delay = () => {
    fault ??= event === 'corrupt' ? fs.writeFile(file, '{') : event === 'missing' ? fs.unlink(file) : Promise.resolve();
    return 200;
  };
  const result = await f.run(['generate', 'image', '--quote', child.quote_id, '--confirm', '--approve-total-usd', '0.20']);
  await fault;
  const saved = await f.state.read('quotes', child.quote_id);
  assert.equal(saved.state, 'submitted');
  assert.deepEqual([...saved.task_ids].sort(), ['task-2', 'task-3', 'task-4']);
  assert.equal(f.posts.length, 4);
  const view = () => f.run(['tasks', 'resume', '--quote', child.quote_id]);
  const early = await view();
  await f.state.write('quotes', root.id, root);
  const read = await view();
  assert.equal(f.posts.length, 4);
  for (const reply of [result, early, read]) {
    assert.equal(reply.status, 0);
    assert.deepEqual(reply.data.task_ids, saved.task_ids);
  }
  assert.ok(read.data.batch_summary?.all_accepted);
  for (const reply of [result, early]) {
    assert.equal(!!reply.data.summary_unavailable, event !== 'healthy');
    if (event !== 'healthy') {
      assert.equal(reply.data.submission_allowed, false);
      assert.equal(reply.data.resume_allowed, false);
      assert.equal(reply.data.recovery, undefined);
      assert.equal(reply.data.batch_summary, undefined);
      assert.match(reply.data.next_step, /do not submit again/i);
    }
  }
});

test('replacement race across three CLI processes with one original intent lock', async t => {
  const f = await gateway(t);
  const q = await f.media.estimate({ model: SEEDREAM, inputs: [{ prompt: 'first' }, { prompt: 'last' }], max_cost_usd: 0.061 });
  f.balance = 2.1;
  await f.media.generate('image', q.quote_id, { confirmed: true });
  f.balance = 100;
  f.delta = 1000;
  f.reset();
  const old = await f.media.resume(q.quote_id).catch(e => e.details.replacement);
  const read = () => f.run(['tasks', 'resume', '--quote', q.quote_id]);
  const confirm = offer => f.run(['generate', 'image', '--quote', offer.quote_id, '--confirm', '--approve-total-usd', '0.08']);
  f.delta++;
  f.reset();
  const [stale] = await Promise.all([confirm(old), read()]);
  assert.notEqual(stale.status, 0);
  assert.equal(f.posts.length, 1);
  const offer = (await read()).data.error.details.replacement;
  assert.notEqual(offer.quote_id, old.quote_id);
  assert.equal(offer.budget.minimum_total_usd, 0.061473);
  const random = rng(20261217);
  f.delay = () => 120 + Math.floor(random() * 120);
  const [a, b, refresh] = await Promise.all([confirm(offer), confirm(offer), read()]);
  assert.ok(a.status === 0 || b.status === 0);
  assert.ok(['batch_budget_exceeded', 'replacement_submitted', 'operation_busy'].includes(refresh.data.error?.code), refresh.data.error?.code);
  const done = (await read()).data.error;
  assert.equal(done.code, 'replacement_submitted');
  assert.deepEqual(done.details.batch_summary.task_ids, ['task-1', 'task-2']);
  assert.deepEqual(f.posts.map(p => p.body.prompt), ['first', 'last']);
  assert.equal(f.posts[1].key, offer.request_id + '.00');
});

for (const delta of [0, 1])
test('replacement across CLI processes: settlement delta ' + delta, async t => {
  const f = await gateway(t);
  const q = await f.media.estimate({ model: SEEDREAM, inputs: [{prompt:'first'}, {prompt:'rest'}], max_cost_usd: 0.061 });
  f.balance = 2.1;
  const first = await f.media.generate('image', q.quote_id, {confirmed:true});
  f.balance = 100;
  f.delta = 1000;
  f.reset();
  const old = await f.media.resume(q.quote_id).catch(e => e.details.replacement);
  f.tasks.get(first.task_ids[0]).usage.credits_used = (20400 + delta) / 10000;
  const submit = offer => f.run(['generate', 'image', '--quote', offer.quote_id, '--confirm', '--approve-total-usd', String(offer.budget.minimum_total_usd)]);
  const submitted = await submit(old);
  const resume = async id => (await f.run(['tasks', 'resume', '--quote', id])).data.error;
  const root = await resume(q.quote_id);
  if (delta) {
    assert.notEqual(submitted.status, 0);
    assert.equal(f.posts.length, 1);
    const fresh = root.details.replacement;
    assert.equal(fresh.budget.minimum_total_usd, 0.061473);
    assert.equal(fresh.budget.max_cost_usd, old.budget.minimum_total_usd);
    assert.equal((await resume(old.quote_id)).details.replacement.quote_id, fresh.quote_id);
    assert.notEqual((await submit(old)).status, 0);
    assert.equal(f.posts.length, 1);
    assert.equal((await submit(fresh)).status, 0);
    await submit(fresh);
  } else {
    assert.equal(submitted.status, 0);
    assert.equal(root.code, 'replacement_submitted');
    assert.equal(root.details.replacement_status.task_ids.length, 1);
  }
  assert.equal(f.posts.length, 2);
});

test('a higher replacement estimate requires approval even without an explicit USD cap', async t => {
  const f = await gateway(t);
  const q = await f.media.estimate({ model:SEEDREAM,inputs:[{prompt:'original'},{prompt:'missing'}] });
  f.balance = 2.1;
  await f.media.generate('image', q.quote_id, {confirmed:true});
  f.balance = 100;
  f.delta = 2000;
  f.reset();
  await assert.rejects(f.media.resume(q.quote_id), e => e.code === 'batch_budget_exceeded' && !!e.details.replacement);
  assert.equal(f.posts.length,1);
});

test('an unavailable balance before dispatch does not permanently lock a quote', async t => {
  const f = await gateway(t);
  const q = await f.media.estimate({model:SEEDREAM, inputs:[{prompt:'one'}, {prompt:'two'}]});
  f.offline = true;
  await assert.rejects(f.media.generate('image', q.quote_id, {confirmed:true}), e => e.code === 'batch_check_required');
  assert.equal(f.posts.length, 0);
  f.offline = false;
  assert.equal((await f.media.resume(q.quote_id)).task_ids.length, 2);
  assert.equal(f.posts.length, 2);
});

test('metered unknown receipts are not retryable and leave a quote for verified missing inputs only', async t => {
  const f = await gateway(t);
  const inputs = ['accept','accept','lost','accept','accept'].map((tag,i)=>({prompt: 'meter '+i+' ['+tag+']',size:'1:1'}));
  const q = await f.media.estimate({model:'gpt-image-2',inputs});
  const v = await f.media.generate('image', q.quote_id, {confirmed:true});
  assert.equal(v.items[2].error.retryable, false);
  const before = f.posts.length;
  f.recovered = true;
  let offer;
  await assert.rejects(f.media.resume(q.quote_id), e => {
    offer = e.details.replacement;
    return e.code === 'batch_check_required';
  });
  assert.equal(f.posts.length, before);
  assert.deepEqual(offer.original_indices, [3,4]);
  assert.equal(offer.budget.history_unverified, true);
  await f.media.generate('image', offer.quote_id, {confirmed:true});
  assert.deepEqual(f.posts.slice(before).map(x=>x.body.prompt), inputs.slice(3).map(x=>x.prompt));
});

const TAGS = ['accept', 'ratelimit', 'balance', 'invalid', 'lost'];
for (const seed of [SEED, 20261215, 20261216])
test(`seed ${seed}: all five submission outcomes in randomized ten-item waves`, async t => {
  const f = await gateway(t), random = rng(seed);
  for (let round = 0; round < 4; round++) {
    const tags = shuffle([...TAGS, ...Array.from({length: 5}, () => TAGS[Math.floor(random() * TAGS.length)])], random);
    assert.equal(new Set(tags).size, 5);
    const start = f.posts.length;
    const inputs = tags.map((tag,i)=>({prompt: 'mixed '+round+' '+i+' ['+tag+']'}));
    const q = await f.media.estimate({model:SEEDREAM,inputs});
    const first = await f.media.generate('image',q.quote_id,{confirmed:true});
    assert.equal(new Set(f.posts.slice(start).map(row => row.key)).size, tags.length);
    const states = {accept:'accepted',ratelimit:'not_submitted',balance:'rejected',invalid:'outcome_unknown',lost:'outcome_unknown'};
    for (const [i,tag] of tags.entries()) assert.equal(first.items[i].submission_state,states[tag],tag);
  }
});

for (const seed of [SEED, 20261215, 20261216])
test(`seed ${seed}: verified rejection stops the queue even with enough funds`, async t => {
  const f = await gateway(t), random = rng(seed);
  const tags = [...shuffle([...TAGS, 'accept', 'accept', 'ratelimit', 'accept', 'invalid'], random),
    ...Array.from({length: 36}, () => TAGS[Math.floor(random() * TAGS.length)])];
  f.delay = prompt => prompt.includes('[balance]') ? 2 : 120;
  const inputs = tags.map((tag, i) => ({ prompt: 'queue ' + i + ' [' + tag + ']' }));
  const quote = await f.media.estimate({ model: SEEDREAM, inputs });
  const view = await f.media.generate('image', quote.quote_id, { confirmed: true });
  assert.equal(f.posts.length, 10);
  assert.ok(view.items.slice(10).every(item => item.submission_state === 'not_submitted'));
  assert.equal(view.items[tags.indexOf('lost')].submission_state, 'outcome_unknown');
  assert.equal(view.items[tags.indexOf('balance')].submission_state, 'rejected');
});

const retryable = ['accept', 'ratelimit'];

test(`seed ${SEED}: a batch submits its inputs together, reports each one, and the same request ID finishes it without a second task`, async t => {
  const f = await gateway(t), random = rng(SEED + 2);
  for (const [round, count] of [2, 7, 10, 23, 40, 50].entries()) {
    f.recovered = false; f.reset(); f.maxInFlight = 0;
    const tags = round === 0 ? ['accept', 'accept'] : Array.from({ length: count }, () => retryable[Math.floor(random() * retryable.length)]);
    // Put a verified account rejection in the last wave; earlier rejection is separately exercised by the 46-item test.
    if (round === 1) tags[count - 1] = 'balance';
    const inputs = tags.map((tag, i) => ({ prompt: `seed ${SEED} round ${round} input ${i} [${tag}]` }));
    const quote = await f.media.estimate({ model: SEEDREAM, inputs });
    const { client_request_id: batchId } = await f.state.read('quotes', quote.quote_id);
    const tasks = f.tasks.size;
    const check = async (recovered, view) => {
      const label = `round ${round} ${recovered ? 'after' : 'before'}`;
      const want = tags.map(tag => expectedItem(tag, recovered));
      assert.equal(view.items.length, count, label);
      view.items.forEach((item, i) => {
        assert.equal(item.submission_state, want[i].state, `${label} ${i} ${tags[i]}`);
        assert.equal(item.client_request_id, `${batchId}.${String(i).padStart(2, '0')}`, `${label} ${i}`);
        if (want[i].charged) assert.equal(item.charged, want[i].charged, `${label} ${i}`);
        if (want[i].finishable !== undefined) assert.equal(item.finishable, want[i].finishable, `${label} ${i}`);
      });
      const accepted = want.filter(item => item.state === 'accepted').length, finishable = want.some(item => item.finishable || item.state === 'outcome_unknown');
      const saved = await f.state.read('quotes', quote.quote_id);
      assert.equal(saved.state, accepted === count ? 'submitted' : finishable ? 'partial' : accepted ? 'submitted' : 'refused', label);
      assert.equal(saved.task_ids.length, accepted, label); assert.deepEqual(view.task_ids, saved.task_ids, label);
      // The CLI names its own commands for collecting and finishing a batch, never the shared core's tool calls.
      assert.doesNotMatch(view.text, /call generate_|list_tasks \(task_ids|client_request_id and inputs|under a new client_request_id/, label);
      if (accepted) assert.match(view.text, new RegExp(`Collect the results with evolink tasks batch --ids ${saved.task_ids.join(',')};`), label);
      if (want.some(item => item.finishable)) assert.match(view.text, new RegExp(`To finish the batch, run evolink tasks resume --quote ${quote.quote_id} within 23 hours of its first submission`), label);
      assert.equal(view.recovery, saved.state === 'partial' ? `evolink tasks resume --quote ${quote.quote_id}` : undefined, label);
      return saved;
    };
    let view;
    try { view = await f.media.generate('image', quote.quote_id, { confirmed: true }); } catch (error) { view = error.details; assert.equal(error.details.items.length, count); }
    const saved = await check(false, view);
    assert.ok(f.maxInFlight <= 10, `${f.maxInFlight} in flight`);
    if (count >= 23) assert.ok(f.maxInFlight >= 5, `${f.maxInFlight} in flight`);
    if (saved.state === 'partial') {
      await assert.rejects(f.media.generate('image', quote.quote_id, { confirmed: true }),
        error => error.code === 'submission_already_started' && error.details.recovery === `evolink tasks resume --quote ${quote.quote_id}`);
      f.recovered = true;
      let resumed;
      try { resumed = await f.media.resume(quote.quote_id); } catch (error) { resumed = error.details; }
      await check(true, resumed);
      const replayed = resumed.items.filter((item, i) => item.submission_state === 'accepted' && (tags[i] === 'accept' || tags[i] === 'lost'));
      assert.ok(replayed.every(item => item.replayed === true), `round ${round}: accepted inputs replay`);
    }
    // At most one task per request ID, and one for each input the gateway ran.
    assert.ok([...f.keyTasks.values()].every(n => n === 1));
    assert.equal(f.tasks.size - tasks, tags.filter(tag => tag !== 'invalid').length, `round ${round}`);
    if ((await f.state.read('quotes', quote.quote_id)).state === 'submitted') {
      const posts = f.posts.length;
      const again = await f.media.generate('image', quote.quote_id, { confirmed: true });
      assert.equal(again.recovered, true); assert.equal(f.posts.length, posts);
    }
  }
});

test('an input whose request ID was used for another body is refused once, and the batch is not left to loop on it', async t => {
  const f = await gateway(t);
  const quote = await f.media.estimate({ model: SEEDREAM, inputs: [0, 1, 2].map(i => ({ prompt: `conflict ${i}` })) });
  const { client_request_id: batchId } = await f.state.read('quotes', quote.quote_id);
  f.ledger.set(`${batchId}.01`, { hash: 'another body', status: 200, value: { id: 'task-other' }, drops: 0 });
  const result = await f.media.generate('image', quote.quote_id, { confirmed: true });
  assert.deepEqual(result.items.map(item => item.submission_state), ['accepted', 'rejected', 'accepted']);
  assert.equal(result.items[1].error.code, 'idempotency_conflict'); assert.equal(result.items[1].finishable, false);
  assert.equal(result.items[1].error.retryable, false);
  assert.match(result.text, /inputs\[1\] differs from what this client_request_id submitted earlier/);
  assert.doesNotMatch(result.text, /To finish the batch/);
  assert.equal(result.recovery, undefined);
  // Nothing is left that the same request ID could finish: the batch is closed with its two tasks.
  const saved = await f.state.read('quotes', quote.quote_id);
  assert.equal(saved.state, 'submitted'); assert.equal(saved.task_ids.length, 2);
  const posts = f.posts.length;
  assert.equal((await f.media.generate('image', quote.quote_id, { confirmed: true })).recovered, true);
  assert.equal((await f.media.resume(quote.quote_id)).recovered, true);
  assert.equal(f.posts.length, posts);
});

test('a partly submitted batch keeps its accepted tasks when finishing it is refused before anything is sent', async t => {
  const f = await gateway(t);
  const quote = await f.media.estimate({ model: SEEDREAM, inputs: [{ prompt: 'kept [accept]' }, { prompt: 'later [ratelimit]' }] });
  await f.media.generate('image', quote.quote_id, { confirmed: true });
  assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'partial');
  // A pricing read can fail before the core opens the journal, without a new submission.
  const before = f.posts.length;
  f.rulesFailure = RULE_FAILURES.not_found;
  f.reset();
  await assert.rejects(f.media.resume(quote.quote_id), error => {
    assert.equal(error.code, 'estimate_unavailable');
    assert.deepEqual(error.details.task_ids, ['task-1']);
    assert.deepEqual(error.details.items.map(i => i.submission_state), ['accepted', 'not_submitted']);
    return true;
  });
  assert.equal((await f.state.read('quotes', quote.quote_id)).state, 'partial');
  assert.equal(f.posts.length, before);
  f.rulesFailure = undefined;
  // The price moved before the resume: the approved batch cannot be finished; nothing is sent.
  f.delta = 1000; f.reset(); f.recovered = true;
  const posts = f.posts.length;
  await assert.rejects(f.media.resume(quote.quote_id), error => {
    assert.equal(error.code, 'batch_budget_exceeded');
    assert.equal(error.details.submission_allowed, false);
    assert.deepEqual(error.details.remaining_indices, [1]);
    assert.equal(error.details.requires_confirmation, true);
    assert.deepEqual(error.details.task_ids, ['task-1']);
    return true;
  });
  assert.equal(f.posts.length, posts);
  const saved = await f.state.read('quotes', quote.quote_id);
  assert.equal(saved.state, 'partial'); assert.equal(saved.task_ids.length, 1);
});

test('the CLI reads a batch from a JSON array or JSONL, refuses what it cannot hold, and submits a batch directly on request', async t => {
  const f = await gateway(t);
  const items = [0, 1, 2].map(i => ({ prompt: `file input ${i}` }));
  const array = await f.file('batch.json', JSON.stringify(items));
  const jsonl = await f.file('batch.jsonl', `${items.map(item => JSON.stringify(item)).join('\n')}\n\n`);
  for (const file of [array, jsonl]) {
    const quoted = await f.run(['estimate', '--model', SEEDREAM, '--inputs-file', file]);
    assert.equal(quoted.status, 0, JSON.stringify(quoted)); assert.equal(quoted.data.batch.items, 3); assert.deepEqual(quoted.data.inputs, items);
  }
  const one = await f.file('one.jsonl', JSON.stringify(items[0]));
  assert.equal((await f.run(['estimate', '--model', SEEDREAM, '--inputs-file', one])).data.batch.items, 1);
  const quoted = await f.run(['estimate', '--model', SEEDREAM, '--inputs-file', array]);
  const waited = await f.run(['generate', 'image', '--quote', quoted.data.quote_id, '--confirm', '--wait']);
  assert.notEqual(waited.status, 0); assert.equal(waited.data.error.code, 'invalid_option'); assert.equal(f.posts.length, 0);
  const generated = await f.run(['generate', 'image', '--quote', quoted.data.quote_id, '--confirm']);
  assert.equal(generated.status, 0, JSON.stringify(generated)); assert.equal(generated.data.task_ids.length, 3);
  assert.equal(generated.data.collect, `evolink tasks batch --ids ${generated.data.task_ids.join(',')}`);
  const resumed = await f.run(['tasks', 'resume', '--quote', quoted.data.quote_id]);
  assert.equal(resumed.status, 0); assert.equal(resumed.data.recovered, true); assert.equal(f.posts.length, 3);

  const tooMany = await f.file('many.jsonl', Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => JSON.stringify({ prompt: `${i}` })).join('\n'));
  for (const args of [['--inputs-file', tooMany], ['--inputs-file', array, '--prompt', 'one'], ['--inputs-file', array, '--input', '{}'],
    ['--inputs-file', await f.file('bad.jsonl', '{"prompt":"a"}\nnot json')], ['--inputs-file', await f.file('scalars.json', '[1, 2]')]]) {
    const refused = await f.run(['estimate', '--model', SEEDREAM, ...args]);
    assert.notEqual(refused.status, 0, args.join(' ')); assert.equal(refused.data.error.code, 'invalid_input', args.join(' '));
  }
  assert.match((await f.run(['estimate', '--model', SEEDREAM, '--inputs-file', tooMany])).data.error.message, /1-50 inputs for one model; it has 51/);

  const direct = await f.run(['generate', 'image', '--model', SEEDREAM, '--inputs-file', array, '--skip-estimate']);
  assert.equal(direct.status, 0, JSON.stringify(direct)); assert.equal(direct.data.estimate_skipped, true); assert.equal(direct.data.task_ids.length, 3);
  const single = await f.run(['generate', 'image', '--model', SEEDREAM, '--input', JSON.stringify({ prompt: 'one direct image' }), '--skip-estimate']);
  assert.equal(single.status, 0, JSON.stringify(single)); assert.equal(single.data.estimate_skipped, true); assert.ok(single.data.task_id && single.data.quote_id);
  for (const args of [['--skip-estimate', '--quote', quoted.data.quote_id], ['--skip-estimate', '--confirm'], ['--inputs-file', array, '--skip-estimate', '--wait']]) {
    const refused = await f.run(['generate', 'image', '--model', SEEDREAM, ...(args.includes('--inputs-file') ? [] : ['--input', '{"prompt":"x"}']), ...args]);
    assert.notEqual(refused.status, 0, args.join(' ')); assert.equal(refused.data.error.code, 'invalid_option', args.join(' '));
  }
  const noSkip = await f.run(['generate', 'image', '--model', SEEDREAM, '--input', '{"prompt":"x"}']);
  assert.equal(noSkip.data.error.code, 'invalid_option'); assert.match(noSkip.data.error.message, /only for --skip-estimate/);
  const noQuote = await f.run(['generate', 'image']);
  assert.equal(noQuote.data.error.code, 'missing_quote'); assert.match(noQuote.data.error.message, /--skip-estimate only when the user explicitly said/);
  assert.equal(f.posts.length, 3 + 3 + 1);
});

test('OAuth renewal, session change, key replacement and missing journals retain item ownership',async t=>{
  const f=await gateway(t);
  f.client.credentials.token=undefined;
  let login='first';
  f.client.credentials.access=async()=>({binding:login,access_token:'fixture-'+login});
  const ref=(account,key)=>'v1.'+account.repeat(32)+'.'+key.repeat(32);
  for(const mode of ['renew','change','legacy','lost']){
    f.ref=ref('a','b');f.balance=13;login='first';
    const inputs=Array.from({length:10},(_,i)=>({prompt:mode+i+(mode==='lost'&&i===2?' [lost]':' [accept]')}));
    const quote=await f.media.estimate({model:SEEDREAM,inputs});
    const id=quote.quote_id, start=f.posts.length;
    const first=await f.media.generate('image',id,{confirmed:true});
    assert.equal(first.task_ids.length,mode==='lost'?5:6);
    const sent=f.posts.length;
    assert.ok(f.posts.slice(start).every(p=>p.expected===f.ref));
    if(mode==='legacy'){
      const saved=await f.state.read('quotes',id);
      delete saved.batch_record;await f.state.write('quotes',id,saved);
      await assert.rejects(f.media.resume(id),e=>e.code==='batch_check_required');
      assert.equal(f.posts.length,sent);
      continue;
    }
    login='second';f.ref=ref('d','c');
    await assert.rejects(f.media.resume(id),e=>e.code==='quote_session_changed'&&!e.details?.task_ids);
    assert.equal(f.posts.length,sent);
    if(mode==='renew'){
      f.ref=ref('a','b');f.balance=4.1;
      assert.equal((await f.media.resume(id)).task_ids.length,8);
      login='third';
      assert.equal((await f.media.resume(id)).task_ids.length,10);
    }else{
      f.ref=ref('a','c');f.balance=10;
      let next;
      await assert.rejects(f.media.resume(id),e=>{
        assert.equal(e.code,'billing_key_changed');
        assert.deepEqual(e.details.remaining_indices,[6,7,8,9]);
        next=e.details.replacement.quote_id;
        return true;
      });
      assert.equal(f.posts.length,sent);
      await assert.rejects(f.media.resume(id),e=>e.details.replacement.quote_id===next);
      let finished=await f.media.generate('image',next,{confirmed:true});
      if(mode==='lost'){
        // One 2.04-credit unknown still holds part of this 10-credit wallet, even after changing keys.
        assert.equal(finished.task_ids.length, Math.floor((10 - 2.04) / 2.04));
        f.balance=20;
        finished=await f.media.resume(next);
      }
      assert.equal(finished.task_ids.length,4);
      assert.ok(!JSON.stringify(finished).includes(f.ref));
    }
    assert.equal(f.posts.length,sent+4);
    assert.deepEqual(f.posts.slice(sent).sort((a,b)=>a.key.localeCompare(b.key)).map(p=>p.body.prompt),inputs.slice(6).map(i=>i.prompt));
  }
});

for (const seed of [20261215, 20261216, 20261217])
test(`seed ${seed}: CLI retains unknown and out-of-order receipts through two explicit continuations`, async t => {
  const f=await gateway(t), random=rng(seed);
  const order=shuffle(['completed','pending','failed','cancelled','pending-refund','free','missing-usage'],random);
  const inputs=Array.from({length:46},(_,i)=>({prompt:i+' ['+(i===2?'lost':i===6?'balance':i===5?'ratelimit':'accept')+']'}));
  const delays=inputs.map(()=>25+Math.floor(random()*30));
  delays[6]=3;
  f.delay=prompt=>delays[Number(prompt.split(' ')[0])];
  f.balance=20.4;
  const quote=await f.media.estimate({model:SEEDREAM,inputs});
  const first=await f.media.generate('image',quote.quote_id,{confirmed:true});
  assert.equal(first.items[2].submission_state,'outcome_unknown');
  assert.equal(first.items[6].submission_state,'rejected');
  assert.equal(f.posts.length,10);
  const key=first.items[2].client_request_id;
  for(const [i,id] of first.task_ids.entries()){
    const row=f.tasks.get(id),status=order[i];
    if(status==='pending-refund')Object.assign(row,{status:'failed',billing:{refund_status:'pending'}});
    else if(status==='completed'||status==='free')row.usage.credits_used=status==='free'?0:2.04;
    else if(status!=='missing-usage')row.status=status;
  }
  f.recovered=true;
  const middle=await f.media.resume(quote.quote_id);
  assert.equal(middle.task_ids.length,first.task_ids.length+9);
  assert.equal(middle.items[2].submission_state,'outcome_unknown');
  f.balance=100;
  const last=await f.media.resume(quote.quote_id);
  assert.equal(last.task_ids.length,45);
  assert.equal(last.items[2].submission_state,'outcome_unknown');
  assert.equal(f.posts.filter(p=>p.key===key).length,1);
  assert.equal(f.keyTasks.size,46); // The fixture ran the lost request. The client must never assume that.
  assert.ok([...f.keyTasks.values()].every(n=>n===1));
  for (const item of last.items){
    const record=f.ledger.get(item.client_request_id);
    assert.equal(record.status,200);
    if(item.index!==2)assert.equal(item.task_id,record.value.id);
  }
});
