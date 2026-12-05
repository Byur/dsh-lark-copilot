/** 定时任务到点：找到该 chat 的绑定，用 CLI 子进程跑一轮，把结果作为新卡片主动发出。 */

import { mkdir } from 'node:fs/promises';
import { cardBytes, textCard } from '../core/cards.js';
import { clampAnswer } from '../core/text.js';
import { CARD_MAX_BYTES } from '../common/constants.js';

/**
 * 建定时任务执行器。
 *
 * 定时任务固定走 `dsh --profile headless` 子进程：它不属于任何一条「飞书发起的宿主轮次」，
 * 所以没有停止按钮，也不会经过回答卡的生命周期。
 *
 * @param deps.logger 日志
 * @param deps.store 状态存储（绑定与已完成签名）
 * @param deps.binder 绑定器（新会话要记回绑定）
 * @param deps.host 宿主会话桥（把 CLI 建的会话挂到工作区）
 * @param deps.executor CLI 执行器
 * @param deps.outbound 出站句柄
 * @param deps.notice 发提示卡
 * @returns 到点回调 `(schedule) => Promise<void>`
 */
export function createScheduleRunner({ logger, store, binder, host, executor, outbound, notice }) {
  return async function onScheduleDue(schedule) {
    const key = Object.keys(store.state.bindings).find((item) => item.endsWith(`:${schedule.chatId}:-`))
      ?? Object.keys(store.state.bindings).find((item) => item.includes(`:${schedule.chatId}:`));
    const binding = key === undefined ? undefined : store.state.bindings[key];
    if (binding === undefined) {
      await notice(schedule.chatId, '定时任务跳过', `没有找到 chat ${schedule.chatId} 的绑定，先发一条消息建会话。`);
      return;
    }
    const runId = `run_sched_${schedule.id}_${Date.now()}`;
    logger.info(`定时任务 ${schedule.id} 开始执行`);
    if (typeof binding.workspacePath === 'string' && binding.workspacePath !== '') {
      await mkdir(binding.workspacePath, { recursive: true }).catch(() => {});
    }
    const result = await executor.run({
      runId,
      sessionId: binding.dshSessionId || '',
      prompt: schedule.prompt,
      cwd: binding.workspacePath,
    });
    // 一次性任务无论成败都算「已处理」：重启后不再补发同一条，避免失败时每次启动都重试一遍。
    if (schedule.at !== undefined) store.markScheduleCompleted(schedule.signature);
    if (!result.ok) {
      await notice(schedule.chatId, '定时任务失败', result.error || '执行失败');
      return;
    }
    if (binding.dshSessionId === '' && result.sessionId !== '') {
      binder.attachSessionId(key, result.sessionId);
      void host.attachToWorkspace(binding.workspaceId, result.sessionId).catch(() => {});
    }
    // 主动发一张结果卡（不回复任何用户消息）。
    const title = `定时任务：${schedule.title ?? schedule.id}`;
    const bodyText = clampAnswer(result.text || '（没有正文）');
    let card = textCard({ title, content: bodyText, color: 'blue' });
    if (cardBytes(card) > CARD_MAX_BYTES) {
      card = textCard({
        title,
        content: '定时任务输出内容过长，请到 DSH Desktop 查看完整结果。',
        color: 'blue',
      });
    }
    await outbound.sendCard({ chatId: schedule.chatId, card });
  };
}
