import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadMonitorError } from "@t3tools/contracts/threadMonitor";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import { defaultAcpInitializeResult, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ThreadMonitors from "../persistence/ThreadMonitors.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadMonitor from "./ThreadMonitor.ts";
import {
  ThreadMonitorComputerService,
  type ThreadMonitorComputerServiceShape,
} from "./ThreadMonitorComputerService.ts";
import * as ThreadMonitorProcess from "./ThreadMonitorProcess.ts";
import { ThreadMonitorService } from "./ThreadMonitorService.ts";

const decodeRegistrySettings = Schema.decodeUnknownEffect(AcpRegistryDriver.configSchema);
const projectId = ProjectId.make("glimmer-monitor-project");
const threadId = ThreadId.make("glimmer-monitor-thread");
const instanceId = ProviderInstanceId.make("glimmer-acp");
const modelSelection: ModelSelection = {
  instanceId,
  model: "default",
};

const GLIMMER_INIT = defaultAcpInitializeResult({
  protocolVersion: 1,
  agentInfo: { name: "glimmer-acp", version: "0.2.0" },
  agentCapabilities: {
    promptCapabilities: { image: true, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {} },
    _meta: {
      glimmer: {
        steering: true,
        backgroundJobs: true,
        perTurnUsage: true,
        runtimeModeSwitch: true,
      },
    },
  },
});

const defaultComputerService: ThreadMonitorComputerServiceShape = {
  prepare: () =>
    Effect.fail(
      new ThreadMonitorError({
        code: "COMPUTER_WATCH_UNAVAILABLE",
        operation: "computer-watch-start",
        detail: "Computer watch service is not configured in this test.",
      }),
    ),
  check: () =>
    Effect.fail(
      new ThreadMonitorError({
        code: "COMPUTER_WATCH_UNAVAILABLE",
        operation: "computer-watch-check",
        detail: "Computer watch service is not configured in this test.",
      }),
    ),
  revise: () =>
    Effect.fail(
      new ThreadMonitorError({
        code: "COMPUTER_WATCH_UNAVAILABLE",
        operation: "computer-watch-update",
        detail: "Computer watch service is not configured in this test.",
      }),
    ),
  inspectFresh: () =>
    Effect.fail(
      new ThreadMonitorError({
        code: "COMPUTER_WATCH_UNAVAILABLE",
        operation: "computer-watch-inspect",
        detail: "Computer watch service is not configured in this test.",
      }),
    ),
  release: () => Effect.void,
  monitorCapabilities: () => Effect.succeed({}),
  computerCapabilities: () =>
    Effect.succeed({ evaluators: [], deterministicMatches: ["image-change"] as const }),
};

const extractPromptText = (prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>) =>
  prompt
    .filter(
      (block): block is Extract<EffectAcpSchema.ContentBlock, { readonly type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("\n");

describe("Glimmer durable monitor delivery", () => {
  it.effect(
    "queues a monitor continuation across an active Glimmer turn without losing the wake, while keeping user steers",
    () =>
      Effect.gen(function* () {
        const promptStarted = yield* Queue.unbounded<string>();
        const promptAnswers = yield* Queue.unbounded<EffectAcpSchema.PromptResponse>();
        const steerMethods: Array<string> = [];
        const settings = yield* decodeRegistrySettings({
          source: "local",
          commandPath: "/opt/wrappers/run-agent.sh",
        });

        const database = Sqlite.layerMemory;
        const acpDeps = Layer.mergeAll(
          DocumentText.layer,
          AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
          AcpRegistryRuntimeCoordinator.layer,
        ).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

        const registryLayer = Layer.unwrap(
          Effect.gen(function* () {
            const adapter = yield* makeAcpRegistryAdapter({
              selfInvocation: yield* resolveSelfInvocation(),
              instanceId,
              settings,
              environment: {},
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  const fake = yield* makeFakeAcpRuntime({
                    sessionId: "glimmer-session-1",
                    initializeResult: GLIMMER_INIT,
                    onPrompt: (request) =>
                      Queue.offer(promptStarted, extractPromptText(request.prompt)).pipe(
                        Effect.andThen(Queue.take(promptAnswers)),
                      ),
                    onRequest: (method) => {
                      steerMethods.push(method);
                      // Deliberately acks without emitting a steeringInjected receipt —
                      // the exact failure mode that previously lost durable monitor wakes.
                      return Effect.succeed({ steerId: `steer-${steerMethods.length}` });
                    },
                  });
                  yield* Effect.addFinalizer(() => fake.controller.close());
                  return fake.attach(runtimeInput);
                }),
            });
            return ProviderAdapterRegistry.layerFromAdapters([adapter]);
          }),
        ).pipe(Layer.provide(acpDeps));

        const instanceSettings = {
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("acp-registry"),
              enabled: true,
            },
          },
        };
        const runtime = ProviderReplayHarness.layerWithRegistry(
          { name: "glimmer-monitor-delivery" },
          registryLayer,
          {
            databaseLayer: database,
            runEffectWorker: false,
            settings: instanceSettings,
          },
        );
        const management = ThreadManagement.layer.pipe(
          Layer.provide(CommandReceiptStore.layer),
          Layer.provide(ServerSettings.layerTest(instanceSettings)),
        );
        const testLayer = ThreadMonitor.layer.pipe(
          Layer.provide(Layer.succeed(ThreadMonitorComputerService, defaultComputerService)),
          Layer.provide(Layer.succeed(ThreadMonitorProcess.ThreadMonitorProcess, null)),
          Layer.provideMerge(ThreadMonitors.layer),
          Layer.provideMerge(EffectOutbox.layer),
          Layer.provideMerge(management),
          Layer.provideMerge(ProjectionStore.layer),
          Layer.provideMerge(runtime),
          Layer.provideMerge(database),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          Layer.provide(Layer.succeed(ServerActivation, Effect.void)),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const monitors = yield* ThreadMonitorService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-glimmer-thread"),
            threadId,
            projectId,
            title: "Glimmer monitor test",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          // Subscribe before starting Turn 1 so we observe both the provider prompt and the
          // ingested running provider turn (which guarantees live Glimmer capabilities and activeTurn).
          const turn1Running = yield* orchestrator.streamReactorEvents("withTurnItems").pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );

          // Start Turn 1 and wait until Glimmer is actively running the prompt.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("turn-1"),
            threadId,
            messageId: MessageId.make("msg-turn-1"),
            text: "Start working on the task",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          while (yield* worker.runOnce()) {
            // Drain turn start effects until the prompt is active.
          }
          const turn1Prompt = yield* Queue.take(promptStarted);
          assert.include(turn1Prompt, "Start working on the task");
          yield* Fiber.join(turn1Running);

          const turn1State = yield* projections.getThreadRecords(threadId, [
            "runs",
            "providerTurns",
          ]);
          const turn1RunId = turn1State.runs[0]?.id;
          const turn1ProviderTurnId = turn1State.providerTurns[0]?.id;
          assert.isDefined(turn1RunId);
          assert.isDefined(turn1ProviderTurnId);

          // Trigger a durable monitor while Turn 1 is still active.
          const monitor = yield* monitors.create({
            threadId,
            monitor: {
              label: "Nightly build finished",
              schedule: { type: "signal" },
            },
          });
          yield* monitors.signal({
            threadId,
            signal: { monitorId: monitor.id, summary: "All build jobs green" },
          });
          yield* TestClock.adjust(Duration.millis(1_000));

          // Attempt 1 dispatches a steer effect, which Glimmer declines without calling _glimmer/steer.
          const firstCheck = yield* monitors.checkNow({ threadId, check: {} });
          assert.equal(firstCheck.monitors[0]?.status, "triggered");
          while (yield* worker.runOnce()) {
            // Runs provider-turn.steer -> declined -> notification.delivery.fail(declined).
          }
          assert.deepEqual(steerMethods, []);

          const afterDecline = yield* projections.getThreadRecords(threadId, ["messages", "runs"]);
          const monitorMessage = afterDecline.messages.find(
            (message) => message.notification?.source.kind === "monitor",
          );
          assert.equal(monitorMessage?.notificationDelivery, "declined");
          assert.lengthOf(afterDecline.runs, 1);

          // Attempt 2 sees the declined delivery and queues a durable follow-up run instead of losing the wake.
          const secondCheck = yield* monitors.checkNow({ threadId, check: {} });
          assert.equal(secondCheck.monitors[0]?.status, "delivered");

          const afterQueue = yield* projections.getThreadRecords(threadId, ["messages", "runs"]);
          assert.lengthOf(afterQueue.runs, 2);
          const turn2RunId = afterQueue.runs[1]?.id;
          assert.isDefined(turn2RunId);
          assert.equal(afterQueue.runs[1]?.status, "queued");

          // Subscribe before finishing Turn 1 so we observe Turn 1 completion and Turn 2 starting deterministically.
          const turn1Completed = yield* orchestrator.streamReactorEvents("withTurnItems").pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === turn1RunId &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
          const turn2Starting = yield* orchestrator.streamReactorEvents("withTurnItems").pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === turn2RunId &&
                event.payload.status === "starting",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
          const turn2Running = yield* orchestrator.streamReactorEvents("withTurnItems").pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.id !== turn1ProviderTurnId &&
                event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );

          // Complete Turn 1, drain post-turn checkpoint capture, and observe Turn 2 auto-starting.
          yield* Queue.offer(promptAnswers, { stopReason: "end_turn" });
          yield* Fiber.join(turn1Completed);
          while (yield* worker.runOnce()) {
            // Drain post-turn effects (such as checkpoint capture) that gate queue promotion.
          }
          yield* Fiber.join(turn2Starting);
          while (yield* worker.runOnce()) {
            // Drain the provider-turn.start effect for Turn 2.
          }
          const turn2Prompt = yield* Queue.take(promptStarted);
          assert.include(turn2Prompt, "Nightly build finished");
          assert.deepEqual(steerMethods, []);

          // Wait for Turn 2 to enter running, then verify normal user steers still call _glimmer/steer.
          yield* Fiber.join(turn2Running);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user-steer-2"),
            threadId,
            messageId: MessageId.make("msg-user-steer-2"),
            text: "Also check formatting",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "steer_active", targetRunId: turn2RunId! },
          });
          while (yield* worker.runOnce()) {
            // Execute the user steer effect on Turn 2.
          }
          assert.deepEqual(steerMethods, ["_glimmer/steer"]);

          yield* Queue.offer(promptAnswers, { stopReason: "end_turn" });
          while (yield* worker.runOnce()) {
            // Drain any remaining follow-up effects.
          }
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );
});
