import { T } from "gt-react";
import { DESKTOP_DOWNLOAD_URL } from "~/branding";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Offer both upstream installers because the browser may be on a different computer.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <CommandBlock command={command} />
      <details className="space-y-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer rounded-sm -outline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <T>Install upstream T3 Code</T>
        </summary>
        <p>macOS, Linux</p>
        <CommandBlock command="curl -fsSL https://t3.codes/install.sh | sh" />
        <p>Windows (PowerShell)</p>
        <CommandBlock command="irm https://t3.codes/install.ps1 | iex" />
        <p>
          <T>
            Skip the install if you already have <code className="font-mono">t3</code>. If{" "}
            <code className="font-mono">t3</code> is not found after installing, add the folder the
            installer names to your PATH.
          </T>
        </p>
        <a
          className="inline-block underline underline-offset-2 hover:text-foreground"
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          <T>Download T3 Code (upstream)</T>
        </a>
      </details>
    </div>
  );
}
