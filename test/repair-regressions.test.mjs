/** 修复回归：自检、单实例守卫、短会话 ID、卡片 PATCH 失败可见性。 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createSelfCheck } from '../lib/core/self-check.js';
import { createInstanceGuard, INSTANCE_LOCK_FILE } from '../lib/core/instance-guard.js';
import { createStore } from '../lib/core/store.js';
import { createBinder } from '../lib/core/binding.js';
import { createSessionBridge } from '../lib/host/session.js';
import { createSessionEventHandler } from '../lib/host/session-events.js';
import { createAnswerCards } from '../lib/host/answer-cards.js';
import { createOutbound } from '../lib/feishu/outbound.js';
import { installFakeSdk } from './fake-sdk.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

/**
 * 造一个只提供会话查询的宿主桥（D3 单测用）。
 *
 * @param records 会话 header 数组
 * @returns 会话桥
 */
function bridgeFor(records) {
  const sessionQuery = { async listSessions() { return records.map((header) => ({ header })); } };
  const agents = { list: () => [] };
  const ctx = { get: (name) => (name === 'sessionQuery' ? sessionQuery : name === 'agents' ? agents : undefined) };
  return createSessionBridge({ ctx, logger: silentLogger, getService: (name) => ctx.get(name) });
}

test('自检：开卡失败/出站失败/孤儿宿主消息都带 [自检] 日志并计数', () => {
  const logs = [];
  const selfCheck = createSelfCheck({ logger: { warn: (message) => logs.push(String(message)) }, now: () => 1000 });

  selfCheck.onInboundMessage({ messageId: 'om-1', chatId: 'oc_1' });
  selfCheck.onTurnStarted({ messageId: 'om-1', chatId: 'oc_1' });
  selfCheck.onCardOpened({ messageId: 'om-1', cardId: 'om-card-1' });
  selfCheck.onCardOpenFailed({ messageId: 'om-2', chatId: 'oc_1', reason: '凭据未配置' });
  selfCheck.onOutboundFailure({ operation: '更新卡片 om-card-2', messageId: 'om-card-2', code: 230001, msg: 'patch denied' });
  selfCheck.onOrphanHostMessage({ sessionId: 'session-1', feishuMessageId: 'om-3', requestId: 'f_om-3' });

  const snapshot = selfCheck.snapshot();
  assert.equal(snapshot.inboundMessages, 1);
  assert.equal(snapshot.turnsStarted, 1);
  assert.equal(snapshot.cardsOpened, 1);
  assert.equal(snapshot.cardOpenFailures, 1);
  assert.equal(snapshot.outboundFailures, 1);
  assert.equal(snapshot.cardPatchFailures, 1);
  assert.equal(snapshot.orphanHostMessages, 1);
  assert.equal(snapshot.failures, 3);
  assert.equal(snapshot.recentFailures.length, 3);
  assert.ok(logs.every((line) => line.startsWith('[自检]')), '所有告警都带 [自检] 前缀');
  assert.ok(logs.some((line) => line.includes('message_id=om-2')), '开卡失败要带 message_id');
  assert.ok(logs.some((line) => line.includes('code=230001') && line.includes('msg=patch denied')));
  assert.ok(logs.some((line) => line.includes('om-3')), '孤儿宿主消息要能对上飞书消息');
});

test('自检：出站失败会区分卡片更新与普通发送', () => {
  const selfCheck = createSelfCheck({ logger: { warn() {} } });
  selfCheck.onOutboundFailure({ operation: '更新卡片 om-card', messageId: 'om-card', code: 1 });
  selfCheck.onOutboundFailure({ operation: '回复 om-user 的卡片', messageId: 'om-user', code: 2 });
  selfCheck.onOutboundFailure({ operation: '向 oc_1 发文本', code: 3 });
  const snapshot = selfCheck.snapshot();
  assert.equal(snapshot.cardPatchFailures, 1);
  assert.equal(snapshot.cardSendFailures, 2);
  assert.equal(snapshot.failures, 3);
});

test('单实例守卫：同状态目录的第二个实例会先卸载旧实例', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lark-guard-'));
  const logs = [];
  try {
    const first = createInstanceGuard({ stateDir: dir, logger: { warn: (line) => logs.push(String(line)) } });
    let shutdowns = 0;
    await first.acquire({ shutdown: async () => { shutdowns += 1; } });

    const second = createInstanceGuard({ stateDir: dir, logger: { warn: (line) => logs.push(String(line)) } });
    await second.acquire({ shutdown: async () => {} });

    assert.equal(shutdowns, 1, '检测到旧实例时应主动调用它的 shutdown');
    assert.ok(logs.some((line) => line.includes('热重载残留')), '要明确告诉用户原因');
    const lock = JSON.parse(await readFile(join(dir, INSTANCE_LOCK_FILE), 'utf8'));
    assert.equal(lock.token, second.token, '锁应归属最新的实例');

    await second.release();
    await assert.rejects(readFile(join(dir, INSTANCE_LOCK_FILE), 'utf8'), /ENOENT/, '卸载后锁应被删除');
    await first.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('单实例守卫：另一个活着的进程占着锁时明确告警，但不硬杀', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lark-guard-'));
  const logs = [];
  try {
    await writeFile(
      join(dir, INSTANCE_LOCK_FILE),
      JSON.stringify({ version: 1, pid: 424242, token: 'other-process', startedAt: '2026-12-05T00:00:00.000Z' }),
      'utf8',
    );
    const guard = createInstanceGuard({
      stateDir: dir,
      logger: { warn: (line) => logs.push(String(line)) },
      isProcessAlive: (pid) => pid === 424242,
    });
    await guard.acquire();
    assert.ok(logs.some((line) => line.includes('pid=424242')), '跨进程重复实例必须告警');
    assert.ok(logs.some((line) => line.includes('只应有一个 host')));
    await guard.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('findByIdPrefix：短 ID / 完整 ID / 歧义前缀', async () => {
  const cwd = '/tmp/lark-ws';
  const full = 'session-1b155524-7445-401a-b488-d51b243cd445';
  const other = 'session-1b155525-0000-0000-0000-000000000000';
  const host = bridgeFor([
    { id: full, cwd },
    { id: other, cwd },
  ]);

  assert.equal((await host.findByIdPrefix('1b155524')).id, full, '面板显示的短 ID 应能直接命中');
  assert.equal((await host.findByIdPrefix('session-1b155524')).id, full, '带 session- 前缀的短 ID 也能命中');
  assert.equal((await host.findByIdPrefix(full)).id, full, '完整 ID 应精确命中');
  assert.equal(await host.findByIdPrefix('1b15552'), undefined, '同时匹配两条时必须判歧义，不能猜');
  assert.equal(await host.findByIdPrefix(''), undefined);
});

test('switchSession：照抄 /switch 面板短 ID 即可切换绑定', async () => {
  const cwd = '/tmp/lark-ws';
  const full = 'session-1b155524-7445-401a-b488-d51b243cd445';
  const host = bridgeFor([{ id: full, cwd, createdAt: 1 }]);
  const dir = await mkdtemp(join(tmpdir(), 'lark-binder-'));
  const store = createStore({ dir, logger: silentLogger });
  store.state.bindings.k = { key: 'k', workspacePath: cwd, dshSessionId: 'session-old', title: '' };
  const binder = createBinder({
    logger: silentLogger,
    store,
    host,
    config: { get: () => ({ chats: {} }) },
  });
  try {
    const result = await binder.switchSession('k', '1b155524');
    assert.equal(result.error, undefined);
    assert.equal(result.binding.dshSessionId, full);
    assert.equal(result.binding.title, '');
  } finally {
    await store.flush();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('patchCard 失败时返回明确的 message_id/code/msg，而不是只吞一行 warn', async () => {
  const feishu = installFakeSdk();
  feishu.state.failPatch = { code: 230001, msg: 'mock patch denied' };
  const logs = [];
  const outbound = createOutbound({
    logger: { info() {}, warn: (line) => logs.push(String(line)) },
    getCredentials: () => ({ appId: 'cli_test', appSecret: 'secret' }),
  });

  const result = await outbound.patchCard({ messageId: 'om-card-1', card: { schema: '2.0' } });
  assert.equal(result.ok, false);
  assert.equal(result.messageId, 'om-card-1');
  assert.equal(result.error.code, 230001);
  assert.equal(result.error.msg, 'mock patch denied');
  assert.equal(feishu.patchFailures.length, 1, '飞书替身确实拒绝了一次 PATCH');
  assert.ok(logs.some((line) => line.includes('message_id=om-card-1') && line.includes('code=230001')));
});

test('回答卡终态 PATCH 失败时降级为一条新卡片，不把结果丢掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lark-cards-'));
  const replies = [];
  const logs = [];
  const outbound = {
    async replyCard({ chatId, messageId, card }) {
      replies.push({ chatId, messageId, card });
      return `om_reply_${replies.length}`;
    },
    async patchCard() {
      return { ok: false, messageId: 'om_card', error: { code: 99999, msg: 'patch down' } };
    },
    async uploadImage() {
      return { error: '不测试图片' };
    },
  };
  const cards = createAnswerCards({ logger: { info() {}, warn: (line) => logs.push(String(line)) }, outbound, stateDir: dir });
  try {
    await cards.open({ messageId: 'om-user', chatId: 'oc_chat', title: '排队中' });
    await cards.finish('om-user', { title: '已完成', color: 'green', note: '最终正文' });

    assert.equal(replies.length, 2, '开卡一次 + PATCH 失败后的兜底一次');
    assert.equal(replies[1].chatId, 'oc_chat');
    assert.equal(replies[1].messageId, 'om-user');
    assert.equal(replies[1].card.header.title.content, '已完成');
    assert.match(JSON.stringify(replies[1].card), /最终正文/);
    assert.ok(
      logs.some((line) => line.includes('code=99999') && line.includes('msg=patch down')),
      '更新失败日志要带 code / msg，方便排查',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('宿主 user/message 有轮次但找不到回答卡时，自检收到孤儿告警', () => {
  const orphans = [];
  let claimed = 0;
  const turns = {
    claim() {
      claimed += 1;
      return { feishuMessageId: 'om-orphan' };
    },
    byFeishuMessage: () => ({ feishuMessageId: 'om-orphan' }),
  };
  const cards = { get: () => undefined, recordSession() {}, markRunning() {} };
  const handler = createSessionEventHandler({
    turns,
    cards,
    answerers: { question: { settleTurn() {} }, approval: { settleTurn() {} } },
    logger: silentLogger,
    selfCheck: { onOrphanHostMessage: (detail) => orphans.push(detail) },
  });

  handler({ id: 'session-1' }, {
    type: 'user/message',
    data: { turn: 1, source: { kind: 'user', rpcId: 'f_om-orphan' }, message: { id: 'hm-1' } },
  });

  assert.equal(claimed, 1);
  assert.deepEqual(orphans.map((item) => item.feishuMessageId), ['om-orphan']);
  assert.equal(orphans[0].sessionId, 'session-1');
  assert.equal(orphans[0].requestId, 'f_om-orphan');
});
