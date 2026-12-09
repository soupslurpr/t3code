import * as DesktopOperationIds from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";

import * as AgentDesktopService from "./agentDesktop/AgentDesktopService.ts";
import * as AgentComputerHost from "./computer/AgentComputerHost.ts";
import * as ComputerAutomationRouter from "./computer/ComputerAutomationRouter.ts";
import * as ComputerObservationStore from "./computer/ComputerObservationStore.ts";
import * as NativeDesktopAuthorization from "./computer/DesktopExecutionAuthorizationChannel.ts";
import * as DesktopLifecycle from "./computer/DesktopThreadLifecycle.ts";
import * as DesktopTransfers from "./computer/DesktopTransfers.ts";
import * as UserDesktopHosts from "./computer/UserDesktopHosts.ts";
import { userDesktopTransferRouteLayer } from "./computer/userDesktopTransferHttp.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadWorktrees from "./orchestration-v2/ThreadWorktreeService.ts";
import * as MonitorSignalRoute from "./threadMonitor/signalRoute.ts";
import * as ThreadMonitor from "./threadMonitor/ThreadMonitor.ts";
import * as ThreadMonitorComputer from "./threadMonitor/ThreadMonitorComputer.ts";
import * as ThreadMonitorProcess from "./threadMonitor/ThreadMonitorProcess.ts";
import * as ThreadMonitorSignalCallbacks from "./threadMonitor/ThreadMonitorSignalCallbacks.ts";

export { MonitorSignalRoute, userDesktopTransferRouteLayer };

export const layerNativeDesktopAuthorization = NativeDesktopAuthorization.layer.pipe(
  Layer.provideMerge(DesktopLifecycle.layer),
);

export const layerComputerServices = Layer.mergeAll(
  ComputerAutomationRouter.layer.pipe(
    Layer.provide(AgentComputerHost.layer.pipe(Layer.provide(AgentDesktopService.backend))),
  ),
  ComputerObservationStore.layer,
).pipe(
  Layer.provideMerge(UserDesktopHosts.layer),
  Layer.provideMerge(AgentDesktopService.layer),
  Layer.provideMerge(layerNativeDesktopAuthorization),
);

export const layerThreadMonitorBase = ThreadMonitor.layer.pipe(
  Layer.provide(ThreadMonitorComputer.layer),
  Layer.provide(ThreadMonitorProcess.layer),
  Layer.provide(RuntimeLayer.layerEventSink),
  Layer.provideMerge(ProjectionStoreV2.layer),
  Layer.provideMerge(layerComputerServices),
);

export const layerForkServerServices = Layer.mergeAll(
  ThreadWorktrees.layer.pipe(
    Layer.provide([
      RuntimeLayer.layerEventSink,
      DesktopOperationIds.layer,
      ProjectionStoreV2.layer,
    ]),
  ),
  DesktopTransfers.layer.pipe(
    Layer.provide([RuntimeLayer.layerRuntimePolicyProvided, ProjectionStoreV2.layer]),
  ),
  ThreadMonitorSignalCallbacks.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink)),
);
