import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAnswerCards } from '../lib/host/answer-cards.js';

const logger = { warn() {}, info() {} };

function fakeOutbound() {
  return {
    replyCard: async () => 'om_card_1',
    patchCard: async () => true,
    sendCard: async () => 'om_card_2',
    uploadImage: async () => ({ imageKey: 'img_key' }),
  };
}

test('回答卡记下来源会话后，引用卡片能回投到原会话（含 finish 之后）', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-cards-'));
  const cards = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
  const cardId = await cards.open({ messageId: 'om_user_1', chatId: 'oc_1', title: '排队中', action: 'withdraw' });
  assert.equal(cardId, 'om_card_1');
  cards.recordSession('om_user_1', 'session-abc');
  assert.equal(cards.recall('om_card_1').sessionId, 'session-abc');
  cards.append('om_user_1', '回答正文');
  await cards.finish('om_user_1', { title: '已完成', color: 'green' });
  assert.equal(cards.recall('om_card_1').sessionId, 'session-abc');
  assert.equal(cards.recall('om_card_1').content, '回答正文');
  await cards.flush();
});

test('没有来源会话时引用卡片拿到空 sessionId', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'feishu-cards-'));
  const cards = createAnswerCards({ logger, outbound: fakeOutbound(), stateDir });
  await cards.open({ messageId: 'om_user_2', chatId: 'oc_1', title: '排队中', action: 'withdraw' });
  const card = cards.recall('om_card_1');
  assert.equal(card.sessionId, '');
  assert.equal(cards.recall('om_unknown'), undefined);
  await cards.flush();
});
