import { publicIdentifier, publicText } from './platform/core/src/services/public-error.js';
export class CliError extends Error {
  constructor(code, message, details, exitCode = 1) {
    super(message);
    this.code = code;
    this.details = details;
    this.exitCode = exitCode;
  }
}

/** A failure whose last sentence asks for a new try. That sentence gives way to the full command when there is one. */
export function tryAgain(code, message, again, details, exitCode) {
  const error = new CliError(code, `${message} ${again}`, details, exitCode);
  error.reason = message;
  return error;
}

// Kept apart from the error: any error may get one, and only the commands built here are shown as they are.
const retryCommands = new WeakMap();
/** Adds the full command to try again with. It holds an entry code (--src), which cleaning would take for an address. */
export function retryWith(error, command) {
  if (error && typeof error === 'object' && !retryCommands.has(error)) retryCommands.set(error, command);
  return error;
}

export function requireThat(condition, code, message, details) {
  if (!condition) throw new CliError(code, message, details);
}

export function fileError(error, { file, missing = 'file_not_found' } = {}) {
  if (error instanceof CliError) return error;
  const messages = {
    ENOENT: [missing, missing === 'output_directory_missing' ? 'The output directory does not exist. Create it or choose an existing directory.' : 'The local file does not exist. Check the path.'],
    ENOTDIR: ['path_not_directory', 'A parent path is not a directory. Choose a valid file path.'],
    EACCES: ['file_permission_denied', 'Permission to access the local file or directory was denied. Choose a location you can read or write.'],
    EPERM: ['file_permission_denied', 'Permission to access the local file or directory was denied. Choose a location you can read or write.'],
    EROFS: ['filesystem_read_only', 'The filesystem is read-only. Choose a writable location.'],
    ENOSPC: ['disk_full', 'The filesystem has no free space. Free space or choose another disk, then retry.'],
    EDQUOT: ['disk_full', 'The filesystem quota is exhausted. Free space or choose another disk, then retry.'],
    EEXIST: ['file_exists', 'The output file already exists. Choose another path.'],
    EISDIR: ['invalid_file', 'The path is a directory. Choose a regular file.'],
  };
  const mapped = messages[error?.code];
  return mapped ? new CliError(...mapped, file ? { path: file } : undefined) : error;
}

export async function localFile(action, context) {
  try { return await action(); }
  catch (error) { throw fileError(error, context); }
}

export function safeMessage(message) {
  return publicText(String(message));
}

// What the EvoLink API returned is passed on exactly as it was returned: customers get through the CLI what the public
// API gives them (2026-12-10). These fields, and the lines of a tool's text that carry them, are never cleaned or cut.
const PASSED_ON_KEYS = new Set(['api_error', 'api_task']);
const PASSED_ON_LINE = /^\s*(All task fields|All fields|Error response) from the EvoLink API/;

function passedOn(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
}

/** A tool's text: its own lines cleaned like any message, the lines that carry the API's response left as they are. */
export function safeText(text) {
  return String(text).split('\n').map(line => (PASSED_ON_LINE.test(line) ? line : safeMessage(line))).join('\n');
}

export function errorView(error) {
  const command = retryCommands.get(error);
  if (!command) return cleanView(error);
  const { message, details, ...view } = cleanView(error, error.reason);
  return { ...view, message: `${message} To try again, run:\n${command}`, details: { ...details, recovery: command } };
}

function cleanView(error, message) {
  error = fileError(error);
  if (!(error instanceof CliError)) {
    return { code: 'request_failed', message: 'The operation failed. Retry free queries; use the saved quote to recover a submission.' };
  }
  return { code: error.code, message: safeMessage(message ?? error.message), ...(error.details ? { details: safeDetails(error.details) } : {}) };
}

function safeDetails(value, depth = 0, seen = new WeakSet(), key = '') {
  if (PASSED_ON_KEYS.has(key)) return passedOn(value);
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') {
    if (key === 'text') return safeText(value);
    if (['client_request_id', 'task_id', 'quote_id', 'request_id'].includes(key)) return publicIdentifier(value);
    // Preserve original media links in a failed task with partial results; they are delivery data.
    if (['url', 'uri', 'image_url', 'video_url', 'audio_url'].includes(key)) {
      try { const url = new URL(value); if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return value; } catch {}
    }
    return safeMessage(value);
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[truncated]';
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 100).map(v => safeDetails(v, depth + 1, seen, key));
    return Object.fromEntries(Object.entries(value).slice(0, 100)
      .filter(([k]) => !k.startsWith('_') && !/^(access_token|refresh_token|client_secret|code_verifier|authorization|upload_url|api_key|apiKey|x-api-key|x-goog-api-key|token|secret|password)$/i.test(k))
      .map(([k, v]) => [safeMessage(k), safeDetails(v, depth + 1, seen, k)]));
  }
  return typeof value === 'number' && !Number.isFinite(value) ? undefined : value;
}
