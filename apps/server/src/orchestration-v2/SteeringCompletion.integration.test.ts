import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  EventId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  ThreadMonitorId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadMonitors from "../persistence/ThreadMonitors.ts";
import { makeMonitorContinuationEvent } from "../threadMonitor/ThreadMonitorContinuation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]> = [],
  needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilities,
    turns: {
      ...CodexProviderCapabilities.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    ...(needsOwnTurn === undefined ? {} : { needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return { cwd, events, started, steered, steeredSelections, interrupted, layer, startFirstTurn };
});

it.effect.each(["declined", "unconfirmed", "approval", "stop"] as const)(
  "settles a durable monitor steer once after %s",
  (outcome) =>
    Effect.gen(function* () {
      const { layer, startFirstTurn, started, steered } = yield* nextTurnSelectionHarness(
        `monitor-steer-${outcome}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.fail(
            outcome === "unconfirmed"
              ? new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                })
              : new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
          ),
      );
      yield* Effect.gen(function* () {
        const threadId = yield* startFirstTurn;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const repository = yield* ThreadMonitors.ThreadMonitorRepository;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const iso = DateTime.formatIso(now);
        const monitor = {
          id: ThreadMonitorId.make("monitor"),
          threadId,
          label: "Build completed",
          status: "triggered" as const,
          condition: { type: "signal" as const, deadlineAt: null },
          continuation: { mode: "resume-thread" as const },
          trigger: { reason: "signal" as const, summary: null, evidence: null },
          createdAt: iso,
          updatedAt: iso,
          triggeredAt: iso,
          deliveredAt: null,
          cancelledAt: null,
          lastError: null,
          deliveryAttempts: 1,
          deliveryFailureCount: 0,
          deliveryGroupId: "group",
          deliveryRetryAt: null,
        };
        yield* repository.upsert(monitor);
        const wake = {
          type: "message.dispatch" as const,
          threadId,
          messageId: MessageId.make("thread-monitor-group:group:continuation"),
          commandId: CommandId.make("thread-monitor-group:group:resume:1"),
          notification: {
            source: { kind: "monitor" as const },
            outcome: "updated" as const,
            summary: monitor.label,
            systemEvent: makeMonitorContinuationEvent([monitor]),
          },
          text: monitor.label,
          attachments: [],
          createdBy: "system" as const,
          creationSource: "server" as const,
          dispatchMode: { type: "queue_after_active" as const },
        };
        yield* orchestrator.dispatch(wake);
        const first = started[0]!;
        const request = {
          id: RuntimeRequestId.make("request"),
          nodeId: first.rootNodeId,
          providerTurnId: ProviderTurnId.make(`provider-turn:${first.attemptId}`),
          nativeRequestRef: null,
          kind: "command" as const,
          status: "pending" as const,
          responseCapability: {
            type: "live" as const,
            providerSessionId: first.providerThread.providerSessionId!,
          },
          createdAt: now,
          resolvedAt: null,
        };
        const approval = {
          id: EventId.make("approval"),
          type: "runtime-request.updated" as const,
          threadId,
          runId: first.runId,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: request,
        };
        if (outcome === "approval") yield* sink.write({ events: [approval] });
        if (outcome === "stop")
          yield* orchestrator.dispatch({
            type: "thread.monitors.cancel",
            threadId,
            commandId: CommandId.make("stop-monitors"),
          });
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(steered.length, outcome === "stop" || outcome === "approval" ? 0 : 1);
        assert.equal(projection.runs.length, 1);
        assert.equal(
          projection.messages.find((message) => message.id === wake.messageId)
            ?.notificationDelivery,
          outcome === "unconfirmed" ? "unconfirmed" : "declined",
        );
        const retry = (attempt: number) =>
          orchestrator
            .dispatch({
              ...wake,
              commandId: CommandId.make(`thread-monitor-group:group:resume:${attempt}`),
            })
            .pipe(Effect.result);
        yield* retry(2);
        if (outcome === "approval") {
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
          yield* sink.write({
            events: [
              {
                ...approval,
                id: EventId.make("answer"),
                payload: { ...request, status: "resolved", decision: "accept", resolvedAt: now },
              },
            ],
          });
          yield* retry(3);
        }
        const final = yield* orchestrator.getThreadProjection(threadId);
        const followUps = final.runs.filter((run) => run.userMessageId === wake.messageId);
        assert.lengthOf(followUps, outcome === "declined" || outcome === "approval" ? 1 : 0);
        assert.equal(steered.length, outcome === "stop" || outcome === "approval" ? 0 : 1);
      }).pipe(
        Effect.provide(
          Layer.merge(
            layer,
            ThreadMonitors.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      );
    }),
);
