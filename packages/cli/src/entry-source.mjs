import { USER_AGENT } from './network.mjs';

/**
 * Entry sources: the login command copied from an EvoLink page carries a fixed code (`--src CODE`) that says which
 * page or button it came from. After a new login the code is reported once to the MCP service, with the token of that
 * login. It is a statistic: a code that is not one is ignored, and a report that fails is not shown, repeated or kept.
 */
const CODE = /^[a-z0-9._~-]{1,96}$/;
export const entryCode = value => typeof value === 'string' && CODE.test(value) ? value : undefined;

/** The whole request, its answer included. */
export const REPORT_TIMEOUT = 5_000;

let abandoned = 0;
/** Reports given up at the deadline or on interrupt. fetch may keep their sockets open after that, so the entry point
 * exits instead of waiting for them. */
export const abandonedReports = () => abandoned;

/** Reports the code of a login that just finished. Never throws and says only whether the service took it. */
export async function reportEntry({ server, token, src, fetchFn = fetch, timeout = REPORT_TIMEOUT, signal }) {
  const controller = new AbortController();
  let timer, stop, settled = false;
  // The deadline does not depend on the transport honoring its abort signal.
  const deadline = new Promise(resolve => {
    stop = () => {
      if (!settled) abandoned++;
      controller.abort();
      resolve(false);
    };
    timer = setTimeout(stop, timeout);
    signal?.addEventListener('abort', stop, { once: true });
  });
  const request = async () => {
    const response = await fetchFn(`${server.origin}/cli/entry`, { method: 'POST', body: JSON.stringify({ src }), redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': USER_AGENT } });
    await response.body?.cancel();
    return response.status === 204;
  };
  try {
    if (signal?.aborted) return false;
    return await Promise.race([deadline, request().catch(() => false).finally(() => { settled = true; })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
