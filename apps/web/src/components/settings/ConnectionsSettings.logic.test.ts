import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveCurrentOriginPairingUrl,
  parsePairingUrlFields,
  parseRemotePairingFields,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["t3code://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("pairing input", () => {
  const baseUrl = "https://app.t3.codes";
  it.each([
    "http://127.0.0.1:3775/pair#token=complete-token",
    "http://127.0.0.1:3775/pair?token=complete-token",
    "https://app.t3.codes/pair?host=http%3A%2F%2F127.0.0.1%3A3775#token=complete-token",
  ])("extracts the complete token on blur or direct submission: %s", (host) => {
    const expected = { host: "http://127.0.0.1:3775", pairingCode: "complete-token" };
    expect(parsePairingUrlFields(host, baseUrl)).toEqual(expected);
    expect(parseRemotePairingFields({ host, pairingCode: "" }, undefined, baseUrl)).toEqual(
      expected,
    );
  });

  it("accepts a scheme-less URL without requiring blur before submission", () => {
    expect(
      parseRemotePairingFields(
        { host: " backend.example.com/pair#token=complete-token ", pairingCode: "" },
        undefined,
        baseUrl,
      ),
    ).toEqual({ host: "https://backend.example.com", pairingCode: "complete-token" });
  });

  it.each(["", "backend.example.com", "https://backend.example.com/pair#token=", "https://["])(
    "does not extract incomplete URL fields on blur: %s",
    (host) => {
      expect(parsePairingUrlFields(host, baseUrl)).toBeNull();
    },
  );

  it("preserves a separately entered code when the host contains no token", () => {
    expect(
      parseRemotePairingFields(
        { host: " backend.example.com ", pairingCode: " full-code " },
        undefined,
        baseUrl,
      ),
    ).toEqual({ host: "backend.example.com", pairingCode: "full-code" });
  });

  it("prefers the full token in the submitted URL over a previously extracted code", () => {
    expect(
      parseRemotePairingFields(
        { host: "backend.example.com/pair#token=first-rest", pairingCode: "first" },
        undefined,
        baseUrl,
      ),
    ).toEqual({ host: "https://backend.example.com", pairingCode: "first-rest" });
  });

  it("requires both fields when the host is not a pairing URL", () => {
    expect(() =>
      parseRemotePairingFields({ host: "", pairingCode: "token" }, undefined, baseUrl),
    ).toThrow("Enter a backend host.");
    expect(() =>
      parseRemotePairingFields(
        { host: "backend.example.com", pairingCode: "" },
        undefined,
        baseUrl,
      ),
    ).toThrow("Enter a pairing code.");
  });
});
