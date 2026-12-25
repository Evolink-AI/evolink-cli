import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Credentials } from '../src/auth.mjs';
import { dispatch } from '../src/cli.mjs';
import { abandonedReports, entryCode, REPORT_TIMEOUT, reportEntry } from '../src/entry-source.mjs';
import { CliError, errorView, retryWith } from '../src/errors.mjs';
import { setup } from '../src/setup.mjs';
import { hash, State } from '../src/state.mjs';
import { fixture, MemoryVault } from './fixture.mjs';

// The first one holds what looks like an address to the cleaning of messages (mcp.codex); the second one does not.
const CODES = ['ad-clone.hero~mcp.codex', 'muse-video-2.case-connect~mcp.claude-code'];
const [CODE] = CODES;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** One account's computer: a home of its own, a login kept in memory and a browser that does what `browser` says. */
async function computer(t, { answer } = {}) {
  const f = await fixture();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-entry-'));
  t.after(async () => { await f.close(); await fs.rm(home, { recursive: true, force: true }); });
  const state = new State(path.join(home, 'state')), vault = new MemoryVault();
  const pc = { f, home, state, vault, answer, patience: 60, browser: async url => { await fetch(url); }, progress: [] };
  const fetchFn = async (url, init) => await pc.answer?.(String(url), init) ?? fetch(url, init);
  const credentials = new Credentials({ server: f.server, state, vault, fetchFn });
  const login = credentials.login.bind(credentials);
  credentials.login = options => login({ ...options, browser: url => pc.browser(url) });
  const client = { call: async name => {
    await pc.beforeCall?.(name);
    await credentials.access();
    return name === 'search_models' ? { ok: true, models: [{ id: 'x' }] } : { ok: true };
  } };
  Object.assign(pc, { credentials, client });
  const base = { state, server: f.server, credentials, client, skillHome: home, progress: line => pc.progress.push(line) };
  /** A command as printed, run the way the command line runs it. What it prints with --json. */
  pc.run = async (command, extra = {}) => {
    const [program, ...args] = command.split(' ');
    assert.equal(program, 'evolink');
    const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true,
      options: { src: { type: 'string' }, agent: { type: 'string' }, 'no-browser': { type: 'boolean' }, timeout: { type: 'string' } } });
    try { return { ok: true, ...await dispatch(positionals, values, { ...base, ...extra }) }; }
    catch (error) { return { ok: false, error: errorView(error), exitCode: error.exitCode }; }
  };
  /** With --no-browser: the person opens the printed link. */
  pc.follow = line => {
    const link = /http\S+\/oauth\/authorize\S+/.exec(line)?.[0];
    // A finished login hangs up on the browser.
    if (link) pc.browser(link).catch(() => {});
  };
  pc.setup = options => setup({ ...base, agent: 'codex', timeout: pc.patience * 1000, ...options });
  pc.codes = () => f.entries.map(entry => JSON.parse(entry.body).src);
  return pc;
}

/** Runs the cases together. All of them end before a failure is told, so none is left waiting for a service that is gone. */
async function together(cases) {
  const results = await Promise.allSettled(cases);
  for (const { reason } of results) if (reason) throw reason;
  return results.map(({ value }) => value);
}

/** Every text in a result, and every login or setup command in them. */
const texts = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(texts) : [];
const commands = value => texts(value).flatMap(text => text.match(/evolink (?:auth login|setup)[^"\n]*/g) ?? []);
/** Waits of 30 seconds end after a moment. Only a login that nobody approves waits that long; the others get a minute. */
function impatient(t) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30_000 ? 200 : ms, ...rest);
  t.after(() => { globalThis.setTimeout = real; });
}

test('a code is 1 to 96 lower-case letters, digits and . _ ~ -', () => {
  for (const code of [...CODES, 'a', 'a'.repeat(96), '0-._~']) assert.equal(entryCode(code), code);
  for (const code of ['', 'a'.repeat(97), 'A', 'a b', 'a\n', 'a/b', 'a"b', 'a$b', '来源', undefined, null, 5, ['a']]) assert.equal(entryCode(code), undefined);
});

test('a new login reports its code once, with its own token, after the lock is free', async t => {
  const pc = await computer(t);
  const plain = await (await computer(t)).run('evolink auth login');
  let locked;
  pc.f.entryReply = async res => {
    locked = await fs.access(path.join(pc.state.home, 'locks', `auth-${hash(pc.f.server.href)}`)).then(() => true, () => false);
    res.writeHead(204); res.end();
  };
  const result = await pc.run(`evolink auth login --src ${CODE}`);
  assert.deepEqual({ ...result, server: '' }, { ...plain, server: '' }, 'the output is the one without a code');
  assert.equal(pc.f.entries.length, 1);
  const [entry] = pc.f.entries;
  assert.deepEqual([entry.method, entry.type, entry.body], ['POST', 'application/json', JSON.stringify({ src: CODE })]);
  assert.match(entry.agent, /^EvoLinkCLI\//);
  assert.equal(entry.authorization, `Bearer ${pc.vault.value.tokens.access_token}`);
  assert.equal(locked, false);
  assert.doesNotMatch(JSON.stringify(pc.vault.value) + pc.progress.join(), /ad-clone/);
  for (const file of await fs.readdir(pc.home, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.doesNotMatch(await fs.readFile(path.join(file.parentPath, file.name), 'utf8'), /ad-clone\.hero/);
  }
  // The next one is a login and a report of its own; without a code there is none.
  await pc.run(`evolink auth login --src ${CODES[1]}`);
  await pc.run('evolink auth login');
  assert.deepEqual(pc.codes(), CODES);
});

test('setup reports a new login; a login that is there already is not one', async t => {
  const pc = await computer(t);
  const first = await pc.run(`evolink setup --agent codex --src ${CODE}`);
  assert.equal(first.setup_complete, true);
  assert.deepEqual(pc.codes(), [CODE]);
  const second = await pc.run(`evolink setup --agent codex --src ${CODES[1]}`);
  assert.equal(second.steps.find(step => step.name === 'login').reused, true);
  pc.vault.value.expires_at = 0;
  await pc.credentials.access();
  assert.equal(pc.f.refreshCount, 1);
  assert.deepEqual(pc.codes(), [CODE], 'neither the login that was there nor its renewal is reported');
});

test('anything that is not a code is ignored, and the login goes on', async t => {
  const pc = await computer(t);
  for (const src of ['', 'Bad', 'a b', 'x'.repeat(97), '../a', undefined]) {
    const { ok, ...outcome } = { ok: true, ...await pc.credentials.login({ src }) };
    assert.deepEqual([ok, outcome.authenticated], [true, true]);
  }
  assert.deepEqual(pc.f.entries, []);
  // Neither does it show up in what a failed login says.
  pc.answer = async url => url.includes('.well-known') ? json(503, {}) : undefined;
  const plain = await pc.run('evolink auth login');
  assert.deepEqual(await pc.run('evolink auth login --src Bad'), plain);
});

test('a report that fails changes nothing: not the output, not the login, and it is not sent again', async t => {
  const replies = {
    204: undefined,
    401: res => { res.writeHead(401); res.end('{"error":"x"}'); },
    404: res => { res.writeHead(404); res.end('{}'); },
    429: res => { res.writeHead(429, { 'Retry-After': '1' }); res.end('{}'); },
    500: res => { res.writeHead(500); res.end('x'.repeat(100_000)); },
    redirect: res => { res.writeHead(307, { Location: '/cli/entry?again' }); res.end(); },
    'cut off': res => res.destroy(),
  };
  const outcomes = await Promise.all(Object.entries(replies).map(async ([name, reply]) => {
    const pc = await computer(t);
    pc.f.entryReply = reply;
    const result = await pc.run(`evolink auth login --src ${CODE}`);
    assert.equal(pc.f.entries.length, 1, name);
    assert.equal(pc.f.refreshCount, 0, name);
    assert.equal((await pc.credentials.access()).access_token, pc.f.entries[0].authorization.slice(7), name);
    return JSON.stringify({ ...result, server: '', progress: pc.progress.map(line => line.replace(/http\S+|port: \d+/g, '')) });
  }));
  assert.equal(new Set(outcomes).size, 1);
});

test('a report is given up after five seconds, its answer included, or at once on Ctrl-C', { timeout: 30_000 }, async t => {
  assert.equal(REPORT_TIMEOUT, 5000);
  // A transport that does not honor its abort signal either. It may keep a socket, so the command must be ended.
  const report = fetchFn => reportEntry({ server: new URL('http://127.0.0.1:9/mcp'), token: 't', src: CODE, fetchFn, timeout: 50 });
  const before = abandonedReports();
  assert.equal(await report(async () => new Response(null, { status: 204 })), true);
  assert.equal(await report(async () => { throw new TypeError('fetch failed'); }), false);
  assert.equal(abandonedReports(), before);
  assert.equal(await report(() => new Promise(() => {})), false);
  assert.equal(abandonedReports(), before + 1);
  const slow = { 'no answer': () => {}, 'an answer that does not end': res => { res.writeHead(500); res.write('x'); } };
  await together([
    ...Object.entries(slow).map(async ([name, reply]) => {
      const pc = await computer(t);
      pc.f.entryReply = reply;
      const started = performance.now();
      assert.equal((await pc.run(`evolink auth login --src ${CODE}`)).authenticated, true, name);
      assert.ok(performance.now() - started < 6500, name);
    }),
    (async () => {
      const pc = await computer(t), stop = new AbortController();
      pc.f.entryReply = () => stop.abort();
      const started = performance.now();
      assert.equal((await pc.run(`evolink auth login --src ${CODE}`, { signal: stop.signal })).authenticated, true, 'the login is there');
      assert.ok(performance.now() - started < 3000);
    })(),
  ]);
});

const token = (status, error) => async (url, init) => url.endsWith('/oauth/token') && init?.body.get('grant_type') === 'authorization_code' ? json(status, { error }) : undefined;
const deny = pc => async url => {
  const asked = new URL(url), back = new URL(asked.searchParams.get('redirect_uri'));
  back.search = new URLSearchParams({ state: asked.searchParams.get('state'), iss: pc.f.server.origin, error: 'access_denied' });
  await fetch(back);
};
const nobody = pc => { pc.browser = async () => {}; pc.patience = 30; };
// Every way a login stops before it is there: [name, how, code, what 0.20.1 says, its reason alone, what else it says].
const STOPS = [
  ['nobody approves', nobody, 'login_timeout', 'Login timed out. Start a new login and use its new browser link.', 'Login timed out.', { recovery: 'evolink auth login', timeout_seconds: 30 }],
  ['Ctrl-C', pc => { const stop = new AbortController(); pc.signal = stop.signal; pc.browser = async () => { setTimeout(() => stop.abort(), 50); }; },
    'interrupted', 'Login interrupted. Start a new login when ready.', 'Login interrupted.', { recovery: 'evolink auth login' }],
  ['the user says no', pc => { pc.browser = deny(pc); }, 'login_denied', 'Login was not approved.'],
  ['the login service is down', pc => { pc.answer = async url => url.includes('.well-known') ? json(503, {}) : undefined; },
    'login_unavailable', 'Passport login discovery is unavailable. Retry login.', 'Passport login discovery is unavailable.'],
  ['the login service has another address', pc => { pc.answer = async url => url.includes('.well-known') ? json(200, { issuer: 'https://x' }) : undefined; },
    'invalid_auth_metadata', 'Passport did not provide the expected issuer and PKCE method.'],
  ['no registration', pc => { pc.f.noRegistrationEndpoint = true; }, 'registration_unavailable',
    'Passport does not support CLI client registration. Update the login service or retry later.', 'Passport does not support CLI client registration.'],
  ['registration refused', pc => { pc.answer = async url => url.endsWith('/oauth/register') ? json(500, {}) : undefined; }, 'registration_failed', 'Passport could not register this CLI login.'],
  ['the approval is too old', pc => { pc.answer = token(400, 'invalid_grant'); }, 'login_expired', 'This login expired. Run evolink auth login.', 'This login expired.'],
  ['the client is not known', pc => { pc.answer = token(401, 'invalid_client'); }, 'invalid_client', 'Passport could not complete this login. Retry auth login.', 'Passport could not complete this login.'],
  ['the token service is down', pc => { pc.answer = token(503, 'x'); }, 'login_unavailable', 'Passport could not complete this login. Retry auth login.', 'Passport could not complete this login.'],
  ['a token without a renewal', pc => { pc.f.omitRefresh = true; }, 'invalid_token_response', 'Passport returned no refresh credential.'],
  ['no network', pc => { pc.answer = async url => { if (url.includes('.well-known')) throw new TypeError('fetch failed'); }; },
    'request_failed', 'The operation failed. Retry free queries; use the saved quote to recover a submission.'],
  ['the keyring is locked', pc => { const { write } = pc.vault; pc.vault.write = async () => { throw new CliError('credential_store_unavailable', 'Secure credential storage is unavailable.'); }; pc.repair = () => { pc.vault.write = write; }; },
    'credential_store_unavailable', 'Secure credential storage is unavailable.'],
];
const repair = pc => { pc.repair?.(); pc.answer = undefined; pc.signal = undefined; pc.patience = 60; pc.browser = async url => { await fetch(url); }; pc.f.noRegistrationEndpoint = pc.f.omitRefresh = false; };

test('a login that stops says how to go on, with the code it was given; without one it says what it always said', async t => {
  impatient(t);
  await together(STOPS.map(async ([name, how, code, message, reason = message, details]) => {
    const pc = await computer(t);
    how(pc);
    const plain = await pc.run(`evolink auth login --timeout ${pc.patience}`, { signal: pc.signal });
    assert.deepEqual(plain.error, { code, message, ...(details ? { details } : {}) }, name);
    for (const src of CODES) for (const flag of ['', ' --no-browser']) {
      repair(pc); how(pc);
      const command = `evolink auth login${flag} --src ${src}`;
      const stopped = await pc.run(`${command} --timeout ${pc.patience}`, { signal: pc.signal, ...(flag ? { progress: pc.follow } : {}) });
      assert.deepEqual(stopped.error, { code, message: `${reason} To try again, run:\n${command}`, details: { ...details, recovery: command } }, name);
      assert.equal(stopped.exitCode, plain.exitCode, name);
    }
    assert.deepEqual(pc.f.entries, [], `${name}: nothing is reported before there is a login`);
    // Followed as printed, it signs in and reports the code.
    repair(pc);
    assert.equal((await pc.run(`evolink auth login --src ${CODE}`)).authenticated, true, name);
    assert.deepEqual(pc.codes(), [CODE], name);
  }));
});

const conflict = async pc => {
  const dir = path.join(pc.home, '.agents', 'skills', 'evolink-cli');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), '# mine\n');
  pc.tidy = () => fs.rm(dir, { recursive: true });
};
const savedLogin = async pc => { await pc.credentials.login(); };

test('setup that stops before there is a login gives the code in every command it prints', async t => {
  impatient(t);
  const stops = [
    ['another skill of that name', conflict, 'skill_conflict', 1],
    ['Node too old', pc => { pc.version = 'v20.0.0'; }, 'unsupported_runtime', 1],
    ...STOPS.map(([name, how, code]) => [name, how, code, 1]),
    ['a saved login that cannot be checked', async pc => { await savedLogin(pc); pc.beforeCall = async () => { throw new CliError('connection_failed', 'Could not reach EvoLink.'); }; }, 'connection_failed', 1],
    ['a saved login without a balance', async pc => { await savedLogin(pc); pc.client.call = async () => ({ ok: false }); }, 'connection_failed', 1],
  ];
  await together(stops.flatMap(([name, how, code]) => CODES.flatMap(src => [false, true].map(async noBrowser => {
    const pc = await computer(t);
    await how(pc);
    const options = { signal: pc.signal, version: pc.version, noBrowser, progress: line => { if (noBrowser) pc.follow(line); } };
    const plain = await pc.setup(options);
    assert.equal(plain.error.code, code, name);
    assert.doesNotMatch(JSON.stringify(plain), /--src/);
    assert.equal(plain.recovery, `evolink setup --agent codex${noBrowser ? ' --no-browser' : ''}`);

    if (pc.signal) how(pc);
    const stopped = await pc.setup({ ...options, signal: pc.signal, src });
    const flag = noBrowser ? ' --no-browser' : '';
    const again = `evolink setup --agent codex${flag} --src ${src}`;
    assert.equal(stopped.error.code, code, name);
    assert.equal(stopped.recovery, again, name);
    // The last step says the same as the error: a command of its own in the details, and one line of the message.
    const { recovery } = stopped.error.details;
    assert.ok([again, `evolink auth login${flag} --src ${src}`].includes(recovery), `${name}: ${recovery}`);
    assert.equal(stopped.error.message.split('\n').at(-1), recovery, name);
    assert.deepEqual(stopped.steps.at(-1).error, stopped.error, name);
    const printed = commands(stopped);
    assert.ok(printed.length >= 5, name);
    for (const command of printed) assert.ok(command.endsWith(` --src ${src}`), `${name}: ${command}`);
    assert.doesNotMatch(texts(stopped).join('\n'), /Retry (auth )?login|Run evolink auth login|Start a new login|retry later/, name);
  }))));
});

test('each command setup prints, followed as it is, ends in a login of that code', async t => {
  impatient(t);
  await together(CODES.flatMap(src => [['a', nobody], ['b', conflict]].map(async ([, how]) => {
    const first = await computer(t);
    await how(first);
    const stopped = await first.setup({ src });
    for (const command of new Set(commands(stopped))) {
      const pc = await computer(t);
      const result = await pc.run(command);
      assert.ok(result.authenticated || result.setup_complete, command);
      assert.deepEqual(pc.codes(), [src], command);
    }
  })));
});

test('once there is a login, a later failure asks to try again as it always did, without the code', async t => {
  for (const failing of ['check_balance', 'search_models']) for (const saved of [false, true]) {
    if (failing === 'check_balance' && saved) continue;
    const results = await together([undefined, CODE].map(async src => {
      const pc = await computer(t);
      if (saved) await savedLogin(pc);
      pc.beforeCall = async name => { if (name === failing) throw new CliError('connection_failed', 'Temporarily unavailable. Retry evolink balance --json.'); };
      const result = await pc.setup({ src });
      assert.deepEqual(pc.codes(), src && !saved ? [src] : []);
      // Inside JSON a Windows path has its backslashes doubled.
      return JSON.parse(JSON.stringify(result).replaceAll(JSON.stringify(pc.home).slice(1, -1), '').replaceAll(pc.f.server.origin, '').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME'));
    }));
    assert.equal(results[0].ok, false);
    assert.deepEqual(results[1], results[0], `${failing}, saved login: ${saved}`);
  }
});

test('a login that is there when something else fails does not ask for another one', async t => {
  const pc = await computer(t);
  pc.credentials.lock = async work => { await work(); throw new CliError('state_unreadable', 'Local state is unreadable.'); };
  assert.deepEqual((await pc.run(`evolink auth login --src ${CODE}`)).error, { code: 'state_unreadable', message: 'Local state is unreadable.' });
  assert.ok(pc.vault.value.tokens.access_token);
});

test('a code belongs to one command: the next person on this computer does not get it', async t => {
  const pc = await computer(t);
  pc.browser = deny(pc);
  await pc.run(`evolink auth login --src ${CODE}`);
  repair(pc);
  assert.equal((await pc.run('evolink auth login')).authenticated, true);
  assert.deepEqual(pc.codes(), []);
  await pc.credentials.logout();
  await pc.run(`evolink auth login --src ${CODES[1]}`);
  assert.deepEqual(pc.codes(), [CODES[1]]);
});

test('a state another command holds: login and setup both hand the code back', { timeout: 30_000 }, async t => {
  await together([['auth login', pc => `auth-${hash(pc.f.server.href)}`], ['setup --agent codex', () => 'setup']].map(async ([command, id]) => {
    const pc = await computer(t);
    let release;
    const held = pc.state.lock(id(pc), () => new Promise(resolve => { release = resolve; }));
    while (!release) await new Promise(resolve => setTimeout(resolve, 5));
    const [plain, stopped] = await together([pc.run(`evolink ${command}`), pc.run(`evolink ${command} --src ${CODE}`)]);
    assert.deepEqual(plain.error, { code: 'operation_busy', message: 'Another command is using this state. Wait for it to finish.' });
    assert.deepEqual(stopped.error, { code: 'operation_busy', message: `Another command is using this state. Wait for it to finish. To try again, run:\nevolink ${command} --src ${CODE}`,
      details: { recovery: `evolink ${command} --src ${CODE}` } });
    release(); await held;
  }));
});

test('only the command is shown as it is; the rest of a failure is cleaned as ever', () => {
  const command = `evolink auth login --src ${CODE}`;
  const failure = () => new CliError('x', 'See https://internal.example/a and host.example.com now.', { host: 'db.example.com', recovery: 'evolink auth login' });
  const plain = errorView(failure()), view = errorView(retryWith(failure(), command));
  assert.deepEqual(view, { code: 'x', message: `${plain.message} To try again, run:\n${command}`, details: { ...plain.details, recovery: command } });
  assert.doesNotMatch(JSON.stringify(view).replaceAll(CODE, ''), /example/);
  // An operating-system error keeps its own explanation.
  const denied = retryWith(Object.assign(new Error('EACCES /secret'), { code: 'EACCES' }), command);
  assert.match(errorView(denied).message, /^Permission to access .* To try again, run:\n/);
  for (const value of [undefined, null, 'text']) assert.equal(retryWith(value, command), value);
});

// The real command, with a keyring of the test's own.
const root = fileURLToPath(new URL('..', import.meta.url));
async function terminal(t, f, args, { onLink = url => { fetch(url).catch(() => {}); } } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evolink-entry-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'test/fixtures/keyring.mjs')).href, path.join(root, 'bin/evolink.mjs'), ...args, '--server', f.server.href], {
    env: { ...process.env, HOME: home, USERPROFILE: home, EVOLINK_CLI_HOME: path.join(home, 'state'), EVOLINK_TEST_KEYRING: path.join(home, 'keyring.json'), EVOLINK_CLI_UPDATE_CHECK: '0' } });
  let stdout = '', stderr = '', seen = false;
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => {
    stderr += chunk;
    const link = /http\S+\/oauth\/authorize\S+(?=\n)/.exec(stderr)?.[0];
    if (link && !seen) { seen = true; onLink(link, child); }
  });
  const started = performance.now();
  const status = await new Promise(resolve => child.on('close', resolve));
  return { status, stdout, stderr: stderr.replace(/http\S+|port: \d+/g, ''), took: performance.now() - started };
}

test('the command itself: a code changes nothing it prints, and one that is not one is ignored', { timeout: 60_000 }, async t => {
  const variants = [[], ['--src', CODE], [`--src=${CODES[1]}`], ['--src', 'Not A Code'], ['--src='], ['--src']];
  for (const output of [['--json'], []]) {
    const f = await fixture();
    t.after(f.close);
    const runs = await Promise.all(variants.map(src => terminal(t, f, ['auth', 'login', '--no-browser', ...src, ...output])));
    for (const [i, run] of runs.entries()) assert.deepEqual([run.status, run.stdout, run.stderr], [0, runs[0].stdout, runs[0].stderr], variants[i].join(' '));
    assert.deepEqual(f.entries.map(entry => JSON.parse(entry.body).src).sort(), CODES);
  }
  // It belongs to login and setup only.
  const f = await fixture();
  t.after(f.close);
  for (const args of [['balance', '--src', CODE], ['balance', '--src'], ['auth', 'status', '--src', CODE]]) {
    const { status, stdout } = await terminal(t, f, [...args, '--json']);
    assert.deepEqual([status, JSON.parse(stdout).error.code], [1, 'invalid_option'], args.join(' '));
  }
});

test('the command itself: Ctrl-C prints the full command, and a report without an answer does not keep it running', { timeout: 60_000 }, async t => {
  const f = await fixture(), silent = await fixture();
  t.after(() => Promise.all([f.close(), silent.close()]));
  silent.entryReply = () => {};
  const stop = (link, child) => { setTimeout(() => child.kill('SIGINT'), 50); };
  const args = ['auth', 'login', '--no-browser', '--src', CODE];
  const waiting = terminal(t, silent, [...args, '--json']);
  // A signal ends a Windows process without asking it.
  if (process.platform !== 'win32') {
    const [machine, person] = await together([terminal(t, f, [...args, '--json'], { onLink: stop }), terminal(t, f, args, { onLink: stop })]);
    const command = `evolink auth login --no-browser --src ${CODE}`;
    assert.deepEqual([machine.status, person.status], [130, 130]);
    assert.equal(JSON.parse(machine.stdout).error.details.recovery, command);
    assert.ok(person.stderr.split('\n').includes(command), 'on a line of its own');
    assert.deepEqual(f.entries, []);
  }
  const { status, stdout, took } = await waiting;
  assert.deepEqual([status, JSON.parse(stdout).authenticated, silent.entries.length], [0, true, 1]);
  assert.ok(took < 9000, `ended after ${took} ms`);
});
