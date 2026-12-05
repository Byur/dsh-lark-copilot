/** 审批应答：接管 `approval/request`，把工具授权请求发到飞书，回写 none/allowed-once/rejected/cancelled。 */

import { buildCard, button, buttonGroup, divider, markdown, textCard, toastResponse } from '../core/cards.js';
import { isPatchOk } from '../feishu/outbound.js';
import { sendInteractiveCard } from './interactive-target.js';

/** 审批 waterfall 的事件名。 */
export const APPROVAL_EVENT = 'approval/request';

/**
 * 建审批应答句柄。
 *
 * @param deps.logger 日志
 * @param deps.outbound 出站句柄
 * @param deps.turns 轮次注册表
 * @param deps.pending 等待表
 * @returns 句柄：`onRequest` / `handleCard` / `settleTurn` / `dispose`
 */
export function createApprovalAnswerer({ logger, outbound, turns, pending, getOwner = () => '', parentOf }) {
  /** 本轮内已勾选「本轮放行该工具」的豁免表：`sessionId:toolName` → Set */
  const turnAllowedTools = new Set();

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
   * 更新审批卡；失败时带 message_id / code / msg 记日志。
   *
   * @param options.messageId 卡片消息 ID
   * @param options.card 新卡片
   * @param options.label 失败上下文
   * @returns 成功时 true
   */
  async function patchApprovalCard({ messageId, card, label }) {
    const result = await outbound.patchCard({ messageId, card });
    if (isPatchOk(result)) return true;
    const error = result?.error ?? {};
    logger.warn(
      `审批卡片更新失败（${label}，message_id=${messageId}，code=${error.code ?? 'unknown'}，msg=${error.msg ?? '未知原因'}）`,
    );
    return false;
  }

  /**
   * PATCH 失败时的可见兜底：再发一张新卡片，别让用户只看到数据变了、界面没反应。
   *
   * @param record 审批记录
   * @param title 结果标题
   * @param content 结果正文
   */
  async function sendBackupCard(record, title, content) {
    const card = textCard({ title: `审批结果：${title}`, content, color: 'grey' });
    const sent = await sendInteractiveCard({
      outbound,
      turn: { chatId: record.chatId, chatType: record.chatType },
      ownerOpenId: getOwner(),
      card,
    });
    if (sent === undefined) logger.warn(`审批结果兜底卡片也没发出去（${record.requestId}）`);
    else logger.info(`审批结果已改发一张新卡片（${record.requestId} → ${sent}）`);
  }

  /**
   * 处理一次审批请求；不接就让给桌面端。
   *
   * @param request 宿主请求 `{ agent, toolName, reason, signal }`
   * @param next 下一个回答者
   * @returns 审批结果
   */
  async function onRequest(request, next) {
    const turn = feishuTurnOf(request?.agent);
    if (turn === undefined) {
      logger.info('审批：这一轮不是飞书发起的，让给桌面端');
      return next();
    }
    const toolName = String(request?.toolName ?? '未知工具');
    const allowKey = `${turn.sessionId}:${toolName}`;
    if (turnAllowedTools.has(allowKey)) {
      logger.info(`审批：本轮已放行工具 ${toolName}（会话 ${turn.sessionId}），自动通过`);
      return 'allowed-once';
    }
    const requestId = `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      kind: 'approval',
      requestId,
      sessionId: turn.sessionId,
      chatId: turn.chatId,
      chatType: turn.chatType,
      toolName,
      reason: typeof request?.reason === 'string' ? request.reason : '',
      cardId: '',
      signal: request?.signal,
    };
    const decision = new Promise((resolve) => {
      record.resolve = resolve;
    });
    pending.set(requestId, record);

    const reasonBlock = record.reason
      ? (record.reason.includes('\n') || record.reason.length > 60
          ? `原因：\n\`\`\`text\n${record.reason}\n\`\`\``
          : `原因：\`${record.reason}\``)
      : '';
    const card = buildCard({
      title: '需要授权',
      color: 'orange',
      elements: [
        markdown(
          [`工具：\`${record.toolName}\``, reasonBlock, '', '可选择单次允许，或在本轮剩余步骤中自动放行该工具。']
            .filter((line) => line !== '')
            .join('\n'),
        ),
        divider(),
        ...buttonGroup([
          button({ name: 'allow', text: '允许一次', type: 'primary', value: { tag: 'approval', action: 'allow', requestId } }),
          button({ name: 'reject', text: '拒绝', type: 'danger', value: { tag: 'approval', action: 'reject', requestId } }),
          button({ name: 'allow-turn', text: '本轮放行该工具', value: { tag: 'approval', action: 'allow-turn', requestId } }),
        ]),
      ],
    });
    const cardId = await sendInteractiveCard({ outbound, turn, ownerOpenId: getOwner(), card });
    if (!cardId) {
      pending.delete(requestId);
      logger.warn('审批：卡片没发出去，让给桌面端');
      return next();
    }
    record.cardId = cardId;
    logger.info(`审批卡片已发出（${requestId}，工具 ${record.toolName}，会话 ${turn.sessionId}）`);

    const abort = () => {
      if (!pending.delete(requestId)) return;
      logger.info(`审批 ${requestId} 随这一轮结束作废`);
      record.resolve?.('cancelled');
      void patchApprovalCard({
        messageId: cardId,
        card: textCard({ title: '审批已取消', content: '这一轮已经结束。' }),
        label: `作废 ${requestId}`,
      });
    };
    if (request?.signal?.aborted === true) abort();
    else request?.signal?.addEventListener?.('abort', abort, { once: true });

    return decision;
  }

  /**
   * 卡片点击：允许一次 / 本轮放行该工具 / 拒绝。
   *
   * @param action 卡片回传值
   * @returns 回调响应
   */
  async function handleCard(action) {
    const record = pending.get(String(action?.requestId ?? ''));
    if (record === undefined || record.kind !== 'approval') {
      return toastResponse('这张卡片已经失效了', 'info');
    }
    if (action.action !== 'allow' && action.action !== 'allow-turn' && action.action !== 'reject') {
      return toastResponse('不认识的操作', 'warning');
    }
    pending.delete(record.requestId);
    const isAllow = action.action === 'allow' || action.action === 'allow-turn';
    if (action.action === 'allow-turn') {
      turnAllowedTools.add(`${record.sessionId}:${record.toolName}`);
    }
    const outcome = isAllow ? 'allowed-once' : 'rejected';
    record.resolve?.(outcome);
    const title = action.action === 'allow-turn' ? '本轮已放行该工具' : isAllow ? '已允许一次' : '已拒绝';
    const resultCard = textCard({ title, content: `工具：\`${record.toolName}\``, color: isAllow ? 'green' : 'red' });
    const patched = await patchApprovalCard({ messageId: record.cardId, card: resultCard, label: `点击 ${record.requestId}` });
    if (!patched) {
      // 卡片 PATCH 被飞书拒绝时，回调响应里的卡片仍能让被点的这张卡立即变形；再补一张新卡兜底。
      await sendBackupCard(record, title, `工具：\`${record.toolName}\`\n\n原审批卡更新失败（飞书返回错误），这是结果备份。`);
    }
    logger.info(`审批 ${record.requestId} → ${outcome}${action.action === 'allow-turn' ? '（本轮同名工具免审）' : ''}`);
    // 把结果卡放进回调响应：即使随后的 PATCH 失败，用户点的那张卡也会立即更新，而不是毫无反馈。
    return toastResponse(title, isAllow ? 'success' : 'warning', resultCard);
  }

  /**
   * 一轮结束时收回这轮还挂着的审批卡，并清空该会话的本轮免审记录。
   *
   * @param turn 轮次记录
   */
  function settleTurn(turn) {
    if (turn?.sessionId) {
      const prefix = `${turn.sessionId}:`;
      for (const key of [...turnAllowedTools]) {
        if (key.startsWith(prefix)) turnAllowedTools.delete(key);
      }
    }
    for (const [requestId, record] of pending.entries()) {
      if (record.kind !== 'approval' || record.sessionId !== turn.sessionId) continue;
      pending.delete(requestId);
      record.resolve?.('cancelled');
      if (record.cardId) {
        void patchApprovalCard({
          messageId: record.cardId,
          card: textCard({ title: '审批已取消', content: '这一轮已经结束。' }),
          label: `收尾 ${requestId}`,
        });
      }
    }
  }

  /**
   * 插件卸载时把还挂着的审批全部取消（失败关闭，交回 cancelled）。
   */
  function dispose() {
    turnAllowedTools.clear();
    for (const [requestId, record] of pending.entries()) {
      if (record.kind !== 'approval') continue;
      pending.delete(requestId);
      record.resolve?.('cancelled');
    }
  }

  return { onRequest, handleCard, settleTurn, dispose };
}
