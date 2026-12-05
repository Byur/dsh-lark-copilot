/**
 * 跨进程文件锁：让「读-合并-写」这类需要串行的落盘不互相覆盖。
 *
 * 插件被热重载时，旧的 fiber 可能还没卸载、新的已经起来了；两个实例各持一份内存状态，
 * 各自整文件覆盖同一个 JSON，后写的会把先写的新记录抹掉。锁只解决写入交错，
 * 不解决语义：拿到锁之后仍要先读盘再合并，才能把对方的记录留下。
 *
 * 持锁期间每隔 `staleMs / 2` 刷新一次锁文件 mtime（心跳），因此长时间的临界区不会被
 * 别的进程误判成「持锁者已经死了」而抢走；释放时按 inode 判断锁文件是否还是自己那一份，
 * 避免慢 I/O 之后把别人刚抢到的锁删掉。
 */

import { open, stat, unlink, utimes } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/** 拿不到锁时的轮询间隔。 */
const RETRY_MS = 20;

let lockSeq = 0;

export async function withFileLock(file, run, options = {}) {
  const { timeoutMs = 3000, staleMs = 5000, logger } = options;
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  lockSeq += 1;
  const token = `${process.pid}:${Date.now()}:${lockSeq}`;
  let handle;

  while (handle === undefined) {
    try {
      handle = await open(lockPath, 'wx');
    } catch (error) {
      if (error?.code !== 'EEXIST') break;
      const info = await stat(lockPath).catch(() => undefined);
      if (info !== undefined && Date.now() - info.mtimeMs > staleMs) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) {
        logger?.warn?.(`等锁超时（${lockPath}），本次跳过合并直接写盘`);
        break;
      }
      await delay(RETRY_MS);
    }
  }

  if (handle === undefined) return run();

  /** 本进程持有的锁文件 inode：释放/心跳时用它确认锁还是自己的。 */
  let heldIno;
  try {
    heldIno = (await handle.stat()).ino;
  } catch {
    heldIno = undefined;
  }
  await handle.writeFile(token, 'utf8').catch(() => {});

  // 心跳：长时间临界区里刷新 mtime，防止被别的进程当成过期锁抢走。
  // 间隔必须明显小于 staleMs（1/3 并封顶 1s），否则自己的锁会在第一次心跳前就过期。
  const heartbeatMs = Math.max(25, Math.min(1000, Math.floor(staleMs / 3)));
  const heartbeat = setInterval(() => {
    void (async () => {
      try {
        const info = await stat(lockPath);
        if (heldIno !== undefined && info.ino !== heldIno) {
          clearInterval(heartbeat);
          return;
        }
        const now = new Date();
        await utimes(lockPath, now, now);
      } catch {
        clearInterval(heartbeat);
      }
    })();
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await run();
  } finally {
    clearInterval(heartbeat);
    await handle.close().catch(() => {});
    // 只删属于自己的锁文件（按 inode），避免在慢 I/O 后误删别人刚抢到的锁。
    const info = await stat(lockPath).catch(() => undefined);
    if (info !== undefined && (heldIno === undefined || info.ino === heldIno)) {
      await unlink(lockPath).catch(() => {});
    }
  }
}
