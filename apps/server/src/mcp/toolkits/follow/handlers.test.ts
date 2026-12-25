import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadFollowResult, ThreadUnfollowResult } from "@t3tools/contracts/threadFollow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadFollows from "../../../threadFollow/ThreadFollows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as FollowHandlers from "./handlers.ts";
import { FollowToolkit } from "./tools.ts";

const at = DateTime.makeUnsafe(0);
const lead = ThreadId.make("thread:lead");
const worker = ThreadId.make("thread:worker");
const archived = ThreadId.make("thread:archived");
const deleted = ThreadId.make("thread:deleted");
const nativeSubagent = ThreadId.make("thread:native-subagent");

const codex = ProviderInstanceId.make("codex");
const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "thread-follow-tools",
  adapterRegistry: ProviderAdapterRegistry.layerSingle(
    McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
  ),
});
const layerTest = ThreadFollows.layer.pipe(
  Layer.provideMerge(layerSupport),
  Layer.provideMerge(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "provider-session:lead",
      thread: {
        threadId: lead,
        providerSessionId: "provider-session:lead",
        providerInstanceId: codex,
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
  ),
);

const seedThread = (
  threadId: ThreadId,
  status: "running" | "completed",
  overrides: Partial<
    Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt" | "lineage" | "creationSource">
  > = {},
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const { thread } = McpToolAccessTestkit.idleThreadProjection(
    McpToolAccessTestkit.liveThreadShell(threadId),
  );
  const runId = RunId.make(`run:${threadId}`);
  return [
    {
      id: EventId.make(`seed:${threadId}`),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: { ...thread, ...overrides },
    },
    {
      id: EventId.make(`seed:${runId}`),
      type: "run.created",
      threadId,
      runId,
      occurredAt: at,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: codex,
        modelSelection: { instanceId: codex, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${threadId}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: at,
        startedAt: at,
        completedAt: status === "completed" ? at : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  ];
};

it.effect("follows, lists and unfollows threads as the calling thread", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        ...seedThread(lead, "running"),
        ...seedThread(worker, "completed"),
        ...seedThread(archived, "completed", { archivedAt: at }),
        ...seedThread(deleted, "completed", { deletedAt: at }),
        ...seedThread(nativeSubagent, "running", {
          creationSource: "provider",
          lineage: { rootThreadId: lead, parentThreadId: lead, relationshipToParent: "subagent" },
        }),
      ],
    });
    const toolkit = yield* FollowToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(FollowHandlers.layer)),
    );
    const follow = (threadId?: ThreadId) =>
      toolkit.handle("follow_thread", threadId === undefined ? {} : { threadId }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (results) => results.at(-1)?.result as ThreadFollowResult & OrchestratorMcpFailure,
        ),
      );
    const unfollow = (input: { readonly threadId: ThreadId } | { readonly all: true }) =>
      toolkit.handle("unfollow_thread", input).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result as ThreadUnfollowResult),
      );

    assert.deepEqual((yield* follow()).following, []);
    for (const { following } of [yield* follow(worker), yield* follow(worker), yield* follow()]) {
      assert.deepEqual(
        following.map(({ threadId, status, link }) => ({ threadId, status, link })),
        [
          {
            threadId: worker,
            status: "completed",
            link: `[${worker}](t3-thread://v2/env-local/${worker})`,
          },
        ],
      );
    }

    for (const [target, code, message] of [
      [lead, "invalid_request", /cannot follow itself/],
      [archived, "invalid_request", /is archived/],
      [nativeSubagent, "invalid_request", /no turns of its own/],
      [deleted, "thread_not_found", /was not found/],
      [ThreadId.make("thread:missing"), "thread_not_found", /was not found/],
    ] as const) {
      const refused = yield* follow(target);
      assert.equal(refused.code, code);
      assert.match(refused.message, message);
    }

    assert.deepEqual((yield* unfollow({ threadId: archived })).unfollowed, []);
    assert.deepEqual((yield* unfollow({ all: true })).unfollowed, [worker]);
    assert.deepEqual((yield* follow()).following, []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("holds a notice while the project has the follower's provider switched off", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const follows = yield* ThreadFollows.ThreadFollows;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const [leadThread, leadRun] = seedThread(lead, "completed");
    const [workerThread, workerRun] = seedThread(worker, "running");
    const [, workerFinish] = seedThread(worker, "completed");
    if (
      leadThread === undefined ||
      leadRun === undefined ||
      workerThread === undefined ||
      workerRun === undefined ||
      workerFinish?.type !== "run.created"
    )
      return assert.fail("missing seeds");
    yield* sink.write({ events: [leadThread, leadRun, workerThread, workerRun] });
    assert.equal(yield* follows.follow({ follower: lead, target: worker }), "following");
    yield* sink.write({
      events: [{ ...workerFinish, id: EventId.make("finish:worker"), type: "run.updated" }],
    });

    const switchProvider = (enabled: boolean) =>
      settings.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("project:mcp-test")]: {
            providerInstances: { [codex]: { enabled } },
          },
        },
      });
    const received = threads
      .getThreadProjection(lead)
      .pipe(Effect.map(({ messages }) => messages.map(({ text }) => text.split("\n")[0])));
    yield* switchProvider(false);
    yield* follows.deliver;
    assert.deepEqual(yield* received, []);
    yield* switchProvider(true);
    yield* TestClock.adjust("30 seconds");
    yield* follows.deliver;
    assert.deepEqual(yield* received, ["Threads you follow finished a turn:"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
