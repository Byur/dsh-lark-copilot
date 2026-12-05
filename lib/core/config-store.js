/**
 * 插件本机配置管理：统一存放在 `$DSH_HOME/lark-copilot/config.json`，原子写。
 *
 * 兼容早期 `local-config.json`：若 `config.json` 不存在而 `local-config.json` 存在，
 * 会自动读取 `local-config.json` 作为兜底；UI 保存时写入 `config.json`。
 *
 * @module core/config-store
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withFileLock } from './file-lock.js';

export const CONFIG_FILE = 'config.json';
export const FALLBACK_CONFIG_FILE = 'local-config.json';

/** 每个配置文件的写入队列：不同 stateDir 的实例互不排队。 */
const writeQueues = new Map();
let tmpSeq = 0;

/**
 * 原子写入 JSON 文件。
 *
 * @param file 目标路径
 * @param data 要序列化的对象
 * @param options.mode 文件权限（含密钥时传 `0o600`）
 */
async function writeJsonAtomic(file, data, { mode = 0o600 } = {}) {
  await mkdir(dirname(file), { recursive: true });
  tmpSeq += 1;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${tmpSeq}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  await rename(tmp, file);
}

/**
 * 尝试读一个 JSON 对象文件；不存在或解析失败返回 `{ exists: false, data: {} }`。
 *
 * @param file 文件路径
 * @param logger 日志
 * @param quietMissing 是否静默 missing
 */
async function tryReadJsonObject(file, logger, quietMissing = true) {
  try {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { exists: true, data: parsed };
    }
    logger?.warn?.(`${file} 的内容不是对象，忽略`);
    return { exists: true, data: {} };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (!quietMissing) logger?.info?.(`没有本机配置 ${file}（使用默认配置）`);
      return { exists: false, data: {} };
    }
    logger?.warn?.(`读取本机配置 ${file} 失败：${error?.message ?? error}`);
    return { exists: false, data: {} };
  }
}

/**
 * 读取本机配置：`config.json` 优先，不存在时回退读取 `local-config.json`。
 *
 * @param stateDir 插件状态目录
 * @param logger 日志
 * @returns `{ file, data }`
 */
export async function loadLocalConfig(stateDir, logger) {
  const primary = join(stateDir, CONFIG_FILE);
  const first = await tryReadJsonObject(primary, logger, true);
  if (first.exists) {
    logger?.info?.(`已加载本机配置 ${primary}`);
    return { file: primary, data: first.data };
  }
  const fallback = join(stateDir, FALLBACK_CONFIG_FILE);
  const second = await tryReadJsonObject(fallback, logger, true);
  if (second.exists) {
    logger?.info?.(`已加载本机配置 ${fallback}`);
    return { file: fallback, data: second.data };
  }
  logger?.info?.(`没有本机配置 ${primary}（使用默认配置）`);
  return { file: primary, data: {} };
}

/**
 * 写回本机配置到 `config.json`（只合并更新传入字段，保留其余高级字段如 `chats` / `schedules` / `router`）。
 *
 * @param stateDir 插件状态目录
 * @param patch 更新补丁（深度/浅层由调用方按结构提供；若传入函数则接收当前对象返回新对象）
 * @param logger 日志
 * @returns 写入后的完整配置对象
 */
export async function updateLocalConfig(stateDir, patch, logger) {
  const primary = join(stateDir, CONFIG_FILE);
  const queue = writeQueues.get(primary) ?? Promise.resolve();
  const job = queue.then(() =>
    withFileLock(
      primary,
      async () => {
        const current = (await loadLocalConfig(stateDir, logger)).data;
        const next = typeof patch === 'function' ? patch(structuredClone(current)) : { ...current, ...patch };
        await writeJsonAtomic(primary, next);
        return next;
      },
      { logger },
    ),
  );
  writeQueues.set(primary, job.catch(() => {}));
  return job;
}

/**
 * 返回当前实际被读取配置文件的 mtime（毫秒），都不存在时返回 -1。
 *
 * @param stateDir 插件状态目录
 * @returns `{ file, mtimeMs }`
 */
export async function statLocalConfig(stateDir) {
  for (const name of [CONFIG_FILE, FALLBACK_CONFIG_FILE]) {
    const file = join(stateDir, name);
    try {
      const info = await stat(file);
      return { file, mtimeMs: info.mtimeMs };
    } catch {
      // 继续尝试下一个
    }
  }
  return { file: join(stateDir, CONFIG_FILE), mtimeMs: -1 };
}
