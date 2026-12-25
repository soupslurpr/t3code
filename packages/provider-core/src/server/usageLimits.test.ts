import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
  usageProbeTime,
  usageReports,
} from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

const providerWithUsage = (usageLimits: ServerProvider["usageLimits"]): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits,
});

describe("applyUsageLimitsUpdate", () => {
  it("preserves the login fingerprint when a live update supplies the first windows", () => {
    const next = applyUsageLimitsUpdate({
      previous: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
        credentialFingerprint: "login-home",
      },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { complete: true, windows: [session, weekly] },
    });
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [session, weekly],
      credentialFingerprint: "login-home",
    });
  });

  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("refreshes unchanged windows after a minute without advancing the original probe", () => {
    const probe = {
      ...published,
      credentialFingerprint: "login-home",
    };
    let previous: ServerProvider["usageLimits"] = probe;
    for (const nextCheckedAt of ["2026-09-03T12:01:00.000Z", "2026-09-03T12:20:00.000Z"]) {
      const next = applyUsageLimitsUpdate({
        previous,
        checkedAt: nextCheckedAt,
        update: { windows: [{ ...session }, { ...weekly }] },
      });
      expect(next).not.toBe(previous);
      expect(next).toEqual({ ...probe, checkedAt: nextCheckedAt });
      const provider = providerWithUsage(next);
      expect(usageProbeTime(provider)).toBe(checkedAt);
      expect(usageReports(provider).map((report) => report.usageLimits)).toEqual([probe]);
      previous = next;
    }
  });

  it("does not advance credit freshness when windows are unchanged after twenty minutes", () => {
    const previous = {
      ...published,
      resetCredits: { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" },
    };
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: "2026-09-03T12:20:00.000Z",
        update: { windows: [{ ...session }, { ...weekly }] },
      }),
    ).toBe(previous);
  });

  it("keeps unchanged windows for invalid, older, or less than a minute newer timestamps", () => {
    for (const [previousCheckedAt, nextCheckedAt] of [
      [checkedAt, "2026-09-03T12:00:59.999Z"],
      [checkedAt, checkedAt],
      [checkedAt, "2026-09-03T11:59:00.000Z"],
      [checkedAt, "invalid"],
      ["invalid", "2026-09-03T12:20:00.000Z"],
    ] as const) {
      const previous = { ...published, checkedAt: previousCheckedAt };
      expect(
        applyUsageLimitsUpdate({
          previous,
          checkedAt: nextCheckedAt,
          update: { windows: [session, weekly] },
        }),
      ).toBe(previous);
    }
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});

describe("complete usage reports", () => {
  it("reports each complete empty reading as a fresh probe and ignores empty partial ticks", () => {
    const metadata = {
      credentialFingerprint: "login-home",
      resetCredits: { availableCount: 1 },
      zeroSpendCap: true as const,
    };
    let previous: ServerProvider["usageLimits"] = { ...published, ...metadata };
    expect(applyUsageLimitsUpdate({ previous, checkedAt, update: { windows: [] } })).toBe(previous);
    for (const at of ["2026-09-03T12:00:05.000Z", "2026-09-03T12:00:06.000Z"]) {
      previous = applyUsageLimitsUpdate({
        previous,
        checkedAt: at,
        update: { complete: true, windows: [] },
      });
      const reports = usageReports(providerWithUsage(previous));
      expect(reports.map((report) => report.usageLimits)).toEqual([
        { checkedAt: at, windows: [], ...metadata },
      ]);
    }
  });
  it("only a complete report supersedes a failed or unsupported probe with unchanged windows", () => {
    for (const reason of ["probeFailed", "unsupported"] as const) {
      const windows = reason === "unsupported" ? [] : [session, weekly];
      const previous = { checkedAt, windows, unavailable: { reason } };
      expect(applyUsageLimitsUpdate({ previous, checkedAt, update: { windows } })).toBe(previous);
      expect(
        applyUsageLimitsUpdate({ previous, checkedAt, update: { complete: true, windows } }),
      ).toEqual({ checkedAt, windows });
    }
  });
  it("replaces stale windows and fields only when the report is complete", () => {
    const { resetsAt: _reset, ...currentSession } = session;
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { complete: true, windows: [currentSession] },
      }),
    ).toEqual({ checkedAt, windows: [currentSession] });
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [currentSession] },
      }),
    ).toBe(published);
  });
});
