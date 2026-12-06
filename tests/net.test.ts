import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSafeUrl, guardedLookup, isBlockedAddress, safeFetch } from "../src/batch/net";

describe("network guard (SSRF)", () => {
  it("blocks internal, loopback, link-local/metadata and mapped addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00:ec2::254", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254"]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946", "::ffff:8.8.8.8"]) expect(isBlockedAddress(a), a).toBe(false);
  });

  it("allows only https URLs without credentials, odd ports or internal hosts", () => {
    expect(assertSafeUrl("https://example.com/feed").hostname).toBe("example.com");
    for (const u of ["http://example.com/feed", "file:///etc/passwd", "ftp://example.com", "https://user:pw@example.com/", "https://localhost/", "https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/latest/meta-data", "https://example.com:8443/", "not a url"]) {
      expect(() => assertSafeUrl(u), u).toThrow();
    }
  });

  it("rejects hostnames that resolve to internal addresses (checked at connect time)", async () => {
    const lookup = guardedLookup((_h, _o, cb) => cb(null, [{ address: "169.254.169.254", family: 4 }]));
    await new Promise<void>((resolve) =>
      lookup("evil.example", { all: true }, (err) => {
        expect(String(err)).toMatch(/not allowed/);
        resolve();
      }),
    );
  });

  describe("with a local test server", () => {
    let server: Server;
    let base: string;
    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url === "/ok") return res.end("<rss/>");
        if (req.url === "/headers") return res.end(JSON.stringify({ authorization: req.headers.authorization ?? null }));
        if (req.url === "/big") return res.end("x".repeat(5000));
        if (req.url === "/etag") {
          if (req.headers["if-none-match"] === '"v1"') return res.writeHead(304, { etag: '"v1"' }).end();
          return res.writeHead(200, { etag: '"v1"', "last-modified": "Sat, 21 Nov 2026 00:00:00 GMT", "content-type": "application/xml" }).end("<rss/>");
        }
        if (req.url === "/slow") return setTimeout(() => res.end("late"), 2000);
        if (req.url === "/to-metadata") {
          res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data/" });
          return res.end();
        }
        if (req.url === "/to-http") {
          res.writeHead(301, { location: "http://example.com/feed" });
          return res.end();
        }
        if (req.url === "/loop") {
          res.writeHead(302, { location: "/loop" });
          return res.end();
        }
        res.writeHead(500).end();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    // テストサーバーは http://127.0.0.1（IP 直指定のため名前解決は行われない）。本番は https のみ・既定の guardedLookup
    const opts = (o: object = {}) => ({
      timeoutMs: 500,
      maxBytes: 1000,
      maxRedirects: 2,
      userAgent: "test",
      insecureAllowHttpForTest: true,
      lookup: guardedLookup((_h, _o, cb) => cb(null, [{ address: "93.184.216.34", family: 4 }])),
      ...o,
    });

    it("fetches, enforces size and timeout limits, and validates redirect targets", async () => {
      expect(new TextDecoder().decode((await safeFetch(`${base}/ok`, opts())).body)).toBe("<rss/>");
      await expect(safeFetch(`${base}/big`, opts())).rejects.toThrow(/too large/);
      await expect(safeFetch(`${base}/slow`, opts())).rejects.toThrow(/timeout/);
      await expect(safeFetch(`${base}/to-metadata`, opts())).rejects.toThrow(/not allowed/);
      await expect(safeFetch(`${base}/loop`, opts())).rejects.toThrow(/too many redirects/);
      await expect(safeFetch(`${base}/missing`, opts())).rejects.toThrow(/HTTP 500/);
    });

    it("sends extra request headers (e.g. Authorization) and does not follow redirects when maxRedirects is 0", async () => {
      const res = await safeFetch(`${base}/headers`, opts({ headers: { authorization: "Bearer test" } }));
      expect(JSON.parse(new TextDecoder().decode(res.body))).toEqual({ authorization: "Bearer test" });
      await expect(safeFetch(`${base}/loop`, opts({ maxRedirects: 0 }))).rejects.toThrow(/too many redirects/);
    });

    it("sends conditional GET headers and accepts 304 only for conditional requests", async () => {
      const first = await safeFetch(`${base}/etag`, opts());
      expect(first).toMatchObject({ status: 200, etag: '"v1"', lastModified: "Sat, 21 Nov 2026 00:00:00 GMT" });
      const second = await safeFetch(`${base}/etag`, opts({ ifNoneMatch: '"v1"' }));
      expect(second).toMatchObject({ status: 304, etag: '"v1"' });
      expect(second.body.length).toBe(0);
    });

    it("blocks the connection when the resolved address is internal", async () => {
      const internal = guardedLookup((_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]));
      await expect(safeFetch(`http://feed.example:${new URL(base).port}/ok`, opts({ lookup: internal }))).rejects.toThrow(/not allowed/);
    });
  });
});
