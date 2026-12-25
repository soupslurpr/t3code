import type { DesktopBridge, DesktopCliCommandState } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type BootErrorEnvironment,
  bootRecoveryFor,
  buildErrorReport,
  resolveTriageCommand,
} from "./bootError";

const desktopWith = (getState: () => Promise<DesktopCliCommandState>) =>
  ({ cliCommand: { getState } }) as unknown as DesktopBridge;

const notOnPath = (launcherPath: string | null): DesktopCliCommandState => ({
  supported: launcherPath !== null,
  installedPath: null,
  onPath: false,
  launcherPath,
});

describe("resolveTriageCommand", () => {
  it("uses the fork's explicit desktop launcher and gives manual recovery when it is unavailable", async () => {
    const fork = { channel: "soupslurpr", revision: null };
    const state = { ...notOnPath("/opt/test fork/t3"), onPath: true };
    await expect(
      resolveTriageCommand(
        desktopWith(async () => state),
        fork,
      ),
    ).resolves.toBe("'/opt/test fork/t3' triage");
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const bridge of [
      undefined,
      desktopWith(async () => notOnPath(null)),
      desktopWith(() => Promise.reject(new Error("ipc closed"))),
    ]) {
      await expect(resolveTriageCommand(bridge, fork)).resolves.toBeNull();
    }
  });

  it("prefers t3 on PATH, then the desktop launcher", async () => {
    const onPath = { ...notOnPath("/home/me/.t3/bin/t3"), onPath: true };
    await expect(resolveTriageCommand(desktopWith(async () => onPath))).resolves.toBe("t3 triage");
    await expect(
      resolveTriageCommand(desktopWith(async () => notOnPath("/home/me/.t3/bin/t3"))),
    ).resolves.toBe("/home/me/.t3/bin/t3 triage");
  });

  it("in WSL-only mode runs the Windows launcher whatever the distro's PATH says", async () => {
    const launcher = "C:\\Users\\me\\.t3\\bin\\t3.cmd";
    for (const onPath of [false, true]) {
      const state = { ...notOnPath(launcher), onPath, wslDistro: "Ubuntu" };
      await expect(resolveTriageCommand(desktopWith(async () => state))).resolves.toBe(
        `${launcher} triage`,
      );
    }
  });
});

const environment: BootErrorEnvironment = {
  version: "0.1.3-nightly.20261026.3707",
  channel: "nightly",
  surface: "web",
  platform: "MacIntel",
  userAgent: "Test",
  time: "2026-10-26T00:00:00.000Z",
};

describe("buildErrorReport", () => {
  it("identifies the fork and exact revision in startup reports", () => {
    const report = buildErrorReport(new Error("boot failed"), {
      ...environment,
      forkBuild: { channel: "soupslurpr", revision: "a".repeat(40) },
    });
    expect(report).toContain("Repository: soupslurpr/t3code");
    expect(report).toContain("Fork channel: soupslurpr");
    expect(report).toContain(`Fork revision: ${"a".repeat(40)}`);
  });

  it("drops hosts and tokens from URLs in the error", () => {
    const error = new TypeError(
      "Failed to fetch dynamically imported module: http://studio.tail1234.ts.net:3773/assets/a.js?pair=SECRET#token=SECRET",
      {
        cause: new Error(
          "ws://studio.tail1234.ts.net:3773/ws?token=SECRET closed, main-a.js?sig=SECRET",
        ),
      },
    );
    error.stack = `TypeError: ${error.message}\n    at http://studio.tail1234.ts.net:3773/src/main.tsx?t=1:10:5`;
    const report = buildErrorReport(error, environment);
    expect(report).not.toContain("SECRET");
    expect(report).not.toContain("tail1234");
    expect(report).toContain("module: /assets/a.js\n    at /src/main.tsx:10:5");
    expect(report).toContain("Caused by: Error: /ws closed, main-a.js");
    expect(report).toContain("Version: 0.1.3-nightly.20261026.3707");
  });
});

describe("bootRecoveryFor", () => {
  it("routes Linux fork recovery and reports to this fork", () => {
    const recovery = bootRecoveryFor({
      ...environment,
      surface: "desktop",
      platform: "linux",
      forkBuild: { channel: "soupslurpr", revision: null },
    });
    expect(recovery.issueUrl).toBe("https://github.com/soupslurpr/t3code/issues/new");
    expect(recovery.reinstall?.href).toContain(
      "soupslurpr/t3code/blob/main/docs/operations/local-arch-package.md",
    );
    expect(recovery.reinstall?.label).toBe("Open the fork recovery guide");
  });
  it("gives other fork surfaces their manual recovery procedure", () => {
    for (const [surface, platform] of [
      ["desktop", "darwin"],
      ["desktop", "win32"],
      ["web", "Linux x86_64"],
    ] as const) {
      const recovery = bootRecoveryFor({
        ...environment,
        surface,
        platform,
        forkBuild: { channel: "soupslurpr", revision: null },
      });
      expect(recovery.reinstall?.href).toBe(
        "https://github.com/soupslurpr/t3code/blob/main/docs/operations/local-arch-package.md",
      );
      expect(recovery.issueUrl).toBe("https://github.com/soupslurpr/t3code/issues/new");
    }
  });
  it("retains upstream recovery when no fork identity is supplied", () => {
    expect(bootRecoveryFor({ ...environment, surface: "desktop" })).toEqual({
      issueUrl: "https://github.com/pingdotgg/t3code/issues/new",
      reinstall: {
        href: "https://t3.codes/download?channel=nightly",
        label: "Download and reinstall the latest nightly build",
      },
    });
    expect(bootRecoveryFor(environment).reinstall).toBeNull();
  });
});
