import type { ServerSelfUpdateOutcome } from "@t3tools/contracts";

// Protocol 4 launchers coordinate selection writes and reconcile the unit. A remote update
// replaces only the child, so an installed protocol-3 launcher stays until a local update or
// service install restarts the service.
export const SERVICE_LAUNCHER_PROTOCOL = 4 as const;
/** Launchers this runtime runs under. Protocol 3 has the same IPC and durable format, and
    refusing it stops every remote update until someone opens a shell on the host. */
export type SupportedLauncherProtocol = 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
export const isSupportedLauncherProtocol = (
  protocol: unknown,
): protocol is SupportedLauncherProtocol =>
  protocol === 3 || protocol === SERVICE_LAUNCHER_PROTOCOL;
export const SERVICE_LAUNCHER_CONTEXT_ENV = "T3_SERVICE_LAUNCHER_CONTEXT";
export const SERVICE_ENV_FILE = "service.env";
export const SERVICE_STATE_FILE = "service-state.json";
/** Set by the unit or launch agent to its own file name, so the launcher can
    find the definition that started it. */
export const SERVICE_UNIT_ENV = "T3_BOOT_SERVICE_UNIT";
/** Written before explicit stop to distinguish shutdown from update handoff. */
export const SERVICE_STOP_MARKER_FILE = ".service-stopping";
/** Marks a repointed unit whose service still runs the old version; launcher startup clears it. */
export const SERVICE_RESTART_PENDING_FILE = ".restart-pending";
/** Held by a Windows launcher while it runs: Task Scheduler tracks only the task's console host. */
export const SERVICE_LAUNCHER_LOCK_FILE = "service-launcher.lock";
/** Held by a launcher while it has, or is about to start, a server: an SSH launch waits for that
    server instead of starting its own. Released while the launcher idles. */
export const SERVICE_SERVING_LOCK_FILE = "service-serving.lock";

const unquoteSystemdValue = (raw: string) =>
  (raw.startsWith('"') && raw.endsWith('"')
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\")
    : raw
  ).replaceAll("%%", "%");

const decodeXmlCharRef = (match: string, raw: string, radix: 10 | 16) => {
  const code = Number.parseInt(raw, radix);
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : match;
};

const XML_NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
};

const unescapeXmlText = (value: string) =>
  value.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(quot|apos|lt|gt|amp));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? match;
      return decodeXmlCharRef(match, hex ?? dec!, hex !== undefined ? 16 : 10);
    },
  );

/** Whether Task Scheduler's copy of a task is disabled as a whole, not one of its triggers. */
export const serviceTaskIsDisabled = (taskXml: string): boolean =>
  /<Settings>[\s\S]*?<\/Settings>/.exec(taskXml)?.[0].includes("<Enabled>false</Enabled>") === true;

/** schtasks reads undeclared XML in the ANSI code page, but UTF-16LE with a BOM as written. */
export const encodeServiceTask = (taskXml: string): Uint8Array =>
  Buffer.from(`\uFEFF${taskXml}`, "utf16le");

/** A unit file's text: UTF-16LE task files have a BOM, other units (and older tasks) are UTF-8. */
export const decodeServiceUnit = (bytes: Uint8Array): string =>
  bytes[0] === 0xff && bytes[1] === 0xfe
    ? Buffer.from(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2).toString("utf16le")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");

/** A task as Task Scheduler should hold it while its service must stay stopped. */
export const disabledServiceTask = (taskXml: string): string =>
  serviceTaskIsDisabled(taskXml)
    ? taskXml
    : taskXml.replace("  </Settings>", "    <Enabled>false</Enabled>\n  </Settings>");

const isXmlDocument = (contents: string) => /^\uFEFF?\s*</.test(contents);
const XML_DECL_PATTERN =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/;

interface StrictXmlElement {
  readonly name: string;
  readonly children: ReadonlyArray<StrictXmlElement>;
  readonly text: string;
}

function parseStrictXmlElement(xml: string): StrictXmlElement | undefined {
  if (
    xml.includes("<!--") ||
    xml.includes("<![CDATA[") ||
    xml.includes("<!ENTITY") ||
    xml.includes("<!DOCTYPE")
  ) {
    return undefined;
  }
  const source = xml.startsWith("\uFEFF") ? xml.slice(1) : xml;
  let pos = 0;

  const skipWs = () => {
    while (pos < source.length && /[ \t\r\n]/.test(source[pos]!)) pos += 1;
  };

  const readName = (): string | undefined => {
    const start = pos;
    if (pos >= source.length || !/[A-Za-z_]/.test(source[pos]!)) return undefined;
    pos += 1;
    while (pos < source.length && /[A-Za-z0-9_.:-]/.test(source[pos]!)) pos += 1;
    return source.slice(start, pos);
  };

  const parseElement = (depth: number): StrictXmlElement | undefined => {
    if (depth > XML_PLIST_MAX_DEPTH) return undefined;
    skipWs();
    if (
      source[pos] !== "<" ||
      source[pos + 1] === "/" ||
      source[pos + 1] === "!" ||
      source[pos + 1] === "?"
    ) {
      return undefined;
    }
    pos += 1;
    const name = readName();
    if (name === undefined) return undefined;
    let selfClosing = false;
    const seenAttrs = new Set<string>();
    while (pos < source.length) {
      const beforeWs = pos;
      skipWs();
      if (source.startsWith("/>", pos)) {
        pos += 2;
        selfClosing = true;
        break;
      }
      if (source[pos] === ">") {
        pos += 1;
        break;
      }
      if (pos === beforeWs) return undefined;
      const attrName = readName();
      if (attrName === undefined || seenAttrs.has(attrName)) return undefined;
      seenAttrs.add(attrName);
      skipWs();
      if (source[pos] !== "=") return undefined;
      pos += 1;
      skipWs();
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") return undefined;
      pos += 1;
      const closeQuote = source.indexOf(quote, pos);
      if (closeQuote === -1 || source.slice(pos, closeQuote).includes("<")) return undefined;
      pos = closeQuote + 1;
    }
    if (!selfClosing && pos >= source.length) return undefined;
    if (selfClosing) return { name, children: [], text: "" };

    const children: Array<StrictXmlElement> = [];
    let text = "";
    while (pos < source.length) {
      const lt = source.indexOf("<", pos);
      if (lt === -1) return undefined;
      text += unescapeXmlText(source.slice(pos, lt));
      pos = lt;
      if (source.startsWith("</", pos)) {
        pos += 2;
        const endName = readName();
        if (endName !== name) return undefined;
        skipWs();
        if (source[pos] !== ">") return undefined;
        pos += 1;
        return { name, children, text };
      }
      const child = parseElement(depth + 1);
      if (child === undefined) return undefined;
      children.push(child);
    }
    return undefined;
  };

  if (source.startsWith("<?", pos)) {
    const decl = XML_DECL_PATTERN.exec(source.slice(pos));
    if (decl === null) return undefined;
    pos += decl[0].length;
  }
  skipWs();
  const root = parseElement(0);
  if (root === undefined) return undefined;
  skipWs();
  return pos === source.length ? root : undefined;
}

export function serviceUnitEnvironmentValueOf(
  contents: string,
  name: "T3CODE_HOME" | "T3CODE_INSTALL_BIN_DIR",
): string | undefined {
  if (isXmlDocument(contents)) {
    const root = parseXmlPlist(contents);
    if (root?.kind !== "dict" || root.duplicateKeys.has("EnvironmentVariables")) return undefined;
    const env = root.entries.get("EnvironmentVariables");
    if (env?.kind !== "dict" || env.duplicateKeys.has(name)) return undefined;
    const value = env.entries.get(name);
    return value?.kind === "string" ? value.value : undefined;
  }
  const systemd = new RegExp(`^Environment=${name}=(.*)$`, "m").exec(contents)?.[1];
  return systemd === undefined ? undefined : unquoteSystemdValue(systemd.trim());
}

export function serviceUnitBaseDirOf(contents: string): string | undefined {
  if (isXmlDocument(contents)) {
    const action = serviceTaskExecActionOf(contents);
    if (action !== undefined) {
      const parsed = parseVerifiedWindowsTaskLauncherArgs(action.arguments);
      if (parsed !== undefined) return parsed.baseDir;
      const tokens = parseWindowsTaskArguments(action.arguments);
      const index = tokens?.indexOf("--base-dir") ?? -1;
      return index !== -1 ? tokens?.[index + 1] : undefined;
    }
    return serviceUnitEnvironmentValueOf(contents, "T3CODE_HOME");
  }
  return serviceUnitEnvironmentValueOf(contents, "T3CODE_HOME");
}

/**
 * The user unit directory a systemd manager reads, from its UnitPath property. The persistent
 * control directory identifies the manager's config root despite UnitPath overrides.
 */
export function systemdUnitDirectoryOf(unitPath: ReadonlyArray<string>): string | undefined {
  const controlDirectory = unitPath.find(
    (directory) =>
      directory.startsWith("/") &&
      directory.endsWith("/systemd/user.control") &&
      unitPath.includes(directory.slice(0, -".control".length)),
  );
  return controlDirectory?.slice(0, -".control".length);
}

/** The file systemd or launchd appends the service's output to. */
export function serviceUnitLogPathOf(contents: string): string | undefined {
  if (isXmlDocument(contents)) {
    const root = parseXmlPlist(contents);
    if (root?.kind !== "dict" || root.duplicateKeys.has("StandardOutPath")) return undefined;
    const logPath = root.entries.get("StandardOutPath");
    return logPath?.kind === "string" ? logPath.value : undefined;
  }
  const systemd = /^StandardOutput=append:(.*)$/m.exec(contents)?.[1];
  return systemd === undefined ? undefined : unquoteSystemdValue(systemd.trim());
}

/** The executable an installed unit, plist, or task starts: the launcher's runtime. */
export function serviceUnitProgramOf(contents: string): string | undefined {
  if (isXmlDocument(contents)) {
    const action = serviceTaskExecActionOf(contents);
    if (action !== undefined) {
      const tokens = parseWindowsTaskArguments(action.arguments);
      return tokens?.[0] === "--headless" && tokens[1] ? tokens[1] : undefined;
    }
    const root = parseXmlPlist(contents);
    if (root?.kind !== "dict") return undefined;
    if (root.duplicateKeys.has("Program") || root.duplicateKeys.has("ProgramArguments")) {
      return undefined;
    }
    const program = root.entries.get("Program");
    if (program?.kind === "string" && program.value.length > 0) return program.value;
    const args = root.entries.get("ProgramArguments");
    const first = args?.kind === "array" ? args.items[0] : undefined;
    return first?.kind === "string" ? first.value : undefined;
  }
  const systemd = /^ExecStart=("(?:\\.|[^"\\])*"|\S+)/m.exec(contents)?.[1];
  return systemd === undefined ? undefined : unquoteSystemdValue(systemd);
}

export interface ServiceTaskExecAction {
  readonly command: string;
  readonly arguments: string;
  readonly workingDirectory?: string;
}

/** The single `<Exec>` action of a Windows Task Scheduler XML document, if unambiguous. */
export function serviceTaskExecActionOf(taskXml: string): ServiceTaskExecAction | undefined {
  const root = parseStrictXmlElement(taskXml);
  if (root?.name !== "Task") return undefined;
  const actionsElements = root.children.filter((child) => child.name === "Actions");
  if (actionsElements.length !== 1) return undefined;
  const actions = actionsElements[0]!;
  if (actions.text.trim() !== "" || actions.children.length !== 1) return undefined;
  const exec = actions.children[0]!;
  if (exec.name !== "Exec" || exec.text.trim() !== "") return undefined;
  let command: string | undefined;
  let args: string | undefined;
  let workingDirectory: string | undefined;
  for (const child of exec.children) {
    if (child.children.length > 0) return undefined;
    if (child.name === "Command") {
      if (command !== undefined) return undefined;
      command = child.text;
    } else if (child.name === "Arguments") {
      if (args !== undefined) return undefined;
      args = child.text;
    } else if (child.name === "WorkingDirectory") {
      if (workingDirectory !== undefined) return undefined;
      workingDirectory = child.text;
    } else {
      return undefined;
    }
  }
  if (command === undefined || args === undefined) return undefined;
  return {
    command,
    arguments: args,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
  };
}

/** Splits a Windows command-line argument string matching CommandLineToArgvW quoting. */
function parseWindowsTaskArguments(raw: string): ReadonlyArray<string> | undefined {
  const args: Array<string> = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index]!)) index += 1;
    if (index >= raw.length) break;
    let token = "";
    let inQuotes = false;
    while (index < raw.length) {
      const ch = raw[index]!;
      if (!inQuotes && /\s/.test(ch)) break;
      if (ch === "\\") {
        let slashes = 0;
        while (index < raw.length && raw[index] === "\\") {
          slashes += 1;
          index += 1;
        }
        if (index < raw.length && raw[index] === '"') {
          token += "\\".repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            token += '"';
          } else {
            inQuotes = !inQuotes;
          }
          index += 1;
        } else {
          token += "\\".repeat(slashes);
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        index += 1;
        continue;
      }
      token += ch;
      index += 1;
    }
    if (inQuotes) return undefined;
    args.push(token);
  }
  return args;
}

const VALID_SERVICE_LAUNCHER_FLAGS = new Set(["--base-dir", "--log-file", "--service-unit"]);

/** Verifies a Windows task's `<Arguments>` launches `__service-launcher` with unique known flags. */
export function parseVerifiedWindowsTaskLauncherArgs(
  argumentsText: string,
): { readonly program: string; readonly baseDir: string } | undefined {
  const tokens = parseWindowsTaskArguments(argumentsText);
  if (tokens === undefined || tokens.length < 5 || (tokens.length - 3) % 2 !== 0) {
    return undefined;
  }
  if (tokens[0] !== "--headless" || tokens[2] !== "__service-launcher") {
    return undefined;
  }
  const program = tokens[1];
  if (program === undefined || program.length === 0) return undefined;
  const seen = new Set<string>();
  let baseDir: string | undefined;
  for (let index = 3; index < tokens.length; index += 2) {
    const flag = tokens[index]!;
    const value = tokens[index + 1];
    if (
      !VALID_SERVICE_LAUNCHER_FLAGS.has(flag) ||
      seen.has(flag) ||
      value === undefined ||
      value.length === 0
    ) {
      return undefined;
    }
    seen.add(flag);
    if (flag === "--base-dir") baseDir = value;
  }
  return baseDir === undefined ? undefined : { program, baseDir };
}

type XmlPlistValue =
  | {
      readonly kind: "dict";
      readonly entries: ReadonlyMap<string, XmlPlistValue>;
      readonly duplicateKeys: ReadonlySet<string>;
    }
  | { readonly kind: "array"; readonly items: ReadonlyArray<XmlPlistValue> }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "primitive" };

const XML_PLIST_MAX_DEPTH = 64;

function parseXmlPlist(xml: string): XmlPlistValue | undefined {
  if (xml.includes("<!ENTITY")) {
    return undefined;
  }
  const source = xml.startsWith("\uFEFF") ? xml.slice(1) : xml;
  let pos = 0;

  const skipWs = () => {
    while (pos < source.length && /[ \t\r\n]/.test(source[pos]!)) pos += 1;
  };

  const skipWsAndComments = (): boolean => {
    while (pos < source.length) {
      skipWs();
      if (source.startsWith("<!--", pos)) {
        const end = source.indexOf("-->", pos + 4);
        if (end === -1) return false;
        pos = end + 3;
        continue;
      }
      break;
    }
    return true;
  };

  const readName = (): string | undefined => {
    const start = pos;
    if (pos >= source.length || !/[A-Za-z_]/.test(source[pos]!)) return undefined;
    pos += 1;
    while (pos < source.length && /[A-Za-z0-9_.:-]/.test(source[pos]!)) pos += 1;
    return source.slice(start, pos);
  };

  const readStartOrEmptyTag = ():
    | { readonly name: string; readonly selfClosing: boolean }
    | undefined => {
    if (!skipWsAndComments()) return undefined;
    if (
      source[pos] !== "<" ||
      source[pos + 1] === "/" ||
      source[pos + 1] === "!" ||
      source[pos + 1] === "?"
    ) {
      return undefined;
    }
    pos += 1;
    const name = readName();
    if (name === undefined) return undefined;
    const seenAttrs = new Set<string>();
    while (pos < source.length) {
      const beforeWs = pos;
      skipWs();
      if (source.startsWith("/>", pos)) {
        pos += 2;
        return { name, selfClosing: true };
      }
      if (source[pos] === ">") {
        pos += 1;
        return { name, selfClosing: false };
      }
      if (pos === beforeWs) return undefined;
      const attrName = readName();
      if (attrName === undefined || seenAttrs.has(attrName)) return undefined;
      seenAttrs.add(attrName);
      skipWs();
      if (source[pos] !== "=") return undefined;
      pos += 1;
      skipWs();
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") return undefined;
      pos += 1;
      const closeQuote = source.indexOf(quote, pos);
      if (closeQuote === -1) return undefined;
      if (source.slice(pos, closeQuote).includes("<")) return undefined;
      pos = closeQuote + 1;
    }
    return undefined;
  };

  const readEndTag = (expectedName: string): boolean => {
    if (!skipWsAndComments()) return false;
    if (!source.startsWith("</", pos)) return false;
    pos += 2;
    const name = readName();
    if (name !== expectedName) return false;
    skipWs();
    if (source[pos] !== ">") return false;
    pos += 1;
    return true;
  };

  const readText = (): string | undefined => {
    let out = "";
    while (pos < source.length) {
      const end = source.indexOf("<", pos);
      if (end === -1) return undefined;
      out += unescapeXmlText(source.slice(pos, end));
      pos = end;
      if (source.startsWith("<!--", pos)) {
        const close = source.indexOf("-->", pos + 4);
        if (close === -1) return undefined;
        pos = close + 3;
        continue;
      }
      if (source.startsWith("<![CDATA[", pos)) {
        const close = source.indexOf("]]>", pos + 9);
        if (close === -1) return undefined;
        out += source.slice(pos + 9, close);
        pos = close + 3;
        continue;
      }
      return out;
    }
    return undefined;
  };

  const parseValue = (depth: number): XmlPlistValue | undefined => {
    if (depth > XML_PLIST_MAX_DEPTH) return undefined;
    const tag = readStartOrEmptyTag();
    if (tag === undefined) return undefined;
    switch (tag.name) {
      case "dict": {
        const entries = new Map<string, XmlPlistValue>();
        const duplicateKeys = new Set<string>();
        if (tag.selfClosing) return { kind: "dict", entries, duplicateKeys };
        while (true) {
          if (!skipWsAndComments()) return undefined;
          if (source.startsWith("</", pos)) {
            return readEndTag("dict") ? { kind: "dict", entries, duplicateKeys } : undefined;
          }
          const keyTag = readStartOrEmptyTag();
          if (keyTag === undefined || keyTag.name !== "key") return undefined;
          let key: string;
          if (keyTag.selfClosing) {
            key = "";
          } else {
            const text = readText();
            if (text === undefined || !readEndTag("key")) return undefined;
            key = text;
          }
          const value = parseValue(depth + 1);
          if (value === undefined) return undefined;
          if (entries.has(key)) duplicateKeys.add(key);
          entries.set(key, value);
        }
      }
      case "array": {
        const items: Array<XmlPlistValue> = [];
        if (tag.selfClosing) return { kind: "array", items };
        while (true) {
          if (!skipWsAndComments()) return undefined;
          if (source.startsWith("</", pos)) {
            return readEndTag("array") ? { kind: "array", items } : undefined;
          }
          const item = parseValue(depth + 1);
          if (item === undefined) return undefined;
          items.push(item);
        }
      }
      case "string": {
        if (tag.selfClosing) return { kind: "string", value: "" };
        const text = readText();
        if (text === undefined || !readEndTag("string")) return undefined;
        return { kind: "string", value: text };
      }
      case "true":
      case "false": {
        if (tag.selfClosing) return { kind: "primitive" };
        if (!skipWsAndComments()) return undefined;
        return readEndTag(tag.name) ? { kind: "primitive" } : undefined;
      }
      case "integer":
      case "real":
      case "data":
      case "date": {
        if (tag.selfClosing) return { kind: "primitive" };
        const text = readText();
        if (text === undefined || !readEndTag(tag.name)) return undefined;
        return { kind: "primitive" };
      }
      default:
        return undefined;
    }
  };

  if (source.startsWith("<?", pos)) {
    const decl = XML_DECL_PATTERN.exec(source.slice(pos));
    if (decl === null) return undefined;
    pos += decl[0].length;
  }
  if (!skipWsAndComments()) return undefined;
  if (source.startsWith("<!DOCTYPE", pos)) {
    const endDoctype = source.indexOf(">", pos + 9);
    if (endDoctype === -1 || source.slice(pos + 9, endDoctype).includes("[")) return undefined;
    pos = endDoctype + 1;
    if (!skipWsAndComments()) return undefined;
  }
  const plistTag = readStartOrEmptyTag();
  if (plistTag === undefined || plistTag.name !== "plist" || plistTag.selfClosing) {
    return undefined;
  }
  const root = parseValue(0);
  if (root === undefined || !readEndTag("plist")) return undefined;
  if (!skipWsAndComments()) return undefined;
  return pos === source.length ? root : undefined;
}

export interface VerifiedLaunchdPlist {
  readonly program: string;
  readonly baseDir: string;
}

/** Verifies a launchd plist runs only `[program, "__service-launcher"]` without a `Program` override. */
export function parseVerifiedLaunchdPlist(plistXml: string): VerifiedLaunchdPlist | undefined {
  const root = parseXmlPlist(plistXml);
  if (root?.kind !== "dict") return undefined;
  for (const key of root.entries.keys()) {
    if (key === "Program" || key.trim() === "Program") return undefined;
  }
  if (root.duplicateKeys.size > 0) return undefined;
  const programArguments = root.entries.get("ProgramArguments");
  if (programArguments?.kind !== "array" || programArguments.items.length !== 2) {
    return undefined;
  }
  const [program, launcherArg] = programArguments.items;
  if (
    program?.kind !== "string" ||
    program.value.length === 0 ||
    launcherArg?.kind !== "string" ||
    launcherArg.value !== "__service-launcher"
  ) {
    return undefined;
  }
  const env = root.entries.get("EnvironmentVariables");
  if (env?.kind !== "dict" || env.duplicateKeys.size > 0) return undefined;
  const baseDir = env.entries.get("T3CODE_HOME");
  if (baseDir?.kind !== "string" || baseDir.value.length === 0) return undefined;
  return { program: program.value, baseDir: baseDir.value };
}

export interface PendingServiceUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  readonly status: "pending";
}

export type ServiceUpdateRecord = PendingServiceUpdate | ServerSelfUpdateOutcome;

export interface ServiceState {
  readonly protocol: typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly activeVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export interface ServiceLauncherContext {
  readonly protocol: SupportedLauncherProtocol;
  readonly childVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export type ServiceLauncherChildMessage =
  | {
      readonly type: "request-update";
      readonly targetVersion: string;
      readonly dbPath: string;
    }
  | {
      readonly type: "prepared";
      readonly updateId: string;
    };

export type ServiceLauncherParentMessage =
  | {
      readonly type: "update-accepted";
      readonly updateId: string;
    }
  | {
      readonly type: "update-rejected";
      readonly reason: string;
    }
  | {
      readonly type: "committed";
      readonly updateId: string;
    }
  | {
      /** Shut down as on SIGTERM, which Windows cannot deliver. */
      readonly type: "stop";
    };

const SEMVER_NUMBER = "(?:0|[1-9]\\d*)";
const SEMVER_PRERELEASE = `(?:${SEMVER_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_SERVICE_VERSION = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE}(?:\\.${SEMVER_PRERELEASE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export const isExactServiceVersion = (version: string): boolean =>
  EXACT_SERVICE_VERSION.test(version);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    typeof fromVersion !== "string" ||
    !isExactServiceVersion(fromVersion) ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion)
  ) {
    return undefined;
  }
  if (status === "pending") {
    return typeof value.dbPath === "string" && value.dbPath.trim() !== ""
      ? { id, fromVersion, targetVersion, dbPath: value.dbPath, status }
      : undefined;
  }
  if (
    (status === "committed" || status === "rolled-back" || status === "failed") &&
    (value.reason === undefined || (typeof value.reason === "string" && value.reason.trim() !== ""))
  ) {
    return {
      id,
      fromVersion,
      targetVersion,
      status,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  return undefined;
}

export function compareExactServiceVersions(left: string, right: string): number {
  const parse = (version: string) => {
    const withoutBuild = version.split("+", 1)[0] ?? version;
    const separator = withoutBuild.indexOf("-");
    const core = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator);
    const prerelease = separator === -1 ? undefined : withoutBuild.slice(separator + 1);
    const [major = "0", minor = "0", patch = "0"] = core.split(".");
    return {
      core: [BigInt(major), BigInt(minor), BigInt(patch)] as const,
      prerelease: prerelease?.split(".") ?? [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const x = a.core[index] ?? 0n;
    const y = b.core[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function decodeServiceState(value: unknown): ServiceState | undefined {
  if (!isRecord(value)) return undefined;
  const update = value.update === undefined ? undefined : decodeServiceUpdate(value.update);
  if (
    // A protocol-3 installer can select a protocol-4 runtime.
    !isSupportedLauncherProtocol(value.protocol) ||
    typeof value.activeVersion !== "string" ||
    !isExactServiceVersion(value.activeVersion) ||
    (value.update !== undefined && update === undefined) ||
    (update !== undefined &&
      compareExactServiceVersions(update.targetVersion, update.fromVersion) <= 0) ||
    (update?.status === "pending" && update.fromVersion !== value.activeVersion) ||
    (update?.status === "committed" && update.targetVersion !== value.activeVersion) ||
    ((update?.status === "rolled-back" || update?.status === "failed") &&
      update.fromVersion !== value.activeVersion)
  ) {
    return undefined;
  }
  return {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    activeVersion: value.activeVersion,
    ...(update === undefined ? {} : { update }),
  };
}

export function parseServiceState(value: string): ServiceState | undefined {
  try {
    return decodeServiceState(JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

export function parseLegacyServiceState(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 2 ||
      parsed.protocol !== 2 ||
      typeof parsed.activeVersion !== "string" ||
      !isExactServiceVersion(parsed.activeVersion)
    ) {
      return undefined;
    }
    return { protocol: 2, activeVersion: parsed.activeVersion } as const;
  } catch {
    return undefined;
  }
}

export function serviceStateHasPendingUpdate(
  value: string,
  protocol?: SupportedLauncherProtocol,
): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      isRecord(parsed) &&
      (protocol === undefined || parsed.protocol === protocol) &&
      isRecord(parsed.update) &&
      parsed.update.status === "pending"
    );
  } catch {
    return false;
  }
}

export function serviceStateActiveVersion(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) &&
      typeof parsed.activeVersion === "string" &&
      isExactServiceVersion(parsed.activeVersion)
      ? parsed.activeVersion
      : undefined;
  } catch {
    return undefined;
  }
}

export function decodeServiceLauncherContext(value: string): ServiceLauncherContext | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    !isSupportedLauncherProtocol(parsed.protocol) ||
    typeof parsed.childVersion !== "string" ||
    !isExactServiceVersion(parsed.childVersion)
  ) {
    return undefined;
  }
  const update = parsed.update === undefined ? undefined : decodeServiceUpdate(parsed.update);
  if (parsed.update !== undefined && update === undefined) return undefined;
  const selectedVersion =
    update?.status === "pending" || update?.status === "committed"
      ? update.targetVersion
      : update === undefined
        ? parsed.childVersion
        : update.fromVersion;
  if (parsed.childVersion !== selectedVersion) {
    return undefined;
  }
  return {
    protocol: parsed.protocol,
    childVersion: parsed.childVersion,
    ...(update === undefined ? {} : { update }),
  };
}

export function decodeServiceLauncherChildMessage(
  value: unknown,
): ServiceLauncherChildMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "request-update" &&
    typeof value.targetVersion === "string" &&
    typeof value.dbPath === "string"
  ) {
    return { type: value.type, targetVersion: value.targetVersion, dbPath: value.dbPath };
  }
  return value.type === "prepared" && typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

export function decodeServiceLauncherParentMessage(
  value: unknown,
): ServiceLauncherParentMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "update-rejected" && typeof value.reason === "string") {
    return { type: value.type, reason: value.reason };
  }
  if (value.type === "update-accepted" && typeof value.updateId === "string") {
    return { type: value.type, updateId: value.updateId };
  }
  if (value.type === "stop") return { type: value.type };
  return value.type === "committed" && typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}
