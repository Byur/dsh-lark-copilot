/** 引用回复：把被引用那条消息的正文（及内嵌图片本地路径）补进这一轮的提示词。 */

import { join } from 'node:path';
import { messageAttachments, messageImageKeys, summarizeMessage } from '../feishu/events.js';

/**
 * 建引用上下文解析器。
 *
 * @param deps.cards 回答卡句柄（本地记账比飞书 API 准）
 * @param deps.outbound 出站句柄（拉被引用消息与图片资源）
 * @param deps.notifyOf 查「插件代发的通知」：message_id → 记录（可选）
 * @param deps.stateDir 插件状态目录（可选，用于存放下载的被引用图片）
 * @returns 解析函数 `(event, options?) => 引用块`
 */
export function createQuotedContext({ cards, outbound, notifyOf, stateDir = '' }) {
  /**
   * 取「被引用那条消息」的摘要（若被引用的是图片消息，顺带拉回本地路径），补进这一轮的提示词里。
   *
   * 飞书只给 `parent_id`，正文要自己拉：读不到（比如缺 `im:message:readonly`）就当作没有引用，
   * 不影响正常问答。
   *
   * @param event 归一化后的消息事件
   * @param options.inboxDir 下载图片的目标目录（可选，缺省落到 `<stateDir>/inbound-images`）
   * @returns 引用块；没有引用或读不到时为空串
   */
  return async function quotedContextOf(event, options = {}) {
    if (typeof event.parentId !== 'string' || event.parentId === '') return '';
    // 引用的若是插件代发的通知：直接用手上记的摘要，不依赖 im:message:readonly。
    const notified = typeof notifyOf === 'function' ? await notifyOf(event.parentId) : undefined;
    let summary;
    let imageRefs = [];
    if (notified !== undefined && typeof notified.summary === 'string' && notified.summary !== '') {
      summary = notified.summary;
    } else {
      // 引用的若是插件自己发的卡，本地记账比飞书 API 准（后者只回标题 + 降级占位）。
      const known = cards.recall(event.parentId);
      if (known !== undefined) {
        summary = `${known.title}：${known.content}`;
      } else {
        const fetched = (await outbound.getMessage({ messageId: event.parentId })) ?? {};
        summary = summarizeMessage(fetched);
        const imgKeys = messageImageKeys(fetched);
        const files = messageAttachments(fetched);
        const targetDir = options.inboxDir || (stateDir !== '' ? join(stateDir, 'inbound-images') : '');
        if (targetDir !== '' && typeof outbound.downloadMessageResource === 'function') {
          for (const key of imgKeys) {
            const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
            const targetPath = join(targetDir, `quote_${safeKey}.png`);
            const downloaded = await outbound.downloadMessageResource({
              messageId: event.parentId,
              fileKey: key,
              type: 'image',
              targetPath,
            });
            if (downloaded?.path) imageRefs.push(`@"${downloaded.path}"`);
          }
          for (const item of files) {
            const safeName = String(item.fileName || item.fileKey).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
            const targetPath = join(targetDir, `quote_${safeName}`);
            const downloaded = await outbound.downloadMessageResource({
              messageId: event.parentId,
              fileKey: item.fileKey,
              type: 'file',
              targetPath,
            });
            if (downloaded?.path) imageRefs.push(`@"${downloaded.path}"`);
          }
        }
      }
    }
    const flat = summary.replace(/\s+/g, ' ').trim().slice(0, 500);
    const suffix = imageRefs.length > 0 ? ` ${imageRefs.join(' ')}` : '';
    if (flat === '' && suffix === '') return '';
    return `[引用消息] ${flat}${suffix}`.trim();
  };
}
