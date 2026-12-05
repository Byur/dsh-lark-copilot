import assert from 'node:assert/strict';
import test from 'node:test';

import { createNotifyTool } from '../lib/host/notify-tool.js';

function fakeNotifier() {
  const sent = [];
  return {
    sent,
    async send(item) {
      sent.push(item);
      return { chatId: item.chatId || 'oc_default', messageIds: ['om_1', 'om_2'] };
    },
  };
}

const logger = { info() {}, warn() {} };

test('工具把当前会话和正文交给 notifier.send，并返回消息 ID', async () => {
  const notifier = fakeNotifier();
  const tool = createNotifyTool({ notifier, logger });
  const value = await tool.execute(
    { text: '【进度】对照图已出', image_path: '/tmp/a.png', summary: '对照图' },
    { agent: { id: 'session-123' } },
  );
  assert.deepEqual(notifier.sent, [{
    text: '【进度】对照图已出',
    imagePath: '/tmp/a.png',
    summary: '对照图',
    chatId: '',
    sessionId: 'session-123',
    kind: 'notify-tool',
  }]);
  assert.deepEqual(value, { ok: true, chatId: 'oc_default', messageIds: ['om_1', 'om_2'] });
  assert.ok(tool.output.render(undefined, value)[0].text.includes('oc_default'));
});

test('工具接受只发图片，并拒绝空内容', async () => {
  const notifier = fakeNotifier();
  const tool = createNotifyTool({ notifier, logger });
  await tool.execute({ image_path: '/tmp/a.png' }, { agent: { id: 'session-1' } });
  assert.equal(notifier.sent[0].imagePath, '/tmp/a.png');
  await assert.rejects(tool.execute({}, { agent: { id: 'session-1' } }), /至少给一个/);
});

test('工具在缺少 agent 时仍可发送，只是来源会话为空', async () => {
  const notifier = fakeNotifier();
  const tool = createNotifyTool({ notifier, logger });
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.properties.text.type, 'string');
  assert.equal(tool.parameters.properties.image_path.type, 'string');
  await tool.execute({ text: 'hi' }, {});
  assert.equal(notifier.sent[0].sessionId, '');
});
