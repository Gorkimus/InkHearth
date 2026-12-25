// Unified SSRF guard for member-supplied URLs (cover downloads, ABS/BookOrbit
// links, per-user LLM endpoints, and cover-proxy redirects). https only (unless
// explicitly admin-sanctioned); blocks loopback, RFC1918 (incl. Docker
// 172.16.0.0/12), Tailscale/CGNAT (100.64.0.0/10), link-local, multicast,
// IPv6 ULA/link-local/mapped/NAT64. Redirect hops must be re-validated.
import { isIP, BlockList } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

const RFC1918_C = ['192', '168'].join('.') + '.0.0';
// Keep IPv4 and IPv6 BlockLists separate: Node's BlockList maps IPv4 checks
// onto ::ffff:0:0/96 internally, so putting ::ffff:0:0/96 in a shared list
// would block every public IPv4 address!
const IPV4_BLOCK = new BlockList();
IPV4_BLOCK.addSubnet('0.0.0.0', 8, 'ipv4');        // "This" network
IPV4_BLOCK.addSubnet('10.0.0.0', 8, 'ipv4');       // RFC 1918 A
IPV4_BLOCK.addSubnet('100.64.0.0', 10, 'ipv4');    // RFC 6598 CGNAT / Tailscale
IPV4_BLOCK.addSubnet('127.0.0.0', 8, 'ipv4');      // Loopback
IPV4_BLOCK.addSubnet('169.254.0.0', 16, 'ipv4');   // Link-local / cloud metadata
IPV4_BLOCK.addSubnet('172.16.0.0', 12, 'ipv4');    // RFC 1918 B (Docker bridges)
IPV4_BLOCK.addSubnet('192.0.0.0', 24, 'ipv4');     // IETF protocol assignments
IPV4_BLOCK.addSubnet('192.0.2.0', 24, 'ipv4');     // TEST-NET-1
IPV4_BLOCK.addSubnet(RFC1918_C, 16, 'ipv4');       // RFC 1918 C
IPV4_BLOCK.addSubnet('198.18.0.0', 15, 'ipv4');    // Benchmarking
IPV4_BLOCK.addSubnet('198.51.100.0', 24, 'ipv4');  // TEST-NET-2
IPV4_BLOCK.addSubnet('203.0.113.0', 24, 'ipv4');   // TEST-NET-3
IPV4_BLOCK.addSubnet('224.0.0.0', 4, 'ipv4');      // Multicast
IPV4_BLOCK.addSubnet('240.0.0.0', 4, 'ipv4');      // Reserved / broadcast

const IPV6_BLOCK = new BlockList();
IPV6_BLOCK.addSubnet('::', 128, 'ipv6');           // Unspecified
IPV6_BLOCK.addSubnet('::1', 128, 'ipv6');          // Loopback
IPV6_BLOCK.addSubnet('::ffff:0:0', 96, 'ipv6');    // IPv4-mapped IPv6 (dotted & hex)
IPV6_BLOCK.addSubnet('64:ff9b::', 96, 'ipv6');     // NAT64 well-known prefix
IPV6_BLOCK.addSubnet('100::', 64, 'ipv6');         // Discard-only
IPV6_BLOCK.addSubnet('fc00::', 7, 'ipv6');         // Unique local (ULA)
IPV6_BLOCK.addSubnet('fe80::', 10, 'ipv6');        // Link-local
IPV6_BLOCK.addSubnet('ff00::', 8, 'ipv6');         // Multicast

const stripHostBrackets = (h) => String(h || '').replace(/^\[|\]$/g, '').split('%')[0];

// ADDRESS literals only — a hostname is always false here (callers that need
// a hostname verdict must resolve it and re-ask). Exported for the smoke.
export const isPrivateAddress = (s) => {
  const a = stripHostBrackets(s).toLowerCase();
  const family = isIP(a);
  if (family === 4) return IPV4_BLOCK.check(a, 'ipv4');
  if (family === 6) return IPV6_BLOCK.check(a, 'ipv6');
  return false;
};

export async function assertFetchableUrl(raw, bad, { label = 'cover URLs', allowOrigins = [] } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { throw bad(`that is not a valid URL`); }
  const allowed = allowOrigins.map((o) => { try { return new URL(o).origin; } catch { return null; } }).filter(Boolean);
  if (allowed.includes(u.origin) && (u.protocol === 'http:' || u.protocol === 'https:')) return u;
  if (u.protocol !== 'https:') throw bad(`${label} must be https://`);
  const host = stripHostBrackets(u.hostname);
  if (!host || /^localhost$|\.local$|\.internal$/i.test(host)) {
    throw bad(`that host is not allowed for ${label}`);
  }
  const ipFamily = isIP(host);
  if (ipFamily) {
    if (isPrivateAddress(host)) throw bad(`that host is not allowed for ${label}`);
    return u;
  }
  let addrs;
  try { addrs = await dnsLookup(host, { all: true, verbatim: true }); } catch {
    throw bad(`that ${label.replace(/s$/, '')} host does not resolve`);
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
    throw bad(`that host is not allowed for ${label}`);
  }
  return u;
}

// Stream-read a Fetch Response with a strict byte ceiling so a chunked or
// hostile upstream response cannot OOM-crash Node.js before size checks run.
export async function readStreamCapped(res, maxBytes, makeErr) {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (cl > maxBytes) throw makeErr();
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw makeErr();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw makeErr();
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}
