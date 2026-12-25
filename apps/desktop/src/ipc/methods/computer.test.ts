import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerAutomationSnapshot } from "@t3tools/contracts/computerCaptureResult";
import type { ComputerAutomationStatus } from "@t3tools/contracts/computerStatus";
import type { DesktopComputerAutomationContext } from "@t3tools/contracts/desktopComputerContext";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ComputerUseCoordinator from "../../computer/ComputerUseCoordinator.ts";
import * as UserDesktopIdentity from "../../computer/UserDesktopIdentity.ts";
import * as IpcChannels from "../channels.ts";
import * as ComputerIpc from "./computer.ts";

const context: DesktopComputerAutomationContext = {
  controllerId: "controller-1",
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};

const userStatus: ComputerAutomationStatus = {
  desktop: { id: "user-desktop-1", kind: "user", label: "Test desktop" },
  available: true,
  backend: "gnome-wayland-portal",
  permission: "remembered",
  rememberedAccess: ["view", "control"],
  displayState: "active",
  keepAwake: false,
  displays: [],
  cursor: null,
};

const userSnapshot: ComputerAutomationSnapshot = {
  display: {
    id: "display-1",
    label: "Primary",
    primary: true,
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
    scaleFactor: 1,
  },
  cursor: null,
  captureSource: "screen-cast-stream",
};

const methodByChannel = new Map<string, (typeof ComputerIpc.userDesktopMethods)[number]>(
  ComputerIpc.userDesktopMethods.map((method) => [method.channel, method]),
);

function getMethod(channel: string) {
  const method = methodByChannel.get(channel);
  if (method === undefined) throw new Error(`Missing IPC method for ${channel}`);
  return method;
}

const ipcHarness = Effect.gen(function* () {
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
  const coordinator = ComputerUseCoordinator.ComputerUseCoordinator.of({
    status: () => record("status").pipe(Effect.as(userStatus)),
    requestView: () => record("requestView").pipe(Effect.as(userStatus)),
    requestControl: () => record("requestControl").pipe(Effect.as(userStatus)),
    rememberView: () => record("rememberView").pipe(Effect.as(userStatus)),
    rememberControl: () => record("rememberControl").pipe(Effect.as(userStatus)),
    forceRelease: () => record("forceRelease").pipe(Effect.as(userStatus)),
    forceForget: () => record("forceForget"),
    requestAvailability: () => record("requestAvailability").pipe(Effect.as(userStatus)),
    releaseAvailability: () => record("releaseAvailability").pipe(Effect.as(userStatus)),
    snapshot: () => record("snapshot").pipe(Effect.as(userSnapshot)),
    act: () => record("act").pipe(Effect.as([])),
    interrupt: () => record("interrupt").pipe(Effect.as(userStatus)),
    release: () => record("release").pipe(Effect.as(userStatus)),
    forget: () => record("forget"),
  });
  const layer = Layer.merge(
    Layer.succeed(ComputerUseCoordinator.ComputerUseCoordinator, coordinator),
    Layer.succeed(
      UserDesktopIdentity.UserDesktopIdentity,
      UserDesktopIdentity.UserDesktopIdentity.of({
        registration: {
          protocolVersion: 1,
          desktopId: "user-desktop-1",
          defaultLabel: "Test desktop",
          platform: "linux",
          capabilities: ["view", "control", "availability"],
        },
      }),
    ),
  );
  return { calls, layer };
});

const localDesktop = { kind: "user", desktopId: "user-desktop-1" } as const;
const otherUserDesktop = { kind: "user", desktopId: "user-desktop-other" } as const;
const agentDesktop = { kind: "agent", desktopId: "agent-desktop-1" } as const;

const desktopTargetedCases = [
  {
    name: "status",
    channel: IpcChannels.COMPUTER_AUTOMATION_STATUS_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "requestAvailability",
    channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_AVAILABILITY_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: true,
  },
  {
    name: "releaseAvailability",
    channel: IpcChannels.COMPUTER_AUTOMATION_RELEASE_AVAILABILITY_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: true,
  },
  {
    name: "requestView",
    channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_VIEW_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "requestControl",
    channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_CONTROL_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "rememberView",
    channel: IpcChannels.COMPUTER_AUTOMATION_REMEMBER_VIEW_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "rememberControl",
    channel: IpcChannels.COMPUTER_AUTOMATION_REMEMBER_CONTROL_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "forceRelease",
    channel: IpcChannels.COMPUTER_AUTOMATION_FORCE_RELEASE_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "interrupt",
    channel: IpcChannels.COMPUTER_AUTOMATION_INTERRUPT_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "forceForgetControl",
    channel: IpcChannels.COMPUTER_AUTOMATION_FORCE_FORGET_CONTROL_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "snapshot",
    channel: IpcChannels.COMPUTER_AUTOMATION_SNAPSHOT_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "act",
    channel: IpcChannels.COMPUTER_AUTOMATION_ACT_CHANNEL,
    payload: (desktop: unknown) => ({
      context,
      input: { desktop, actions: [{ type: "wait", durationMs: 1 }], observation: false },
    }),
    agentRejectedBySchema: false,
  },
  {
    name: "release",
    channel: IpcChannels.COMPUTER_AUTOMATION_RELEASE_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
  {
    name: "forgetControl",
    channel: IpcChannels.COMPUTER_AUTOMATION_FORGET_CONTROL_CHANNEL,
    payload: (desktop: unknown) => ({ context, input: { desktop } }),
    agentRejectedBySchema: false,
  },
] as const;

describe("desktop.ipc.computer", () => {
  it("covers every user-desktop IPC method", () => {
    assert.deepEqual(
      desktopTargetedCases.map((testCase) => testCase.channel).toSorted(),
      ComputerIpc.userDesktopMethods.map((method) => method.channel).toSorted(),
    );
  });

  it.effect("routes local user-desktop calls and preserves distinct observation defaults", () =>
    Effect.gen(function* () {
      const harness = yield* ipcHarness;
      yield* Effect.gen(function* () {
        const statusResult = yield* getMethod(
          IpcChannels.COMPUTER_AUTOMATION_STATUS_CHANNEL,
        ).handler({
          context,
          input: { desktop: localDesktop },
        });
        assert.deepEqual(statusResult, { ok: true, value: userStatus });

        // requestView observes by default; rememberView does not observe unless requested.
        const viewResult = yield* getMethod(
          IpcChannels.COMPUTER_AUTOMATION_REQUEST_VIEW_CHANNEL,
        ).handler({ context, input: { desktop: localDesktop } });
        assert.isTrue((viewResult as { ok: boolean }).ok);

        const preparedResult = yield* getMethod(
          IpcChannels.COMPUTER_AUTOMATION_REQUEST_CONTROL_CHANNEL,
        ).handler({ context, input: { desktop: localDesktop, acquireLease: false } });
        assert.deepEqual(preparedResult, { ok: true, value: { status: userStatus } });

        const rememberedResult = yield* getMethod(
          IpcChannels.COMPUTER_AUTOMATION_REMEMBER_VIEW_CHANNEL,
        ).handler({ context, input: { desktop: localDesktop } });
        assert.deepEqual(rememberedResult, { ok: true, value: { status: userStatus } });

        assert.deepEqual(yield* Ref.get(harness.calls), [
          "status",
          "requestView",
          "snapshot",
          "status",
          "requestControl",
          "rememberView",
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(desktopTargetedCases)(
    "rejects non-local user desktop on $name without calling coordinator",
    (testCase) =>
      Effect.gen(function* () {
        const harness = yield* ipcHarness;
        const result = (yield* getMethod(testCase.channel)
          .handler(testCase.payload(otherUserDesktop))
          .pipe(Effect.provide(harness.layer))) as {
          readonly ok: boolean;
          readonly error?: { readonly code: string };
        };
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error?.code, "desktop-target-mismatch");
        assert.deepEqual(yield* Ref.get(harness.calls), []);
      }),
  );

  it.effect.each(desktopTargetedCases)(
    "rejects agent desktop on $name without calling coordinator",
    (testCase) =>
      Effect.gen(function* () {
        const harness = yield* ipcHarness;
        const outcome = yield* Effect.result(
          getMethod(testCase.channel)
            .handler(testCase.payload(agentDesktop))
            .pipe(Effect.provide(harness.layer)),
        );
        if (testCase.agentRejectedBySchema) {
          assert.strictEqual(outcome._tag, "Failure");
        } else {
          if (outcome._tag !== "Success") assert.fail("expected bounded IPC failure result");
          const result = outcome.success as {
            readonly ok: boolean;
            readonly error?: { readonly detail?: string };
          };
          assert.strictEqual(result.ok, false);
          assert.match(result.error?.detail ?? "", /environment server/u);
        }
        assert.deepEqual(yield* Ref.get(harness.calls), []);
      }),
  );
});
