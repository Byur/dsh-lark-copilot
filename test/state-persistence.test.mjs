/** 状态落盘的跨实例合并：热重载残留的旧实例不许把新记录覆盖掉。 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createStore } from '../lib/core/store.js';
import { createAnswerCards } from '../lib/host/answer-cards.js';
import { createNotifyWatcher } from '../lib/host/notify-watcher.js';

const logger = { warn() {}, info() {} };

function fakeOutbound() {
  return {
    replyCard: async () => 'om_card_1',
    patchCard: async () => true,
    sendCard: async () => 'om_card_2',
    uploadImage: async () => ({ imageKey: 'img_key' }),
  };
}

/**
 * 起两个读同一目录的实例，模拟「旧 fiber 没卸载，新实例已经起来」。
 *
 * @param dir 状态目录
 * @returns 两个已 load 的实例
 */
async function twoStores(dir) {
  const a = createStore({ dir, logger });
  const b = createStore({ dir, logger });
  await a.load();
  await b.load();
  return { a, b };
}

test('两个实例交替落盘，先写的通知记录不会被后写的旧快照抹掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-state-'));
  try {
    const { a, b } = await twoStores(dir);

    // A 记下一条通知并落盘。
    a.state.notifications['om_notify_1'] = { messageId: 'om_notify_1', sessionId: 'session-a', createdAt: 1 };
    a.touch();
    await a.flush();

    // B 的内存里还是落盘前的旧状态：它写自己的字段时不能把 A 的记录带走。
    b.state.ownerOpenId = 'ou_owner';
    b.touch();
    await b.flush();

    const reloaded = createStore({ dir, logger });
    await reloaded.load();
    assert.ok(reloaded.state.notifications['om_notify_1'], 'A 写的通知记录应该还在');
    assert.equal(reloaded.state.notifications['om_notify_1'].sessionId, 'session-a');
    assert.equal(reloaded.state.ownerOpenId, 'ou_owner', 'B 的字段也要落盘');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('两个实例各自推进 completedSchedules，合并后两边都在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-state-'));
  try {
    const { a, b } = await twoStores(dir);

    a.state.completedSchedules.push('morning@2026-12-03T01:00:00+08:00');
    a.touch();
    await a.flush();

    b.state.completedSchedules.push('evening@2026-12-03T13:00:00+08:00');
    b.touch();
    await b.flush();

    const reloaded = createStore({ dir, logger });
    await reloaded.load();
    assert.deepEqual(reloaded.state.completedSchedules.sort(), [
      'evening@2026-12-03T13:00:00+08:00',
      'morning@2026-12-03T01:00:00+08:00',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('通知快照上限 300 条，先进先出：超出时丢最早进库的那条', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-state-'));
  try {
    const { a, b } = await twoStores(dir);
    a.state.notifications['om_old'] = { messageId: 'om_old', sessionId: 's-old', createdAt: 1 };
    a.touch();
    await a.flush();

    for (let index = 0; index < 305; index += 1) {
      b.state.notifications[`om_new_${index}`] = { messageId: `om_new_${index}`, sessionId: 's-new', createdAt: 1000 + index };
    }
    b.touch();
    await b.flush();

    const raw = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    const keys = Object.keys(raw.notifications);
    assert.equal(keys.length, 300, '快照容量上限是 300 条');
    assert.equal(raw.notifications.om_old, undefined, '最早进库的那条先出');
    assert.equal(raw.notifications.om_new_0, undefined, '第二早的也挤出窗口');
    assert.ok(raw.notifications.om_new_304, '最新的一条必须留着');
    // 先进先出意味着剩下的仍然按进入顺序排列：第一条是窗口里最早的那条。
    assert.equal(keys[0], 'om_new_5');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('私聊与群聊的通知快照各算各的 300 条，群里的洪水挤不掉私聊记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-state-'));
  try {
    const store = createStore({ dir, logger });
    await store.load();

    // 私聊先攒了 1 条老记录。
    store.state.notifications['om_p2p_old'] = {
      messageId: 'om_p2p_old', sessionId: 's-p2p', chatId: 'oc_p2p', chatType: 'p2p', createdAt: 1,
    };
    // 群里灌 305 条。
    for (let index = 0; index < 305; index += 1) {
      store.state.notifications[`om_group_${index}`] = {
        messageId: `om_group_${index}`, sessionId: 's-group', chatId: 'oc_group', chatType: 'group', createdAt: 1000 + index,
      };
    }
    store.touch();
    await store.flush();

    const raw = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    const rows = Object.values(raw.notifications);
    const p2p = rows.filter((row) => row.chatType === 'p2p');
    const group = rows.filter((row) => row.chatType === 'group');

    assert.equal(p2p.length, 1, '群聊洪水不能淘汰私聊记录');
    assert.ok(raw.notifications.om_p2p_old, '私聊那条还在');
    assert.equal(group.length, 300, '群聊桶自己有 300 条上限');
    assert.equal(raw.notifications.om_group_0, undefined, '群里最早进库的先出');
    assert.equal(raw.notifications.om_group_4, undefined, '前 5 条都被挤出窗口');
    assert.ok(raw.notifications.om_group_304, '群里最新的那条必须留着');

    // 反向：私聊灌满时也不该动群聊的记录。
    for (let index = 0; index < 305; index += 1) {
      store.state.notifications[`om_p2p_${index}`] = {
        messageId: `om_p2p_${index}`, sessionId: 's-p2p', chatId: 'oc_p2p', chatType: 'p2p', createdAt: 10000 + index,
      };
    }
    store.touch();
    await store.flush();

    const after = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    const p2pAfter = Object.values(after.notifications).filter((row) => row.chatType === 'p2p');
    const groupAfter = Object.values(after.notifications).filter((row) => row.chatType === 'group');
    assert.equal(p2pAfter.length, 300, '私聊桶上限同样是 300');
    assert.equal(after.notifications.om_p2p_old, undefined, '私聊里最早的反被挤出');
    assert.ok(after.notifications.om_p2p_304, '私聊最新的留着');
    assert.equal(groupAfter.length, 300, '群聊桶不受私聊影响');
    assert.ok(after.notifications.om_group_304);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('通知按绑定推断私聊/群聊，推断结果决定它进哪个桶', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  try {
    const store = createStore({ dir: stateDir, logger });
    await store.load();
    store.state.bindings['k1'] = { key: 'k1', chatId: 'oc_group', chatType: 'group' };

    const sent = [];
    let seq = 0;
    const watcher = createNotifyWatcher({
      outbound: {
        sendText: async ({ chatId, text }) => {
          seq += 1;
          sent.push({ chatId, text });
          return `om_msg_${seq}`;
        },
        sendImage: async () => ({ messageId: 'om_img' }),
      },
      store,
      stateDir,
      logger,
      getChatId: () => 'oc_p2p',
    });

    await watcher.send({ text: '群通知', sessionId: 's-group', chatId: 'oc_group' });
    await watcher.send({ text: '私聊通知', sessionId: 's-p2p' });

    assert.equal(watcher.lookup('om_msg_1').chatType, 'group', '发给群绑定的算群聊');
    assert.equal(watcher.lookup('om_msg_2').chatType, 'p2p', '默认 chat 没绑定时按私聊');
    await store.flush();
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});


test('回答卡记账：旧实例落盘不会抹掉新实例刚开的卡', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-cards-'));
  try {
    const a = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    const b = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    await a.load();
    await b.load();

    await a.open({ messageId: 'om_user_a', chatId: 'oc_1', title: '排队中' });
    await a.flush();

    await b.flush();

    const reloaded = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    await reloaded.load();
    assert.ok(reloaded.get('om_user_a'), 'A 开的卡在 B 落盘后仍应存在');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('回答卡记账：旧实例不会把已经推进的同一张卡写回旧状态', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-cards-'));
  try {
    const a = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    const b = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    await a.load();
    await b.load();

    await a.open({ messageId: 'om_user_x', chatId: 'oc_1', title: '排队中' });
    await a.flush();
    // B 在这一刻拿到「排队中」的旧快照。
    await b.load();

    // A 推进这张卡，并落盘。
    a.append('om_user_x', '第一段正文');
    await a.flush();

    // B 之后写盘：合并时应该认盘上更新的那份，而不是用它内存里的旧状态覆盖。
    await b.flush();

    const raw = JSON.parse(await readFile(join(stateDir, 'cards.json'), 'utf8'));
    assert.match(raw.om_user_x.content, /第一段正文/);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('回答卡记账：本实例收尾后落盘不会把这张卡写回文件', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-cards-'));
  try {
    const a = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
    await a.load();

    await a.open({ messageId: 'om_user_done', chatId: 'oc_1', title: '排队中' });
    await a.flush();
    const beforeDrop = JSON.parse(await readFile(join(stateDir, 'cards.json'), 'utf8'));
    assert.ok(beforeDrop.om_user_done, '收尾前这张卡应该在文件里');

    a.drop('om_user_done');
    await a.flush();

    const afterDrop = JSON.parse(await readFile(join(stateDir, 'cards.json'), 'utf8'));
    assert.equal(afterDrop.om_user_done, undefined, '收尾后不能被自己的合并逻辑从盘上救回来');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('绑定冲突：磁盘上的绑定被外部改写时会告警，而不是静默后写覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-binding-'));
  const warns = [];
  const conflictLogger = { info() {}, warn: (message) => warns.push(String(message)) };
  try {
    await writeFile(
      join(dir, 'state.json'),
      JSON.stringify({
        version: 1,
        ownerOpenId: 'ou-old',
        bindings: {
          k: {
            key: 'k',
            chatId: 'oc_test',
            workspacePath: '/tmp/lark-ws',
            dshSessionId: 'session-old',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
        schedules: [],
        completedSchedules: [],
        notifications: {},
      }),
      'utf8',
    );

    const a = createStore({ dir, logger: conflictLogger });
    const b = createStore({ dir, logger: conflictLogger });
    await a.load();
    await b.load();

    // A 模拟新实例：把绑定推进到新会话并落盘。
    a.state.bindings.k.dshSessionId = 'session-new';
    a.state.bindings.k.updatedAt = '2026-01-02T00:00:00.000Z';
    a.touch();
    await a.flush();

    // B 还拿着旧快照，只改自己的 owner；合并时应该看见盘上更新的绑定并告警。
    b.state.ownerOpenId = 'ou-new';
    b.touch();
    await b.flush();

    assert.ok(
      warns.some((line) => line.includes('[自检]') && line.includes('磁盘绑定') && line.includes('session-old') && line.includes('session-new')),
      '磁盘绑定比内存新且内容不同时必须告警',
    );
    assert.equal(b.bindingConflicts(), 1, '冲突计数要能反映到设置页/状态接口');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('绑定冲突：盘上出现本实例不知道的绑定（另一个实例新开聊）也会告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-binding-'));
  const warns = [];
  const conflictLogger = { info() {}, warn: (message) => warns.push(String(message)) };
  try {
    const a = createStore({ dir, logger: conflictLogger });
    const b = createStore({ dir, logger: conflictLogger });
    await a.load();
    await b.load();

    a.state.bindings.extra = {
      key: 'extra',
      chatId: 'oc_extra',
      workspacePath: '/tmp/lark-ws-2',
      dshSessionId: 'session-extra',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    a.touch();
    await a.flush();

    b.state.ownerOpenId = 'ou-b';
    b.touch();
    await b.flush();

    assert.ok(
      warns.some((line) => line.includes('[自检]') && line.includes('不知道的绑定') && line.includes('extra')),
      '盘上多出来的绑定要提示疑似另一个实例在写状态',
    );
    assert.equal(b.state.bindings.extra?.dshSessionId, 'session-extra', '本实例没见过的绑定要收下，不能下一次落盘把它抹掉');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
