// oxlint-disable effecttsgo/global-timers -- The visible desktop viewer schedules browser and native captures outside an Effect runtime.
import type { ComputerAutomationAction } from "@t3tools/contracts/computerActions";
import type {
  ComputerAutomationFrame,
  ComputerAutomationSnapshot,
} from "@t3tools/contracts/computerCaptureResult";
import type { ComputerObservationSummary } from "@t3tools/contracts/computerObservation";
import type { ComputerAutomationAccess } from "@t3tools/contracts/computerStatus";
import { createViewerKeys } from "./viewerKeys.ts";

export interface ViewerFrame {
  readonly frame: ComputerAutomationFrame;
  readonly contentHash: string;
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

export interface ViewerRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewerSurface {
  readonly width: number;
  readonly height: number;
}

export interface ViewerPoint {
  readonly x: number;
  readonly y: number;
}

export function selectDesktopObservation(
  rows: readonly ComputerObservationSummary[],
  selectedId: string | null,
) {
  return selectedId === null ? rows[0] : rows.find((row) => row.id === selectedId);
}

/** Reuse pixels only when the actionable frame describes the exact same display and image. */
export function applyViewerSnapshot(
  previous: ViewerFrame | null,
  snapshot: ComputerAutomationSnapshot,
): ViewerFrame | null {
  const { frame, screenshot } = snapshot;
  if (
    !frame ||
    !screenshot ||
    frame.displayId !== snapshot.display.id ||
    frame.width !== screenshot.width ||
    frame.height !== screenshot.height
  )
    return null;
  if (screenshot.state === "unchanged") {
    return previous?.contentHash === screenshot.contentHash &&
      previous.frame.displayId === frame.displayId &&
      previous.frame.width === frame.width &&
      previous.frame.height === frame.height
      ? { ...previous, frame }
      : null;
  }
  return {
    frame,
    contentHash: screenshot.contentHash,
    src: "data:" + screenshot.mimeType + ";base64," + screenshot.data,
    width: screenshot.width,
    height: screenshot.height,
  };
}

export function viewerPoint(
  rect: ViewerRect,
  frame: ComputerAutomationFrame,
  x: number,
  y: number,
): ViewerPoint | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    x < rect.left ||
    y < rect.top ||
    x >= rect.left + rect.width ||
    y >= rect.top + rect.height
  )
    return null;
  return {
    x: Math.floor(((x - rect.left) * frame.width) / rect.width),
    y: Math.floor(((y - rect.top) * frame.height) / rect.height),
  };
}

/** Maps a touch in a letterboxed ("contain") image surface into exact frame pixel space. */
export function containedViewerPoint(input: {
  readonly surface: ViewerSurface;
  readonly frame: ComputerAutomationFrame;
  readonly touch: ViewerPoint;
}): ViewerPoint | null {
  const { frame, surface, touch } = input;
  if (surface.width <= 0 || surface.height <= 0) return null;
  const scale = Math.min(surface.width / frame.width, surface.height / frame.height);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const displayedWidth = frame.width * scale;
  const displayedHeight = frame.height * scale;
  const left = (surface.width - displayedWidth) / 2;
  const top = (surface.height - displayedHeight) / 2;
  if (
    touch.x < left ||
    touch.x >= left + displayedWidth ||
    touch.y < top ||
    touch.y >= top + displayedHeight
  )
    return null;
  return {
    x: Math.max(0, Math.min(frame.width - 1, (touch.x - left) / scale)),
    y: Math.max(0, Math.min(frame.height - 1, (touch.y - top) / scale)),
  };
}

export interface ExclusiveViewer {
  open(access: ComputerAutomationAccess): Promise<void>;
  close(): Promise<void>;
}

/** Ensures a newly opened viewer cannot acquire a lease while the previous viewer is draining. */
export function createViewerSlot() {
  let current: ExclusiveViewer | null = null;
  let closing: Promise<void> = Promise.resolve();
  const close = (viewer: ExclusiveViewer) => {
    if (current !== viewer) return closing;
    current = null;
    const previous = closing;
    const drain = viewer.close();
    const released = Promise.allSettled([previous, drain]);
    const nextClosing = released.then(([prevResult, result]) => {
      // Clear settled rejections before reporting so an immediate retry in catch does not replay them.
      if (closing === nextClosing) closing = Promise.resolve();
      if (prevResult.status === "rejected") throw prevResult.reason;
      if (result.status === "rejected") throw result.reason;
    });
    closing = nextClosing;
    return nextClosing;
  };
  return {
    close,
    drain: () => closing,
    async open(viewer: ExclusiveViewer, access: ComputerAutomationAccess) {
      if (current && current !== viewer) void close(current).catch(() => {});
      current = viewer;
      try {
        await closing;
      } catch (cause) {
        if (current === viewer) current = null;
        throw cause;
      }
      if (current === viewer) await viewer.open(access);
    },
  };
}

interface ViewerTransport {
  request(access: ComputerAutomationAccess): Promise<unknown>;
  snapshot(knownHash?: string): Promise<ComputerAutomationSnapshot>;
  act(actions: readonly ComputerAutomationAction[]): Promise<unknown>;
  release(): Promise<unknown>;
  onFrame(frame: ViewerFrame | null, snapshot: ComputerAutomationSnapshot): void;
  onError(error: unknown): void;
}

/** One instance owns one visible viewer, its retained pixels, its capture loop and its input queue. */
export function createDesktopViewer(transport: ViewerTransport) {
  let access: ComputerAutomationAccess | null = null;
  let closed = false;
  let acceptingKeys = false;
  let epoch = 0;
  let retained: ViewerFrame | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  const serial = <T>(work: () => Promise<T>) => {
    const result = tail.then(work);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const keys = createViewerKeys(async (action) => {
    await transport.act([action]);
  });
  const capture = async (generation: number) => {
    // Retained pixels own the content hash; if a frame is rejected, the next poll requests full pixels.
    const snapshot = await transport.snapshot(retained?.contentHash);
    if (closed || epoch !== generation) return;
    retained = applyViewerSnapshot(retained, snapshot);
    transport.onFrame(retained, snapshot);
    // A successful snapshot renews the human lease without reacquiring displaced control.
    timer = setTimeout(() => {
      void serial(async () => {
        if (!closed && epoch === generation) await capture(generation);
      }).catch(transport.onError);
    }, 1500);
  };
  return {
    keys: {
      down(physicalKey: string, key: string) {
        return acceptingKeys ? keys.down(physicalKey, key) : Promise.resolve();
      },
      up: keys.up,
    },
    blur: keys.blur,
    open(requested: ComputerAutomationAccess) {
      acceptingKeys = false;
      retained = null;
      const generation = ++epoch;
      clearTimeout(timer);
      return serial(async () => {
        if (closed || epoch !== generation) return;
        await keys.blur();
        await transport.request(requested);
        access = requested;
        acceptingKeys = !closed && epoch === generation && access === "control";
        if (!closed && epoch === generation) await capture(generation);
      });
    },
    act(actions: readonly ComputerAutomationAction[]) {
      return serial(async () => {
        if (!closed && access === "control") await transport.act(actions);
      });
    },
    close() {
      closed = true;
      acceptingKeys = false;
      retained = null;
      ++epoch;
      clearTimeout(timer);
      return serial(async () => {
        try {
          await keys.close();
        } finally {
          if (access !== null) await transport.release();
          access = null;
        }
      });
    },
  };
}
