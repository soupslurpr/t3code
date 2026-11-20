import { describe, expect, it } from "vite-plus/test";
import { resolveInlineCodeFileTarget } from "@t3tools/shared/markdownLinks";

import { confirmedInlineFileHref, resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });
  it("navigates confirmed directories and extensionless files under an arbitrary host root", () => {
    for (const [path, kind, expected] of [
      ["/scratch/bin/run", "file", "/scratch/bin/run"],
      ["/scratch/screens.pdf", "directory", "/scratch/screens.pdf/"],
      ["~/.gemini/config/AGENTS.md", "file", "~/.gemini/config/AGENTS.md"],
    ] as const) {
      const href = confirmedInlineFileHref({ path }, kind)!;
      expect(resolveMarkdownLinkPresentation(href)).toMatchObject({ kind: "file", path: expected });
    }
  });

  it("activates the verified path across a possible symlink", () => {
    const target = resolveInlineCodeFileTarget("./dir/../run", "/scratch")!;
    expect(target.path).toBe("/scratch/dir/../run");
    const href = confirmedInlineFileHref(target, "file")!;
    expect(resolveMarkdownLinkPresentation(href)).toMatchObject({
      kind: "file",
      path: target.path,
    });
  });

  it("does not style app routes as file links", () => {
    expect(resolveMarkdownLinkPresentation("/chat/settings")).toEqual({
      kind: "link",
      href: null,
    });
  });
});
