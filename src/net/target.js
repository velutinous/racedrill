// Target safety. Racedrill is for services you run in a test environment, so a
// target must resolve only to loopback or private addresses unless the
// scenario sets target.allowRemote AND the operator names the same host with
// --allow-remote on the command line. The address is resolved once and pinned
// for the whole run, so DNS changes during a run cannot redirect traffic.

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class TargetError extends Error {
  /** @param {string} m */
  constructor(m) { super(m); this.name = 'TargetError'; }
}

/** @param {string} ip */
export function isPrivateAddress(ip) {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === '::1') return true;
    if (x.startsWith('::ffff:')) return isPrivateAddress(x.slice(7));
    return /^f[cd][0-9a-f]{2}:/.test(x) || /^fe[89ab][0-9a-f]:/.test(x);
  }
  return false;
}

/**
 * @typedef {{
 *   url: URL, protocol: 'http:'|'https:', host: string, port: number,
 *   address: string, family: number, basePath: string, remote: boolean,
 *   insecureTls: boolean,
 * }} ResolvedTarget
 */

/**
 * @param {{baseUrl: string, allowRemote?: boolean, insecureTls?: boolean}} target
 * @param {{allowRemote?: string[], lookupFn?: typeof lookup}} [opts]
 * @returns {Promise<ResolvedTarget>}
 */
export async function resolveTarget(target, opts = {}) {
  let url;
  try { url = new URL(target.baseUrl); } catch { throw new TargetError(`target.baseUrl is not a valid URL: ${target.baseUrl}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TargetError('target.baseUrl must use http or https');
  if (url.username || url.password) throw new TargetError('target.baseUrl must not contain credentials; use secrets and headers instead');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const lookupFn = opts.lookupFn ?? lookup;
  /** @type {{address: string, family: number}[]} */
  let addrs;
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try { addrs = await lookupFn(host, { all: true, verbatim: true }); } catch (e) {
      throw new TargetError(`cannot resolve target host ${host}: ${/** @type {NodeJS.ErrnoException} */ (e).code ?? e}`);
    }
  }
  if (!addrs.length) throw new TargetError(`target host ${host} resolved to no addresses`);
  const allPrivate = addrs.every((a) => isPrivateAddress(a.address));
  let remote = false;
  if (!allPrivate) {
    const cliAllowed = (opts.allowRemote ?? []).map((h) => h.toLowerCase()).includes(host.toLowerCase());
    if (!target.allowRemote || !cliAllowed) {
      throw new TargetError(
        `refusing to send traffic to ${host} (${addrs.map((a) => a.address).join(', ')}): it is not a loopback or private address.\n` +
        `Racedrill only targets test environments you control. To target a remote test host you own, set target.allowRemote: true in the scenario ` +
        `AND pass --allow-remote ${host} on the command line.`,
      );
    }
    remote = true;
  }
  if (target.insecureTls && remote) throw new TargetError('target.insecureTls is only allowed for loopback and private targets');
  const pick = addrs.find((a) => a.family === 4) ?? addrs[0];
  return {
    url, protocol: /** @type {'http:'|'https:'} */ (url.protocol), host, port,
    address: pick.address, family: pick.family,
    basePath: url.pathname.replace(/\/$/, ''), remote, insecureTls: !!target.insecureTls,
  };
}
