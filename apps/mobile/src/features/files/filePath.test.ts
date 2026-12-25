import { describe, expect, it } from "vite-plus/test";

import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveMarkdownFileLinkPath,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
} from "./filePath";

describe("resolveFileLinkPath", () => {
  it.each(["~/.agents/AGENTS.md", "~\\.agents\\AGENTS.md"])(
    "preserves %s for the owning host",
    (path) => {
      const resolved = resolveFileLinkPath("/home/another-user/repo", path);
      expect(resolved).toBe("~/.agents/AGENTS.md");
      expect(fileRoutePathSegments(resolved!).join("/")).toBe(resolved);
      expect(resolveWorkspaceFilePath("/home/another-user/repo", resolved!)).toBe(resolved);
    },
  );

  it("preserves the home and filesystem roots through route serialization", () => {
    for (const root of ["/", "~/", "C:/", "C:\\"])
      expect(fileRoutePathSegments(root).join("/")).toBe(root);
  });

  it("resolves a ../ link above the workspace root like web, but not above /", () => {
    expect(resolveFileLinkPath("/repo/apps/web", "../../packages/shared/src/x.ts")).toBe(
      "/repo/packages/shared/src/x.ts",
    );
    expect(resolveFileLinkPath("/repo/apps/web", "../../../../x.ts")).toBeNull();
  });
});

describe("resolveMarkdownFileLinkPath", () => {
  it("collapses ../ in a link relative to the markdown file's folder", () => {
    expect(resolveMarkdownFileLinkPath("/repo", "/repo/docs/internals", "../operations/a.md")).toBe(
      "/repo/docs/operations/a.md",
    );
  });

  it("keeps an absolute link's ../ for the filesystem to resolve", () => {
    expect(
      resolveMarkdownFileLinkPath("/repo", "/repo/docs", "/tmp/artifacts/link/../only.txt"),
    ).toBe("/tmp/artifacts/link/../only.txt");
  });

  it("preserves home links for the owning host and resolves other links from the Markdown folder", () => {
    const resolve = (path: string) =>
      resolveMarkdownFileLinkPath("/home/u/repo", "/home/u/repo/docs", path);
    expect(resolve("~/notes.md")).toBe("~/notes.md");
    expect(resolve("other.md")).toBe("/home/u/repo/docs/other.md");
  });
});

describe("resolveWorkspaceRelativeFilePath", () => {
  it("converts absolute paths inside the workspace", () => {
    expect(
      resolveWorkspaceRelativeFilePath("/Users/julius/repo", "/Users/julius/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(resolveWorkspaceRelativeFilePath("C:\\repo", "c:\\repo\\src\\main.ts")).toBe(
      "src/main.ts",
    );
  });

  it("rejects paths outside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "/other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "../other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "/repo/../outside.txt")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath(null, "/repo/main.ts")).toBeNull();
  });
});
