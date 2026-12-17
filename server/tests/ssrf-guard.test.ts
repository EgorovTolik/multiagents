import { describe, it, expect } from "vitest";
import { isLoopbackIp, isBlockedIp, validateProviderUrl, type SsrfValidateOptions } from "../src/ssrf-guard";

describe("isLoopbackIp", () => {
  it("v4 127/8 и v6 ::1", () => {
    expect(isLoopbackIp("127.0.0.1")).toBe(true);
    expect(isLoopbackIp("127.8.8.8")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("8.8.8.8")).toBe(false);
    expect(isLoopbackIp("2001:4860:4860::8888")).toBe(false);
  });
});

describe("isBlockedIp — SSRF block-list (table-driven)", () => {
  const cases: Array<[string, boolean, string]> = [
    // private v4
    ["10.0.0.5", true, "10/8"],
    ["10.255.255.255", true, "10/8"],
    ["172.16.0.1", true, "172.16/12 (низ)"],
    ["172.31.255.255", true, "172.16/12 (верх)"],
    ["172.15.0.1", false, "до диапазона /12"],
    ["172.32.0.1", false, "после диапазона /12"],
    ["192.168.1.1", true, "192.168/16"],
    ["192.169.1.1", false, "не /16"],
    // link-local + metadata
    ["169.254.169.254", true, "AWS/GCP metadata"],
    ["169.254.1.1", true, "link-local 169.254/16"],
    ["169.253.1.1", false, "не link-local"],
    // прочее v4
    ["127.0.0.1", true, "loopback как «blocked» (разрешается раньше через isLoopbackIp)"],
    ["0.0.0.0", true, "unspecified"],
    ["100.64.0.1", true, "CGNAT 100.64/10"],
    ["100.128.0.1", false, "после CGNAT"],
    ["224.0.0.1", true, "multicast"],
    ["240.0.0.1", true, "reserved"],
    ["8.8.8.8", false, "публичный"],
    ["1.1.1.1", false, "публичный"],
    // v6
    ["::1", false, "loopback (разрешается до вызова blocked)"],
    ["fc00::1", true, "ULA fc00::/7"],
    ["fd12:3456::1", true, "ULA"],
    ["fe80::1", true, "link-local fe80::/10"],
    ["febf::1", true, "fe80::/10 верх"],
    ["fec0::1", true, "fe80::/10 (site-local)"],
    ["2001:4860:4860::8888", false, "публичный v6"],
    ["::", true, "unspecified"],
    // v4-mapped
    ["::ffff:10.0.0.1", true, "mapped private"],
    ["::ffff:169.254.169.254", true, "mapped metadata"],
    ["::ffff:8.8.8.8", false, "mapped публичный"],
  ];
  for (const [ip, expected, label] of cases) {
    it(`${ip} → ${expected ? "BLOCKED" : "allowed"} (${label})`, () => {
      expect(isBlockedIp(ip)).toBe(expected);
    });
  }
});

describe("validateProviderUrl — валидация url провайдеров", () => {
  const publicLookup = async () => [{ address: "93.184.216.34" }];
  const privLookup = async () => [{ address: "192.168.1.10" }];
  const throwLookup: NonNullable<SsrfValidateOptions["lookup"]> = async () => {
    throw new Error("NXDOMAIN");
  };

  it("схема только http/https", async () => {
    expect((await validateProviderUrl("ftp://host.example", { lookup: publicLookup })).ok).toBe(false);
    expect((await validateProviderUrl("file:///etc/passwd", { lookup: publicLookup })).ok).toBe(false);
    expect((await validateProviderUrl("gopher://x", { lookup: publicLookup })).ok).toBe(false);
  });

  it("не-строка / пустая строка / битый url", async () => {
    for (const bad of [undefined, null, 42, "", "   ", "не url"]) {
      expect((await validateProviderUrl(bad, { lookup: publicLookup })).ok, String(bad)).toBe(false);
    }
  });

  it("loopback разрешён (eac-mac-ai localhost:44221!)", async () => {
    expect((await validateProviderUrl("http://localhost:44221")).ok).toBe(true);
    expect((await validateProviderUrl("http://127.0.0.1:44221/v1")).ok).toBe(true);
    expect((await validateProviderUrl("http://[::1]:8080")).ok).toBe(true);
  });

  it("literal private/metadata IP блокируются", async () => {
    const meta = await validateProviderUrl("http://169.254.169.254/latest/meta-data");
    expect(meta.ok).toBe(false);
    expect(meta.reason).toContain("SSRF");
    const lan = await validateProviderUrl("http://192.168.1.1:8080");
    expect(lan.ok).toBe(false);
  });

  it("публичный url (literal IP) — ок", async () => {
    expect((await validateProviderUrl("https://93.184.216.34/v1")).ok).toBe(true);
  });

  it("DNS: приватные адреса → блок; публичные → ок; NXDOMAIN → пропуск", async () => {
    const priv = await validateProviderUrl("http://prov.example.com", { lookup: privLookup });
    expect(priv.ok).toBe(false);
    expect(priv.reason).toContain("SSRF");

    const pub = await validateProviderUrl("http://prov.example.com", { lookup: publicLookup });
    expect(pub.ok).toBe(true);

    // Нерезолвящееся имя пропускаем (провайдер может появиться позже) — documented limitation.
    const nx = await validateProviderUrl("http://prov.example.com", { lookup: throwLookup });
    expect(nx.ok).toBe(true);
  });

  it("credentials в url запрещены", async () => {
    const v = await validateProviderUrl("http://user:***@host.example", { lookup: publicLookup });
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("credentials");
  });

  it("порт вне 1–65535 / битый → отказ", async () => {
    // URL сам не пустит порт > 65535 — это «некорректный url»
    expect((await validateProviderUrl("http://host.example:99999", { lookup: publicLookup })).ok).toBe(false);
    // нестандартный валидный порт — ок
    expect((await validateProviderUrl("http://localhost:44221", { lookup: publicLookup })).ok).toBe(true);
  });
});