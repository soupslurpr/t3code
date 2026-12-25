import { ComputerHostError } from "@t3tools/contracts/computerHost";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ComputerAutomationRouter from "../../../computer/ComputerAutomationRouter.ts";
import * as ComputerObservationStore from "../../../computer/ComputerObservationStore.ts";
import { DesktopTransfers } from "../../../computer/DesktopTransfers.ts";
import * as UserDesktopHosts from "../../../computer/UserDesktopHosts.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ThreadMonitorService } from "../../../threadMonitor/ThreadMonitorService.ts";
import type { ForkMcpRegistrationHelpers } from "../../McpHttpServer.ts";
import { handlers as agentDesktopHandlers } from "../agentDesktop/handlers.ts";
import { AgentDesktopToolkit } from "../agentDesktop/tools.ts";
import { ComputerToolkitHandlersLive } from "../computer/handlers.ts";
import { computerResult } from "../computer/results.ts";
import { ComputerToolkit } from "../computer/tools.ts";
import * as FollowHandlers from "../follow/handlers.ts";
import { FollowToolkit } from "../follow/tools.ts";
import {
  MonitorImageToolkitHandlersLive,
  MonitorStandardToolkitHandlersLive,
} from "../monitor/handlers.ts";
import {
  computerWatchInspectionResult,
  encodeComputerWatchRevisionResult,
  monitorToolFailure,
} from "../monitor/results.ts";
import { MonitorImageToolkit, MonitorStandardToolkit } from "../monitor/tools.ts";

const isComputerHostError = Schema.is(ComputerHostError);

export const makeForkTools = (helpers: ForkMcpRegistrationHelpers) => {
  const registerComputerTools = Effect.fn("McpHttpServer.registerComputerTools")(function* () {
    const services = yield* Effect.context<
      | DesktopTransfers
      | ComputerAutomationRouter.ComputerAutomationRouter
      | UserDesktopHosts.UserDesktopHosts
      | ComputerObservationStore.ComputerObservationStore
      | ThreadManagementService.ThreadManagementService
      | Digest.Digest
    >();
    const built = yield* helpers.decodeAsAdvertised(ComputerToolkit);
    for (const name of Object.keys(ComputerToolkit.tools) as Array<
      keyof typeof ComputerToolkit.tools
    >) {
      const tool = ComputerToolkit.tools[name];
      yield* helpers.registerImageTool(
        tool,
        (payload) =>
          built
            .handle(name, payload)
            .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
        (effect) => Effect.provide(effect, services),
        name,
        (error) =>
          isComputerHostError(error)
            ? error.computerFailure.message
            : (helpers.parameterValidationMessage(error) ?? "Desktop operation failed."),
        computerResult,
      );
    }
  });

  const registerMonitorImageTools = Effect.fn("McpHttpServer.registerMonitorImageTools")(
    function* () {
      const services = yield* Effect.context<
        | ThreadMonitorService
        | ThreadManagementService.ThreadManagementService
        | ComputerObservationStore.ComputerObservationStore
      >();
      const built = yield* helpers.decodeAsAdvertised(MonitorImageToolkit);
      for (const name of Object.keys(MonitorImageToolkit.tools) as Array<
        keyof typeof MonitorImageToolkit.tools
      >) {
        const tool = MonitorImageToolkit.tools[name];
        yield* helpers.registerImageTool(
          tool,
          (payload) =>
            built
              .handle(name, payload)
              .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
          (effect) => Effect.provide(effect, services),
          name,
          "Monitor operation failed.",
          (encodedResult) =>
            tool.name === "computer_watch_inspect"
              ? computerWatchInspectionResult(encodedResult)
              : encodeComputerWatchRevisionResult(encodedResult),
          (cause) => {
            const firstError = cause.reasons.find(Cause.isFailReason)?.error;
            return monitorToolFailure(
              tool.name,
              cause,
              firstError === undefined ? undefined : helpers.parameterValidationMessage(firstError),
            );
          },
        );
      }
    },
  );

  const layerComputerTools = helpers.imageToolRegistration(
    registerComputerTools(),
    ComputerToolkitHandlersLive,
  );

  const layerMonitorToolkit = Layer.mergeAll(
    helpers.toolkitRegistration(MonitorStandardToolkit, MonitorStandardToolkitHandlersLive),
    helpers.imageToolRegistration(registerMonitorImageTools(), MonitorImageToolkitHandlersLive),
  );

  const layerForkTools = Layer.mergeAll(
    layerComputerTools,
    helpers.toolkitRegistration(AgentDesktopToolkit, agentDesktopHandlers),
    layerMonitorToolkit,
    helpers.toolkitRegistration(FollowToolkit, FollowHandlers.layer),
  );

  return { layerMonitorToolkit, layerForkTools };
};
