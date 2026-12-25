import type {
  ComputerHostRegistration,
  ComputerHostRequest,
  ComputerHostEvent,
} from "@t3tools/contracts/computerHost";
import type { PreviewAutomationResponse } from "@t3tools/contracts/previewAutomation";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { serializeComputerAutomationError } from "./computerAutomationErrors";

type AutomationStreamResult<E> = AsyncResult.AsyncResult<ComputerHostEvent, E>;

export function createComputerHostRequestConsumerAtom<E>(options: {
  readonly requestsAtom: Atom.Atom<AutomationStreamResult<E>>;
  readonly clientId: ComputerHostRegistration["clientId"];
  readonly connectionAtom: Atom.Writable<ComputerHostEvent["connectionId"] | null>;
  readonly environmentId: ComputerHostRegistration["environmentId"];
  readonly requestHandlerAtom: Atom.Atom<{
    readonly handle: (request: ComputerHostRequest, signal: AbortSignal) => Promise<unknown>;
    readonly cancel?: (request: ComputerHostRequest) => Promise<void>;
  }>;
  readonly respond: (response: PreviewAutomationResponse) => Promise<unknown>;
  readonly lifecycle?: (event: Extract<ComputerHostEvent, { type: "lifecycle" }>) => Promise<void>;
  readonly label: string;
}): Atom.Atom<void> {
  return Atom.make((get) => {
    get.mount(options.connectionAtom);
    get.mount(options.requestHandlerAtom);
    let disposed = false;
    let activeConnectionId: ComputerHostEvent["connectionId"] | null = null;
    let connectionExplicitlyAnnounced = false;
    let reportedConnectionId: ComputerHostEvent["connectionId"] | null = null;
    let requestsVersion = 0;
    const activeRequests = new Map<
      string,
      {
        readonly controller: AbortController;
        readonly request: ComputerHostRequest;
        readonly cancel: ((request: ComputerHostRequest) => Promise<void>) | undefined;
      }
    >();

    const cancelRequest = (requestId: string, preserveDesktopAccess = false) => {
      const active = activeRequests.get(requestId);
      if (active === undefined) return;
      activeRequests.delete(requestId);
      active.controller.abort();
      if (!preserveDesktopAccess && active.cancel !== undefined) {
        void active.cancel(active.request).catch(() => undefined);
      }
    };

    const cancelAllRequests = () => {
      for (const requestId of activeRequests.keys()) cancelRequest(requestId);
    };

    const consume = (result: AutomationStreamResult<E>) => {
      if (AsyncResult.isFailure(result)) {
        cancelAllRequests();
        activeConnectionId = null;
        connectionExplicitlyAnnounced = false;
        reportedConnectionId = null;
        get.set(options.connectionAtom, null);
        return;
      }
      if (!AsyncResult.isSuccess(result)) return;
      const event = result.value;
      if (event.type === "connected") {
        if (activeConnectionId !== null && activeConnectionId !== event.connectionId) {
          cancelAllRequests();
        }
        activeConnectionId = event.connectionId;
        connectionExplicitlyAnnounced = true;
      } else if (activeConnectionId === null) {
        activeConnectionId = event.connectionId;
      } else if (activeConnectionId !== event.connectionId) {
        if (connectionExplicitlyAnnounced) return;
        activeConnectionId = event.connectionId;
      }
      if (reportedConnectionId !== event.connectionId) {
        reportedConnectionId = event.connectionId;
        get.set(options.connectionAtom, event.connectionId);
      }
      if (event.type === "connected") {
        return;
      }
      if (event.type === "cancel") {
        cancelRequest(event.requestId, event.preserveDesktopAccess);
        return;
      }
      if (event.type === "lifecycle") {
        void options.lifecycle?.(event).catch(() => undefined);
        return;
      }
      const request = event.request;
      cancelRequest(request.requestId);
      const handler = get.once(options.requestHandlerAtom);
      const controller = new AbortController();
      const active = { controller, request, cancel: handler.cancel };
      activeRequests.set(request.requestId, active);
      void handler
        .handle(request, controller.signal)
        .then(
          (value) => {
            if (controller.signal.aborted) return;
            return options.respond({
              clientId: options.clientId,
              connectionId: event.connectionId,
              requestId: request.requestId,
              ok: true,
              ...(value === undefined ? {} : { result: value }),
            });
          },
          (error) => {
            if (controller.signal.aborted) return;
            return options.respond({
              clientId: options.clientId,
              connectionId: event.connectionId,
              requestId: request.requestId,
              ok: false,
              error: serializeComputerAutomationError(error),
            });
          },
        )
        .finally(() => {
          if (activeRequests.get(request.requestId) === active) {
            activeRequests.delete(request.requestId);
          }
        });
    };

    get.addFinalizer(() => {
      disposed = true;
      cancelAllRequests();
    });
    const initialRequest = get.once(options.requestsAtom);
    if (AsyncResult.isSuccess(initialRequest)) {
      activeConnectionId = initialRequest.value.connectionId;
      connectionExplicitlyAnnounced = initialRequest.value.type === "connected";
      if (initialRequest.value.type === "connected") {
        reportedConnectionId = initialRequest.value.connectionId;
        get.set(options.connectionAtom, initialRequest.value.connectionId);
      }
    }
    get.subscribe(options.requestsAtom, (result) => {
      requestsVersion += 1;
      consume(result);
    });
    get.mount(options.requestsAtom);
    queueMicrotask(() => {
      const initialConnectionWasSkipped =
        AsyncResult.isSuccess(initialRequest) &&
        initialRequest.value.connectionId === activeConnectionId &&
        initialRequest.value.connectionId !== reportedConnectionId;
      if (!disposed && (requestsVersion === 0 || initialConnectionWasSkipped)) {
        consume(initialRequest);
      }
    });
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(options.label));
}
