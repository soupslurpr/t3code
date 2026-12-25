import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CursorProviderCapabilities } from "@t3tools/provider-cursor/testing";
import * as CommandPolicy from "./CommandPolicy.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const commandId = CommandId.make("command-policy-test");
const threadId = ThreadId.make("command-policy-thread");
const activeRunId = RunId.make("command-policy-active-run");
const activeAttemptId = RunAttemptId.make("command-policy-active-attempt");
const userMessageId = MessageId.make("command-policy-user-message");

const baseCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;

function capabilities(
  override: (current: OrchestrationV2ProviderCapabilities) => OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities {
  return override(baseCapabilities);
}

type AttemptTurn = Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "status" | "ordinal">;

const attemptTurn = (
  status: AttemptTurn["status"],
  ordinal = 1,
  runAttemptId: AttemptTurn["runAttemptId"] = activeAttemptId,
): AttemptTurn => ({ runAttemptId, status, ordinal });

const queuedOnlyCapabilities = capabilities((current) => ({
  ...current,
  turns: {
    ...current.turns,
    supportsActiveSteering: false,
    supportsQueuedMessages: true,
    supportsSteeringByInterruptRestart: true,
  },
}));

function dispatchProjection(
  sessionCapabilities?: OrchestrationV2ProviderCapabilities,
  options: {
    readonly status?: OrchestrationV2Run["status"];
    readonly providerTurns?: ReadonlyArray<AttemptTurn>;
  } = {},
): OrchestrationV2ThreadProjection {
  const providerThreadId = ProviderThreadId.make("command-policy-provider-thread");
  const providerSessionId = ProviderSessionId.make("command-policy-provider-session");
  return {
    runs:
      sessionCapabilities === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: options.status ?? "running",
              providerThreadId,
              activeAttemptId,
              userMessageId,
            },
          ],
    messages: [{ id: userMessageId, text: "first", attachments: [] }],
    providerThreads:
      sessionCapabilities === undefined ? [] : [{ id: providerThreadId, providerSessionId }],
    providerSessions:
      sessionCapabilities === undefined
        ? []
        : [{ id: providerSessionId, capabilities: sessionCapabilities }],
    providerTurns:
      options.providerTurns ?? (sessionCapabilities === undefined ? [] : [attemptTurn("running")]),
  } as unknown as OrchestrationV2ThreadProjection;
}

const autoDispatch = (createdBy: "agent" | "user") =>
  ({
    dispatchMode: { type: "start_immediately" },
    deliveryIntent: "auto",
    text: "follow-up",
    attachments: [],
    createdBy,
  }) as const;

it("resolves automatic message delivery from authoritative provider capabilities", () => {
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "start_immediately" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(baseCapabilities),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(queuedOnlyCapabilities),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: false,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

const previousAttempt = RunAttemptId.make("previous-attempt");
const steerActive = { type: "steer_active", targetRunId: activeRunId } as const;
const queueAfterActive = { type: "queue_after_active" } as const;

it.each([
  ["preparing", [], steerActive],
  ["starting", [], steerActive],
  ["running", [attemptTurn("running", 1, previousAttempt)], steerActive],
  ["running", [attemptTurn("completed"), attemptTurn("pending", 2)], steerActive],
  ["running", [attemptTurn("completed")], queueAfterActive],
  ["running", [attemptTurn("pending"), attemptTurn("failed", 2)], queueAfterActive],
  ["waiting", [], queueAfterActive],
] as const)(
  "resolves delivery for a %s run with provider turns %j",
  (status, providerTurns, expected) => {
    const projection = dispatchProjection(baseCapabilities, { status, providerTurns });
    const intent = (delivery: "steer" | "restart") =>
      CommandPolicy.resolveMessageDispatchIntent(
        projection,
        { type: "start_immediately" },
        delivery,
      );
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, autoDispatch("agent")),
      expected,
    );
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, autoDispatch("user")),
      queueAfterActive,
    );
    assert.deepEqual(intent("steer"), steerActive);
    assert.deepEqual(intent("restart"), { type: "restart_active", targetRunId: activeRunId });
  },
);

it("queues agent auto during startup when the session only supports restarting", () => {
  const projection = dispatchProjection(queuedOnlyCapabilities, {
    status: "starting",
    providerTurns: [],
  });
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatch(projection, autoDispatch("agent")),
    queueAfterActive,
  );
});

// regression: #26695 an interrupt-restart steer cancels Copilot's background agents
it("queues a steer for a provider that cannot steer either way", () => {
  const projection = dispatchProjection(
    capabilities((current) => ({
      ...current,
      turns: {
        ...current.turns,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
    })),
  );
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        projection,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: RunId.make("command-policy-missing-run"),
    }),
    { type: "steer_active", targetRunId: RunId.make("command-policy-missing-run") },
  );
});

// regression: #32606 a slash command steered into a running turn replaced the task
it.each([
  ["/compact", { type: "queue_after_active" }],
  ["/home/me/x.ts fails", { type: "steer_active", targetRunId: activeRunId }],
] as const)("steers %j only when it is not a slash command", (text, expected) => {
  const projection = dispatchProjection(baseCapabilities);
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "start_immediately" },
        deliveryIntent,
        text,
        attachments: [],
        createdBy: "user",
      }),
      expected,
    );
  }
});

it.each(["/compact"])("queues a steer sent while %s runs", (text) => {
  const projection = dispatchProjection(baseCapabilities);
  const maintenance = {
    ...projection,
    messages: [{ id: userMessageId, text, attachments: [] }],
  } as unknown as OrchestrationV2ThreadProjection;
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        maintenance,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(maintenance, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      maintenance,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

const layer = it.layer(CommandPolicy.layer);

layer("CommandPolicyV2", (it) => {
  it.effect("falls back to portable context when Cursor cannot fork natively", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;

      const result = yield* policy.decideForkExecution({
        commandId,
        threadId,
        providerInstanceId: ProviderInstanceId.make("cursor"),
        capabilities: CursorProviderCapabilities,
        sameProvider: true,
        hasStrongNativeSource: true,
        hasNativeTurnBoundary: false,
        sourceRunStatus: "completed",
        fromSpecificTurn: true,
        sourceBusy: false,
      });

      assert.equal(result, "portable_context");
    }),
  );

  it.effect.each([
    {
      provider: "codex",
      capabilities: CodexProviderCapabilities,
      hasNativeTurnBoundary: true,
      busyStrategy: "native_fork",
    },
    {
      provider: "codex without busy forks",
      capabilities: {
        ...CodexProviderCapabilities,
        threads: { ...CodexProviderCapabilities.threads, canForkWhileSourceRunning: undefined },
      },
      hasNativeTurnBoundary: true,
      busyStrategy: "portable_context",
    },
    {
      provider: "codex",
      capabilities: CodexProviderCapabilities,
      hasNativeTurnBoundary: false,
      busyStrategy: "portable_context",
    },
    {
      provider: "claudeAgent",
      capabilities: ClaudeProviderCapabilities,
      hasNativeTurnBoundary: false,
      busyStrategy: "native_fork",
    },
  ] satisfies ReadonlyArray<{
    provider: string;
    capabilities: OrchestrationV2ProviderCapabilities;
    hasNativeTurnBoundary: boolean;
    busyStrategy: CommandPolicy.ForkExecutionPolicyV2;
  }>)(
    "forks a busy $provider source with hasNativeTurnBoundary=$hasNativeTurnBoundary as $busyStrategy",
    ({ capabilities, hasNativeTurnBoundary, busyStrategy }) =>
      Effect.gen(function* () {
        const policy = yield* CommandPolicy.CommandPolicyV2;
        const decide = (sourceBusy: boolean) =>
          policy.decideForkExecution({
            commandId,
            threadId,
            providerInstanceId: ProviderInstanceId.make("custom-instance"),
            capabilities,
            sameProvider: true,
            hasStrongNativeSource: true,
            hasNativeTurnBoundary,
            sourceRunStatus: "completed",
            fromSpecificTurn: true,
            sourceBusy,
          });

        assert.equal(yield* decide(false), "native_fork");
        assert.equal(yield* decide(true), busyStrategy);
      }),
  );
});
