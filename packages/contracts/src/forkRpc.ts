import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { AgentDesktopHumanInvokeInput } from "./agentDesktopHuman.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId, ThreadMonitorId } from "./baseSchemas.ts";
import {
  ComputerHostError,
  ComputerHostEvent,
  ComputerHostFocus,
  ComputerHostRegistration,
} from "./computerHost.ts";
import { UserDesktopHumanInvokeInput } from "./computerHuman.ts";
import { PreviewAutomationResponse } from "./previewAutomation.ts";
import {
  ThreadMonitorComputerInspectInput,
  ThreadMonitorComputerInspection,
  ThreadMonitorComputerRevisionResult,
  ThreadMonitorComputerUpdateInput,
  ThreadMonitorError,
  ThreadMonitorSummaryList,
} from "./threadMonitor.ts";
import {
  ThreadWorktreeDetachInput,
  ThreadWorktreeDetachResult,
  ThreadWorktreeError,
  ThreadWorktreeRemoveInput,
  ThreadWorktreeRemoveResult,
} from "./threadWorktree.ts";
import { UserDesktopInventoryError, UserDesktopManagementError } from "./userDesktop.ts";

export const FORK_WS_METHODS = {
  threadWorktreeRemove: "threadWorktree.remove",
  threadWorktreeDetach: "threadWorktree.detach",
  previewAutomationConnect: "previewAutomation.connect",
  previewAutomationRespond: "previewAutomation.respond",
  previewAutomationFocusHost: "previewAutomation.focusHost",
  userDesktopHumanInvoke: "userDesktop.humanInvoke",
  agentDesktopHumanInvoke: "agentDesktop.humanInvoke",
  threadMonitorsSubscribe: "threadMonitors.subscribe",
  threadMonitorsCancel: "threadMonitors.cancel",
  threadMonitorsInspectWatch: "threadMonitors.inspectWatch",
  threadMonitorsUpdateWatch: "threadMonitors.updateWatch",
} as const;

const WsThreadWorktreeRemoveRpc = Rpc.make(FORK_WS_METHODS.threadWorktreeRemove, {
  payload: ThreadWorktreeRemoveInput,
  success: ThreadWorktreeRemoveResult,
  error: Schema.Union([ThreadWorktreeError, EnvironmentAuthorizationError]),
});
const WsThreadWorktreeDetachRpc = Rpc.make(FORK_WS_METHODS.threadWorktreeDetach, {
  payload: ThreadWorktreeDetachInput,
  success: ThreadWorktreeDetachResult,
  error: Schema.Union([ThreadWorktreeError, EnvironmentAuthorizationError]),
});
const WsComputerHostConnectRpc = Rpc.make(FORK_WS_METHODS.previewAutomationConnect, {
  payload: ComputerHostRegistration,
  success: ComputerHostEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});
const WsComputerHostRespondRpc = Rpc.make(FORK_WS_METHODS.previewAutomationRespond, {
  payload: PreviewAutomationResponse,
  error: EnvironmentAuthorizationError,
});
const WsComputerHostFocusRpc = Rpc.make(FORK_WS_METHODS.previewAutomationFocusHost, {
  payload: ComputerHostFocus,
  error: EnvironmentAuthorizationError,
});
const WsUserDesktopHumanInvokeRpc = Rpc.make(FORK_WS_METHODS.userDesktopHumanInvoke, {
  payload: UserDesktopHumanInvokeInput,
  success: Schema.Unknown,
  error: Schema.Union([
    ComputerHostError,
    UserDesktopInventoryError,
    UserDesktopManagementError,
    EnvironmentAuthorizationError,
  ]),
});
const WsAgentDesktopHumanInvokeRpc = Rpc.make(FORK_WS_METHODS.agentDesktopHumanInvoke, {
  payload: AgentDesktopHumanInvokeInput,
  success: Schema.Unknown,
  error: Schema.Union([ComputerHostError, EnvironmentAuthorizationError]),
});
const WsThreadMonitorsSubscribeRpc = Rpc.make(FORK_WS_METHODS.threadMonitorsSubscribe, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: ThreadMonitorSummaryList,
  error: Schema.Union([ThreadMonitorError, EnvironmentAuthorizationError]),
  stream: true,
});
const WsThreadMonitorsCancelRpc = Rpc.make(FORK_WS_METHODS.threadMonitorsCancel, {
  payload: Schema.Struct({ threadId: ThreadId, monitorId: ThreadMonitorId }),
  success: Schema.Void,
  error: Schema.Union([ThreadMonitorError, EnvironmentAuthorizationError]),
});
const WsThreadMonitorsInspectWatchRpc = Rpc.make(FORK_WS_METHODS.threadMonitorsInspectWatch, {
  payload: Schema.Struct({ threadId: ThreadId, inspect: ThreadMonitorComputerInspectInput }),
  success: ThreadMonitorComputerInspection,
  error: Schema.Union([ThreadMonitorError, EnvironmentAuthorizationError]),
});
const WsThreadMonitorsUpdateWatchRpc = Rpc.make(FORK_WS_METHODS.threadMonitorsUpdateWatch, {
  payload: Schema.Struct({ threadId: ThreadId, update: ThreadMonitorComputerUpdateInput }),
  success: ThreadMonitorComputerRevisionResult,
  error: Schema.Union([ThreadMonitorError, EnvironmentAuthorizationError]),
});

export const ForkWsRpcs = [
  WsThreadWorktreeRemoveRpc,
  WsThreadWorktreeDetachRpc,
  WsComputerHostConnectRpc,
  WsComputerHostRespondRpc,
  WsComputerHostFocusRpc,
  WsUserDesktopHumanInvokeRpc,
  WsAgentDesktopHumanInvokeRpc,
  WsThreadMonitorsSubscribeRpc,
  WsThreadMonitorsCancelRpc,
  WsThreadMonitorsInspectWatchRpc,
  WsThreadMonitorsUpdateWatchRpc,
] as const;
