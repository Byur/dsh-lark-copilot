import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createNotifyWatcher } from '../lib/host/notify-watcher.js';

function fakeStore() {
  const state = { bindings: {}, notifications: {} };
  return { state, touch() {} };
}

function fakeLogger() {
  const lines = [];
  return { lines, warn: (message) => lines.push(message), info: (message) => lines.push(message) };
}

test('sends text, records the message id and exposes lookup', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  const outbox = join(stateDir, 'notify-outbox');
  await mkdir(outbox, { recursive: true });
  const sent = [];
  const outbound = {
    sendText: async ({ chatId, text }) => {
      sent.push({ chatId, text });
      return 'om_text_1';
    },
    sendImage: async () => ({ messageId: 'om_image_1' }),
  };
  const store = fakeStore();
  const watcher = createNotifyWatcher({ outbound, store, stateDir, logger: fakeLogger(), getChatId: () => 'oc_default' });
  await writeFile(join(outbox, 'a.json'), JSON.stringify({ text: '进度', sessionId: 'session-1' }));
  await watcher.scan();
  assert.deepEqual(sent, [{ chatId: 'oc_default', text: '进度' }]);
  assert.equal(watcher.lookup('om_text_1').sessionId, 'session-1');
  assert.equal(watcher.lookup('om_text_1').summary, '进度');
  assert.deepEqual(await readdir(outbox), []);
});

test('sends an image and keeps the image message id', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  const outbox = join(stateDir, 'notify-outbox');
  await mkdir(outbox, { recursive: true });
  const images = [];
  const outbound = {
    sendText: async () => 'om_text',
    sendImage: async ({ chatId, path }) => {
      images.push({ chatId, path });
      return { messageId: 'om_image_2' };
    },
  };
  const store = fakeStore();
  const watcher = createNotifyWatcher({ outbound, store, stateDir, logger: fakeLogger(), getChatId: () => 'oc_default' });
  await writeFile(join(outbox, 'b.json'), JSON.stringify({ text: '图来了', imagePath: '/tmp/x.png', sessionId: 'session-2' }));
  await watcher.scan();
  assert.deepEqual(images, [{ chatId: 'oc_default', path: '/tmp/x.png' }]);
  assert.equal(watcher.lookup('om_image_2').sessionId, 'session-2');
});

test('drops malformed files and reports a missing chat', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  const outbox = join(stateDir, 'notify-outbox');
  await mkdir(outbox, { recursive: true });
  const logger = fakeLogger();
  const outbound = { sendText: async () => 'unused', sendImage: async () => ({ messageId: 'unused' }) };
  const watcher = createNotifyWatcher({ outbound, store: fakeStore(), stateDir, logger, getChatId: () => '' });
  await writeFile(join(outbox, 'bad.json'), 'not json');
  await writeFile(join(outbox, 'no-chat.json'), JSON.stringify({ text: 'hi' }));
  await watcher.scan();
  assert.deepEqual(await readdir(outbox), []);
  assert.ok(logger.lines.some((line) => line.includes('解析失败')));
  assert.ok(logger.lines.some((line) => line.includes('没有可用的 chat_id')));
});

test('fs.watch 事件会触发发送（不依赖手动 scan）', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  const outbox = join(stateDir, 'notify-outbox');
  await mkdir(outbox, { recursive: true });
  const sent = [];
  const outbound = {
    sendText: async ({ text }) => {
      sent.push(text);
      return 'om_watch_1';
    },
    sendImage: async () => ({ messageId: 'unused' }),
  };
  const watcher = createNotifyWatcher({ outbound, store: fakeStore(), stateDir, logger: fakeLogger(), getChatId: () => 'oc_default' });
  watcher.start();
  try {
    await writeFile(join(outbox, 'live.json'), JSON.stringify({ text: '事件驱动', sessionId: 'session-watch' }));
    const deadline = Date.now() + 2000;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent, ['事件驱动']);
    assert.equal(watcher.lookup('om_watch_1').sessionId, 'session-watch');
  } finally {
    watcher.stop();
  }
});

test('两个实例同时扫同一个文件时只发一次（原子认领）', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-notify-'));
  const outbox = join(stateDir, 'notify-outbox');
  await mkdir(outbox, { recursive: true });
  const sent = [];
  const makeOutbound = (tag) => ({
    sendText: async () => {
      sent.push(tag);
      return `om_${tag}`;
    },
    sendImage: async () => ({ messageId: 'unused' }),
  });
  const watcherA = createNotifyWatcher({ outbound: makeOutbound('a'), store: fakeStore(), stateDir, logger: fakeLogger(), getChatId: () => 'oc_default' });
  const watcherB = createNotifyWatcher({ outbound: makeOutbound('b'), store: fakeStore(), stateDir, logger: fakeLogger(), getChatId: () => 'oc_default' });
  await writeFile(join(outbox, 'race.json'), JSON.stringify({ text: '只发一次', sessionId: 'session-race' }));
  await Promise.all([watcherA.scan(), watcherB.scan()]);
  assert.equal(sent.length, 1);
  assert.deepEqual(await readdir(outbox), []);
});
