import { readFileSync } from 'node:fs';
import { parseText, validateScenario } from '../src/scenario/load.js';
import { createShop } from '../src/fixtures/shop.js';

/** Load a bundled example with its baseUrl pointed at `url`. */
export function example(name, url) {
  const text = readFileSync(new URL(`../examples/${name}.yaml`, import.meta.url), 'utf8');
  const { data } = parseText(text, `${name}.yaml`);
  data.target.baseUrl = url;
  return { raw: data, scenario: validateScenario(structuredClone(data)) };
}

/** Start a shop fixture; returns {url, close}. */
export async function shop(mode, opts = {}) {
  const s = createShop({ mode, ...opts });
  const url = await s.listen();
  return { url, close: () => s.close(), shop: s };
}

export const EXAMPLES = ['idempotency', 'lost-update', 'retry-timeout', 'reservations', 'inventory', 'read-after-write'];
