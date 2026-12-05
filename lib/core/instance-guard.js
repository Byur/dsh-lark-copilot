/** 单实例守卫：同一状态目录只允许一个活着的插件实例，热重载残留会被主动卸载。 */

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * 进程内仍活着的实例：`stateDir → { token, shutdown }`。
 *
 * 挂在 `globalThis` 上用 `Symbol.for` 做键，而不是模块级 Map：ESM 热替换会重新求值模块，
 * 模块级存储会跟着换一份，新模块就看不见旧实例了；全局注册表才能让新实例找到旧实例并
 * 主动调用它的 shutdown。这正是 D1「热重载后新旧实例并存」的修法。
 */
const REGISTRY_SYMBOL = Symbol.for('dsh-lark-copilot.instance-registry');
const liveInstances = globalThis[REGISTRY_SYMBOL] ?? (globalThis[REGISTRY_SYMBOL] = new Map());

/** 锁文件名（放在状态目录里，和 state.json / cards.json 同级）。 */
export const INSTANCE_LOCK_FILE = 'instance.lock';

/**
 * 判断一个 pid 是否还活着（默认实现）。
 *
 * @param pid 进程号
 * @returns 活着时 true
 */
function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存在但没权限发信号；ESRCH 才是真的没了。
    return error?.code === 'EPERM';
  }
}

/**
 * 建一个单实例守卫。
 *
 * 三层作用：
 * 1. **进程内重复实例**（热重载残留的旧 fiber）：检测到就主动调用旧实例的 shutdown，
 *    避免新旧两条长连接同时抢事件、两套 waterfall 同时挂着；
 * 2. **跨进程重复实例**：读 `instance.lock`，发现另一个活着的 pid 就明确告警（不硬杀，
 *    因为可能是用户自己开的另一个 host，需要人判断）；
 * 3. **锁文件生命周期**：卸载时释放；只在锁仍属于自己时才删，避免误删后来者的锁。
 *
 * @param options.stateDir 状态目录
 * @param options.logger 日志
 * @param options.isProcessAlive 判断 pid 存活（测试可注入）
 * @param options.now 取当前时间（测试可注入）
 * @returns 守卫：`acquire` / `release` / `token`
 */
export function createInstanceGuard({ stateDir, logger, isProcessAlive = defaultIsProcessAlive, now = () => Date.now() }) {
  const token = `${process.pid}-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const dir = resolve(String(stateDir ?? ''));
  const lockPath = resolve(dir, INSTANCE_LOCK_FILE);
  let held = false;

  /**
   * 读现有的跨进程锁。
   *
   * @returns 锁内容；不存在或读不懂时 undefined
   */
  async function readLock() {
    try {
      const raw = JSON.parse(await readFile(lockPath, 'utf8'));
      return raw !== null && typeof raw === 'object' ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    token,

    /**
     * 取得实例身份：先处理进程内旧实例，再检查跨进程锁，最后写下自己的锁。
     *
     * @param options.shutdown 旧实例的卸载函数（检测到重复实例时调用）
     * @returns 处理完成时 resolve
     */
    async acquire({ shutdown } = {}) {
      if (held) return;

      // 1) 同进程的旧实例（热重载没跑干净）：直接卸载它，这能真正修好「新旧各有一条连接」。
      const previous = liveInstances.get(dir);
      if (previous !== undefined && previous.token !== token) {
        logger?.warn?.(
          `检测到同一状态目录 ${dir} 里的另一个插件实例（热重载残留），正在卸载旧实例；否则两条长连接会重复抢事件、反问与卡片会一起哑掉`,
        );
        try {
          await previous.shutdown?.();
        } catch (error) {
          logger?.warn?.(`卸载旧插件实例失败：${error?.message ?? error}`);
        }
      }
      liveInstances.set(dir, { token, shutdown });

      // 2) 跨进程：另一个活着的 host 也在用同一个状态目录。
      const existing = await readLock();
      const existingPid = Number(existing?.pid);
      if (
        existing !== undefined
        && Number.isInteger(existingPid)
        && existingPid !== process.pid
        && existing?.token !== token
        && isProcessAlive(existingPid)
      ) {
        logger?.warn?.(
          `检测到另一个进程（pid=${existingPid}）也在使用状态目录 ${dir}：飞书长连接是集群模式、事件不广播，同一个 DSH_HOME 只应有一个 host，否则消息会被随机分给其中一个实例`,
        );
      } else if (existing !== undefined && existingPid === process.pid && existing?.token !== token) {
        // 同进程但 token 不同：典型是热重载后旧模块/旧 fiber 还留着锁。新模块可能拿不到
        // 旧实例的 shutdown 引用（ESM 热替换会换一份模块状态），至少把这条线索明确写出来。
        logger?.warn?.(
          `检测到同进程的旧插件实例锁（状态目录 ${dir}，token=${String(existing?.token ?? '').slice(0, 16)}）：热重载可能残留了旧的飞书连接或监听；若卡片与反问同时失效，请重启 DSH Desktop`,
        );
      }

      // 3) 写下自己的锁（最后写，失败也不影响插件运行，只是少一层诊断）。
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(lockPath, JSON.stringify({ version: 1, pid: process.pid, token, startedAt: new Date(now()).toISOString() }), 'utf8');
        held = true;
      } catch (error) {
        logger?.warn?.(`写入实例锁失败（${lockPath}）：${error?.message ?? error}`);
      }
    },

    /**
     * 释放实例身份：先从进程内注册表摘掉，再删自己的锁文件。
     *
     * @returns 处理完成时 resolve
     */
    async release() {
      const current = liveInstances.get(dir);
      if (current?.token === token) liveInstances.delete(dir);
      if (!held) return;
      held = false;
      try {
        const existing = await readLock();
        if (existing?.token === token) await unlink(lockPath);
      } catch {
        // 锁文件被别人替换或已经删掉：都不是错误。
      }
    },
  };
}
