import fsNode from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { listConfigAuditRecordsForTests } from "./io.audit.test-support.js";
import { createConfigIO, resetConfigRuntimeState } from "./io.js";
import { createConfigWriteHomeFixture } from "./io.write-config.test-support.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const dirs = useAutoCleanupTempDirTracker(afterAll);
const withHome = createConfigWriteHomeFixture(async (prefix) => dirs.make(prefix + "-config-"));
const itWithHome = (name: string, run: (home: string) => Promise<void>) =>
  it(name, () => withHome(run));
const configPathForHome = (home: string) => path.join(home, ".openclaw", "openclaw.json");
const formatConfig = (config: OpenClawConfig) => JSON.stringify(config, null, 2) + "\n";
const createHomeConfigIO = (home: string, options: Parameters<typeof createConfigIO>[0] = {}) =>
  createConfigIO({ homedir: () => home, ...options });
const writeConfigFixture = async (home: string, config: OpenClawConfig) => {
  const configPath = configPathForHome(home);
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, formatConfig(config), "utf8");
};
const expectConfigWriteRejected = (result: Promise<unknown>) =>
  expect(result).rejects.toHaveProperty("code", "CONFIG_WRITE_REJECTED");

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  resetConfigRuntimeState();
});

itWithHome("bounds migration size-drop authority to its exact paths", async (home) => {
  const original = {
    gateway: { mode: "local" as const },
    channels: {
      telegram: {
        enabled: true,
        allowFrom: Array.from({ length: 80 }, (_, i) => `telegram:${i}`),
      },
    },
    tools: { allow: ["exec", "read", "write"] },
  };
  await writeConfigFixture(home, original);
  const configPath = configPathForHome(home);
  const originalRaw = await fs.readFile(configPath, "utf-8");
  const io = createHomeConfigIO(home, { env: { VITEST: "true" } as NodeJS.ProcessEnv });
  const candidate = { gateway: original.gateway, tools: original.tools };
  await expectConfigWriteRejected(
    io.writeConfigFile(candidate, {
      allowConfigSizeDrop: true,
      authorizedDestructivePaths: [["channels", "telegram"]],
    }),
  );
  await expect(fs.readFile(configPath, "utf-8")).resolves.toBe(originalRaw);
  await expectConfigWriteRejected(
    io.writeConfigFile(
      { gateway: original.gateway },
      {
        allowConfigSizeDrop: true,
        authorizedDestructivePaths: [["channels"]],
      },
    ),
  );
  await expect(fs.readFile(configPath, "utf-8")).resolves.toBe(originalRaw);
  await io.writeConfigFile(candidate, {
    allowConfigSizeDrop: true,
    authorizedDestructivePaths: [["channels"]],
  });
  const persisted = JSON.parse(await fs.readFile(configPath, "utf-8"));
  expect(persisted.channels).toBeUndefined();
  expect(persisted.tools).toEqual(original.tools);
});

for (const scoped of [false, true]) {
  for (const repair of [false, true]) {
    itWithHome(
      `repairs readable invalid array roots through the native writer (scoped=${scoped}, repair=${repair})`,
      async (home) => {
        const configPath = configPathForHome(home);
        const originalRaw = "[]\n";
        await fs.mkdir(path.dirname(configPath), { recursive: true });
        await fs.writeFile(configPath, originalRaw, "utf-8");
        const env: NodeJS.ProcessEnv = { VITEST: "true", OPENCLAW_TEST_FAST: "1" };
        const io = createHomeConfigIO(home, { configPath, env });
        const candidate: OpenClawConfig = { gateway: { mode: "local" } };
        const options = {
          allowConfigSizeDrop: true,
          allowDestructiveWrite: repair,
          ...(scoped ? { authorizedDestructivePaths: [] } : {}),
        };
        const snapshot = await io.readConfigFileSnapshot();
        expect(snapshot).toMatchObject({ exists: true, raw: originalRaw, valid: false });
        expect(snapshot.parsed).toEqual([]);
        expect(snapshot.readError).toBeUndefined();
        await io.writeConfigFile(candidate, options);
        expect(JSON.parse(await fs.readFile(configPath, "utf-8"))).toMatchObject(candidate);
        await expect(fs.readFile(`${configPath}.bak`, "utf-8")).resolves.toBe(originalRaw);
        expect(
          (await fs.readdir(path.dirname(configPath))).filter((name) =>
            name.includes(".rejected."),
          ),
        ).toEqual([]);
        const audit = listConfigAuditRecordsForTests({ env, homedir: () => home }).findLast(
          (entry) => entry.event === "config.write" && entry.configPath === configPath,
        );
        expect(audit).toMatchObject({
          event: "config.write",
          result: "rename",
        });
      },
    );
  }
}
for (const scoped of [false, true]) {
  for (const repair of [false, true]) {
    itWithHome(
      `guards genuinely unreadable sources with explicit rescue (scoped=${scoped}, repair=${repair})`,
      async (home) => {
        const configPath = configPathForHome(home);
        const originalRaw = formatConfig({
          gateway: { mode: "local" },
          tools: { allow: ["read"] },
        });
        await fs.mkdir(path.dirname(configPath), { recursive: true });
        await fs.writeFile(configPath, originalRaw, "utf-8");
        const env: NodeJS.ProcessEnv = { VITEST: "true", OPENCLAW_TEST_FAST: "1" };
        const io = createHomeConfigIO(home, { configPath, env });
        const candidate: OpenClawConfig = { gateway: { mode: "local" } };
        const options = {
          allowConfigSizeDrop: true,
          allowDestructiveWrite: repair,
          ...(scoped ? { authorizedDestructivePaths: [] } : {}),
        };
        const readFileSync = fsNode.readFileSync;
        // Only source acquisition fails; audit, rejected payloads, and publication use real IO.
        const sourceRead = vi.spyOn(fsNode, "readFileSync").mockImplementation((...args) => {
          if (args[0] === configPath) {
            throw Object.assign(new Error("synthetic source read unavailable"), {
              code: "EACCES",
            });
          }
          return readFileSync(...args);
        });
        try {
          const snapshot = await io.readConfigFileSnapshot();
          expect(snapshot).toMatchObject({ exists: true, raw: null, valid: false });
          expect(snapshot.readError).toEqual({ code: "EACCES" });
          if (repair) {
            await io.writeConfigFile(candidate, options);
            expect(JSON.parse(await fs.readFile(configPath, "utf-8"))).toMatchObject(candidate);
            expect(
              (await fs.readdir(path.dirname(configPath))).filter((name) =>
                name.includes(".rejected."),
              ),
            ).toEqual([]);
          } else {
            await expect(io.writeConfigFile(candidate, options)).rejects.toMatchObject({
              code: "CONFIG_WRITE_REJECTED",
              reasons: expect.arrayContaining(["unreadable-config-before-write"]),
            });
            await expect(fs.readFile(configPath, "utf-8")).resolves.toBe(originalRaw);
            const rejected = (await fs.readdir(path.dirname(configPath))).filter((name) =>
              name.includes(".rejected."),
            );
            expect(rejected).toHaveLength(1);
            const rejectedName = rejected[0];
            if (!rejectedName) {
              throw new Error("Expected a rejected candidate artifact");
            }
            expect(
              JSON.parse(
                await fs.readFile(path.join(path.dirname(configPath), rejectedName), "utf-8"),
              ),
            ).toMatchObject(candidate);
          }
          // No readable prior bytes were acquired; the backup owner must not invent them.
          await expect(fs.stat(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
          const audit = listConfigAuditRecordsForTests({ env, homedir: () => home }).findLast(
            (entry) => entry.event === "config.write" && entry.configPath === configPath,
          );
          expect(audit).toMatchObject({
            event: "config.write",
            result: repair ? "rename" : "rejected",
          });
        } finally {
          sourceRead.mockRestore();
        }
      },
    );
  }
}
