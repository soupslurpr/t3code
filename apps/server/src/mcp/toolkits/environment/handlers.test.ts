import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly usageLimitSources?: ReadonlyArray<UsageLimitSourceSnapshot>;
    readonly readOnlyClient?: boolean;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  // Cached usage reads must never refresh: every refresh path dies if a handler calls it.
  const layerProviders =
    overrides.providers === undefined
      ? layerSecrets
      : Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (real) =>
            ProviderRegistry.ProviderRegistry.of({
              ...real,
              getProviders: Effect.succeed(overrides.providers!),
              refresh: () => Effect.die("t3_usage_limits_read must not refresh providers"),
              refreshInstance: () => Effect.die("t3_usage_limits_read must not refresh providers"),
              reloadSecretsAndRefresh: () =>
                Effect.die("t3_usage_limits_read must not refresh providers"),
              rebuildMissingAndRefresh: Effect.die(
                "t3_usage_limits_read must not refresh providers",
              ),
              applySecretAndRefresh: () =>
                Effect.die("t3_usage_limits_read must not refresh providers"),
              refreshAfterUpdate: () =>
                Effect.die("t3_usage_limits_read must not refresh providers"),
              refreshWorkspaceSnapshot: () =>
                Effect.die("t3_usage_limits_read must not refresh providers"),
              refreshModelCatalog: Effect.die("t3_usage_limits_read must not refresh providers"),
              refreshUsageLimits: () =>
                Effect.die("t3_usage_limits_read must not refresh providers"),
            }),
          ),
        ).pipe(Layer.provideMerge(layerSecrets));
  const layerSignIn = Layer.merge(
    layerProviders,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerProviders),
    ),
  );
  const layerUsageLimitSources = Layer.effect(
    UsageLimitSources.UsageLimitSources,
    Effect.map(UsageLimitSources.UsageLimitSources, (real) =>
      UsageLimitSources.UsageLimitSources.of({
        ...real,
        current: Effect.succeed(overrides.usageLimitSources ?? []),
        refresh: Effect.die("t3_usage_limits_read must not refresh usage limit sources"),
        consumeResetCredit: () => Effect.die("t3_usage_limits_read must not consume reset credits"),
      }),
    ),
  ).pipe(Layer.provideMerge(UsageLimitSources.layerEmpty));

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        layerUsageLimitSources,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: overrides.readOnlyClient
            ? "client:usage-limits"
            : "provider:preferences",
          thread: overrides.readOnlyClient
            ? undefined
            : {
                threadId,
                providerSessionId: "provider:preferences",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
          client: overrides.readOnlyClient
            ? { sessionId: "usage-limits-reader", label: "Reader", access: "read-only" as const }
            : undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

const usageCheckedAt = "2026-10-18T00:00:00.000Z";
const usageResetAt = "2026-10-18T05:00:00.000Z";

const cachedProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex-main"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: usageCheckedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.effect(
  "t3_usage_limits_read returns every cached provider and source without refreshing",
  () => {
    const populated = cachedProvider({
      displayName: "Codex Main",
      availability: "available",
      auth: {
        status: "authenticated",
        label: "API key: personal-key-secret@example.test",
        email: "secret-email@example.test",
        workspaceId: "ws-secret-123",
        type: "oauth-secret-type",
        endpoint: "https://endpoint-secret.example.test",
      },
      usageLimits: {
        checkedAt: usageCheckedAt,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 80,
            resetsAt: usageResetAt,
            windowDurationMins: 300,
          },
        ],
        zeroSpendCap: true,
        credentialFingerprint: "cred-fingerprint-secret",
        externalUsage: {
          label: "External Secret Workspace",
          url: "https://external-secret.example.test",
        },
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: usageResetAt,
          nextCreditId: "credit-secret-id",
          options: [
            {
              creditId: "option-credit-secret",
              label: "Weekly reset",
              description: "credit description secret",
              availableCount: 1,
              expiresAt: usageResetAt,
            },
          ],
        },
      },
    });
    const antigravity = cachedProvider({
      instanceId: ProviderInstanceId.make("antigravity-main"),
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt: usageCheckedAt,
        windows: [
          { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 10 },
          { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 20 },
        ],
      },
    });
    const unprobed = cachedProvider({
      instanceId: ProviderInstanceId.make("claude-main"),
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "unauthenticated" },
    });
    const probeFailed = cachedProvider({
      instanceId: ProviderInstanceId.make("failed-main"),
      usageLimits: {
        checkedAt: usageCheckedAt,
        windows: [],
        unavailable: { reason: "probeFailed", message: "raw probe secret message" },
      },
    });
    const unsupported = cachedProvider({
      instanceId: ProviderInstanceId.make("unsupported-main"),
      usageLimits: {
        checkedAt: usageCheckedAt,
        windows: [],
        needsUsageAccess: true,
        unavailable: { reason: "unsupported", message: "raw probe secret message" },
      },
    });
    const disabled = cachedProvider({
      instanceId: ProviderInstanceId.make("disabled-main"),
      enabled: false,
      status: "disabled",
    });
    const sources: ReadonlyArray<UsageLimitSourceSnapshot> = [
      {
        id: UsageLimitSourceId.make("hub-source-secret-id"),
        kind: "cliproxy",
        label: "hub label secret host",
        origin: "https://hub-secret.example.test",
        endpoint: "https://hub-secret.example.test/base",
        checkedAt: usageCheckedAt,
        accounts: [
          {
            id: "person@example.test.json",
            driver: ProviderDriverKind.make("codex"),
            email: "secret-email@example.test",
            plan: "Pro",
            workspaceId: "ws-secret-123",
            models: ["gpt-x"],
            usageLimits: {
              checkedAt: usageCheckedAt,
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 50 }],
              credentialFingerprint: "cred-fingerprint-secret",
            },
          },
        ],
        unreadProviders: ["someprovider"],
      },
      {
        id: UsageLimitSourceId.make("http-source-secret-id"),
        kind: "http",
        label: "hub label secret host",
        checkedAt: usageCheckedAt,
        accounts: [],
        quotaAccounts: [
          {
            id: "quota-id-secret",
            label: "Quota Label Secret",
            providerInstanceId: populated.instanceId,
            windows: [
              {
                id: "monthly",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 25,
                resetsAt: usageResetAt,
              },
            ],
          },
        ],
        error: "raw hub error secret",
      },
    ];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_usage_limits_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      const output = result.at(-1)?.result;
      expect(output).toMatchObject({
        cached: true,
        providers: [
          {
            providerInstanceId: "codex-main",
            driverKind: "codex",
            displayName: "Codex Main",
            enabled: true,
            installed: true,
            status: "ready",
            availability: "available",
            authStatus: "authenticated",
            usageLimits: {
              checkedAt: usageCheckedAt,
              windows: [
                { id: "session", usedPercent: 80, remainingPercent: 20, resetsAt: usageResetAt },
              ],
              zeroSpendCap: true,
              resetCredits: {
                availableCount: 2,
                nextExpiresAt: usageResetAt,
                options: [{ label: "Weekly reset", availableCount: 1, expiresAt: usageResetAt }],
              },
            },
          },
          {
            providerInstanceId: "antigravity-main",
            usageLimits: {
              windows: [{ id: "gemini-weekly" }, { id: "3p-weekly" }],
            },
          },
          { providerInstanceId: "claude-main", authStatus: "unauthenticated", usageLimits: null },
          {
            providerInstanceId: "failed-main",
            usageLimits: { unavailable: { reason: "probeFailed" } },
          },
          {
            providerInstanceId: "unsupported-main",
            usageLimits: { needsUsageAccess: true, unavailable: { reason: "unsupported" } },
          },
          {
            providerInstanceId: "disabled-main",
            enabled: false,
            status: "disabled",
            usageLimits: null,
          },
        ],
        sources: [
          {
            kind: "cliproxy",
            checkedAt: usageCheckedAt,
            hasError: false,
            unreadProviders: ["someprovider"],
            accounts: [
              {
                driverKind: "codex",
                plan: "Pro",
                models: ["gpt-x"],
                usageLimits: { windows: [{ usedPercent: 50, remainingPercent: 50 }] },
              },
            ],
          },
          {
            kind: "http",
            hasError: true,
            quotaAccounts: [
              {
                providerInstanceId: "codex-main",
                windows: [{ usedPercent: 25, remainingPercent: 75 }],
              },
            ],
          },
        ],
      });
      const serialized = JSON.stringify(output);
      for (const secret of [
        "personal-key-secret@example.test",
        "secret-email@example.test",
        "ws-secret-123",
        "cred-fingerprint-secret",
        "oauth-secret-type",
        "endpoint-secret",
        "External Secret Workspace",
        "external-secret",
        "raw probe secret message",
        "credit-secret-id",
        "option-credit-secret",
        "credit description secret",
        "hub-secret",
        "hub label secret host",
        "hub-source-secret-id",
        "http-source-secret-id",
        "raw hub error secret",
        "person@example.test",
        "quota-id-secret",
        "Quota Label Secret",
        '"email"',
        '"workspaceId"',
        '"credentialFingerprint"',
        '"nextCreditId"',
        '"creditId"',
        '"externalUsage"',
        '"origin"',
        '"endpoint"',
        '"message"',
      ]) {
        expect(serialized, secret).not.toContain(secret);
      }
    }).pipe(
      Effect.provide(
        layerEnvironment({
          providers: [populated, antigravity, unprobed, probeFailed, unsupported, disabled],
          usageLimitSources: sources,
        }),
      ),
    );
  },
);

it.effect("t3_usage_limits_read returns an empty cached report before any probe", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_usage_limits_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ cached: true, providers: [], sources: [] });
  }).pipe(Effect.provide(layerEnvironment({ providers: [] }))),
);

it.effect("t3_usage_limits_read allows a read-only outside MCP client", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_usage_limits_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      cached: true,
      providers: [{ providerInstanceId: "codex-main", usageLimits: null }],
    });
  }).pipe(
    Effect.provide(layerEnvironment({ providers: [cachedProvider()], readOnlyClient: true })),
  ),
);
