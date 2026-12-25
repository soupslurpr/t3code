import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { ComputerToolkit } from "../mcp/toolkits/computer/tools.ts";
import { MonitorImageToolkit } from "../mcp/toolkits/monitor/tools.ts";
import { ToolSearchToolkit } from "../mcp/toolkits/toolSearch/tools.ts";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentThemeService from "../environmentTheme.ts";
import { layerForkServerServices, layerThreadMonitorBase } from "../forkServerLayer.ts";
import * as HomeWidgets from "../homeWidgets.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerEmptyProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: () => Effect.undefined,
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  },
);

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest(),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  UsageLimitSources.layerEmpty,
  layerEmptyProviderInstanceRegistry,
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  WorktreeSetupTracker.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  NativeTelemetryClient.layerTest(),
  layerCloudManagedEndpointRuntime,
  Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AssetSigner.layer,
  AnalyticsService.layer,
  DocumentText.layer,
  EnvironmentThemeService.layer,
  HomeWidgets.layer,
  HostResources.layer,
  ProjectStore.layer,
  ProjectionStoreV2.layer,
  PendingSettleScripts.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestReviewGuides.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  IssueTrackerConnections.layer,
  TextGeneration.layer,
).pipe(Layer.provideMerge(layerSourceControl));

const layerProjectsAndGit = Layer.mergeAll(
  ProjectCloneTracker.layer,
  RuntimeLayer.layerProjectSetupScriptRunner,
).pipe(Layer.provideMerge(layerRepos));

const layerGitAndProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(layerProjectsAndGit),
);

const layerPullRequestsAndIssues = Layer.mergeAll(
  PullRequestService.layer,
  IssueService.layer,
).pipe(Layer.provideMerge(layerGitAndProjectService));

const layerGit = Layer.mergeAll(GitManager.layer, PullRequestReviewGuideService.layer).pipe(
  Layer.provideMerge(layerPullRequestsAndIssues),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(Layer.provideMerge(layerGit));

const layerVcsStatusAndTasks = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(Layer.provideMerge(layerGitWorkflow));

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcsStatusAndTasks));

const layerPeerCore = Layer.mergeAll(PeerLinks.layer, HandoffGit.layer).pipe(
  Layer.provideMerge(layerRuntime),
);

const layerPeerClients = PeerMcpClient.layer.pipe(Layer.provideMerge(layerPeerCore));

const layerPeerForwarding = PeerForwarding.layer.pipe(Layer.provideMerge(layerPeerClients));

const layerPeersAndHandoff = Layer.mergeAll(
  PeerLinkRequests.layer,
  RemoteDelegation.layer,
  ThreadHandoff.layer,
  HandoffImport.layer,
  ThreadIssueService.layer,
).pipe(Layer.provideMerge(layerPeerForwarding));

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(PullRequestSyncReactor.layer),
  Layer.provide(layerForkServerServices),
  Layer.provide(layerThreadMonitorBase),
  Layer.provide(SessionStore.layer),
  Layer.provide(layerPeersAndHandoff),
  Layer.provide(NodeHttpServer.layerTest),
  // Guest maintenance must only ever see the test server's temporary state directory.
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
);

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect(
    "only t3_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const alwaysLoad = mcp.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => [tool.name, tool._meta]);
        expect(alwaysLoad).toEqual([
          ["t3_background_wait", { "anthropic/alwaysLoad": true }],
          ["request_secret", { "anthropic/alwaysLoad": true }],
          ["send_to_user", { "anthropic/alwaysLoad": true }],
        ]);
      }),
  );

  // CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
  // needs the agent-context-increase label. Lower the values when the text shrinks.
  it.effect("agent context matches the committed budget", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const measured = {
        claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
        codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
        // The model sees these fields. outputSchema and annotations are protocol metadata.
        mcpToolListJsonBytes: utf8Bytes(
          JSON.stringify(
            mcp.tools
              // No agent in a thread is offered these, so they cost no agent any context.
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return (
                  enabledWhen !== McpInvocationContext.hiddenFromThreads &&
                  enabledWhen !== McpInvocationContext.linkedCallersOnly
                );
              })
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
          ),
        ),
      };

      expect(
        measured,
        "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
      ).toEqual(budget);
    }),
  );

  it.effect("returns a complete input schema for every exact-name proxy search", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const tools = mcp.tools.map(({ tool }) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
      }));
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );
      const search = (query: string) =>
        exposure.search("context-budget", query, { mode: "deferred-proxy" });
      const missing: Array<string> = [];
      for (const tool of tools) {
        const result = yield* search(tool.name);
        expect(utf8Bytes(JSON.stringify(result)), tool.name).toBeLessThanOrEqual(8_000);
        const exact = result.tools.find((entry) => entry.name === tool.name);
        if (exact?.inputSchema === undefined) missing.push(tool.name);
      }
      expect(missing).toEqual([]);
      expect((yield* search("  COMPUTER_ACT  ")).tools[0]).toMatchObject({
        name: "computer_act",
        inputSchema: { type: "object" },
      });
      expect(ToolSearchToolkit.tools.tool_search.description).toContain("usage limits");
      expect(
        (yield* search("usage limits")).tools.some(
          (entry) => entry.name === "t3_usage_limits_read",
        ),
      ).toBe(true);
      expect((yield* search("computer_act input")).tools[0]).toEqual({
        name: "computer_act",
        description: expect.any(String),
      });
      expect(tools.find((tool) => tool.name === "computer_act")?.inputSchema).toHaveProperty(
        "properties.actions.items.properties.verticalTicks.description",
        expect.any(String),
      );
    }),
  );

  it.effect("advertises compact schemas for ComputerToolkit and MonitorImageToolkit tools", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const byName = new Map(mcp.tools.map(({ tool }) => [tool.name, tool]));
      const originalTools: Record<string, Tool.Any> = {
        ...ComputerToolkit.tools,
        ...MonitorImageToolkit.tools,
      };
      for (const [name, original] of Object.entries(originalTools)) {
        expect(byName.get(name)?.inputSchema, name).toEqual(advertisedJsonSchema(original));
      }
      const watchUpdateProps = (
        byName.get("computer_watch_update")?.inputSchema as {
          properties?: Record<
            string,
            {
              type?: string;
              anyOf?: Array<{
                type?: string;
                properties?: Record<string, { type?: string; anyOf?: Array<{ type?: string }> }>;
              }>;
              properties?: Record<string, { type?: string; anyOf?: Array<{ type?: string }> }>;
            }
          >;
        }
      )?.properties;
      expect(watchUpdateProps?.review?.anyOf?.some((branch) => branch.type === "null")).toBe(true);
      const reviewProps = watchUpdateProps?.review?.anyOf?.find(
        (branch) => branch.type === "object",
      )?.properties;
      for (const field of [
        "afterEvaluations",
        "consecutiveUncertain",
        "consecutiveFailures",
        "at",
      ]) {
        expect(
          reviewProps?.[field]?.anyOf?.some((branch) => branch.type === "null"),
          field,
        ).toBe(true);
      }
      expect(
        watchUpdateProps?.sampling?.properties?.minEvaluationIntervalMs?.anyOf?.some(
          (branch) => branch.type === "null",
        ),
      ).toBe(true);
      expect(watchUpdateProps?.deadlineAt?.anyOf?.some((branch) => branch.type === "null")).toBe(
        true,
      );
      expect(watchUpdateProps?.label?.anyOf).toBeUndefined();
      const watchStartProps = (
        byName.get("computer_watch_start")?.inputSchema as {
          properties?: Record<string, { type?: string; anyOf?: Array<{ type?: string }> }>;
        }
      )?.properties;
      expect(watchStartProps?.review?.anyOf?.some((branch) => branch.type === "null")).toBe(true);
      expect(watchStartProps?.label?.anyOf).toBeUndefined();
    }),
  );
});
