/** 反问应答：接管 `user-questions/request`，把「有选项」的题发到飞书，按选项交回答案。 */

import {
  buildCard,
  button,
  buttonGroup,
  buttonRow,
  buttonStack,
  buttonVisualUnits,
  divider,
  markdown,
  textCard,
  toastResponse,
} from '../core/cards.js';
import { isPatchOk } from '../feishu/outbound.js';
import { interactiveTargetOf, sendInteractiveCard } from './interactive-target.js';

/** 反问 waterfall 的事件名。 */
export const USER_QUESTIONS_EVENT = 'user-questions/request';

/** 作废原因：这一轮被停掉。 */
const ABORTED = 'ASK_ABORTED';

/**
 * 这批题能不能用「下一条消息当答案」的方式问：只有一道、且没有选项。
 *
 * @param questions 宿主给的题目
 * @returns 能答时 true
 */
export function answerableByText(questions) {
  return Array.isArray(questions)
    && questions.length === 1
    && (!Array.isArray(questions[0]?.options) || questions[0].options.length === 0);
}

/**
 * 这批题飞书能不能答：每道题都得有选项（自由文本让给桌面端）。
 *
 * @param questions 宿主给的题目
 * @returns 能答时 true
 */
export function answerable(questions) {
  return Array.isArray(questions)
    && questions.length > 0
    && questions.every((item) => Array.isArray(item?.options) && item.options.length > 0);
}

/**
 * 造反问卡：
 * - 正文展示题目、detail，以及选项的 description（若有）；
 * - 极短选项（如「是 / 否」「红 / 蓝」）保持单行并排，普通/长文本选项一律纵向通栏堆叠（避免移动端按钮被挤压截断）；
 * - 已选中的按钮实时呈现 `✓ ` 前缀与 `primary` 高亮，点选时原位刷新卡片。
 *
 * @param record 在册记录
 * @returns 卡片对象
 */
export function questionCardOf(record) {
  const elements = [];
  const totalQuestions = Array.isArray(record.questions) ? record.questions.length : 0;
  let totalSelected = 0;

  for (let qIndex = 0; qIndex < totalQuestions; qIndex += 1) {
    const item = record.questions[qIndex];
    if (qIndex > 0) elements.push(divider());
    const chosen = record.answers?.get?.(item.id) ?? [];
    if (chosen.length > 0) totalSelected += 1;

    const options = (item.options ?? []).slice(0, 5);
    const hasDescriptions = options.some((opt) => typeof opt?.description === 'string' && opt.description.trim() !== '');
    const hasVeryLongLabel = options.some((opt) => String(opt?.label ?? '').length > 26);

    const lines = [`**${item.header ?? '问题'}${item.multiSelect === true ? '（可多选）' : ''}**`, item.question];
    if (item.detail) lines.push('', item.detail);

    // 若选项带有补充说明或超长标题，在正文中完整列出，防止手机按钮截断看不到详情
    if (hasDescriptions || hasVeryLongLabel) {
      lines.push('');
      options.forEach((opt, idx) => {
        const label = String(opt?.label ?? '').trim();
        const desc = typeof opt?.description === 'string' ? opt.description.trim() : '';
        lines.push(desc !== '' ? `${idx + 1}. **${label}** — ${desc}` : `${idx + 1}. **${label}**`);
      });
    }
    elements.push(markdown(lines.join('\n')));

    const buttons = options.map((option, index) => {
      const rawLabel = String(option.label ?? '');
      const selected = chosen.includes(rawLabel);
      const prefix = selected ? '✓ ' : (hasDescriptions || hasVeryLongLabel ? `${index + 1}. ` : '');
      const maxLen = 36;
      const truncated = rawLabel.length > maxLen ? `${rawLabel.slice(0, maxLen - 1)}…` : rawLabel;
      return button({
        name: `q_${item.id}_${index}`,
        text: `${prefix}${truncated}`,
        type: selected ? 'primary' : 'default',
        width: 'fill',
        value: {
          tag: 'question',
          action: item.multiSelect === true ? 'toggle' : 'pick',
          requestId: record.requestId,
          questionId: item.id,
          optionValue: rawLabel,
        },
      });
    });

    if (buttons.length > 0) {
      // 只有「全部是极短词且无详细描述」时才横排，其余一律纵向通栏堆叠，保证移动端完整可读
      const allCompact =
        !hasDescriptions &&
        !hasVeryLongLabel &&
        ((buttons.length <= 2 && buttons.every((b) => buttonVisualUnits(b.text.content) <= 14)) ||
          (buttons.length === 3 && buttons.every((b) => buttonVisualUnits(b.text.content) <= 8)));
      if (allCompact) elements.push(...buttonGroup(buttons));
      else elements.push(...buttonStack(buttons));
    }
  }

  elements.push(divider());
  const submitLabel = totalQuestions > 1 && totalSelected > 0
    ? `确认提交（已答 ${totalSelected}/${totalQuestions}）`
    : totalSelected > 0
      ? '确认提交'
      : '提交';
  elements.push(buttonRow([
    button({
      name: 'submit',
      text: submitLabel,
      type: 'primary',
      width: 'fill',
      value: { tag: 'question', action: 'submit', requestId: record.requestId },
    }),
  ]));
  return buildCard({ title: '需要你回答', color: 'blue', elements });
}

/**
 * 建反问应答句柄。
 *
 * @param deps.logger 日志
 * @param deps.outbound 出站句柄
 * @param deps.turns 轮次注册表
 * @param deps.pending 等待表（requestId → 记录）
 * @param deps.getOwner 取 owner 的 open_id（群聊里交互卡片发给它）
 * @returns 句柄：`onRequest` / `handleCard` / `takeTextAnswer`
 */
export function createQuestionAnswerer({ logger, outbound, turns, pending, getOwner = () => '', parentOf }) {
  /**
   * 发起这一轮的飞书轮次（支持派生子会话沿 parentSessionId 追溯）；不是飞书发起时 undefined。
   *
   * @param agent 宿主 agent
   * @returns 轮次记录
   */
  function feishuTurnOf(agent) {
    const sessionId = String(agent?.id ?? agent?.session?.header?.id ?? '');
    if (sessionId === '') return undefined;
    const directParent = String(agent?.session?.parentSessionId ?? agent?.session?.header?.parentSessionId ?? '');
    return turns.activeTurnOfSession(sessionId, (sid) => (sid === sessionId && directParent !== '' ? directParent : parentOf?.(sid)));
  }

  /**
   * 更新反问卡；失败时带 message_id / code / msg 记日志。
   *
   * @param options.messageId 卡片消息 ID
   * @param options.card 新卡片
   * @param options.label 失败上下文
   * @returns 成功时 true
   */
  async function patchQuestionCard({ messageId, card, label }) {
    const result = await outbound.patchCard({ messageId, card });
    if (isPatchOk(result)) return true;
    const error = result?.error ?? {};
    logger.warn(
      `反问卡片更新失败（${label}，message_id=${messageId}，code=${error.code ?? 'unknown'}，msg=${error.msg ?? '未知原因'}）`,
    );
    return false;
  }

  /**
   * PATCH 失败时补一张新卡片，保证「回答已收到」这件事在飞书里看得见。
   *
   * @param record 反问记录
   * @param title 结果标题
   * @param content 结果正文
   */
  async function sendBackupQuestionCard(record, title, content) {
    const sent = await sendInteractiveCard({
      outbound,
      turn: { chatId: record.chatId, chatType: record.chatType },
      ownerOpenId: getOwner(),
      card: textCard({ title: `问答结果：${title}`, content, color: 'grey' }),
    });
    if (sent === undefined) logger.warn(`反问结果兜底卡片也没发出去（${record.requestId}）`);
    else logger.info(`反问结果已改发一张新卡片（${record.requestId} → ${sent}）`);
  }

  /**
   * 用「文字卡 + 下一条消息」的方式问一道自由文本题。
   *
   * @param options.request 宿主请求
   * @param options.turn 飞书轮次
   * @param options.next 下一个回答者
   * @returns 答案 promise
   */
  async function askByText({ request, turn, next }) {
    const question = request.questions[0];
    const requestId = `qt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const target = interactiveTargetOf(turn, getOwner());
    const record = {
      kind: 'question',
      mode: 'text',
      requestId,
      sessionId: turn.sessionId,
      chatId: turn.chatId,
      chatType: turn.chatType,
      targetChatId: target.openId ?? target.chatId,
      question,
      cardId: '',
      signal: request.signal,
    };
    const answer = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });
    pending.set(requestId, record);

    const card = buildCard({
      title: '需要你回复',
      color: 'blue',
      elements: [
        markdown([`**${question.header ?? '问题'}**`, question.question, question.detail ?? ''].filter((line) => line !== '').join('\n')),
        markdown('直接回复这条消息：你的下一条消息就是答案。这一轮会一直等你；等待期间你在这个会话里发的下一条普通消息会被当作答案。'),
      ],
    });
    const cardId = await sendInteractiveCard({ outbound, turn, ownerOpenId: getOwner(), card });
    if (!cardId) {
      pending.delete(requestId);
      logger.warn('反问（文字）：卡片没发出去，让给桌面端');
      return next();
    }
    record.cardId = cardId;
    record.turn = turn.turn;
    logger.info(`文字反问卡片已发出（${requestId}，会话 ${turn.sessionId}，目标 ${record.targetChatId}）`);

    const abort = () => {
      if (!pending.delete(requestId)) return;
      logger.info(`反问 ${requestId} 随这一轮结束作废`);
      const error = new Error('这一轮被停掉了，提问作废');
      error.code = ABORTED;
      record.reject?.(error);
      void patchQuestionCard({
        messageId: cardId,
        card: textCard({ title: '提问已作废', content: '这一轮已经结束。' }),
        label: `作废 ${requestId}`,
      });
    };
    if (request?.signal?.aborted === true) abort();
    else request?.signal?.addEventListener?.('abort', abort, { once: true });

    return answer;
  }

  /**
   * 把一条用户消息当成挂着的自由文本反问的答案。
   *
   * 群聊里的自由文本卡发在 owner 私聊，而「下一条消息」是在私聊里发的：
   * 所以目标既可能是 chatId（同一会话），也可能是发送者的 open_id（owner 私聊）。
   *
   * @param options.chatId 收到消息的会话
   * @param options.senderOpenId 发送者的 open_id
   * @param options.text 消息正文
   * @returns 是否吃掉了这条消息
   */
  function takeTextAnswer({ chatId, senderOpenId = '', text }) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (value === '') return false;
    for (const [requestId, record] of pending.entries()) {
      if (record.kind !== 'question' || record.mode !== 'text') continue;
      if (record.targetChatId !== chatId && record.targetChatId !== senderOpenId) continue;
      pending.delete(requestId);
      record.resolve?.({ answers: [{ id: record.question.id, selected: [], custom: value }] });
      // 这条路径没有卡片回调响应（用户是发了一条消息），所以只能异步补 PATCH；失败再补新卡。
      const answerText = `问题：${record.question.question}\n\n回答：${value}`;
      void (async () => {
        const patched = await patchQuestionCard({
          messageId: record.cardId,
          card: textCard({ title: '已回答', content: answerText }),
          label: `文字回答 ${requestId}`,
        });
        if (!patched) await sendBackupQuestionCard(record, '已回答', answerText);
      })().catch((error) => logger.warn(`文字反问收尾失败（${requestId}）：${error?.message ?? error}`));
      logger.info(`文字反问 ${requestId} 已收到回答`);
      return true;
    }
    return false;
  }

  /**
   * 处理一次反问请求；不接就让给桌面端。
   *
   * @param request 宿主请求 `{ agent, questions, signal }`
   * @param next 下一个回答者
   * @returns 答案
   */
  async function onRequest(request, next) {
    const turn = feishuTurnOf(request?.agent);
    if (turn === undefined) {
      logger.info('反问：这一轮不是飞书发起的，让给桌面端');
      return next();
    }
    if (!answerable(request?.questions)) {
      if (!answerableByText(request?.questions)) {
        logger.info('反问：这批题飞书答不了（多题且含自由文本），让给桌面端');
        return next();
      }
      return await askByText({ request, turn, next });
    }
    const requestId = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      kind: 'question',
      requestId,
      sessionId: turn.sessionId,
      chatId: turn.chatId,
      chatType: turn.chatType,
      questions: request.questions,
      answers: new Map(),
      cardId: '',
      signal: request.signal,
    };
    const answer = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });
    pending.set(requestId, record);

    const cardId = await sendInteractiveCard({ outbound, turn, ownerOpenId: getOwner(), card: questionCardOf(record) });
    if (!cardId) {
      pending.delete(requestId);
      logger.warn('反问：卡片没发出去，让给桌面端');
      return next();
    }
    record.cardId = cardId;
    record.turn = turn.turn;
    logger.info(`反问卡片已发出（${requestId}，${record.questions.length} 题，会话 ${turn.sessionId}）`);

    const abort = () => {
      if (!pending.delete(requestId)) return;
      logger.info(`反问 ${requestId} 随这一轮结束作废`);
      const error = new Error('这一轮被停掉了，提问作废');
      error.code = ABORTED;
      record.reject?.(error);
      void patchQuestionCard({
        messageId: cardId,
        card: textCard({ title: '提问已作废', content: '这一轮已经结束。' }),
        label: `作废 ${requestId}`,
      });
    };
    if (request?.signal?.aborted === true) abort();
    else request?.signal?.addEventListener?.('abort', abort, { once: true });

    return answer;
  }

  /**
   * 卡片点击：选项 / 提交。
   *
   * @param action 卡片回传值
   * @returns 回调响应
   */
  async function handleCard(action) {
    const record = pending.get(String(action?.requestId ?? ''));
    if (record === undefined || record.kind !== 'question') {
      return toastResponse('这张卡片已经失效了', 'info');
    }
    if (action.action === 'pick' || action.action === 'toggle') {
      const value = String(action.optionValue);
      const current = record.answers.get(action.questionId) ?? [];
      if (action.action === 'pick') {
        record.answers.set(action.questionId, [value]);
      } else {
        record.answers.set(
          action.questionId,
          current.includes(value) ? current.filter((item) => item !== value) : [...current, value],
        );
      }
      const chosen = record.answers.get(action.questionId) ?? [];
      return toastResponse(
        chosen.length > 0 ? `已选：${chosen.join('、')}` : '已取消选择',
        'info',
        questionCardOf(record),
      );
    }
    if (action.action === 'submit') {
      pending.delete(record.requestId);
      const answers = record.questions.map((item) => ({ id: item.id, selected: record.answers.get(item.id) ?? [] }));
      record.resolve?.({ answers });
      const summary = record.questions
        .map((item) => {
          const chosen = record.answers.get(item.id) ?? [];
          return `- ${item.header ?? item.question}：${chosen.length > 0 ? chosen.join('、') : '已跳过'}`;
        })
        .join('\n');
      const answerCard = textCard({ title: '已回答', content: summary });
      const patched = await patchQuestionCard({ messageId: record.cardId, card: answerCard, label: `交卷 ${record.requestId}` });
      if (!patched) await sendBackupQuestionCard(record, '已回答', summary);
      logger.info(`反问 ${record.requestId} 已交卷，等待会话继续`);
      // 回调响应里带上结果卡：即使 PATCH 失败，用户刚点的那张卡也会立即更新。
      return toastResponse('已提交', 'success', answerCard);
    }
    return toastResponse('不认识的操作', 'warning');
  }

  /**
   * 一轮结束时，把这轮里还挂着的反问卡收回。
   *
   * @param turn 轮次记录
   */
  function settleTurn(turn) {
    for (const [requestId, record] of pending.entries()) {
      if (record.kind !== 'question' || record.sessionId !== turn.sessionId) continue;
      pending.delete(requestId);
      const error = new Error('这一轮结束了，提问作废');
      error.code = ABORTED;
      record.reject?.(error);
      if (record.cardId) {
        void patchQuestionCard({
          messageId: record.cardId,
          card: textCard({ title: '提问已作废', content: '这一轮已经结束。' }),
          label: `收尾 ${requestId}`,
        });
      }
    }
  }

  /**
   * 插件卸载时把还挂着的反问全部作废。
   */
  function dispose() {
    for (const [requestId, record] of pending.entries()) {
      if (record.kind !== 'question') continue;
      pending.delete(requestId);
      record.reject?.(new Error('插件正在卸载，提问作废'));
    }
  }

  return { onRequest, handleCard, takeTextAnswer, settleTurn, dispose };
}

