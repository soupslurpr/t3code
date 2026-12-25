import {
  type FilePathPosition,
  fileLinkLabel,
  formatFilePathPosition,
  parseFileUrlHref,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import {
  inlineCodeFileKindMatches,
  markdownHrefForFilePath,
  safeDecodeURIComponent,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { MARKDOWN_FILE_ICON_SOURCES } from "./markdownFileIcons.generated";

export type MarkdownLinkPresentation =
  | {
      readonly kind: "external";
      readonly href: string;
      readonly host: string;
    }
  | {
      readonly kind: "file";
      readonly href: string;
      readonly icon: MarkdownFileIcon;
      readonly label: string;
      readonly path: string;
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly kind: "link";
      readonly href: string | null;
    };

export type MarkdownFileIcon = keyof typeof MARKDOWN_FILE_ICON_SOURCES;

export { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";

/** Native link and media APIs have no document scheme to inherit from protocol-relative URLs. */
export function normalizeNativeMarkdownUrl(value: string): string {
  return value.startsWith("//") ? `https:${value}` : value;
}

export function nativeMarkdownFileTarget(href: string): FilePathPosition | null {
  const target = parseMarkdownFileLink(href);
  if (target) return target;
  if (!href.startsWith("file:///")) return null;
  const url = parseFileUrlHref(href);
  return url ? splitFilePathPosition(safeDecodeURIComponent(url.path), url.hash) : null;
}

export function resolveMarkdownLinkPresentation(href: string): MarkdownLinkPresentation {
  const normalized = normalizeMarkdownLinkDestination(href);
  try {
    const parsed = new URL(normalizeNativeMarkdownUrl(normalized));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return {
        kind: "external",
        href: parsed.toString(),
        host: parsed.hostname,
      };
    }
  } catch {}

  const target = nativeMarkdownFileTarget(normalized);
  if (target) {
    return {
      kind: "file",
      href: normalized,
      icon: resolveMarkdownFileIcon(target.path),
      label: fileLinkLabel(target, new Map()),
      path: target.path,
      ...(target.line ? { line: target.line } : {}),
      ...(target.column ? { column: target.column } : {}),
    };
  }

  return {
    kind: "link",
    href:
      /^(?:mailto|tel):/i.test(normalized) || parseThreadLinkHref(normalized) !== null
        ? normalized
        : null,
  };
}

export function confirmedInlineFileHref(
  target: FilePathPosition,
  kind: "file" | "directory" | "other" | null,
) {
  if (!inlineCodeFileKindMatches(target, kind)) return null;
  const path =
    kind === "directory" && !/[\\/]$/.test(target.path) ? target.path + "/" : target.path;
  const href = formatFilePathPosition({ ...target, path: markdownHrefForFilePath(path) });
  if (!path.startsWith("/") || parseMarkdownFileLink(href)) return href;
  // An extensionless path can look like an app route. Keep dot segments inside one URI
  // segment so URL parsing cannot traverse a symlink before the host opens the file.
  return /\/\.\.?(?:\/|$)/.test(path)
    ? "file:///" + href.slice(1).replaceAll("/", "%2F")
    : "file://" + href;
}
