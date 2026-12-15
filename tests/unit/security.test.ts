import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { clientIpInfo } from "@/lib/http";
import { openValue, sealValue } from "@/lib/secrets";

const req = (h: Record<string, string>) => new Request("https://kept.test/x", { headers: h });

describe("client IP derivation", () => {
  afterEach(() => {
    delete process.env.KEPT_EDGE_TOKEN_SHA256;
    delete process.env.KEPT_EDGE_STRICT;
  });

  it("never trusts the client-written left-most X-Forwarded-For entry", () => {
    expect(clientIpInfo(req({ "x-forwarded-for": "6.6.6.6, 10.0.0.1" })).ip).toBe("10.0.0.1");
    expect(clientIpInfo(req({ "x-forwarded-for": "6.6.6.6", "x-real-ip": "203.0.113.9" }))).toEqual({ ip: "203.0.113.9", source: "real-ip" });
  });

  it("trusts the edge client IP only with the edge token once strict", () => {
    process.env.KEPT_EDGE_TOKEN_SHA256 = createHash("sha256").update("edge-secret").digest("hex");
    process.env.KEPT_EDGE_STRICT = "1";
    const base = { "x-real-ip": "198.51.100.7", "x-nf-client-connection-ip": "203.0.113.50" };
    expect(clientIpInfo(req({ ...base, "x-kept-edge": "edge-secret" }))).toEqual({ ip: "203.0.113.50", source: "edge" });
    expect(clientIpInfo(req({ ...base, "x-kept-edge": "wrong" }))).toEqual({ ip: "198.51.100.7", source: "real-ip" });
    expect(clientIpInfo(req(base))).toEqual({ ip: "198.51.100.7", source: "real-ip" });
  });

  it("accepts the unproven edge header before the edge is configured", () => {
    expect(clientIpInfo(req({ "x-real-ip": "198.51.100.7", "x-nf-client-connection-ip": "203.0.113.50" }))).toEqual({ ip: "203.0.113.50", source: "edge-unverified" });
  });
});

describe("secrets at rest", () => {
  afterEach(() => delete process.env.KEPT_SECRETS_KEK);

  it("passes values through without a KEK", () => {
    expect(sealValue("abc")).toBe("abc");
    expect(openValue("abc")).toBe("abc");
  });

  it("encrypts and authenticates with a KEK", () => {
    process.env.KEPT_SECRETS_KEK = "11".repeat(32);
    const sealed = sealValue("0xsecret");
    expect(sealed.startsWith("enc:v1:")).toBe(true);
    expect(sealed).not.toContain("0xsecret");
    expect(openValue(sealed)).toBe("0xsecret");
    const tampered = sealed.slice(0, -2) + (sealed.endsWith("00") ? "11" : "00");
    expect(() => openValue(tampered)).toThrow();
    process.env.KEPT_SECRETS_KEK = "22".repeat(32);
    expect(() => openValue(sealed)).toThrow();
    delete process.env.KEPT_SECRETS_KEK;
    expect(() => openValue(sealed)).toThrow(/KEPT_SECRETS_KEK/);
  });
});

describe("rate-limit identity", () => {
  it("keys IPv6 on its /64, so rotating addresses inside a prefix does not reset limits", async () => {
    const { rateLimitIdentity } = await import("@/lib/http");
    expect(rateLimitIdentity("2001:db8:abcd:12:1::1")).toBe("2001:db8:abcd:12::/64");
    expect(rateLimitIdentity("2001:db8:abcd:12:ffff:ffff:ffff:ffff")).toBe("2001:db8:abcd:12::/64");
    expect(rateLimitIdentity("2001:0DB8:0000:0012::5")).toBe("2001:db8:0:12::/64");
    expect(rateLimitIdentity("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIdentity("[2001:db8::1]")).toBe("2001:db8:0:0::/64");
    expect(rateLimitIdentity("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitIdentity("203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitIdentity("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });
});

describe("redirect targets", () => {
  it("accepts only paths on this site", async () => {
    const { safeRedirectPath } = await import("@/lib/http");
    expect(safeRedirectPath("/admin/extractions/kx_1?x=1", "/admin")).toBe("/admin/extractions/kx_1?x=1");
    for (const bad of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "https://evil.example", "javascript:alert(1)", "evil", ""])
      expect(safeRedirectPath(bad, "/admin"), bad).toBe("/admin");
  });
});

describe("request bodies", () => {
  it("refuses bodies over the cap, declared or streamed", async () => {
    const { readCapped } = await import("@/lib/http");
    await expect(readCapped(new Request("https://k/x", { method: "POST", headers: { "content-length": "999999" }, body: "x" }), 1024)).rejects.toMatchObject({ status: 413 });
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(512)); c.close(); } });
    await expect(readCapped(new Request("https://k/x", { method: "POST", body: stream, duplex: "half" } as RequestInit), 1024)).rejects.toMatchObject({ status: 413 });
    expect(await readCapped(new Request("https://k/x", { method: "POST", body: "hello" }), 1024)).toBe("hello");
  });
});

describe("unverified edge header (audit S1)", () => {
  afterEach(() => {
    delete process.env.KEPT_EDGE_TOKEN_SHA256;
    delete process.env.KEPT_EDGE_STRICT;
  });

  it("also keys limits on the connecting address while the edge header is unproven", async () => {
    const { peerIdentity } = await import("@/lib/http");
    // A direct caller claims a fresh client IP each time; the connecting address stays the same.
    expect(peerIdentity(req({ "x-real-ip": "198.51.100.7", "x-nf-client-connection-ip": "203.0.113.1" }))).toBe("198.51.100.7");
    expect(peerIdentity(req({ "x-forwarded-for": "6.6.6.6, 198.51.100.8", "x-nf-client-connection-ip": "203.0.113.2" }))).toBe("198.51.100.8");
    expect(peerIdentity(req({ "x-real-ip": "2001:db8:1:2::9", "x-nf-client-connection-ip": "203.0.113.3" }))).toBe("2001:db8:1:2::/64");
    // No second bucket when the client IP is already the connecting address or is proved by the edge.
    expect(peerIdentity(req({ "x-real-ip": "198.51.100.7" }))).toBeNull();
    process.env.KEPT_EDGE_TOKEN_SHA256 = createHash("sha256").update("edge-secret").digest("hex");
    expect(peerIdentity(req({ "x-real-ip": "198.51.100.7", "x-nf-client-connection-ip": "203.0.113.1", "x-kept-edge": "edge-secret" }))).toBeNull();
    process.env.KEPT_EDGE_STRICT = "1";
    expect(peerIdentity(req({ "x-real-ip": "198.51.100.7", "x-nf-client-connection-ip": "203.0.113.1" }))).toBeNull();
  });

  it("reads the edge token hash from KEPT_EDGE_TOKEN_SHA256, falling back to the committed one when empty or malformed", async () => {
    const { edgeTokenSha256 } = await import("@/lib/http");
    const committed = edgeTokenSha256();
    expect(committed).toMatch(/^[0-9a-f]{64}$/);
    process.env.KEPT_EDGE_TOKEN_SHA256 = "";
    expect(edgeTokenSha256()).toBe(committed);
    process.env.KEPT_EDGE_TOKEN_SHA256 = "not-hex";
    expect(edgeTokenSha256()).toBe(committed);
    const rotated = createHash("sha256").update("rotated").digest("hex");
    process.env.KEPT_EDGE_TOKEN_SHA256 = ` ${rotated.toUpperCase()} `;
    expect(edgeTokenSha256()).toBe(rotated);
    expect(clientIpInfo(req({ "x-nf-client-connection-ip": "203.0.113.5", "x-kept-edge": "rotated" })).source).toBe("edge");
  });
});

describe("sign-in under a distributed attack (audit S2)", () => {
  it("slows rather than closes sign-in once the deployment-wide budget is spent", async () => {
    const { pressureDelayMs } = await import("@/lib/auth");
    expect(pressureDelayMs(300)).toBe(0);
    expect(pressureDelayMs(301)).toBe(1000);
    expect(pressureDelayMs(400)).toBe(1000);
    expect(pressureDelayMs(401)).toBe(2000);
    expect(pressureDelayMs(10_000)).toBe(10_000);
  });
});

describe("visitor-supplied preview tokens (audit S3)", () => {
  it("treats any token other than the page's as the visitor's", async () => {
    const { isVisitorToken } = await import("@/services/preview");
    const page = "0x1111111111111111111111111111111111111111";
    expect(isVisitorToken(page, page.toUpperCase().replace("0X", "0x"))).toBe(false);
    expect(isVisitorToken(page, null)).toBe(false);
    expect(isVisitorToken(page, "0x2222222222222222222222222222222222222222")).toBe(true);
    expect(isVisitorToken(null, page)).toBe(true);
  });
});

describe("preview readiness", () => {
  it("never shows Ready to check with a blocking flag, with or without a detail suffix", async () => {
    const { hasBlockingFlag } = await import("@/services/previews");
    for (const f of ["UNIT_MISMATCH", "THIRD_PARTY_ADDRESS", "ADDRESS_FROM_CONTEXT", "NUMBER_FROM_CONTEXT", "ADJACENT_INJECTION", "INVALID_AMOUNT", "UNIT_MISMATCH: 15% of supply"])
      expect(hasBlockingFlag(["DERIVED_VALUE", f]), f).toBe(true);
    expect(hasBlockingFlag(["SOURCE_TRUNCATED", "DERIVED_VALUE"])).toBe(false);
    expect(hasBlockingFlag(["UNIT_MISMATCHED"])).toBe(false);
  });

  it("caps anonymous previews deployment-wide, defaulting when TRYIT_GLOBAL_PER_HOUR is empty", async () => {
    const { tryitGlobalPerHour, TRYIT_GLOBAL_PER_HOUR_DEFAULT } = await import("@/services/preview");
    for (const v of [undefined, "", " ", "abc", "0", "-3", "1.5"]) {
      if (v === undefined) delete process.env.TRYIT_GLOBAL_PER_HOUR;
      else process.env.TRYIT_GLOBAL_PER_HOUR = v;
      expect(tryitGlobalPerHour(), String(v)).toBe(TRYIT_GLOBAL_PER_HOUR_DEFAULT);
    }
    process.env.TRYIT_GLOBAL_PER_HOUR = "12";
    expect(tryitGlobalPerHour()).toBe(12);
    delete process.env.TRYIT_GLOBAL_PER_HOUR;
  });
});
