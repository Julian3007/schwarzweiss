// The caller's address (from Zahlma). X-Real-IP / X-Forwarded-For are only believed when the request
// comes from a trusted proxy (NPM on the Docker network); anyone else could forge them.
import { isIP } from 'node:net';

const v4 = (ip) => ip.replace(/^::ffff:/, '');
const toInt = (ip) => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;

function inRange(ip, range) {
  const addr = v4(ip);
  if (!range.includes('/')) return addr === v4(range);
  const [net, bits] = range.split('/');
  if (isIP(addr) !== 4 || isIP(net) !== 4) return false;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (toInt(addr) & mask) === (toInt(net) & mask);
}

export function clientAddress(req, trustedProxies = []) {
  const remote = String(req.socket?.remoteAddress || '');
  if (!trustedProxies.some((r) => inRange(remote, r))) return v4(remote);
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (isIP(real)) return v4(real);
  // The last entry is the one the trusted proxy added.
  const last = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).at(-1);
  return isIP(last || '') ? v4(last) : v4(remote);
}

/** The site of a network from networkOf(): the /48 of an IPv6 /64 (one connection often has many /64); IPv4 stays as it is. */
export const siteOf = (network) => (String(network).endsWith('::/64') ? `${String(network).split(':').slice(0, 3).join(':')}::/48` : String(network));

/** What limits count by: an IPv4 address, or the /64 of an IPv6 address (one connection has billions of those). */
export function networkOf(ip) {
  if (isIP(ip) !== 6) return String(ip);
  const [a, b] = ip.split('%')[0].split('::');
  const head = a ? a.split(':') : [];
  const tail = b ? b.split(':') : [];
  const all = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return `${all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':')}::/64`;
}
