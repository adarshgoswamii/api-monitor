import { test } from "node:test";
import assert from "node:assert/strict";
import { probeEndpoint, validateUrl } from "../probe.mjs";

const allowedHosts = new Set(["status.example.com", "cdn.example.com"]);
const url = "https://status.example.com/health";
const records = [{ address: "93.184.216.34", family: 4 }];
const options = { allowedHosts, timeoutMs: 250, resolve: async () => records };

test("accepts only explicit approved HTTPS origins and safe URL components", () => {
  assert.equal(validateUrl(url, allowedHosts).href, url);
  for (const target of [
    "https://unapproved.example.com/", "https://status.example.com:8443/", "http://status.example.com/",
    "https://user:password@status.example.com/", "https://status.example.com/?token=value",
    "https://status.example.com/#internal", "https://127.0.0.1/", "https://[::1]/", "https://2130706433/",
  ]) assert.throws(() => validateUrl(target, allowedHosts));
});

test("rejects private, metadata, mapped and mixed DNS answers before making a request", async () => {
  for (const address of [
    "10.41.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "::1", "::ffff:169.254.169.254", "fc00::1", "fe80::1", "2002::1",
  ]) {
    let requests = 0;
    const result = await probeEndpoint(url, {
      ...options,
      resolve: async () => [...records, { address, family: address.includes(":") ? 6 : 4 }],
      send: async () => { requests++; throw new Error("Unexpected request"); },
    });
    assert.equal(result.failure, "DNS returned a restricted address.", address);
    assert.equal(requests, 0);
  }
});

test("follows only approved redirects and passes the validated address to the transport", async () => {
  const log = [];
  const result = await probeEndpoint(url, {
    ...options,
    send: async (target, address) => {
      log.push([target.hostname, address.address]);
      return target.hostname === "status.example.com"
        ? { status: 302, location: "https://cdn.example.com/ok" }
        : { status: 204 };
    },
  });
  assert.equal(result.status, 204);
  assert.equal(result.failure, null);
  assert.deepEqual(log, [
    ["status.example.com", "93.184.216.34"],
    ["cdn.example.com", "93.184.216.34"],
  ]);
});

test("blocks an unsafe redirect and limits a redirect chain", async () => {
  let requests = 0;
  const result = await probeEndpoint(url, {
    ...options,
    send: async () => {
      requests++;
      return { status: 302, location: "http://169.254.169.254/" };
    },
  });
  assert.equal(result.failure, "Redirect destination was blocked.");
  assert.equal(requests, 1);
  let hops = 0;
  const chain = await probeEndpoint(url, {
    ...options, send: async () => ({ status: 302, location: "/next-" + ++hops }),
  });
  assert.equal(chain.failure, "Redirect limit reached.");
  assert.equal(hops, 4);
});

test("stops a normalized redirect cycle before repeating DNS or transport", async () => {
  let lookups = 0;
  const paths = [];
  const result = await probeEndpoint(url, {
    ...options,
    resolve: async () => { lookups++; return records; },
    send: async target => {
      paths.push(target.pathname);
      return { status: 307, location: paths.length === 1 ? "/other" : "https://STATUS.example.com:443/x/../health" };
    },
  });
  assert.equal(result.failure, "Redirect loop detected.");
  assert.equal(result.status, null);
  assert.equal(lookups, 2);
  assert.deepEqual(paths, ["/health", "/other"]);
});

test("rejects a redirect whose approved hostname resolves to a private address", async () => {
  let requests = 0;
  const result = await probeEndpoint(url, {
    ...options,
    resolve: async host => host === "cdn.example.com" ? [{ address: "127.0.0.1", family: 4 }] : records,
    send: async () => {
      requests++;
      return { status: 302, location: "https://cdn.example.com/blocked" };
    },
  });
  assert.equal(result.failure, "DNS returned a restricted address.");
  assert.equal(requests, 1);
});

test("applies a deadline to DNS resolution", async () => {
  const keepAlive = setTimeout(() => {}, 500);
  try {
    const result = await probeEndpoint(url, {
      ...options, timeoutMs: 20, resolve: async () => new Promise(() => {}),
    });
    assert.equal(result.failure, "Request timed out.");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("reports HTTP failures and hides transport internals", async () => {
  const status = await probeEndpoint(url, { ...options, send: async () => ({ status: 503 }) });
  assert.equal(status.status, 503);
  assert.equal(status.failure, "HTTP 503.");
  const transport = await probeEndpoint(url, {
    ...options, send: async () => { throw new Error("private network diagnostic"); },
  });
  assert.equal(transport.failure, "DNS, connection, or TLS failure.");
});

const alternateRecords = [
  ...records,
  { address: "93.184.216.35", family: 4 },
  { address: "93.184.216.36", family: 4 },
];
const alternates = { ...options, resolve: async () => alternateRecords };

test("falls back to a vetted alternate when the first connection is unreachable", async () => {
  const attempts = [];
  const result = await probeEndpoint(url, {
    ...alternates,
    send: async (target, address) => {
      assert.equal(target.hostname, "status.example.com");
      attempts.push(address.address);
      if (attempts.length === 1) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      return { status: 204 };
    },
  });
  assert.equal(result.failure, null);
  assert.equal(result.status, 204);
  assert.deepEqual(attempts, ["93.184.216.34", "93.184.216.35"]);
});

test("does not retry an HTTP error or a certificate verification failure", async () => {
  for (const send of [
    async () => ({ status: 503 }),
    async () => { throw Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" }); },
  ]) {
    let attempts = 0;
    const result = await probeEndpoint(url, {
      ...alternates, send: (...args) => { attempts++; return send(...args); },
    });
    assert.equal(attempts, 1);
    assert.notEqual(result.failure, null);
  }
});

test("bounds retries and ignores duplicate DNS answers", async () => {
  const attempts = [];
  const result = await probeEndpoint(url, {
    ...options,
    resolve: async () => [...records, ...alternateRecords, { address: "93.184.216.37", family: 4 }],
    send: async (_target, address) => {
      attempts.push(address.address);
      throw Object.assign(new Error("no route"), { code: "ENETUNREACH" });
    },
  });
  assert.equal(result.failure, "DNS, connection, or TLS failure.");
  assert.deepEqual(attempts, alternateRecords.map(record => record.address));
});

test("gives alternate addresses a chance when the first connect stalls", async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  const signals = [];
  try {
    const result = await probeEndpoint(url, {
      ...alternates, timeoutMs: 300,
      send: async (_target, _address, signal) => {
        signals.push(signal);
        if (signals.length === 1) return new Promise(() => {});
        return { status: 200 };
      },
    });
    assert.equal(result.failure, null);
    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("a failing set of alternate connections never gets a fresh global timeout", async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  const signals = [];
  try {
    const result = await probeEndpoint(url, {
      ...alternates, timeoutMs: 90,
      send: async (_target, _address, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    });
    assert.equal(result.failure, "Request timed out.");
    assert.ok(signals.length >= 1 && signals.length <= 3);
    assert.ok(signals.every(signal => signal.aborted));
  } finally {
    clearTimeout(keepAlive);
  }
});

test("keeps a dual-stack fallback inside the retry cap in either DNS order", async () => {
  const ipv6 = [1, 2, 3].map(n => ({ address: `2606:4700:4700::${n}`, family: 6 }));
  for (const [preferred, fallback] of [[ipv6, alternateRecords], [alternateRecords, ipv6]]) {
    const attempts = [];
    const result = await probeEndpoint(url, {
      ...options,
      resolve: async () => [...preferred, ...fallback],
      send: async (_target, record) => {
        attempts.push(record);
        if (record.family === preferred[0].family) throw Object.assign(new Error(), { code: "ENETUNREACH" });
        return { status: 200 };
      },
    });
    assert.equal(result.failure, null);
    assert.deepEqual(attempts, [preferred[0], fallback[0]]);
  }
});
