import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Api } from '../src/api.mjs';
import { Credentials } from '../src/auth.mjs';
import { Media, priceFingerprint, checkEstimate } from '../src/media.mjs';
import { State } from '../src/state.mjs';
import { dispatch, validateCommand } from '../src/cli.mjs';
import { APPROVAL_TTL_MS } from '../src/platform/core/src/services/pricing-rules-estimate.js';
import { afterRulesReuse, fixture, MemoryVault } from './fixture.mjs';

async function context(t) {
  const f = await fixture(); t.after(f.close); f.mcpUnavailable = true;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-account-quote-')); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const state = new State(home), credentials = new Credentials({ state, server: f.server, vault: new MemoryVault(), token: 'fixture-account-quote' });
  const client = new Api(credentials), media = new Media({ client, state, server: f.server });
  return { f, state, credentials, client, media, server: f.server };
}

test('rules estimate saves approval and expiry, refreshes before submit, and keeps the user budget', async t => {
  const { f, state, media } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'approved image', n: 2 }, max_cost_usd: 0.05, pricing_source: 'account' });
  assert.equal(q.pricing_scope, 'public_default'); assert.equal(q.final_budget_enforced, false);
  const saved = await state.read('quotes', q.quote_id);
  assert.equal(saved.backend_estimate_id, undefined); assert.equal(q.estimate_id, undefined);
  // The local quote shares the core's 24-hour window and never extends its approval.
  const approval = Date.parse(q.pricing_quote.expires_at);
  assert.ok(Math.abs(approval - saved.created_at - APPROVAL_TTL_MS) < 5_000, `approval ${approval - saved.created_at} ms`);
  assert.ok(Math.abs(saved.expires_at - saved.created_at - APPROVAL_TTL_MS) < 5_000, `local ${saved.expires_at - saved.created_at} ms`);
  assert.ok(saved.expires_at <= approval);
  assert.equal(saved.args.max_cost_usd, 0.05); assert.equal(saved.args.pricing_quote.total_uc, '27200');
  const result = await media.generate('image', q.quote_id, { confirmed: true });
  const submitted = await state.read('quotes', q.quote_id);
  assert.equal(submitted.args.pricing_quote.fingerprint, saved.args.pricing_quote.fingerprint);
  assert.equal(submitted.args.max_cost_usd, 0.05); assert.equal(result.final_budget_enforced, false);
  // The submission reuses the rules that its pre-submit estimate read a moment earlier.
  assert.equal(f.quoteRequests?.length || 0, 0); assert.equal(f.ruleReads, 2); assert.equal(f.paid.size, 1);
});

test('explicit refresh preserves input and budget, changes local identity, and needs new approval', async t => {
  const c = await context(t);
  const q = await c.media.estimate({ model: 'fixture-image', input: { prompt: 'same input' }, max_cost_usd: 0.05 });
  c.f.multiplier = 2;
  const fresh = await dispatch(['estimate'], { 'refresh-quote': q.quote_id }, c);
  assert.equal(fresh.refreshed_from, q.quote_id); assert.notEqual(fresh.quote_id, q.quote_id);
  assert.deepEqual(fresh.input, q.input); assert.equal(fresh.max_cost_usd, 0.05); assert.equal(fresh.requires_confirmation, true);
  await assert.rejects(c.media.generate('image', fresh.quote_id), { code: 'confirmation_required' });
  assert.equal(c.f.paid.size, 0);
  await assert.rejects(dispatch(['estimate'], { 'refresh-quote': q.quote_id, model: 'changed' }, c), { code: 'invalid_option' });
});

test('backend errors and price/version changes stop submission without replacing the user budget', async t => {
  const { f, media, state } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'approved' }, max_cost_usd: 0.05 });
  f.quoteFailure = 503;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }), error => error.details.max_cost_usd === 0.05 && error.details.submission_allowed === false);
  assert.equal((await state.read('quotes', q.quote_id)).state, 'quoted'); assert.equal(f.paid.size, 0);
  f.quoteFailure = undefined; f.multiplier = 2;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }), { code: 'price_changed' });
  assert.equal(f.paid.size, 0);
});

test('public_reference compatibility uses full rules and can be approved', async t => {
  const { f, media } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'preview' }, pricing_source: 'public_reference' });
  assert.ok(q.quote_id); assert.equal(q.requires_confirmation, true); assert.equal(q.pricing_source, 'pricing_rules');
  assert.equal(f.quoteRequests?.length || 0, 0); assert.equal(f.paid.size, 0);
});

test('unknown outcomes retain the approved rules and original request ID; only fresh rules GET is allowed', async t => {
  const { f, media, state } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'one request' } });
  f.loseRestSubmissions = 2;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }));
  const unknown = await state.read('quotes', q.quote_id), quoteCount = f.ruleReads;
  assert.equal(unknown.state, 'outcome_unknown');
  const balanceReads = f.calls.filter(call => call.name === 'check_balance').length;
  const recovered = await afterRulesReuse(() => media.resume(q.quote_id));
  const saved = await state.read('quotes', q.quote_id);
  // The replay keeps the original approval: no new estimate, which would also read the balance.
  assert.equal(f.calls.filter(call => call.name === 'check_balance').length, balanceReads);
  assert.equal(recovered.task_id, f.paid.get(unknown.client_request_id));
  assert.deepEqual(saved.args, unknown.args); assert.equal(saved.backend_estimate_id, unknown.backend_estimate_id);
  assert.equal(f.ruleReads, quoteCount + 1); assert.equal(f.paid.size, 1);
  await assert.rejects(media.refresh(q.quote_id), { code: 'submission_already_started' });
});

test('an uncertain submission still recovers at minute 16 with its original request ID', async t => {
  const { f, media, state } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'recover within the shared approval window' } });
  f.loseRestSubmissions = 2;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }));
  const saved = await state.read('quotes', q.quote_id);
  assert.equal(saved.state, 'outcome_unknown');
  assert.equal(f.paid.size, 1);
  media.now = () => saved.created_at + 16 * 60_000;
  const recovered = await media.resume(q.quote_id);
  assert.equal(recovered.task_id, f.paid.get(saved.client_request_id));
  assert.equal((await state.read('quotes', q.quote_id)).client_request_id, saved.client_request_id);
  assert.equal(f.paid.size, 1);
});

test('quote approval compares account pricing and inputs but ignores new estimate IDs and expiry', () => {
  const q = { model: 'test', pricing_scope: 'account', estimate: { status: 'estimated', max_usd: 0.02 },
    account_quote: { request_hash: 'a', parameters: { duration_seconds: 5 }, quote: { amount: '0.02', estimate_id: 'old', expires_at: 'old', policy_checksum: 'a' } } };
  assert.equal(priceFingerprint(q), priceFingerprint({ ...q, account_quote: { ...q.account_quote, quote: { ...q.account_quote.quote, estimate_id: 'new', expires_at: 'new' } } }));
  for (const changed of [{ policy_checksum: 'b' }, { amount: '0.03' }]) assert.notEqual(priceFingerprint(q), priceFingerprint({ ...q, account_quote: { ...q.account_quote, quote: { ...q.account_quote.quote, ...changed } } }));
  assert.doesNotThrow(() => validateCommand(['estimate'], { 'refresh-quote': 'saved' }));
});

test('seed 20261010: media estimates create no automatic cap and preserve only explicit budgets', async t => {
  const { f, state, media } = await context(t);
  let seed = 20261010, cases = 0;
  for (const kind of ['image', 'video', 'audio']) for (let i = 0; i < 3; i++) for (const budget of [undefined, 0.5]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const input = { prompt: `estimate-${seed}`, ...(kind === 'image' ? { n: seed % 3 + 1 } : {}) };
    const q = await media.estimate({ model: `fixture-${kind}`, input, ...(budget !== undefined ? { max_cost_usd: budget } : {}) });
    assert.equal(q.estimate.max_usd, 0.02 * (input.n || 1));
    assert.equal(Object.hasOwn(q, 'max_cost_usd'), budget !== undefined);
    assert.equal(Object.hasOwn(q, 'cap_source'), budget !== undefined);
    assert.equal(q.max_cost_usd, budget);
    const saved = await state.read('quotes', q.quote_id);
    assert.equal(Object.hasOwn(saved.args, 'max_cost_usd'), budget !== undefined);
    assert.equal(saved.args.max_cost_usd, budget);
    await assert.rejects(media.generate(kind, q.quote_id), { code: 'confirmation_required' });
    const result = await media.generate(kind, q.quote_id, { confirmed: true });
    assert.equal(result.final_budget_enforced, false);
    assert.equal((await state.read('quotes', q.quote_id)).args.max_cost_usd, budget);
    cases++;
  }
  assert.equal(cases, 18); assert.equal(f.paid.size, cases);
});

test('a price change still requires new approval when the user supplied no budget', async t => {
  const { f, media, state } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'estimate only' } });
  f.multiplier = 2;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }), { code: 'price_changed' });
  assert.equal(f.paid.size, 0); assert.equal((await state.read('quotes', q.quote_id)).state, 'quoted');
  const refreshed = await media.refresh(q.quote_id);
  assert.equal(refreshed.estimate.max_usd, 0.04); assert.equal(Object.hasOwn(refreshed, 'max_cost_usd'), false);
  await assert.rejects(media.generate('image', refreshed.quote_id), { code: 'confirmation_required' });
});

test('an explicit budget compares exact account decimal amounts before approval', () => {
  const q = { input_valid: true, estimate: { status: 'estimated', min_usd: 0.02, max_usd: 0.02 },
    account_quote: { quote: { amount: '0.0200000000000000001' } } };
  assert.throws(() => checkEstimate(q, 0.02), { code: 'cost_exceeds_cap' });
  q.account_quote.quote.amount = '0.02'; assert.doesNotThrow(() => checkEstimate(q, 0.02));
  q.account_quote.quote.amount = '0.0000000100000000001'; q.estimate = { status: 'estimated', min_usd: 1e-8, max_usd: 1e-8 };
  assert.throws(() => checkEstimate(q, 1e-8), { code: 'cost_exceeds_cap' });
});


test('rules approval fingerprint ignores refreshed expiry but retains policy, amount and input binding', () => {
  const q = { model: 'test', estimate: { status: 'estimated', max_usd: 0.02 }, pricing_scope: 'public_default',
    pricing_quote: { request_hash: 'a', fingerprint: 'b', total_uc: '13600', expires_at: 'old' } };
  assert.equal(priceFingerprint(q), priceFingerprint({ ...q, pricing_quote: { ...q.pricing_quote, expires_at: 'new' } }));
  for (const change of [{ fingerprint: 'c' }, { total_uc: '13601' }, { request_hash: 'c' }]) assert.notEqual(priceFingerprint(q), priceFingerprint({ ...q, pricing_quote: { ...q.pricing_quote, ...change } }));
  const budget = { input_valid: true, estimate: { status: 'estimated', min_usd: 0.00000147, max_usd: 0.00000147 }, pricing_quote: { total_uc: '1' } };
  assert.throws(() => checkEstimate(budget, 0.00000147), { code: 'cost_exceeds_cap' });
  assert.doesNotThrow(() => checkEstimate(budget, 0.00000148));
});

test('a preflight refusal while replaying cannot declare the original unknown submission free', async t => {
  const { f, media, state } = await context(t);
  const q = await media.estimate({ model: 'fixture-image', input: { prompt: 'one request' } });
  f.loseRestSubmissions = 2;
  await assert.rejects(media.generate('image', q.quote_id, { confirmed: true }));
  const original = await state.read('quotes', q.quote_id);
  // The price rises before an idempotent replay; the first request was already accepted. The replay is refused for the
  // price, and the original submission stays unverified, never free.
  f.multiplier = 2;
  await assert.rejects(afterRulesReuse(() => media.resume(q.quote_id)), error => error.code === 'price_changed' && error.details.charged === 'unknown'
    && error.details.submission_state === 'outcome_unknown' && error.details.next_step.endsWith(' applies only to this attempt. evolink tasks list --since 2d'));
  const saved = await state.read('quotes', q.quote_id);
  assert.equal(saved.state, 'outcome_unknown'); assert.equal(saved.client_request_id, original.client_request_id); assert.equal(f.paid.size, 1);
});
