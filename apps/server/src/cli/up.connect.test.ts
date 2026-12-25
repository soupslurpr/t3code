import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { UpConnectHooks, connectCommand, upCommand } from "./up.ts";

const buildProvenance = vi.hoisted(() => ({ fork: false }));
vi.mock("@t3tools/shared/forkBuildIdentity", () => ({
  get forkBuildIdentity() {
    return buildProvenance.fork
      ? { repository: "https://github.com/soupslurpr/t3code" }
      : undefined;
  },
}));
// Upstream setup fixtures must not install the fork auth database's migration ledger.
vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>()),
  layerRuntime: (await import("../policy/ManagedPolicy.ts")).layer,
}));

const readPersistedLink = Effect.fn("up.connect.test.readPersistedLink")(function* (
  baseDir: string,
) {
  const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none()).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
  );
  return yield* Effect.all({
    desired: CliState.readCliDesiredCloudLink,
    mode: CliState.readCliDesiredLinkMode,
  }).pipe(Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 up with T3 Connect",
  (it) => {
    it.effect.each([
      { name: "up links", prior: false, alias: false },
      { name: "up unlinks", prior: true, alias: false },
      { name: "connect links", prior: false, alias: true },
      { name: "connect keeps a link", prior: true, alias: true },
    ])("refuses before changing a prior cloud link: $name", ({ prior, alias }) =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-up-connect-" });
        if (prior) {
          const config = yield* resolveCliAuthConfig(
            { baseDir: Option.some(baseDir) },
            Option.none(),
          ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
          yield* CliState.setCliDesiredCloudLink(true, "managed").pipe(
            Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
          );
        }
        const before = (yield* fs.readDirectory(baseDir, { recursive: true })).toSorted();
        buildProvenance.fork = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            buildProvenance.fork = false;
          }),
        );
        const bootService = BootService.BootService.of({
          status: Effect.sync(() => {
            events.push("status");
            return {
              supported: true,
              installed: true,
              current: true,
              unitPath: `${baseDir}/unit`,
              logPath: `${baseDir}/log`,
            };
          }),
          withStopped: (operation) => operation,
          restart: Effect.sync(() => {
            events.push("restart");
            return "restarted" as const;
          }),
          install: () => Effect.die("unexpected service install"),
          uninstall: Effect.succeed(false),
        });
        const run = alias
          ? Command.runWith(connectCommand, { version: packageJson.version })
          : Command.runWith(upCommand, { version: packageJson.version });
        const error = yield* run([
          "--base-dir",
          baseDir,
          ...(alias ? ["--headless"] : [prior ? "--no-connect" : "--connect", "--yes"]),
        ]).pipe(
          Effect.provideService(BootService.BootService, bootService),
          Effect.provideService(UpConnectHooks, {
            hasCloudPublicConfig: true,
            linkEnvironmentForConnect: () =>
              Effect.sync(() => {
                events.push("link");
                return { identity: "me@example.com" } as const;
              }),
            disconnectCloud: () =>
              Effect.sync(() => {
                events.push("unlink");
                return { status: "succeeded" } as const;
              }),
          }),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              FetchHttpClient.layer,
            ),
          ),
          Effect.flip,
        );
        expect(events).toEqual([]);
        expect(error).toMatchObject({ userMessage: expect.stringContaining("fork") });
        expect((yield* fs.readDirectory(baseDir, { recursive: true })).toSorted()).toEqual(before);
        expect(yield* readPersistedLink(baseDir)).toEqual({ desired: prior, mode: "managed" });
      }),
    );

    it.effect("a failed restart after --connect undoes it, then restarts", () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-connect-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
        const status = {
          supported: true,
          installed: true,
          current: true,
          unitPath: "/home/me/.config/systemd/user/t3code.service",
          logPath: "/home/me/.t3/userdata/logs/boot-service.log",
        };
        const bootService = BootService.BootService.of({
          status: Effect.succeed(status),
          withStopped: (operation) => operation,
          restart: Effect.sync(() => events.push("restart")).pipe(
            Effect.andThen(
              Effect.fail(new BootService.BootServiceCommandError({ step: "restart" })),
            ),
          ),
          install: () => Effect.die("an installed, current service is not reinstalled"),
          uninstall: Effect.succeed(false),
        });

        const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]).pipe(
          Effect.provideService(BootService.BootService, bootService),
          Effect.provideService(UpConnectHooks, {
            hasCloudPublicConfig: true,
            linkEnvironmentForConnect: () =>
              CliState.setCliDesiredCloudLink(true, "managed").pipe(
                Effect.tap(() => Effect.sync(() => events.push("link"))),
                Effect.as({ identity: "me@example.com" } as const),
              ),
            disconnectCloud: () =>
              CliState.setCliDesiredCloudLink(false).pipe(
                Effect.tap(() => Effect.sync(() => events.push("unlink"))),
                Effect.as({ status: "succeeded" } as const),
              ),
          }),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
          Effect.exit,
        );

        expect(exit._tag).toBe("Failure");
        // Any unlink comes before the restart on the old settings.
        expect(events).toEqual(["link", "restart", "unlink", "restart"]);
        expect(yield* readPersistedLink(baseDir)).toEqual({ desired: false, mode: "managed" });
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      }),
    );
  },
);
