import type { ComputerAutomationSnapshot } from "@t3tools/contracts/computerCaptureResult";
import { expect, it, vi } from "vite-plus/test";
import {
  applyViewerSnapshot,
  containedViewerPoint,
  createDesktopViewer,
  createViewerSlot,
  viewerPoint,
} from "./viewer.ts";

const baseFrame = {
  id: "first",
  displayId: "primary",
  coordinateSpace: "image-pixels" as const,
  width: 80,
  height: 50,
  toDesktopLogical: { scaleX: 2, scaleY: 2, offsetX: 10, offsetY: 20 },
};

const baseSnapshot: ComputerAutomationSnapshot = {
  display: {
    id: "primary",
    label: "Primary",
    primary: true,
    scaleFactor: 2,
    bounds: { x: 10, y: 20, width: 160, height: 100 },
  },
  cursor: null,
  frame: baseFrame,
  captureSource: "virtual-display",
  screenshot: {
    state: "image",
    contentHash: "a",
    mimeType: "image/png",
    data: "AQ==",
    encoding: { format: "png" },
    sizeBytes: 1,
    width: 80,
    height: 50,
  },
};

it("drains in-flight input and releases an acquired lease when the viewer closes", async () => {
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const sent: string[] = [];
  const snapshot: ComputerAutomationSnapshot = {
    display: {
      id: "display",
      label: "Primary",
      primary: true,
      bounds: { x: 0, y: 0, width: 32, height: 32 },
      scaleFactor: 1,
    },
    cursor: null,
    captureSource: "virtual-display",
  };
  const viewer = createDesktopViewer({
    async request() {
      sent.push("request");
    },
    async snapshot() {
      return snapshot;
    },
    async act(actions) {
      for (const action of actions) {
        sent.push(action.type);
        if (action.type === "key_down") {
          started.resolve();
          await complete.promise;
        }
      }
    },
    async release() {
      sent.push("release");
    },
    onFrame() {
      sent.push("frame");
    },
    onError(error) {
      throw error;
    },
  });
  await viewer.keys.down("KeyA", "a");
  await viewer.open("control");
  const press = viewer.keys.down("ControlLeft", "Control");
  await started.promise;
  const closed = viewer.close();
  await viewer.keys.down("KeyB", "b");
  complete.resolve();
  await Promise.all([press, closed, viewer.close()]);
  expect(sent).toEqual(["request", "frame", "key_down", "key_up", "release"]);
});

it("clears its cached content hash when an unchanged frame is rejected so the next poll requests full pixels", async () => {
  vi.useFakeTimers();
  try {
    const knownHashes: Array<string | undefined> = [];
    const receivedFrames: Array<string | null> = [];
    const responses: ComputerAutomationSnapshot[] = [
      baseSnapshot,
      {
        ...baseSnapshot,
        frame: { ...baseFrame, id: "resized", width: 40 },
        screenshot: { state: "unchanged", contentHash: "a", width: 40, height: 50 },
      },
      {
        ...baseSnapshot,
        frame: { ...baseFrame, id: "recovered", width: 40 },
        screenshot: {
          state: "image",
          contentHash: "b",
          mimeType: "image/png",
          data: "Ag==",
          encoding: { format: "png" },
          sizeBytes: 1,
          width: 40,
          height: 50,
        },
      },
    ];
    let index = 0;
    const viewer = createDesktopViewer({
      async request() {},
      async snapshot(knownHash) {
        knownHashes.push(knownHash);
        return responses[index++] ?? responses.at(-1)!;
      },
      async act() {},
      async release() {},
      onFrame(frame) {
        receivedFrames.push(frame ? frame.frame.id : null);
      },
      onError(error) {
        throw error;
      },
    });
    await viewer.open("view");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(1500);
    await viewer.close();
    expect(knownHashes).toEqual([undefined, "a", undefined]);
    expect(receivedFrames).toEqual(["first", null, "recovered"]);
  } finally {
    vi.useRealTimers();
  }
});

it("uses a fresh frame for unchanged pixels and discards pixels from a different image or display", () => {
  const first = applyViewerSnapshot(null, baseSnapshot);
  const second = {
    ...baseSnapshot,
    frame: { ...baseFrame, id: "second" },
    screenshot: { state: "unchanged" as const, contentHash: "a", width: 80, height: 50 },
  };
  expect(applyViewerSnapshot(first, second)).toEqual({ ...first, frame: second.frame });
  expect(
    applyViewerSnapshot(first, {
      ...second,
      screenshot: { ...second.screenshot, contentHash: "b" },
    }),
  ).toBeNull();
  expect(
    applyViewerSnapshot(first, { ...second, frame: { ...baseFrame, displayId: "secondary" } }),
  ).toBeNull();
  expect(
    applyViewerSnapshot(first, {
      ...second,
      frame: { ...baseFrame, width: 40 },
      screenshot: { ...second.screenshot, width: 40 },
    }),
  ).toBeNull();
  expect(applyViewerSnapshot(null, second)).toBeNull();
});

it("maps scaled DOM rects and letterboxed contain surfaces into exact frame coordinates", () => {
  const rect = { left: 20, top: 5, width: 160, height: 100 };
  expect(viewerPoint(rect, baseFrame, 178, 104)).toEqual({ x: 79, y: 49 });
  expect(viewerPoint(rect, baseFrame, 180, 10)).toBeNull();
  expect(viewerPoint(rect, baseFrame, 19, 90)).toBeNull();

  const widescreenFrame = { ...baseFrame, width: 1_600, height: 900 };
  expect(
    containedViewerPoint({
      surface: { width: 400, height: 400 },
      frame: widescreenFrame,
      touch: { x: 200, y: 200 },
    }),
  ).toEqual({ x: 800, y: 450 });
  expect(
    containedViewerPoint({
      surface: { width: 400, height: 400 },
      frame: widescreenFrame,
      touch: { x: 200, y: 40 },
    }),
  ).toBeNull();
});

it("drains the previous viewer and skips a viewer dismissed while waiting for control", async () => {
  const slot = createViewerSlot();
  const release = Promise.withResolvers<void>();
  const first = { open: vi.fn(async () => {}), close: vi.fn(() => release.promise) };
  const middle = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const last = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };

  await slot.open(first, "control");
  const waiting = slot.open(middle, "view");
  const dismissed = slot.close(middle);
  const opened = slot.open(last, "control");
  expect(first.close).toHaveBeenCalledOnce();
  expect(middle.close).toHaveBeenCalledOnce();
  expect(last.open).not.toHaveBeenCalled();
  release.resolve();
  await Promise.all([waiting, dismissed, opened]);
  expect(middle.open).not.toHaveBeenCalled();
  expect(last.open).toHaveBeenCalledExactlyOnceWith("control");
});

it("reports failed handback before allowing a new acquire and supports an explicit retry", async () => {
  const slot = createViewerSlot();
  const release = Promise.withResolvers<void>();
  const first = { open: vi.fn(async () => {}), close: vi.fn(() => release.promise) };
  const next = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  await slot.open(first, "control");
  const handback = slot.close(first);
  const switching = slot.open(next, "view");
  release.reject(new Error("Lease release failed"));
  await expect(handback).rejects.toThrow("Lease release failed");
  await expect(switching).rejects.toThrow("Lease release failed");
  expect(next.open).not.toHaveBeenCalled();
  await slot.open(next, "view");
  expect(next.open).toHaveBeenCalledExactlyOnceWith("view");
});

it("allows an immediate reopen directly from the catch of a failed close", async () => {
  const slot = createViewerSlot();
  const first = {
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {
      throw new Error("Lease release failed");
    }),
  };
  const next = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  await slot.open(first, "view");
  let caught: unknown;
  await slot.close(first).catch((error) => {
    caught = error;
    return slot.open(next, "view");
  });
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("Lease release failed");
  expect(next.open).toHaveBeenCalledExactlyOnceWith("view");
});

it("propagates an earlier failed release when a pending viewer is superseded, then allows immediate retry", async () => {
  const slot = createViewerSlot();
  const firstRelease = Promise.withResolvers<void>();
  const first = { open: vi.fn(async () => {}), close: vi.fn(() => firstRelease.promise) };
  const middle = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const last = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };

  await slot.open(first, "control");
  const waitingMiddle = slot.open(middle, "view");
  const waitingLast = slot.open(last, "control");
  firstRelease.reject(new Error("First lease release failed"));

  await expect(waitingMiddle).rejects.toThrow("First lease release failed");
  let lastError: unknown;
  await waitingLast.catch((error) => {
    lastError = error;
    return slot.open(last, "control");
  });
  expect(lastError).toBeInstanceOf(Error);
  expect((lastError as Error).message).toBe("First lease release failed");
  expect(middle.open).not.toHaveBeenCalled();
  expect(last.open).toHaveBeenCalledExactlyOnceWith("control");
});
