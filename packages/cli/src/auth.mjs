import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { authorize, refresh, metadata } from './oauth.mjs';
import { updateAdvice } from './update.mjs';
import { hash } from './state.mjs';
import { authFetch, ISSUER, SERVER, SITE } from './network.mjs';
import { entryCode, reportEntry } from './entry-source.mjs';
import { CliError, requireThat, retryWith, tryAgain } from './errors.mjs';

/** A local wait with less time left than this does not start a token renewal. */
export const REFRESH_MIN_MS = 3_000;

export class Vault {
  constructor(server, state) { this.account = hash({ server: server.href, home: state.home }); }
  async entry() {
    try {
      const { Entry } = await import('@napi-rs/keyring');
      // Keep the credential service identity stable across the public command rename.
      return new Entry('EvoLink Media CLI', this.account, { linux: { store: 'secret-service' } });
    } catch { throw this.unavailable(); }
  }
  unavailable() { return new CliError('credential_store_unavailable', 'Secure credential storage is unavailable. On Linux, start a Secret Service keyring. For one command, an OAuth access token can be supplied through --token-stdin.'); }
  async read() {
    try {
      const value = (await this.entry()).getPassword();
      return value ? JSON.parse(value) : undefined;
    } catch (e) { if (e instanceof CliError) throw e; throw this.unavailable(); }
  }
  async write(data) {
    try { (await this.entry()).setPassword(JSON.stringify(data)); }
    catch { throw this.unavailable(); }
  }
  async remove() {
    try { const entry = await this.entry(); if (entry.getPassword()) entry.deletePassword(); }
    catch { throw this.unavailable(); }
  }
}

export class OAuthProvider {
  constructor({ server, state, vault, redirectUrl, redirect }) {
    this.server = server;
    this.stateStore = state;
    this.vault = vault;
    this.redirectUrl = redirectUrl;
    this.redirect = redirect;
    this.id = hash(server.href);
    this.oauthState = randomBytes(32).toString('base64url');
  }
  get clientMetadata() {
    return { client_name: 'EvoLink CLI', application_type: 'native', redirect_uris: [String(this.redirectUrl)],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'mcp offline_access' };
  }
  state() { return this.oauthState; }
  async clientInformation() { return this.stateStore.read('clients', this.id); }
  async saveClientInformation(value) {
    requireThat(!value.client_secret && value.token_endpoint_auth_method !== 'client_secret_basic', 'invalid_client', 'The CLI requires a public OAuth client.');
    await this.stateStore.write('clients', this.id, value);
  }
  async tokens() { return (await this.vault.read())?.tokens; }
  async saveTokens(tokens) {
    const issuer = this.server.href === SERVER ? ISSUER : this.server.origin;
    requireThat(tokens.issuer === issuer && tokens.token_type?.toLowerCase() === 'bearer', 'invalid_token_response', 'The login service returned an unsupported token.');
    const prior = await this.vault.read();
    // A refresh keeps the original sign-in time; status shows it as logged_in_at.
    const loggedInAt = this.newLogin ? new Date().toISOString() : prior?.logged_in_at;
    this.accessToken = tokens.access_token;
    await this.vault.write({ tokens, binding: this.newLogin ? randomUUID() : prior?.binding || randomUUID(),
      expires_at: Date.now() + (tokens.expires_in ?? 300) * 1000, ...(loggedInAt ? { logged_in_at: loggedInAt } : {}) });
  }
  async saveCodeVerifier(value) { this.verifier = value; }
  async codeVerifier() { requireThat(this.verifier, 'login_expired', 'Start login again.'); return this.verifier; }
  async redirectToAuthorization(url) {
    if (!this.redirect) throw new CliError('login_required', 'Run evolink auth login, then retry this command.');
    await this.redirect(url);
  }
  async invalidateCredentials(scope) {
    if (scope === 'all' || scope === 'client') await this.stateStore.remove('clients', this.id);
    if (scope === 'all' || scope === 'tokens') await this.vault.remove();
    if (scope === 'all' || scope === 'verifier') this.verifier = undefined;
  }
}

export function openBrowser(url, onFailure = () => {}) {
  const command = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  const child = spawn(command[0], command.slice(1), { stdio: 'ignore', detached: true, shell: false });
  child.on('error', onFailure);
  child.on('exit', code => { if (code) onFailure(); });
  child.unref();
}

/** Where the browser goes once it has handed the authorization code to the CLI. The site picks the
 * page language itself (its saved choice, then the browser language, English otherwise). */
export const LOGIN_LANDING_URL = `${SITE}/mcp?login=cli`;

/** Shown with auth status so an assistant does not treat a lapsed access token as an expired login. */
export const STATUS_NOTE = 'The access token is short-lived and renews automatically before each command, so an elapsed access_token_expires_at does not mean the login expired. Verify the login with evolink balance --json; sign in again only when authenticated is false or a command reports login_required or login_expired.';

export async function callbackListener({ state, issuer, timeout = 180_000, signal }) {
  let settled = false;
  let resolveCode, rejectCode;
  const code = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // A timeout may happen before login reaches the await on this promise.
  code.catch(() => {});
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' || url.pathname !== '/oauth/callback' || url.searchParams.get('state') !== state || url.searchParams.get('iss') !== issuer) {
      res.writeHead(400); res.end('Invalid login callback. Return to the original browser login.'); return;
    }
    if (settled) { res.writeHead(410); res.end('This login callback has already finished. Return to your assistant or start a new login.'); return; }
    if (url.searchParams.has('error')) {
      res.writeHead(400); res.end('Login was not approved. You can close this window.');
      settled = true;
      rejectCode(new CliError('login_denied', 'Login was not approved.')); return;
    }
    const value = url.searchParams.get('code');
    if (!value) { res.writeHead(400); res.end('Missing login code.'); return; }
    settled = true;
    // The browser has delivered the code. Hand it on to the EvoLink site, which confirms the
    // approval in the right language; the code is not part of that URL. The English text
    // below is only seen if the site cannot be reached.
    const nonce = randomBytes(16).toString('base64url');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`);
    res.writeHead(200);
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="0;url=${LOGIN_LANDING_URL}"><title>EvoLink approval received</title><script nonce="${nonce}">history.replaceState(null, '', '/oauth/callback');location.replace('${LOGIN_LANDING_URL}');</script><h1>EvoLink approval received</h1><p>Return to your assistant to finish checking the connection. <a href="${LOGIN_LANDING_URL}">Continue to EvoLink</a></p></html>`);
    resolveCode(value);
    return;
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const timer = setTimeout(() => { settled = true; rejectCode(tryAgain('login_timeout', 'Login timed out.', 'Start a new login and use its new browser link.', { recovery: 'evolink auth login', timeout_seconds: timeout / 1000 })); }, timeout);
  const abort = () => { settled = true; rejectCode(tryAgain('interrupted', 'Login interrupted.', 'Start a new login when ready.', { recovery: 'evolink auth login' }, 130)); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return { redirectUrl: `http://127.0.0.1:${server.address().port}/oauth/callback`, code,
    close: async () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

export class Credentials {
  constructor({ server, state, vault = new Vault(server, state), fetchFn, token }) {
    this.server = server; this.state = state; this.vault = vault;
    this.fetchFn = authFetch(server, fetchFn);
    this.serviceFetch = fetchFn;
    this.token = token;
  }
  lock(fn) { return this.state.lock(`auth-${hash(this.server.href)}`, fn); }
  provider() { return new OAuthProvider({ server: this.server, state: this.state, vault: this.vault, redirectUrl: 'http://127.0.0.1:1/oauth/callback' }); }
  async access(force = false, { deadline } = {}) {
    if (this.token) {
      // The hash binds quotes to this temporary credential without writing it to disk.
      return { access_token: this.token, binding: hash(this.token) };
    }
    return this.lock(async () => {
      let saved = await this.vault.read();
      requireThat(saved?.tokens, 'login_required', 'Run evolink auth login.');
      if (force || saved.expires_at <= Date.now() + 60_000) {
        // Near a wait's deadline, a token still valid past it is used as is, and a renewal that could not
        // finish in time is not started. A renewal that has started is never cut short: its new token must be saved.
        const left = deadline === undefined ? Infinity : Math.max(0, deadline - performance.now());
        const coversWait = !force && Number.isFinite(left) && saved.expires_at > Date.now() + left + 1_000;
        if (!coversWait) {
          if (left < REFRESH_MIN_MS) throw new CliError('wait_deadline_reached',
            'The wait limit was reached before the login could be renewed. Stopping this wait does not cancel the task.');
          await refresh(this.provider(), this.fetchFn);
          saved = await this.vault.read();
        }
      }
      const issuer = this.server.href === SERVER ? ISSUER : this.server.origin;
      requireThat(saved?.tokens?.issuer === issuer && saved.tokens.access_token, 'login_required', 'This login belongs to a different service. Run auth login.');
      requireThat(saved.binding, 'invalid_session', 'The saved session is incomplete. Run auth login.');
      return { access_token: saved.tokens.access_token, binding: saved.binding };
    });
  }
  async login({ noBrowser = false, timeout = 180_000, progress = () => {}, browser = openBrowser, signal, update, src } = {}) {
    requireThat(!this.token, 'invalid_option', 'auth login cannot use --token-stdin.');
    requireThat(Number.isInteger(timeout) && timeout >= 30_000 && timeout <= 900_000, 'invalid_option', 'Login timeout must be between 30 and 900 seconds.');
    // The code of the page this command was copied from. Until the login is there, every way out hands it back.
    const code = entryCode(src);
    let newToken;
    const finish = async () => {
      // The registry request runs alongside the browser approval and never changes the login outcome.
      const updating = update?.().catch(() => undefined);
      progress('Login: preparing browser authorization.');
      await this.vault.read();
      const provider = this.provider();
      const listener = await callbackListener({ state: provider.oauthState, issuer: this.server.href === SERVER ? ISSUER : this.server.origin, timeout, signal });
      provider.redirectUrl = listener.redirectUrl;
      provider.redirect = async url => {
        // Validate the browser destination with the same origin policy as token requests.
        const issuer = this.server.href === SERVER ? ISSUER : this.server.origin;
        requireThat(url.origin === issuer, 'untrusted_auth_server', 'The browser login destination is outside EvoLink.');
        progress(`Open this link to sign in and approve EvoLink:\n${url.href}`);
        progress(`Login: waiting for browser approval (up to ${timeout / 1000} seconds). Keep this command running. Callback port: ${new URL(listener.redirectUrl).port}.`);
        if (process.env.SSH_CONNECTION) progress('The callback belongs to this SSH host. Forward the callback port to your computer before opening the link. --no-browser does not forward it.');
        if (!noBrowser) {
          const failed = () => progress('The browser could not be opened automatically. Open the authorization link above while this command keeps running.');
          try { await browser(url.href, failed); } catch { failed(); }
        }
      };
      try {
        let result = await authorize(provider, this.fetchFn);
        if (result === 'REDIRECT') {
          provider.newLogin = true;
          const authorizationCode = await listener.code;
          progress('Login: browser approval received; completing secure login.');
          result = await authorize(provider, this.fetchFn, authorizationCode);
        }
        requireThat(result === 'AUTHORIZED', 'login_failed', 'Login could not finish.');
        newToken = provider.accessToken;
        progress('Login: complete. Verify the connection with evolink balance --json.');
        const outcome = { authenticated: true, server: this.server.href, credential_storage: 'os_keyring' };
        // Say now when this release is behind, while the terminal is still in front of the user.
        const updateInfo = await updating;
        if (updateInfo) {
          outcome.update = updateInfo;
          const advice = updateAdvice(updateInfo);
          if (advice) progress(advice);
        }
        return outcome;
      } catch (error) {
        // An outdated release is a likely reason for a failed login; an interrupted one needs no hint.
        const hint = error.code !== 'interrupted' && updateAdvice(await updating);
        if (hint) progress(hint);
        throw error;
      } finally { await listener.close(); }
    };
    let outcome;
    try { outcome = await this.lock(finish); }
    catch (error) {
      if (code && !newToken) retryWith(error, `evolink auth login${noBrowser ? ' --no-browser' : ''} --src ${code}`);
      throw error;
    }
    // Once, for this login only, and outside the lock: other commands do not wait for a statistic.
    if (code) await reportEntry({ server: this.server, token: newToken, src: code, fetchFn: this.serviceFetch, signal });
    return outcome;
  }
  /** Offline view of the saved login. The access token renews itself before each command, so an elapsed
   * access_token_expires_at is not an expired login; only a failed renewal (login_expired) is. */
  async status() {
    if (this.token) return { authenticated: true, credential_storage: 'stdin', server: this.server.href };
    const saved = await this.vault.read();
    if (!saved?.tokens) return { authenticated: false, server: this.server.href, credential_storage: 'os_keyring', text: `Not signed in to ${this.server.href}. Run evolink auth login.` };
    return { authenticated: true, server: this.server.href, credential_storage: 'os_keyring',
      ...(saved.logged_in_at ? { logged_in_at: saved.logged_in_at } : {}),
      access_token_expires_at: Number.isFinite(saved.expires_at) ? new Date(saved.expires_at).toISOString() : undefined,
      access_token_renewal: 'automatic', login_check: 'evolink balance --json', note: STATUS_NOTE,
      text: `Signed in to ${this.server.href}; credentials are in the OS keyring. ${STATUS_NOTE}` };
  }
  async logout() {
    requireThat(!this.token, 'invalid_option', 'auth logout requires the stored login.');
    return this.lock(async () => {
      const saved = await this.vault.read();
      if (saved?.tokens) {
        const provider = this.provider();
        const client = await provider.clientInformation();
        const issuer = this.server.href === SERVER ? ISSUER : this.server.origin;
        requireThat(saved.tokens.issuer === issuer && client?.issuer === issuer, 'invalid_session', 'This session belongs to a different service.');
        const discovery = await metadata(this.server, this.fetchFn);
        const response = await this.fetchFn(discovery.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: client.client_id, token: saved.tokens.refresh_token || saved.tokens.access_token,
            token_type_hint: saved.tokens.refresh_token ? 'refresh_token' : 'access_token' }) });
        requireThat(response.ok, 'logout_failed', 'Session revocation failed. Local credentials were retained so logout can be retried.');
      }
      await this.vault.remove();
      return { authenticated: false, session_revoked: !!saved?.tokens };
    });
  }
}
