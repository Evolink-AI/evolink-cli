// Stands in for the OS keyring in tests that start the real command: `node --import <this file> bin/evolink.mjs …`.
// Logins are kept in the file named by EVOLINK_TEST_KEYRING, so the machine's own keyring is never touched.
import { readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';

const file = process.env.EVOLINK_TEST_KEYRING;
const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };

export class Entry {
  constructor(service, account) { this.key = `${service} ${account}`; }
  getPassword() { return read()[this.key] ?? null; }
  setPassword(value) { writeFileSync(file, JSON.stringify({ ...read(), [this.key]: value })); }
  deletePassword() { const { [this.key]: removed, ...rest } = read(); writeFileSync(file, JSON.stringify(rest)); return removed !== undefined; }
}

const hooks = `export const resolve = (name, context, next) => name === '@napi-rs/keyring'
  ? { url: ${JSON.stringify(import.meta.url)}, shortCircuit: true } : next(name, context);`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);
