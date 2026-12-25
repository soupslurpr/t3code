import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parsePairingUrlFields,
  parseRemotePairingFields,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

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

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
