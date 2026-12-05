/** 速记模式 UI：按钮、状态卡，以及 `/note on|off|status` 的解析与执行。 */

import { NOTE_MODE_DEFAULT_MINUTES, formatRemaining } from '../core/note-mode.js';
import { button, textCard } from '../core/cards.js';

/**
 * 造一个速记模式按钮。
 *
 * @param text 按钮文字
 * @param action `on` / `off` / `extend`
 * @param type 按钮样式
 * @returns 按钮元素
 */
export function noteModeButton(text, action, type = 'default') {
  return button({ name: `note_mode_${action}`, text, type, value: { tag: 'note-mode', action } });
}

/**
 * 解析 `/note on|off|status` 以及 `/note on 30`。
 *
 * 返回 `undefined` 表示这不是速记开关，而是普通的 `/note <内容>`。
 *
 * @param arg 命令参数
 * @returns `{ action, minutes }`；不匹配时 undefined
 */
export function parseNoteModeArg(arg) {
  const match = /^(on|off|status)(?:\s+(\d{1,3}))?$/i.exec(String(arg ?? '').trim());
  if (match === null) return undefined;
  return {
    action: match[1].toLowerCase(),
    minutes: match[2] === undefined ? undefined : Number(match[2]),
  };
}

/**
 * 建速记模式 UI 句柄：状态卡与开关动作。
 *
 * @param deps.noteMode 速记模式状态机
 * @param deps.getRouterConfig 取当前路由配置（判断有没有待整理目录）
 * @param deps.notice 发提示卡
 * @param deps.sendCard 发卡片（保留日志标签）
 * @returns `{ button, card, apply }`
 */
export function createNoteModeUi({ noteMode, getRouterConfig, notice, sendCard }) {
  /**
   * 速记模式的状态卡：开启时显示剩余时间与本次已写入条数。
   *
   * @param chatId 会话 ID
   * @returns 卡片
   */
  function card(chatId) {
    const state = noteMode.status(chatId);
    if (!state.active) {
      return textCard({
        title: '速记模式未开启',
        content: [
          '开启后，接下来一段时间内的每条消息都会直接写进「待整理/飞书速记」，不经过分类器。',
          '',
          '适合连续口述多条速记：说一句「开始速记」，然后连着说，不用每条都加触发词。',
        ].join('\n'),
        buttons: [noteModeButton(`开启速记 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'on', 'primary')],
      });
    }
    return textCard({
      title: '速记模式已开启',
      content: [
        '接下来每条消息都会直接写进「待整理/飞书速记」，不经过分类器。',
        '',
        `- 剩余：${formatRemaining(state.remainingMs)}`,
        `- 本次已写入：${state.count} 条`,
        '- 提前结束：/note off',
      ].join('\n'),
      color: 'green',
      buttons: [noteModeButton('结束速记', 'off'), noteModeButton(`延长 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'extend')],
    });
  }

  /**
   * 执行速记开关并回一张状态卡。
   *
   * @param chatId 会话 ID
   * @param action `on` / `off` / `status`
   * @param minutes 开启或延长的分钟数（可选）
   */
  async function apply(chatId, action, minutes) {
    if (action === 'on') {
      // 没有待整理目录时不要开窗：否则每条消息都会降级成一次远端调用，用户还以为在记事。
      if (!getRouterConfig()?.routes?.obsidian?.inboxDir) {
        await notice(
          chatId,
          '无法开启速记模式',
          '未配置 Obsidian 待整理目录。请先在 router.routes.obsidian.inboxDir（或 LARK_COPILOT_OBSIDIAN_INBOX_DIR）里指定。',
        );
        return;
      }
      noteMode.enable(chatId, { minutes });
      await sendCard(chatId, card(chatId), '速记模式已开启');
      return;
    }
    if (action === 'off') {
      const before = noteMode.disable(chatId);
      const ended = textCard({
        title: '速记模式已结束',
        content: before.active
          ? `本次速记共写入 ${before.count} 条。之后的消息恢复正常路由。`
          : '速记模式本来就没有开启。',
        buttons: [noteModeButton(`再开启 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'on')],
      });
      await sendCard(chatId, ended, '速记模式已结束');
      return;
    }
    await sendCard(chatId, card(chatId), '速记模式状态');
  }

  return { button: noteModeButton, card, apply };
}
