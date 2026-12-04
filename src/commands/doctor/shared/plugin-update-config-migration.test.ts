import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  readDeferredPluginMigrationsAsync,
  recordDeferredPluginMigrations,
} from "../../../infra/deferred-plugin-migrations.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createTestConfigSnapshot } from "../../test-runtime-config-helpers.js";
import { preparePluginUpdateConfigMigration } from "./plugin-update-config-migration.js";

const pluginId = "state-only-fixture";
const pluginConfigPath = ["plugins", "entries", pluginId, "config"];
const stateMigrationId = "fixture-state-migration";

it.each([
  { scenario: "valid owned config", publishes: true },
  { scenario: "invalid owned config", publishes: false },
  { scenario: "another owner's retained input", publishes: false },
  { scenario: "another owner's excluded input", publishes: false },
  { scenario: "advertised config repair missing from artifact", publishes: false },
  { scenario: "state migration artifact missing", publishes: false },
] as const)(
  "checks existing state-only plugin publication with $scenario",
  async ({ scenario, publishes }) => {
    await withOpenClawTestState(
      { env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const relativeRoot = `npm/projects/fixture/node_modules/${pluginId}`;
        const root = state.statePath(relativeRoot);
        const config: OpenClawConfig = {
          gateway: { mode: "local" },
          plugins: {
            allow: [pluginId],
            load: { paths: [root] },
            entries: {
              [pluginId]: {
                enabled: true,
                config: { mode: scenario === "invalid owned config" ? 42 : "ready" },
              },
            },
          },
        };
        await state.writeConfig(config);
        await state.writeJson(`${relativeRoot}/package.json`, {
          name: pluginId,
          version: "2.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        });
        await state.writeText(
          `${relativeRoot}/index.cjs`,
          "throw new Error('must not start plugin');",
        );
        await state.writeJson(`${relativeRoot}/openclaw.plugin.json`, {
          id: pluginId,
          configSchema: {
            type: "object",
            additionalProperties: false,
            required: ["mode"],
            properties: { mode: { type: "string" } },
          },
          doctorContract: {
            ...(scenario === "advertised config repair missing from artifact"
              ? { configRepair: true }
              : {}),
            stateMigrations: [{ id: stateMigrationId }],
          },
        });
        if (scenario !== "state migration artifact missing") {
          await state.writeText(
            `${relativeRoot}/doctor-contract-api.cjs`,
            `module.exports = { stateMigrations: [{
          id: ${JSON.stringify(stateMigrationId)}, label: "Fixture state",
          detectLegacyState() { throw new Error("install must defer state work"); },
          migrateLegacyState() { throw new Error("install must defer state work"); },
        }] };`,
          );
        }
        await recordDeferredPluginMigrations({
          pending: [
            {
              pluginId,
              reason: "awaiting package swap",
              command: "openclaw doctor --fix",
              requiresStateMigration: true,
              configPaths: [
                scenario === "another owner's retained input"
                  ? ["gateway", "mode"]
                  : pluginConfigPath,
              ],
              validationExcludedPaths: [
                scenario === "another owner's excluded input"
                  ? ["gateway", "mode"]
                  : pluginConfigPath,
              ],
            },
          ],
        });
        const pending = await readDeferredPluginMigrationsAsync();
        const commit = vi.fn(async () => "published");
        const publish = async () => {
          await using migration = await preparePluginUpdateConfigMigration({
            config,
            snapshot: createTestConfigSnapshot(config, config, state.configPath),
            installRecords: {
              [pluginId]: { source: "npm", spec: `${pluginId}@2.0.0`, installPath: root },
            },
            installOwners: [pluginId],
            assertCurrent() {},
          });
          const result = await migration.publish(migration.config, commit);
          return { result, warning: migration.activationWarning };
        };
        if (publishes) {
          await expect(publish()).resolves.toEqual({
            result: "published",
            warning: expect.stringContaining(`activation is deferred for ${pluginId}`),
          });
          expect(commit).toHaveBeenCalledOnce();
        } else {
          await expect(publish()).rejects.toThrow(
            scenario === "state migration artifact missing"
              ? "Doctor contract artifact was not found"
              : "Plugin config repair could not be inspected",
          );
          expect(commit).not.toHaveBeenCalled();
        }
        expect(await readDeferredPluginMigrationsAsync()).toEqual(pending);
      },
    );
  },
);
