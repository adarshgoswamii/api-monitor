import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const nonPublic = new BlockList();
for (const [subnet, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
]) nonPublic.addSubnet(subnet, bits, "ipv4");
for (const [subnet, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  nonPublic.addSubnet(subnet, bits, "ipv6");
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const redirects = new Set([301, 302, 303, 307, 308]);
// Try alternate vetted DNS answers only for transport-level connection failures.
// An HTTP response (even 5xx) or a certificate failure is still a meaningful result.
const retryableConnectionErrors = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EADDRNOTAVAIL", "EPIPE",
]);
const maxAddressesPerHop = 3;

export class InputError extends Error {}

export function validateUrl(value, allowedHosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new InputError("Enter a valid HTTPS URL.");
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      url.hash || url.search || !dnsName.test(url.hostname) || !allowedHosts.has(url.hostname) ||
      url.href.length > 1024) {
    throw new InputError("Use HTTPS on an approved hostname with no custom port, credentials, query, or fragment.");
  }
  return url;
}

function isPublic(address) {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, "ipv4");
  return family === 6 && !address.includes("%") && globalIPv6.check(address, "ipv6") &&
    !nonPublic.check(address, "ipv6");
}

async function resolvePublic(host, signal) {
  const records = await lookup(host, { all: true, signal });
  signal.throwIfAborted();
  return records;
}

function readStatus(url, address, signal) {
  return new Promise((resolve, reject) => {
    const probe = request(url, {
      method: "HEAD",
      agent: false,
      signal,
      family: address.family,
      autoSelectFamily: false,
      // Use the vetted address while preserving the TLS hostname and certificate checks.
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
    }, response => {
      resolve({ status: response.statusCode, location: response.headers.location });
      response.destroy();
    });
    probe.on("error", reject);
    probe.end();
  });
}

function abortable(operation, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    if (signal.aborted) cancel();
  });
}

async function readWithFailover(url, addresses, signal, timeoutMs, start, send) {
  const unique = new Map(addresses.map(record => [record.address, record]));
  const ordered = [...unique.values()];
  // Keep the resolver's first choice, but leave room for a working network
  // family when the preferred one has several unreachable addresses.
  const alternate = ordered.findIndex(record => record.family !== ordered[0].family);
  if (alternate > 1) ordered.splice(1, 0, ordered.splice(alternate, 1)[0]);
  const candidates = ordered.slice(0, maxAddressesPerHop);
  for (let index = 0; index < candidates.length; index++) {
    signal.throwIfAborted();
    const remaining = candidates.length - index;
    // Reserve part of the shared deadline for another DNS answer if this one stalls.
    // The last attempt receives the remainder; redirects never reset the deadline.
    const attemptTimeout = remaining > 1
      ? AbortSignal.timeout(Math.max(1, Math.floor((timeoutMs - (performance.now() - start)) / remaining)))
      : null;
    const attemptSignal = attemptTimeout ? AbortSignal.any([signal, attemptTimeout]) : signal;
    try {
      return await abortable(send(url, candidates[index], attemptSignal), attemptSignal);
    } catch (error) {
      signal.throwIfAborted();
      if (remaining === 1 || (!attemptTimeout?.aborted && !retryableConnectionErrors.has(error?.code))) {
        throw error;
      }
    }
  }
}

export async function probeEndpoint(value, {
  allowedHosts, timeoutMs, resolve = resolvePublic, send = readStatus,
}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const start = performance.now();
  let url;
  let status = null;
  let failure = null;
  try {
    url = validateUrl(value, allowedHosts);
    const visited = new Set();
    for (let hop = 0; ; hop++) {
      if (visited.has(url.href)) {
        failure = "Redirect loop detected.";
        break;
      }
      visited.add(url.href);
      const addresses = await abortable(resolve(url.hostname, signal), signal);
      if (!addresses.length || addresses.some(record => !isPublic(record.address) || record.family !== isIP(record.address))) {
        failure = "DNS returned a restricted address.";
        break;
      }
      const response = await readWithFailover(url, addresses, signal, timeoutMs, start, send);
      if (redirects.has(response.status) && response.location) {
        if (hop === 3) {
          failure = "Redirect limit reached.";
          break;
        }
        try {
          url = validateUrl(new URL(response.location, url).href, allowedHosts);
        } catch {
          failure = "Redirect destination was blocked.";
          break;
        }
        continue;
      }
      status = response.status;
      if (status < 200 || status >= 300) failure = `HTTP ${status}.`;
      break;
    }
  } catch {
    failure = signal.aborted ? "Request timed out." : "DNS, connection, or TLS failure.";
  }
  return { status, failure, latencyMs: Math.round(performance.now() - start) };
}
