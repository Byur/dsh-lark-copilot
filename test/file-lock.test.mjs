/** 离线用例：跨进程文件锁的心跳与归属校验（防止长临界区被误判过期而丢更新）。 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { withFileLock } from '../lib/core/file-lock.js';

/** 等一会儿。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('长临界区不会被当成过期锁抢走：第二个调用必须等第一个真正退出', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-heartbeat-'));
  const file = join(dir, 'a.json');
  const order = [];
  // staleMs 故意设得很小，持锁时间超过它；没有心跳的话第二个进程会把锁当过期抢走。
  const first = withFileLock(
    file,
    async () => {
      order.push('A-enter');
      await sleep(400);
      order.push('A-exit');
    },
    { staleMs: 120, timeoutMs: 5000 },
  );
  await sleep(20);
  const second = withFileLock(
    file,
    async () => {
      order.push('B-enter');
      await sleep(20);
      order.push('B-exit');
    },
    { staleMs: 120, timeoutMs: 5000 },
  );
  await Promise.all([first, second]);
  assert.deepEqual(order, ['A-enter', 'A-exit', 'B-enter', 'B-exit'], '两个临界区不能交叠');
});

test('正常释放后锁文件被删掉，不会把下一次调用卡到超时', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-release-'));
  const file = join(dir, 'b.json');
  const startedAt = Date.now();
  await withFileLock(file, async () => {
    await writeFile(file, '{}', 'utf8');
  });
  await assert.rejects(readFile(`${file}.lock`, 'utf8'), /ENOENT/, '锁文件应已删除');
  // 紧接着再拿一次应该是即时的，而不是等一轮超时
  await withFileLock(file, async () => {});
  assert.ok(Date.now() - startedAt < 1000, '正常路径不该有等锁延迟');
});

test('锁文件里记录持锁者身份（token），便于排查残留锁', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-token-'));
  const file = join(dir, 'c.json');
  let token = '';
  await withFileLock(file, async () => {
    token = await readFile(`${file}.lock`, 'utf8');
  });
  assert.match(token, /^\d+:\d+:\d+$/, `token 形如 pid:时间:序号，实际 ${token}`);
});
