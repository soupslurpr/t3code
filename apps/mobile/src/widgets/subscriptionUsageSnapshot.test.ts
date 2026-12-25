import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  serverProviderCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import {
  buildSubscriptionUsageSnapshot,
  subscriptionUsageTimeline,
} from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("pools Muse instances sharing a home once and expires its observed windows", () => {
    const muse = provider({
      instanceId: ProviderInstanceId.make("muse-one"),
      driver: ProviderDriverKind.make("muse"),
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-muse-home",
        windows: [
          { ...window, id: "window", label: "Session" },
          { ...window, id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20 },
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([muse, { ...muse, instanceId: ProviderInstanceId.make("muse-two") }]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers).toEqual([
      expect.objectContaining({
        name: "Muse Code",
        detail: "Subscription remaining",
        totalWindows: 2,
        windows: [
          expect.objectContaining({ label: "Session", remaining: 60 }),
          expect.objectContaining({ label: "Weekly", remaining: 80 }),
        ],
      }),
    ]);
    expect(
      subscriptionUsageTimeline(snapshot, now + 10 * 60_000, mSource)[0]?.props.providers[0]
        ?.windows,
    ).toEqual([]);
  });

  it("does not advertise session capacity or an early refill for weekly-blocked Muse accounts", () => {
    const muse = (id: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("muse"),
        auth: { status: "unknown" },
        usageLimits: {
          checkedAt,
          credentialFingerprint: id,
          windows: [
            { ...window, id: "window", label: "Session", usedPercent: 20 },
            {
              ...window,
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent,
              resetsAt: "2026-09-06T12:00:00.000Z",
            },
          ],
        },
      });
    const blocked = muse("blocked", 100);
    const available = muse("available", 20);
    const snapshot = structuredClone(blocked);
    const single = buildSubscriptionUsageSnapshot(presentations([blocked]), deepLink);
    const session = single.providers[0]?.windows.find((row) => row.kind === "session");
    const weekly = single.providers[0]?.windows.find((row) => row.kind === "weekly");
    expect(session?.remaining).toBe(0);
    expect(session?.reset).toBe(weekly?.reset);
    const mixed = buildSubscriptionUsageSnapshot(presentations([blocked, available]), deepLink);
    expect(mixed.providers[0]?.windows.find((row) => row.kind === "session")?.remaining).toBe(40);
    const refreshed = buildSubscriptionUsageSnapshot(
      presentations([muse("blocked", 10), available]),
      deepLink,
    );
    expect(refreshed.providers[0]?.windows.find((row) => row.kind === "session")?.remaining).toBe(
      80,
    );
    expect(blocked).toEqual(snapshot);
  });

  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
});
