import { PlatformClient } from './platform/core/src/platform-client.js';
import { CliError, requireThat, safeMessage, safeText } from './errors.mjs';
import { API, FILES, USER_AGENT, loopback, serviceURL } from './network.mjs';
import { CLI_VERSION } from './version.mjs';

export class Api {
  constructor(credentials, { signal, apiUrl, filesUrl, fetchFn = fetch } = {}) {
    this.credentials = credentials; this.signal = signal;
    const local = loopback(credentials.server);
    this.apiUrl = serviceURL(apiUrl ?? (local ? credentials.server.origin : API), API, credentials.server);
    this.filesUrl = serviceURL(filesUrl ?? (local ? credentials.server.origin : FILES), FILES, credentials.server);
    this.platform = new PlatformClient({ channel: 'official', baseUrl: this.apiUrl.origin });
    const origins = new Set([this.apiUrl.origin, this.filesUrl.origin]);
    this.fetchFn = async (input, options = {}) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requireThat(origins.has(url.origin) && !url.username && !url.password && !url.hash,
        'untrusted_api_server', 'The platform endpoint is outside the configured EvoLink services.');
      const authorization = new Headers(options.headers).get('authorization');
      if (url.origin === this.filesUrl.origin && url.pathname.startsWith('/api/v1/files/')) {
        requireThat(!authorization || authorization.startsWith('Bearer evup_'), 'invalid_upload_credential', 'File uploads require a short-lived upload token.');
      }
      return fetchFn(input, { ...options, redirect: 'error', credentials: 'omit' });
    };
  }
  context(access, name, deadline) {
    // linkCampaign: site links the CLI shows are tagged utm_campaign=cli, not as the local MCP package.
    // deadline (performance.now() ms): the local wait's own limit, which shared task reads never run past.
    return { serviceChannel: { accessToken: access.access_token }, clientName: 'EvoLink CLI', linkCampaign: 'cli',
      http: { fetch: this.fetchFn, signal: this.signal, userAgent: USER_AGENT, client: 'cli', version: CLI_VERSION,
        controlBaseUrl: this.apiUrl.origin, filesBaseUrl: this.filesUrl.origin, ...(deadline !== undefined ? { deadline } : {}) } };
  }
  async call(name, args = {}, { requireCapability = false, requiredInputs = [], deadline } = {}) {
    if (requireCapability) requireThat(this.platform.supports(name, requiredInputs),
      'capability_unavailable', 'This CLI does not contain the requested platform capability. Update the CLI; no request was sent.',
      { tool: name, required_inputs: requiredInputs, request_sent: false });
    // Pricing rules do not require login. Signed in (or with --token-stdin) they are read at the account's own rates,
    // which the platform replaces with the public default ones by itself when the gateway does not serve them;
    // without a usable login (none saved, no keyring, a renewal that failed) they are the public default rules, read
    // anonymously, as before account prices existed.
    if (name === 'get_pricing_rules') {
      let access;
      try { access = await this.credentials.access(false, { deadline }); } catch (error) { if (this.signal?.aborted) throw error; }
      const result = await this.platform.call(name, args, access ? this.context(access, name, deadline) : { clientName: 'EvoLink CLI', linkCampaign: 'cli',
        http: { fetch: this.fetchFn, signal: this.signal, userAgent: USER_AGENT, client: 'cli',
          version: CLI_VERSION, controlBaseUrl: this.apiUrl.origin },
      });
      const data = result.structuredContent;
      const text = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (result.isError || data?.ok === false) throw new CliError(this.signal?.aborted ? 'interrupted' : data?.error?.code || data?.error?.category || 'api_failed',
        safeMessage(text || 'Public pricing rules could not be read.'), data, this.signal?.aborted ? 130 : 1);
      requireThat(data?.ok === true, 'unsupported_response', 'EvoLink returned no structured pricing rules.');
      return { ...data, text };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await this.credentials.access(attempt > 0, { deadline });
      const result = await this.platform.call(name, args, this.context(access, name, deadline));
      const data = result.structuredContent;
      const text = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (result.isError || data?.ok === false) {
        if (attempt === 0 && data?.error?.status === 401 && data?.charged !== 'unknown') continue;
        const taskReadCode = ['task_response_invalid', 'task_identity_mismatch', 'task_status_unknown', 'task_query_timeout'].includes(data?.error?.code) ? data.error.code : undefined;
        throw new CliError(this.signal?.aborted ? 'interrupted' : taskReadCode || data?.error?.category || 'api_failed',
          safeMessage(data?.error?.message || text || 'The EvoLink request was refused.'), { ...data, text: safeText(text) }, this.signal?.aborted ? 130 : 1);
      }
      requireThat(data?.ok === true, 'unsupported_response', 'EvoLink returned no structured result. Update the CLI or reconnect.');
      return { ...data, text, _binding: access.binding };
    }
    throw new CliError('login_required', 'The login expired. Run auth login.');
  }
  async uploadFile(source, size, mime, name, uploadPath, uploadId) {
    const access = await this.credentials.access();
    try { return await this.platform.upload(source, size, mime, name, this.context(access, 'upload_file'), uploadPath, uploadId); }
    catch (error) { throw new CliError(this.signal?.aborted ? 'interrupted' : error.info?.category || 'upload_unknown',
      safeMessage(error.info?.message || 'The upload did not return a verified file result.'), undefined, this.signal?.aborted ? 130 : 1); }
  }
  async uploadReceipt(id) {
    const access = await this.credentials.access();
    return this.platform.uploadReceipt(id, this.context(access, 'get_upload'));
  }
}
