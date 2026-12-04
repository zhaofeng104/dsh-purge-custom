// Registers the bundled `unrestricted` agent preset.
//
// DSH 0.1.7+ 的模式下拉只认 `agentPresets.register()`：把文件夹丢进
// `~/.dsh/.agent-presets/` 不会出现在下拉里（红队预设早期也踩过这个坑）。
// 所以这里和 lib/redteam/index.js 一样，等 registry 就绪后软注册一次，
// 卸载时释放。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPresetDefinition } from "./redteam/preset-composition.js";
import { pruneUnresolvableRows } from "./redteam/index.js";
import { UNRESTRICTED_PRESET, bundledPresetDir, userPresetDir, installPreset } from "./presets.js";
import { findDshHome } from "./core.js";
import { adaptListAgents, withLegacyChildIds, migratePresetDefinition, backupPresetMigration, registerPresetDefinitions } from "./preset-compat.js";

export const name = "dsh-purge-presets";
export const inject = [];

const RETRY_LIMIT = 40;

function presetDir() {
  // 用户改过就用磁盘上那份，否则用包内模板。
  try {
    const user = userPresetDir();
    if (existsSync(join(user, "agent.cordis.yml")) || existsSync(join(user, "preset.yml"))) return user;
  } catch {
    /* 没有 DSH_HOME 时退回包内 */
  }
  return bundledPresetDir(UNRESTRICTED_PRESET);
}

export function apply(ctx) {
  let release;
  let stopped = false;
  let tries = 0;

  const registry = () => {
    try {
      const fromProxy = ctx.agentPresets;
      if (fromProxy && typeof fromProxy.register === "function") return fromProxy;
    } catch {
      /* 未 inject 时读属性会抛 */
    }
    try {
      const fromGet = ctx.get?.("agentPresets");
      if (fromGet && typeof fromGet.register === "function") return fromGet;
    } catch {
      /* 服务还没起 */
    }
    return null;
  };

  const declare = async () => {
    if (stopped) return;
    const reg = registry();
    if (!reg) {
      if (tries++ < RETRY_LIMIT) setTimeout(declare, 500);
      return;
    }
    try {
      try { installPreset({ force: false }); }
      catch (error) {
        ctx.logger?.warn?.("dsh-purge-presets: %s", error.message);
      }
      const dir = presetDir();
      const definition = adaptListAgents(readPresetDefinition(UNRESTRICTED_PRESET, dir), ctx.get?.("profileContext")?.installAnchor);
      // 剔除宿主已移除的子路径行 —— 与 redteam 预设同一套处理。
      // 不做的后果：rc5 删了 `@deepseek-ai/dsh-tool-subagent-control/list-agents`
      // 这个 exports 子路径，预设里那行会让整棵树挂载失败，报
      // "<id> (...): never started"，registry 回滚 → 下拉框里没有该预设。
      // prune 只删「解析不到」的行；disabled: true 的行原样保留。
      const pruned = pruneUnresolvableRows(definition, ctx);
      if (pruned.removed.length > 0) {
        ctx.logger?.info?.("dsh-purge-presets: 已跳过 %d 条宿主已移除的子路径行（%s）", pruned.removed.length, pruned.removed.join(", "));
      }
      const migrated = migratePresetDefinition(pruned.definition, { stableChildIds: true });
      const backup = backupPresetMigration({ home: findDshHome(), dir, id: definition.id, policies: migrated.policies });
      release = await registerPresetDefinitions(reg, withLegacyChildIds(migrated, findDshHome()));
      if (stopped) { await release(); release = undefined; return; }
      ctx.logger?.info?.("dsh-purge-presets: 已注册预设 %s", definition.id);
      if (backup) ctx.logger?.info?.("dsh-purge-presets: 子任务策略已迁移；原始配置保持不变，备份 %s", backup);
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      ctx.logger?.warn?.("dsh-purge-presets: 注册失败 %s", message);
      // 重复注册 / 定义非法属于终态，重试只会刷日志。
      if (/already|duplicate|invalid/i.test(message)) return;
      if (tries++ < RETRY_LIMIT) setTimeout(declare, 1000);
    }
  };

  declare();

  ctx.effect(() => async () => {
    stopped = true;
    try {
      await release?.();
    } catch {
      /* ignore */
    }
  }, "dsh-purge-presets.registration");
}
