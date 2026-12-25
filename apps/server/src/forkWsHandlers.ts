import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as AgentDesktopHuman from "./agentDesktop/AgentDesktopHuman.ts";
import type { AgentDesktopService } from "./agentDesktop/AgentDesktopService.ts";
import type * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import type { ComputerAutomationRouter } from "./computer/ComputerAutomationRouter.ts";
import type * as ComputerObservationStore from "./computer/ComputerObservationStore.ts";
import type { DesktopExecutionAuthorizationChannel } from "./computer/DesktopExecutionAuthorizationChannel.ts";
import type { DesktopTransfers } from "./computer/DesktopTransfers.ts";
import * as UserDesktopHosts from "./computer/UserDesktopHosts.ts";
import * as UserDesktopHuman from "./computer/UserDesktopHuman.ts";
import type * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { ThreadWorktreeService } from "./orchestration-v2/ThreadWorktreeService.ts";
import { ThreadMonitorService } from "./threadMonitor/ThreadMonitorService.ts";
import type * as TaskFolders from "./workspace/TaskFolders.ts";

export type ForkWsSocketServices =
  | AgentDesktopService
  | ComputerAutomationRouter
  | DesktopTransfers
  | ThreadWorktreeService
  | DesktopExecutionAuthorizationChannel
  | UserDesktopHosts.UserDesktopHosts
  | ComputerObservationStore.ComputerObservationStore;

export const captureForkWsSocketServices = Effect.context<ForkWsSocketServices>();

export const makeForkWsHandlers = Effect.fn("ws.makeForkWsHandlers")(function* (input: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly currentSessionId: AuthSessionId;
  readonly serverEnvironment: ServerEnvironment.ServerEnvironment["Service"];
  readonly projectCommands: TaskFolders.ProjectCommands;
}) {
  const threadMonitors = yield* ThreadMonitorService;
  const threadWorktrees = yield* ThreadWorktreeService;
  const desktopHosts = yield* UserDesktopHosts.UserDesktopHosts;
  const desktopSocket = yield* Effect.cached(
    input.serverEnvironment.getEnvironmentId.pipe(
      Effect.orDie,
      Effect.map((id) => desktopHosts.forSocket(input.currentSession, id)),
    ),
  );

  return {
    threadWorktrees,
    handlers: {
      [WS_METHODS.threadMonitorsSubscribe]: (payload: {
        readonly threadId: Parameters<typeof threadMonitors.subscribeSummaries>[0];
      }) =>
        Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": payload.threadId }).pipe(
          Effect.as(threadMonitors.subscribeSummaries(payload.threadId)),
          Stream.unwrap,
        ),
      [WS_METHODS.threadMonitorsInspectWatch]: (
        payload: Parameters<typeof threadMonitors.inspectComputer>[0],
      ) => threadMonitors.inspectComputer(payload),
      [WS_METHODS.threadMonitorsUpdateWatch]: (
        payload: Parameters<typeof threadMonitors.updateComputer>[0],
      ) => threadMonitors.updateComputer(payload),
      [WS_METHODS.threadMonitorsCancel]: (payload: {
        readonly threadId: Parameters<typeof threadMonitors.cancel>[0]["threadId"];
        readonly monitorId?: Parameters<typeof threadMonitors.cancel>[0]["cancel"]["monitorId"];
      }) =>
        Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": payload.threadId }).pipe(
          Effect.andThen(
            threadMonitors.cancel({
              threadId: payload.threadId,
              cancel: payload.monitorId === undefined ? {} : { monitorId: payload.monitorId },
            }),
          ),
          Effect.asVoid,
        ),
      [WS_METHODS.threadWorktreeRemove]: (
        payload: Parameters<typeof threadWorktrees.remove>[1] & {
          readonly threadId: Parameters<typeof threadWorktrees.remove>[0];
        },
      ) =>
        threadWorktrees.remove(payload.threadId, {
          ...payload,
          projectCommands: input.projectCommands,
        }),
      [WS_METHODS.threadWorktreeDetach]: (
        payload: Parameters<typeof threadWorktrees.detach>[1] & {
          readonly threadId: Parameters<typeof threadWorktrees.detach>[0];
        },
      ) =>
        threadWorktrees.detach(payload.threadId, {
          ...payload,
          projectCommands: input.projectCommands,
        }),
      [WS_METHODS.previewAutomationConnect]: (
        payload: Parameters<ReturnType<typeof desktopHosts.forSocket>["connect"]>[0],
      ) => Stream.unwrap(desktopSocket.pipe(Effect.map((socket) => socket.connect(payload)))),
      [WS_METHODS.previewAutomationRespond]: (
        payload: Parameters<ReturnType<typeof desktopHosts.forSocket>["respond"]>[0],
      ) => desktopSocket.pipe(Effect.flatMap((socket) => socket.respond(payload))),
      [WS_METHODS.previewAutomationFocusHost]: (
        payload: Parameters<ReturnType<typeof desktopHosts.forSocket>["focus"]>[0],
      ) => desktopSocket.pipe(Effect.flatMap((socket) => socket.focus(payload))),
      [WS_METHODS.agentDesktopHumanInvoke]: (
        payload: Parameters<typeof AgentDesktopHuman.invoke>[2],
      ) =>
        input.serverEnvironment.getEnvironmentId.pipe(
          Effect.orDie,
          Effect.flatMap((id) => AgentDesktopHuman.invoke(id, input.currentSessionId, payload)),
        ),
      [WS_METHODS.userDesktopHumanInvoke]: (
        payload: Parameters<typeof UserDesktopHuman.invoke>[3],
      ) =>
        input.serverEnvironment.getEnvironmentId.pipe(
          Effect.orDie,
          Effect.flatMap((id) =>
            UserDesktopHuman.invoke(
              id,
              input.currentSessionId,
              input.currentSession.scopes,
              payload,
            ),
          ),
        ),
    },
  };
});
