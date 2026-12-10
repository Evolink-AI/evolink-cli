import test from 'node:test';
import assert from 'node:assert/strict';
import { errorView, CliError } from '../src/errors.mjs';

test('CLI JSON and stderr projection bounds recursive details and strips upstream error data', () => {
  const cycle = {}; cycle.self = cycle;
  const out = errorView(new CliError('task_failed', 'Bearer sk-synthetic https://secret.upstream.test/account', {
    task: { error: { message: 'secret.upstream.test' }, results: [{ url: 'https://media.test/partial.png?signature=fixture' }] },
    api_key: 'sk-synthetic', cycle, values: Array(200).fill('secret.upstream.test'),
  }));
  assert.doesNotMatch(JSON.stringify(out), /sk-synthetic|secret\.upstream/);
  assert.equal(out.details.task.results[0].url, 'https://media.test/partial.png?signature=fixture');
  assert.equal(out.details.values.length, 100);
  assert.equal(out.details.cycle.self, '[truncated]');
});

test('the API responses a tool passes on (api_error, api_task and their text lines) are never cleaned or cut', () => {
  // 2026-12-10: customers get through the CLI what the public API gives them; everything else is still cleaned.
  const deep = levels => (levels === 0 ? 'end' : { a: deep(levels - 1) });
  const body = { error: { code: 'invalid_parameters', message: 'Bearer sk-synthetic https://secret.upstream.test/account', token: 'kept',
    _note: 'kept', nested: deep(12), list: Array(150).fill('secret.upstream.test') } };
  const task = { id: 'task-raw', status: 'failed', error: body.error, results: ['https://user:pw@media.test/x.png'] };
  const line = `Error response from the EvoLink API (HTTP 400): ${JSON.stringify(body)}`;
  const out = errorView(new CliError('invalid_parameters', 'Bearer sk-synthetic https://secret.upstream.test/account', {
    api_error: { status: 400, body }, api_task: task, items: [{ api_task: task }],
    text: `Error (invalid_request, HTTP 400): Bearer sk-synthetic https://secret.upstream.test/account\n${line}`,
    other: 'secret.upstream.test', token: 'dropped',
  }));
  assert.deepEqual(out.details.api_error, { status: 400, body });
  assert.deepEqual(out.details.api_task, task);
  assert.deepEqual(out.details.items[0].api_task, task);
  const [own, passed] = out.details.text.split('\n');
  assert.equal(passed, line);
  assert.doesNotMatch(own, /sk-synthetic|secret\.upstream/);
  assert.doesNotMatch(out.message, /sk-synthetic|secret\.upstream/);
  assert.doesNotMatch(out.details.other, /secret\.upstream/);
  assert.equal(out.details.token, undefined);
});
