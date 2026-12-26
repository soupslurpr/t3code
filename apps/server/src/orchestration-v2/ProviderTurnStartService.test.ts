import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  ThreadMonitorId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { layerNoTaskFolders, layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
// fs.realpath applies `..` and `.` before following symlinks.
const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};
const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

const restoreLeaseExists = vi.fn(() => Effect.succeed(false));
const restoreLeaseCreateWorktree = vi.fn(() => Effect.succeed({} as never));
const restoreLeaseFiles = new Set<string>();
// Each build is a server start over the same disk.
const layerRestoreLeaseTest = () =>
  layerThreadWorktreeRestore.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoTaskFolders,
        Layer.succeed(FileSystem.FileSystem, {
          exists: (target: string) =>
            restoreLeaseFiles.has(target) ? Effect.succeed(true) : restoreLeaseExists(),
          realPath: (target: string) => Effect.succeed(normalize(target)),
          makeDirectory: () => Effect.void,
          writeFileString: (target: string) => Effect.sync(() => restoreLeaseFiles.add(target)),
          remove: (target: string) =>
            restoreLeaseFiles.delete(target)
              ? Effect.void
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: target,
                  }),
                ),
        } as never),
        layerWorktreeLocation(),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree: restoreLeaseCreateWorktree,
          listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
        }),
      ),
    ),
  );

effectIt.effect("restores a missing worktree before a send only under the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
    const projectId = ProjectId.make("project_send_restore_lease");
    const { restore } = yield* ThreadWorktreeRestore;
    yield* withWorkspaceLease(
      worktreePath,
      Effect.gen(function* () {
        const restoring = yield* restore({
          id: ThreadId.make("thread_send_restore_lease"),
          projectId,
          worktreePath,
          branch: "feature/restore",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        expect(restoreLeaseExists).not.toHaveBeenCalled();
        return restoring;
      }),
    ).pipe(Effect.flatMap(Fiber.join));
    expect(restoreLeaseCreateWorktree).toHaveBeenCalledTimes(1);
    // Turn start finds the checkout present and runs setup from this hand-over, after a restart
    // too, until setup succeeds.
    const { pendingSetup, setupDone } = yield* ThreadWorktreeRestore.pipe(
      Effect.provide(layerRestoreLeaseTest()),
    );
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(Effect.provide(layerRestoreLeaseTest())),
);

effectIt.effect("hands a checkout left by a failed recreate to the next restore for setup", () => {
  const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
  let checkedOut = false;
  const pendingSetupMarkers = new Set<string>();
  const createWorktree = vi.fn(() => {
    checkedOut = true;
    return Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: "/tmp/provider-turn-start-project",
        detail: "git worktree add failed: the post-checkout hook failed",
      }),
    );
  });
  return Effect.gen(function* () {
    const { restore, pendingSetup, setupDone } = yield* ThreadWorktreeRestore;
    const projectId = ProjectId.make("project_failed_hook_restore");
    const retry = {
      id: ThreadId.make("thread_failed_hook_restore"),
      projectId,
      worktreePath,
      branch: "feature/restore",
    };
    const failed = yield* restore(retry).pipe(Effect.flip);
    expect(failed._tag).toBe("WorktreeRecreateError");
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    // The kept checkout is reused, never removed or created again.
    yield* restore(retry);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    yield* restore(retry);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadWorktreeRestore.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNoTaskFolders,
            Layer.succeed(FileSystem.FileSystem, {
              exists: (target: string) =>
                Effect.sync(() =>
                  target.startsWith(worktreePath) ? checkedOut : pendingSetupMarkers.has(target),
                ),
              realPath: (target: string) => Effect.succeed(normalize(target)),
              readFileString: (target: string) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: target,
                  }),
                ),
              readLink: (target: string) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readLink",
                    pathOrDescriptor: target,
                  }),
                ),
              makeDirectory: () => Effect.void,
              writeFileString: (target: string) =>
                Effect.sync(() => pendingSetupMarkers.add(target)),
              remove: (target: string) => Effect.sync(() => pendingSetupMarkers.delete(target)),
            } as never),
            layerWorktreeLocation(),
            Layer.mock(GitWorkflow.GitWorkflowService)({
              isPrunableWorktree: () => Effect.succeed(true),
              worktreeMembership: () => Effect.succeed("linked"),
              createWorktree,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
            }),
          ),
        ),
      ),
    ),
  );
});

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      deletedAt: null,
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn(() =>
    input.sideChat !== undefined
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                ? Effect.succeed({
                    driver: providerThread.driver,
                    providerSession,
                    startTurn,
                    ensureThread: () => Effect.succeed(providerThread),
                    resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                  } as never)
                : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ runId: targetRunId, events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === targetRunId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? input.workspaceRoot ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      omittedCompletedRuns: false,
      routableSubagents: (projection.subagents ?? [])
        .filter(
          (subagent) => subagent.origin === "provider_native" && subagent.status === "completed",
        )
        .map(({ childThreadId, providerThreadId }) => ({
          childThreadId,
          providerThreadId,
        })),
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const project = {
    id: projection.thread.projectId,
    title: "Native account",
    workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
    hasCustomTitle: false,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: DateTime.formatIso(now),
    updatedAt: DateTime.formatIso(now),
    deletedAt: null,
  };
  const runSetupOnceCalls: Array<{
    readonly worktreePath: string;
    readonly recreated: boolean;
  }> = [];
  const layerProjectStore = Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.tap(ProjectStore.make, (store) =>
      store.apply({
        sequence: 1,
        eventId: EventId.make(`created:${project.id}`),
        aggregateKind: "project",
        aggregateId: project.id,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: { ...project, projectId: project.id },
      }),
    ),
  ).pipe(Layer.provide(SqlitePersistence.layerMemory));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        BackgroundCompactionService.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (worktreePath, setup, options) => {
            runSetupOnceCalls.push({ worktreePath, recreated: options.recreated });
            return setup;
          },
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(input.worktreesDir),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              worktreeMembership: () => Effect.succeed("linked" as const),
              isPrunableWorktree: () => Effect.succeed(false),
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
              repositoryRoot: () => Effect.succeed(null),
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
        }),
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        layerProjectStore,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getHandoffItems: (id) =>
            Effect.succeed(id === parentThreadId ? parentRecords.turnItems : projection.turnItems),
          getProviderSwitchHistory: (id, runIds) =>
            Effect.succeed(
              (id === parentThreadId ? parentRecords.turnItems : projection.turnItems).filter(
                (item) => runIds === undefined || runIds.includes(item.runId),
              ),
            ),
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    runSetupOnceCalls,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect(
  "continues in the registered checkout across branch switches and detach, restores owned caches, and uses main after branch deletion",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-recreate-repo-" });
      const workspaceRoot = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.worktreeRecovery", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));

      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      const harness = (checkout = worktreePath) =>
        makeLocalCommandHarness({
          text: "Continue",
          workspaceRoot,
          worktreePath: checkout,
          worktreesDir,
          fileSystem,
          gitWorkflow,
          failReadsAfterRunning: true,
        });
      for (const checkout of [
        ["switch", "-c", "changed"],
        ["checkout", "--detach"],
      ]) {
        yield* git(worktreePath, checkout);
        const h = harness();
        yield* h.start;
        expect(h.open).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
          }),
        );
        expect(h.projection().thread.worktreePath).toBe(worktreePath);
      }
      yield* git(worktreePath, ["switch", "changed"]);
      const sibling = path.join(worktreesDir, "project", "sibling");
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/sibling", sibling]);
      yield* fileSystem.remove(sibling, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(sibling, ".next"), { recursive: true });
      yield* fileSystem.remove(worktreePath, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
      const recovered = harness();
      yield* recovered.start;
      expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
      expect(yield* gitWorkflow.isPrunableWorktree(workspaceRoot, sibling)).toBe(true);
      yield* git(worktreePath, ["switch", "changed"]);
      yield* fileSystem.remove(worktreePath, { recursive: true });
      yield* git(workspaceRoot, ["switch", "feature/restore"]);
      const taken = harness();
      yield* taken.start.pipe(Effect.ignore);
      expect(taken.open).not.toHaveBeenCalled();
      expect(yield* git(workspaceRoot, ["branch", "--show-current"])).toBe("feature/restore");
      yield* git(workspaceRoot, ["switch", "main"]);
      yield* harness().start;
      expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
      expect(yield* gitWorkflow.isPrunableWorktree(workspaceRoot, sibling)).toBe(true);
      yield* git(workspaceRoot, ["worktree", "remove", worktreePath]);
      yield* git(workspaceRoot, ["branch", "-d", "feature/restore"]);
      const detached = harness();
      detached.getRun.mockImplementation((_thread, id) =>
        Effect.succeed(detached.projection().runs.find((run) => run.id === id)),
      );
      detached.startRootRun.mockImplementation((runInput) =>
        runInput.session.startTurn(runInput as never).pipe(Effect.orDie),
      );
      yield* detached.start;
      expect(detached.startTurn.mock.calls.map(([turn]) => turn.message.text).join(" ")).toContain(
        "This turn continues in the project's main checkout.",
      );
      expect(detached.projection().thread.worktreePath).toBe(null);
      expect(yield* fileSystem.exists(worktreePath)).toBe(false);
      expect(detached.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ cwd: workspaceRoot }) }),
      );
      expect(detached.projection().thread.worktreeRecoveryRunId).toEqual(
        detached.projection().runs.at(-1)?.id,
      );
      expect(yield* gitWorkflow.listLocalBranchNames(workspaceRoot)).not.toContain(
        "feature/restore",
      );
      // A slash command triggered during recovery goes verbatim and defers the notice to the
      // next normal turn, which delivers it once.
      const slashRecovery = makeLocalCommandHarness({
        text: "/implement",
        worktreePath,
        worktreesDir,
        workspaceRoot,
        fileSystem,
        gitWorkflow,
        failReadsAfterRunning: true,
      });
      slashRecovery.tryHandlePromptCommand.mockImplementation(() => Effect.succeed(false));
      slashRecovery.getRun.mockImplementation((_thread, id) =>
        Effect.succeed(slashRecovery.projection().runs.find((run) => run.id === id)),
      );
      slashRecovery.startRootRun.mockImplementation((runInput) =>
        runInput.session.startTurn(runInput as never).pipe(Effect.orDie),
      );
      yield* slashRecovery.start;
      expect(slashRecovery.startTurn).toHaveBeenCalledTimes(1);
      expect(slashRecovery.startTurn.mock.calls[0]?.[0]?.message.text).toBe("/implement");
      const recoveryRun = slashRecovery.projection().runs.at(-1)!;
      expect(slashRecovery.projection().thread.worktreeRecoveryRunId).toBe(recoveryRun.id);
      const runStartService = (targetRunId: RunId) =>
        Effect.gen(function* () {
          yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
            threadId: slashRecovery.projection().thread.id,
            runId: targetRunId,
          });
        }).pipe(Effect.provide(slashRecovery.layer));
      const canceledFreshMessageId = MessageId.make("msg-recovery-canceled-fresh");
      const canceledFreshRunId = RunId.make("run-recovery-canceled-fresh");
      const canceledFreshAttemptId = RunAttemptId.make("attempt-recovery-canceled-fresh");
      const canceledFreshRootNodeId = NodeId.make("node-recovery-canceled-fresh");
      const followUpMessageId = MessageId.make("msg-recovery-followup");
      const followUpRunId = RunId.make("run-recovery-followup");
      const followUpAttemptId = RunAttemptId.make("attempt-recovery-followup");
      const followUpRootNodeId = NodeId.make("node-recovery-followup");
      const baseRun = recoveryRun;
      const baseAttempt = slashRecovery.projection().attempts.at(-1)!;
      const baseNode = slashRecovery.projection().nodes.at(-1)!;
      const baseMessage = slashRecovery.projection().messages.at(-1)!;
      const currentAfterSlash = slashRecovery.projection();
      slashRecovery.setProjection({
        ...currentAfterSlash,
        messages: [
          ...currentAfterSlash.messages,
          {
            ...baseMessage,
            id: canceledFreshMessageId,
            text: "Scheduled check",
            scheduledTaskId: ScheduledTaskId.make("sched-recovery"),
          },
          { ...baseMessage, id: followUpMessageId, text: "Check tests" },
        ],
        runs: [
          ...currentAfterSlash.runs.map((run) =>
            run.id === recoveryRun.id ? { ...run, status: "completed" as const } : run,
          ),
          // A canceled scheduled fresh-session run must not drop the deferred recovery notice.
          {
            ...baseRun,
            id: canceledFreshRunId,
            ordinal: baseRun.ordinal + 1,
            status: "cancelled" as const,
            freshContext: true,
            userMessageId: canceledFreshMessageId,
            rootNodeId: canceledFreshRootNodeId,
            activeAttemptId: canceledFreshAttemptId,
          },
          {
            ...baseRun,
            id: followUpRunId,
            ordinal: baseRun.ordinal + 2,
            status: "starting" as const,
            userMessageId: followUpMessageId,
            rootNodeId: followUpRootNodeId,
            activeAttemptId: followUpAttemptId,
          },
        ],
        attempts: [
          ...currentAfterSlash.attempts.map((attempt) =>
            attempt.id === baseAttempt.id ? { ...attempt, status: "completed" as const } : attempt,
          ),
          {
            ...baseAttempt,
            id: canceledFreshAttemptId,
            runId: canceledFreshRunId,
            status: "cancelled" as const,
          },
          {
            ...baseAttempt,
            id: followUpAttemptId,
            runId: followUpRunId,
            status: "pending" as const,
          },
        ],
        nodes: [
          ...currentAfterSlash.nodes.map((node) =>
            node.id === baseNode.id ? { ...node, status: "completed" as const } : node,
          ),
          {
            ...baseNode,
            id: canceledFreshRootNodeId,
            runId: canceledFreshRunId,
            status: "cancelled" as const,
          },
          {
            ...baseNode,
            id: followUpRootNodeId,
            runId: followUpRunId,
            status: "pending" as const,
          },
        ],
      });
      yield* runStartService(followUpRunId);
      expect(slashRecovery.startTurn).toHaveBeenCalledTimes(2);
      expect(slashRecovery.startTurn.mock.calls[1]?.[0]?.message.text).toContain(
        "This turn continues in the project's main checkout.",
      );
      expect(slashRecovery.startTurn.mock.calls[1]?.[0]?.message.text).toContain("Check tests");
      const thirdMessageId = MessageId.make("msg-recovery-third");
      const thirdRunId = RunId.make("run-recovery-third");
      const thirdAttemptId = RunAttemptId.make("attempt-recovery-third");
      const thirdRootNodeId = NodeId.make("node-recovery-third");
      const currentAfterFollowUp = slashRecovery.projection();
      slashRecovery.setProjection({
        ...currentAfterFollowUp,
        messages: [
          ...currentAfterFollowUp.messages,
          { ...baseMessage, id: thirdMessageId, text: "All good" },
        ],
        runs: [
          ...currentAfterFollowUp.runs.map((run) =>
            run.id === followUpRunId ? { ...run, status: "completed" as const } : run,
          ),
          {
            ...baseRun,
            id: thirdRunId,
            ordinal: baseRun.ordinal + 3,
            status: "starting" as const,
            userMessageId: thirdMessageId,
            rootNodeId: thirdRootNodeId,
            activeAttemptId: thirdAttemptId,
          },
        ],
        attempts: [
          ...currentAfterFollowUp.attempts.map((attempt) =>
            attempt.id === followUpAttemptId
              ? { ...attempt, status: "completed" as const }
              : attempt,
          ),
          {
            ...baseAttempt,
            id: thirdAttemptId,
            runId: thirdRunId,
            status: "pending" as const,
          },
        ],
        nodes: [
          ...currentAfterFollowUp.nodes.map((node) =>
            node.id === followUpRootNodeId ? { ...node, status: "completed" as const } : node,
          ),
          {
            ...baseNode,
            id: thirdRootNodeId,
            runId: thirdRunId,
            status: "pending" as const,
          },
        ],
        providerTurns: [
          ...currentAfterFollowUp.providerTurns,
          {
            id: ProviderTurnId.make("turn-recovery-followup"),
            providerThreadId: baseRun.providerThreadId!,
            nodeId: followUpRootNodeId,
            runAttemptId: followUpAttemptId,
            nativeTurnRef: null,
            ordinal: 2,
            status: "completed" as const,
            startedAt: baseMessage.createdAt,
            completedAt: baseMessage.createdAt,
          },
        ],
      });
      yield* runStartService(thirdRunId);
      expect(slashRecovery.startTurn).toHaveBeenCalledTimes(3);
      expect(slashRecovery.startTurn.mock.calls[2]?.[0]?.message.text).toBe("All good");
      yield* git(workspaceRoot, ["branch", "feature/restore"]);
      const unmanaged = path.join(root, "external", "checkout");
      const outside = harness(unmanaged);
      yield* outside.start;
      expect(outside.projection().thread.worktreePath).toBeNull();
      expect(yield* fileSystem.exists(unmanaged)).toBe(false);
      expect(yield* gitWorkflow.listLocalBranchNames(workspaceRoot)).toContain("feature/restore");

      const cache = path.join(worktreePath, "node_modules", "keep");
      yield* fileSystem.makeDirectory(path.dirname(cache), { recursive: true });
      yield* fileSystem.writeFileString(cache, "unregistered");
      const occupied = harness();
      yield* occupied.start.pipe(Effect.ignore);
      expect(occupied.open).not.toHaveBeenCalled();
      expect(yield* fileSystem.readFileString(cache)).toBe("unregistered");
      expect(yield* fileSystem.exists(path.join(worktreePath, ".git"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.effect("leaves a managed worktree folder without .git that holds user files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftover-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(worktreePath, "notes.md"), "keep me");
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      worktreesDir,
      fileSystem,
      failReadsAfterRunning: true,
    });
    yield* harness.start.pipe(Effect.ignore);
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(yield* fileSystem.readFileString(path.join(worktreePath, "notes.md"))).toBe("keep me");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("runs setup for a worktree a send recreated before dispatch", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sent-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      fileSystem,
      failReadsAfterRunning: true,
      recreatedBeforeDispatch: true,
      runSetup,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(harness.runSetupOnceCalls).toEqual([{ worktreePath, recreated: false }]);
    expect(runSetup).toHaveBeenCalledWith(expect.objectContaining({ worktreePath }));
    expect(harness.open).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "recreates a missing managed worktree from its published push-remote branch when the local branch is gone",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-recreate-published-" });
      const workspaceRoot = path.join(root, "project");
      const publishRoot = path.join(root, "publish.git");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.worktreePublishedRecovery", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));

      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
      yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
      yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "published.txt"), "pushed work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "published tip"]);
      const publishedTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      yield* git(worktreePath, ["push", "publish", "feature/restore"]);
      yield* git(workspaceRoot, ["worktree", "remove", worktreePath]);
      yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);

      const harness = makeLocalCommandHarness({
        text: "Continue",
        workspaceRoot,
        worktreePath,
        worktreesDir,
        fileSystem,
        gitWorkflow,
        failReadsAfterRunning: true,
      });
      yield* harness.start;

      expect(harness.projection().thread.worktreePath).toBe(worktreePath);
      expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(publishedTip);
      expect(yield* fileSystem.readFileString(path.join(worktreePath, "published.txt"))).toBe(
        "pushed work",
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ cwd: worktreePath }) }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const worktreePath = path.join(workspaceRoot, "project", "worktree");
      yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
      yield* fileSystem.writeFileString(path.join(worktreePath, ".git"), "gitdir: fixture");
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        worktreesDir: workspaceRoot,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        fileSystem
          .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
          .pipe(Effect.as({} as never), Effect.orDie),
      );
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open();
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          else {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          {
            cwd: "/tmp/native-account-project",
            refName: "feature/restore",
            path: worktreePath,
          },
          expect.objectContaining({ recoverPrunableRegistration: true }),
        );
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
// The filesystem is synchronous so the turn start either reaches the provider or parks on the
// lease before the restore is released; realPath models the symlink alias and missing worktrees.
effectIt.effect.each([
  {
    overlap: "a project-root thread during a restore of the project checkout",
    restorePath: "/tmp/native-account-project",
    worktreePath: undefined,
    realPaths: {},
    readLinks: {},
    missing: [],
  },
  {
    overlap: "a directory inside the restoring checkout",
    restorePath: "/tmp/restore-overlap/checkout",
    worktreePath: "/tmp/restore-overlap/checkout/packages/app",
    realPaths: {},
    readLinks: {},
    missing: [],
  },
  {
    overlap: "a symlink-plus-parent-segment alias of the restoring checkout",
    restorePath: "/tmp/restore-overlap/real/checkout",
    worktreePath: "/tmp/restore-overlap/link/../checkout",
    realPaths: {},
    readLinks: { "/tmp/restore-overlap/link": "/tmp/restore-overlap/real/sub" },
    missing: [],
  },
] as const)(
  "does not start provider work in $overlap until the restore finishes",
  ({ restorePath, worktreePath, realPaths, readLinks, missing }) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const releaseRestore = yield* Deferred.make<void>();
      const restoreEntered = yield* Deferred.make<void>();
      const fileSystem = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readLink: (candidate) => {
          const target = (readLinks as Record<string, string>)[candidate];
          return target !== undefined
            ? Effect.succeed(target)
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "InvalidData",
                  module: "FileSystem",
                  method: "readLink",
                  pathOrDescriptor: candidate,
                }),
              );
        },
        realPath: (candidate) =>
          (missing as ReadonlyArray<string>).includes(candidate)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: candidate,
                }),
              )
            : Effect.succeed((realPaths as Record<string, string>)[candidate] ?? candidate),
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        ...(worktreePath === undefined ? {} : { worktreePath }),
        fileSystem,
        failReadsAfterRunning: true,
      });
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.sync(() => order.push("provider session opened")).pipe(Effect.andThen(open())),
      );
      // The reservation CheckpointRollbackServiceV2.execute holds around its
      // isolation check, provider rollback, and git restore of `restorePath`.
      const restore = yield* withCheckpointRestoreReservation(
        fileSystem,
        yield* Path.Path,
        restorePath,
        Deferred.succeed(restoreEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
          Effect.andThen(Effect.sync(() => order.push("checkpoint files restored"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* Fiber.join(startup);
      expect(order).toEqual(["checkpoint files restored", "provider session opened"]);
    }).pipe(Effect.provide(Path.layer)),
);

effectIt.effect("preserves harness inputSource when manually resuming an unsent monitor wake", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "",
      manualContinuation: true,
      sideChat: { contextRun: "failed", unsentResume: true },
    });
    const current = harness.projection();
    const originalMessageId = MessageId.make("original-unsent-message");
    harness.setProjection({
      ...current,
      messages: current.messages.map((entry) =>
        entry.id === originalMessageId
          ? {
              ...entry,
              text: "Monitor wake evidence",
              notification: {
                source: { kind: "system" },
                outcome: "completed",
                summary: "Build watcher triggered",
                systemEvent: {
                  type: "monitor.continuation",
                  deliveryGroupId: "group-1",
                  monitors: [
                    {
                      monitorId: ThreadMonitorId.make("monitor-1"),
                      triggeredAt: "2026-09-04T12:00:00Z",
                      triggerReason: "signal",
                      observation: {
                        label: "Build watcher",
                        summary: "Build finished",
                        evidence: "Monitor wake evidence",
                      },
                    },
                  ],
                  observationTrust: "untrusted",
                  grantsAuthorization: false,
                },
              },
            }
          : entry,
      ),
    });

    yield* harness.start;

    expect(harness.startRootRun).toHaveBeenCalledWith(
      expect.objectContaining({
        resume: false,
        message: expect.objectContaining({
          inputSource: "harness",
          text: expect.stringContaining("Monitor wake evidence"),
        }),
      }),
    );
  }),
);
