import { describe, expect, it } from "vite-plus/test";

import {
  canManageProjectWorktrees,
  inferProjectTitleFromPath,
  resolveProjectPathForDispatch,
} from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

it("offers worktree actions only when the selected environment identifies a regular project", () => {
  const project = { workspaceRoot: "/one/scratch" };
  expect(canManageProjectWorktrees(project, { scratchWorkspaceRoot: "/one/scratch/" })).toBe(false);
  expect(canManageProjectWorktrees({ ...project, isScratch: true }, {})).toBe(false);
  expect(canManageProjectWorktrees(project, null)).toBe(false);
  expect(canManageProjectWorktrees(null, {})).toBe(false);
  expect(canManageProjectWorktrees(project, { scratchWorkspaceRoot: "/two/scratch" })).toBe(true);
  expect(canManageProjectWorktrees(project, {})).toBe(true);
});
