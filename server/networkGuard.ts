import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateOrReservedIp } from './footageProviders.ts';

export type OutboundFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

function stripBracketsAndZone(hostname: string): string {
  const withoutBrackets = hostname.replace(/^\[/, '').replace(/\]$/, '');
  const zoneIdx = withoutBrackets.indexOf('%');
  return zoneIdx >= 0 ? withoutBrackets.slice(0, zoneIdx) : withoutBrackets;
}

function isBlockedHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (!lower) return true;
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.arpa')
  ) {
    return true;
  }
  return false;
}

export async function validateSafeOutboundUrl(
  rawUrl: string,
  options?: {
    requireHttps?: boolean;
    skipDnsCheck?: boolean;
    dnsLookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  }
): Promise<URL> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('External URL is required.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid external URL blocked: ${trimmed.slice(0, 80)}`);
  }

  const allowedProtocols = options?.requireHttps ? ['https:'] : ['https:', 'http:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Unsupported URL scheme (${parsed.protocol}). Only ${allowedProtocols.join(' / ')} external URLs are permitted.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are not permitted.');
  }

  const rawHost = stripBracketsAndZone(parsed.hostname.toLowerCase());
  if (isBlockedHostname(rawHost)) {
    throw new Error(`Blocked internal or local hostname: ${rawHost}`);
  }

  if (net.isIP(rawHost)) {
    if (isPrivateOrReservedIp(rawHost)) {
      throw new Error(`Blocked private, loopback, or cloud-metadata IP address: ${rawHost}`);
    }
    return parsed;
  }

  if (!options?.skipDnsCheck) {
    const lookupFn =
      options?.dnsLookupFn || ((host: string) => dns.lookup(host, { all: true }));
    const resolved = await lookupFn(rawHost).catch(() => []);
    if (!resolved.length) {
      throw new Error(`Could not safely resolve external host: ${rawHost}`);
    }
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error(
          `Blocked private, loopback, or cloud-metadata destination resolved for ${rawHost}`
        );
      }
    }
  }

  return parsed;
}

function stripSensitiveHeadersForCrossOriginRedirect(
  headersInit: HeadersInit | undefined
): Record<string, string> | undefined {
  if (!headersInit) return undefined;
  const h = new Headers(headersInit);
  for (const key of ['authorization', 'xi-api-key', 'x-api-key', 'cookie', 'x-owner-unlock-token']) {
    h.delete(key);
  }
  const out: Record<string, string> = {};
  h.forEach((val, key) => {
    out[key] = val;
  });
  return out;
}

export async function safeOutboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options?: {
    requireHttps?: boolean;
    maxRedirects?: number;
    timeoutMs?: number;
    skipDnsCheck?: boolean;
    fetchFn?: OutboundFetchLike;
    dnsLookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  }
): Promise<Response> {
  const fetcher = options?.fetchFn || (globalThis.fetch as OutboundFetchLike);
  const maxRedirects = options?.maxRedirects ?? 3;
  const initialParsed = await validateSafeOutboundUrl(rawUrl, {
    requireHttps: options?.requireHttps,
    skipDnsCheck: options?.skipDnsCheck,
    dnsLookupFn: options?.dnsLookupFn,
  });

  let currentUrl = initialParsed.toString();
  let currentInit: RequestInit = { ...init };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const hopParsed = await validateSafeOutboundUrl(currentUrl, {
      requireHttps: options?.requireHttps,
      skipDnsCheck: options?.skipDnsCheck,
      dnsLookupFn: options?.dnsLookupFn,
    });

    const resp = await fetcher(hopParsed.toString(), {
      ...currentInit,
      redirect: 'manual',
      signal: currentInit.signal || AbortSignal.timeout(options?.timeoutMs ?? 15000),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${resp.status}) missing Location header.`);
      }
      const nextUrl = new URL(location, hopParsed).toString();
      const nextOrigin = new URL(nextUrl).origin;
      if (nextOrigin !== hopParsed.origin) {
        currentInit = {
          ...currentInit,
          headers: stripSensitiveHeadersForCrossOriginRedirect(currentInit.headers),
        };
      }
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        currentInit.method = 'GET';
        delete currentInit.body;
      }
      currentUrl = nextUrl;
      continue;
    }

    return resp;
  }

  throw new Error('Blocked request after exceeding maximum safe redirect hops.');
}
