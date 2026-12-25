import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadMonitorId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerTestDatabase));

const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerEmptyInstances = ProviderInstanceRegistry.layerEmpty;
const makeLayerTest = <E>(
  ingestorEventSink: Layer.Layer<EventSink.EventSinkV2, E>,
  instances = layerEmptyInstances,
) =>
  Layer.mergeAll(
    instances,
    layerTestDatabase,
    layerTestStores,
    layerTestEventSink,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    ThreadCommandExecutor.layer,
    layerGit,
    ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          instances,
          layerTestStores,
          ingestorEventSink,
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
          ThreadCommandExecutor.layer,
          layerGit,
        ),
      ),
    ),
  );
const layerTest = makeLayerTest(layerTestEventSink);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

function threadCreatedEvent(
  now: DateTime.Utc,
): Effect.Effect<
  OrchestrationV2DomainEvent,
  IdAllocator.IdAllocatorV2Error,
  IdAllocator.IdAllocatorV2
> {
  return Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({
      fixtureName: "provider-event-ingestor",
    });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: "provider-event-ingestor",
      projectId,
    });
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: "Provider event ingestor",
      providerInstanceId: modelSelection.instanceId,
      modelSelection: modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      branchPullRequest: null,
      activeOrderKey: null,
      activeProviderThreadId: providerThreadId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    };
  });
}

const layer = it.layer(layerTest);

layer("ProviderEventIngestorV2", (it) => {
  it.effect("retains the native read for a monitor steer without changing its notification", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const created = yield* threadCreatedEvent(now);
      const threadId = created.threadId;
      const runId = RunId.make("run:monitor");
      const messageId = MessageId.make("thread-monitor-group:group:continuation");
      const driver = ProviderDriverKind.make("pi");
      const providerInstanceId = ProviderInstanceId.make("pi");
      const providerSessionId = yield* allocator.allocate.providerSession({
        threadId,
        providerInstanceId,
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:monitor");
      const providerTurnId = ProviderTurnId.make("provider-turn:monitor");
      const item = notificationTurnItem(
        {
          id: allocator.derive.userTurnItem({ messageId }),
          threadId,
          runId,
          providerThreadId,
          providerTurnId,
          nodeId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          inputIntent: "steer",
          createdBy: "system",
          creationSource: "server",
          messageId,
          text: "Monitor update",
          attachments: [],
        },
        {
          notification: {
            source: { kind: "monitor" },
            summary: "Monitor update",
            outcome: "updated",
            systemEvent: {
              type: "monitor.continuation",
              deliveryGroupId: "group",
              grantsAuthorization: false,
              observationTrust: "untrusted",
              monitors: [
                {
                  monitorId: ThreadMonitorId.make("monitor"),
                  triggeredAt: DateTime.formatIso(now),
                  triggerReason: "deadline",
                  observation: { label: "Timer", summary: null, evidence: null },
                },
              ],
            },
          },
        },
        [],
      );
      yield* sink.write({ events: [created] });
      yield* ingestor.ingestNormalized({
        threadId,
        providerSessionId,
        providerInstanceId,
        event: {
          type: "provider_thread.updated",
          driver,
          providerThread: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      yield* sink.write({
        commandId: CommandId.make("command:monitor-dispatch"),
        events: [
          {
            id: yield* allocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: item,
          },
        ],
      });
      const readItem = projections.getTurnItem({ threadId, itemId: item.id });
      const before = yield* readItem;
      const sql = yield* SqlClient.SqlClient;
      const readReceipt = sql<{ readonly providerTurnId: string }>`
        SELECT json_extract(payload_json, '$.providerTurnId') AS "providerTurnId"
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND command_id IS NULL
          AND event_type = 'turn-item.updated'
          AND event_id GLOB '*:monitor-steer-read'
          AND json_extract(payload_json, '$.id') = ${item.id}
          AND json_extract(payload_json, '$.status') = 'completed'
        LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.providerTurnId));
      const steer = (status: "pending" | "completed" | "cancelled", target = runId) =>
        ingestor.ingestNormalized({
          threadId,
          runId: target,
          providerSessionId,
          providerInstanceId,
          event: { type: "steer.updated", threadId, driver, runId: target, messageId, status },
        });
      assert.lengthOf(yield* steer("completed", RunId.make("run:other")), 0);
      assert.lengthOf(yield* steer("pending"), 0);
      assert.lengthOf(yield* steer("cancelled"), 0);
      yield* ingestor.ingestNormalized({
        threadId,
        runId,
        providerSessionId,
        providerInstanceId,
        event: { type: "turn_item.updated", driver, turnItem: item },
      });
      assert.isUndefined(yield* readReceipt);
      const stored = yield* steer("completed");
      assert.lengthOf(stored, 1);
      assert.equal(yield* readReceipt, providerTurnId);
      assert.deepEqual(yield* readItem, before);
    }),
  );
});
