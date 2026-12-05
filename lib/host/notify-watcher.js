/** 通知发件箱：任意会话把 JSON 写进 `<stateDir>/notify-outbox/`，插件代发到飞书并记住来源会话。 */

import { watch } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { trimNotifications } from '../core/store.js';

/** fs.watch 事件合并窗口：连续写入合并成一次扫描。 */
const DEBOUNCE_MS = 100;

/** 兜底扫描间隔：fs.watch 在个别文件系统上会漏事件，低频补一遍。 */
const FALLBACK_MS = 30000;

/** 认领后的临时文件超过这么久还没删，视为上次进程崩溃留下的残留。 */
const STALE_CLAIM_MS = 5 * 60 * 1000;

/**
 * 建通知发件箱。
 *
 * 任意 DSH 会话（或本机脚本）把一条 JSON 写进 `<stateDir>/notify-outbox/<任意名>.json`，
 * 插件下一轮扫描就会用同一个机器人身份把它发到飞书，并把 `message_id → 来源会话` 记进
 * state.json。用户在飞书里引用这条通知回复时，message-handler 会按记录把那一轮回投给
 * 原会话——这就是「通知的来源不丢」。
 *
 * JSON 字段：
 *   text      文本正文（与 imagePath 至少一个）
 *   imagePath 图片绝对路径（可只发图）
 *   summary   引用回复时展示给模型的摘要（省略时取 text 前 300 字 / 图片名）
 *   sessionId 发通知的 DSH 会话（agent 侧一般直接用 $DSH_SESSION_ID）
 *   chatId    目标飞书会话（省略时用默认私聊）
 *
 * @param options.outbound 出站句柄
 * @param options.store 状态存储
 * @param options.stateDir 插件状态目录
 * @param options.logger 日志
 * @param options.getChatId 取默认 chat_id
 * @returns `{ start, stop, lookup, scan }`
 */
export function createNotifyWatcher({ outbound, store, stateDir, logger, getChatId }) {
  const dir = join(stateDir, 'notify-outbox');
  let watcher;
  let fallback;
  let debounce;
  let busy = false;

  /** 合并短时间内的多次文件事件，避免一次写文件触发多次扫描。 */
  function scheduleScan() {
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void scan();
    }, DEBOUNCE_MS);
    debounce.unref?.();
  }

  /**
   * 查一条通知记录（引用回复回投用）；若内存中没有且 store 支持盘上补读则触发一次合并。
   *
   * @param messageId 飞书消息 ID
   * @returns 记录（或 Promise）；没有时 undefined
   */
  function lookup(messageId) {
    if (typeof messageId !== 'string' || messageId === '') return undefined;
    const hit = store.state.notifications?.[messageId];
    if (hit !== undefined) return hit;
    if (typeof store.lookupNotification === 'function') return store.lookupNotification(messageId);
    return undefined;
  }

  /**
   * 记一条通知摘要：引用时要展示的文本。
   *
   * @param item 发件项
   * @returns 摘要字符串
   */
  function summarize(item) {
    if (typeof item.summary === 'string' && item.summary.trim() !== '') return item.summary.trim().slice(0, 500);
    if (typeof item.text === 'string' && item.text.trim() !== '') return item.text.trim().slice(0, 300);
    if (typeof item.imagePath === 'string' && item.imagePath !== '') return `[图片] ${item.imagePath.split('/').pop()}`;
    return '';
  }

  /**
   * 判断这次通知发往私聊还是群聊：调用方显式给了就以它为准，否则按该 chat 的绑定推断。
   *
   * 通知本身不带 chatType（飞书发送接口也不需要），但容量是按桶分开算的，
   * 所以必须落一个类型；绑定是唯一可靠的本机来源，都没有时按私聊处理。
   *
   * @param chatId 目标 chat
   * @param item 发件项
   * @returns `p2p` / `group`
   */
  function chatTypeOf(chatId, item) {
    if (item.chatType === 'group' || item.chatType === 'p2p') return item.chatType;
    for (const binding of Object.values(store.state.bindings ?? {})) {
      if (binding?.chatId !== chatId) continue;
      if (binding.chatType === 'group' || binding.chatType === 'p2p') return binding.chatType;
    }
    return 'p2p';
  }

  /**
   * 记住 message_id → 来源会话。
   *
   * @param messageId 飞书消息 ID
   * @param item 发件项
   * @param chatId 实际发送的 chat
   */
  function remember(messageId, item, chatId) {
    if (typeof messageId !== 'string' || messageId === '') return;
    store.state.notifications ??= {};
    store.state.notifications[messageId] = {
      messageId,
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
      chatId,
      chatType: chatTypeOf(chatId, item),
      summary: summarize(item),
      kind: typeof item.kind === 'string' ? item.kind : 'notify',
      createdAt: Date.now(),
    };
    trimNotifications(store.state);
    store.touch();
  }

  /**
   * 发一条通知（文本和图片可同时给，先生文后发图），并把每条消息都记下来源会话。
   *
   * 工具直连与文件发件箱共用这一个实现，区别只在触发方式。
   *
   * @param item 发件项（含 sessionId、chatId、summary）
   * @returns `{ chatId, messageIds }`
   */
  async function send(item) {
    const chatId = typeof item.chatId === 'string' && item.chatId !== '' ? item.chatId : getChatId();
    if (chatId === '') {
      throw new Error('没有可用的 chat_id（设置 LARK_COPILOT_NOTIFY_CHAT_ID，或先在飞书私聊一次建立默认会话）');
    }
    const messageIds = [];
    if (typeof item.text === 'string' && item.text.trim() !== '') {
      const messageId = await outbound.sendText({ chatId, text: item.text.trim() });
      if (messageId === undefined) throw new Error('文本没有发出去');
      messageIds.push(messageId);
    }
    if (typeof item.imagePath === 'string' && item.imagePath !== '') {
      const sent = await outbound.sendImage({ chatId, path: item.imagePath });
      if (sent?.error !== undefined) throw new Error(sent.error);
      messageIds.push(sent.messageId);
    }
    if (messageIds.length === 0) throw new Error('text 与 imagePath 至少给一个');
    for (const messageId of messageIds) remember(messageId, item, chatId);
    return { chatId, messageIds };
  }

  /**
   * 认领一个待发文件：原子 rename 成唯一名字。
   *
   * 多个插件实例（重载后旧 fiber 还在）同时看到同一个文件时，只有一个能 rename 成功，
   * 另一个拿到 ENOENT 直接跳过——发件箱因此天然幂等，不会一文件多发。
   *
   * @param name 文件名
   * @returns 认领后的路径；被别人抢先时 undefined
   */
  async function claim(name) {
    const source = join(dir, name);
    const claimed = `${source}.processing-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      await rename(source, claimed);
      return claimed;
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      logger.warn(`认领通知文件 ${name} 失败：${error?.message ?? error}`);
      return undefined;
    }
  }

  /** 清掉上次进程崩溃留下的认领残留（只清够旧的，避免误删别人正在发的）。 */
  async function cleanStaleClaims() {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      if (!name.includes('.json.processing-')) continue;
      const file = join(dir, name);
      const info = await stat(file).catch(() => undefined);
      if (info !== undefined && Date.now() - info.mtimeMs < STALE_CLAIM_MS) continue;
      await rm(file, { force: true });
    }
  }

  /**
   * 扫一遍发件箱：每个文件先认领再发送；成功或失败都删除，失败只记日志。
   */
  async function scan() {
    if (busy) return;
    busy = true;
    try {
      await mkdir(dir, { recursive: true });
      await cleanStaleClaims();
      const names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
      for (const name of names) {
        const claimed = await claim(name);
        if (claimed === undefined) continue;
        let item;
        try {
          item = JSON.parse(await readFile(claimed, 'utf8'));
        } catch (error) {
          logger.warn(`通知文件 ${name} 解析失败，丢弃：${error?.message ?? error}`);
          await rm(claimed, { force: true });
          continue;
        }
        try {
          await send(item);
          logger.info(`通知已发到 ${item.chatId ?? '默认 chat'}（来源会话 ${item.sessionId ?? '未标注'}）`);
        } catch (error) {
          logger.warn(`通知发送失败（${name}）：${error?.message ?? error}`);
        }
        await rm(claimed, { force: true });
      }
    } catch (error) {
      logger.warn(`扫描通知发件箱失败：${error?.message ?? error}`);
    } finally {
      busy = false;
    }
  }

  let stopped = false;

  /** 启动监听（幂等）：优先 fs.watch 事件，失败或漏事件时由低频兜底扫描补上。 */
  function start() {
    stopped = false;
    void (async () => {
      await mkdir(dir, { recursive: true }).catch(() => {});
      if (stopped) return;
      if (watcher === undefined) {
        try {
          watcher = watch(dir, { persistent: false }, () => scheduleScan());
          watcher.on('error', (error) => {
            logger.warn(`监听通知发件箱失败，改用低频扫描：${error?.message ?? error}`);
          });
        } catch (error) {
          logger.warn(`监听通知发件箱失败，改用低频扫描：${error?.message ?? error}`);
        }
      }
      if (!stopped) await scan();
    })();
    if (fallback === undefined) {
      fallback = setInterval(() => void scan(), FALLBACK_MS);
      fallback.unref?.();
    }
  }

  /** 停止监听。 */
  function stop() {
    stopped = true;
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = undefined;
    if (watcher !== undefined) watcher.close();
    watcher = undefined;
    if (fallback !== undefined) clearInterval(fallback);
    fallback = undefined;
  }

  return { start, stop, lookup, scan, send };
}
