/** 出站：按凭据造飞书 REST 客户端，发消息 / 回复 / 整张换卡片，带重试与限频。 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  IMAGE_EXTENSIONS,
  IMAGE_MAX_BYTES,
  SEND_MAX_ATTEMPTS,
  SEND_MIN_INTERVAL_MS,
  SEND_RETRY_BASE_MS,
} from '../common/constants.js';
import { loadSdk } from './connection.js';

/** 卡片消息类型。 */
const INTERACTIVE = 'interactive';

/** 图片消息类型。 */
const IMAGE = 'image';

/** 图片上传缓存最多记多少条：长跑时别无限增长。 */
const IMAGE_CACHE_LIMIT = 50;

/** 飞书开放平台常见错误码的人话排障提示。 */
export const FEISHU_ERROR_HINTS = {
  99991672: '应用缺少对应的飞书开放平台 API 权限（请在「权限管理」开通并重新发布版本）',
  230013: '目标用户不在机器人可用范围内（请在飞书后台「版本管理与发布 → 可用范围」勾选该用户）',
  230053: '用户已关闭该机器人的消息接收',
  230002: '机器人不在目标群聊中',
  230006: '机器人能力尚未启用（请在飞书后台「添加应用能力」开启机器人）',
};

/**
 * 判断飞书返回体是否成功。
 *
 * @param response 返回体
 * @returns 成功时 true
 */
export function isFeishuOk(response) {
  if (response === null || response === undefined) return false;
  if (response.code === undefined) return response.data !== undefined;
  return response.code === 0;
}

/**
 * 判断 `patchCard` 的返回值是否成功。
 *
 * 兼容两种形态：新实现返回 `{ ok, messageId, error? }`，测试替身/旧调用点可能仍返回布尔值。
 *
 * @param result `patchCard` 返回值
 * @returns 成功时 true
 */
export function isPatchOk(result) {
  if (result === true) return true;
  return result !== null && typeof result === 'object' && result.ok === true;
}

/**
 * 建出站句柄。
 *
 * @param deps.logger 日志
 * @param deps.getCredentials 取凭据：`() => ({ appId, appSecret })`
 * @param deps.onFailure 失败上报（可选）：`(info) => void`，自检用它统计发送/更新失败
 * @returns 出站句柄：`sendCard` / `replyCard` / `patchCard` / `sendText` / `uploadImage` / `sendImage` / `getMessage` / `getBotInfo`
 */
export function createOutbound({ logger, getCredentials, onFailure }) {
  let client = null;
  let clientKey = '';
  /** 每个 chat 上一次发送的时间，用来做粗粒度限频。 */
  const lastSendAt = new Map();
  /** 每个 chat 的发送闸门（见 `throttle`）。 */
  const sendGates = new Map();
  /** 图片上传结果缓存：`path:mtime:size` → image_key（同一张图只传一次）。 */
  const imageCache = new Map();

  /**
   * 拿（或在凭据变化时重建）REST 客户端。
   *
   * @returns 客户端；凭据不全时 undefined
   */
  function rest() {
    const { appId, appSecret, domain = 'feishu' } = getCredentials();
    if (!appId || !appSecret) return undefined;
    const { Client, Domain } = loadSdk();
    const normalizedDomain = String(domain).toLowerCase() === 'lark' ? 'lark' : 'feishu';
    const key = `${normalizedDomain}:${appId}:${appSecret}`;
    if (client !== null && clientKey === key) return client;
    const sdkDomain = normalizedDomain === 'lark' ? Domain.Lark : Domain.Feishu;
    client = new Client({ appId, appSecret, domain: sdkDomain });
    clientKey = key;
    return client;
  }

  /**
   * 限频：同一个 chat 两次发送之间至少隔 `SEND_MIN_INTERVAL_MS`。
   *
   * @param chatId 会话 ID
   */
  async function throttle(chatId) {
    // 串行排队，避免两条并发发送同时看到同一个「上一次时间」而互相超车。
    const previousGate = sendGates.get(chatId) ?? Promise.resolve();
    const gate = previousGate.catch(() => {}).then(async () => {
      const previous = lastSendAt.get(chatId) ?? 0;
      const wait = previous + SEND_MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await delay(wait);
      lastSendAt.set(chatId, Date.now());
    });
    sendGates.set(chatId, gate.catch(() => {}));
    await gate;
  }

  /**
   * 发一个请求：没客户端直接放弃；抛错按次数重试；业务失败不重试。
   *
   * @param request 真正要发的请求
   * @param describe 日志里的短句
   * @param isOk 判断成功的方式（默认飞书的 `code === 0`；上传图片的 SDK 会直接返回对象）
   * @param context 失败上下文（`messageId` 与本次调用专属的 `onFailure`）
   * @returns 成功时的返回体；失败 undefined
   */
  async function call(request, describe, isOk = isFeishuOk, context = {}) {
    /**
     * 上报一次最终失败：先给本次调用的观察者（patchCard 要用它拼结构化错误），
     * 再给全局观察者（自检统计所有出站失败）。
     *
     * @param failure `{ code, msg, message }`
     */
    const report = (failure) => {
      const info = {
        operation: describe,
        messageId: context.messageId ?? '',
        code: failure.code,
        msg: failure.msg ?? '',
        message: failure.message ?? '',
      };
      try {
        context.onFailure?.(info);
      } catch {
        // 观察者自己的错误不能影响出站主流程
      }
      try {
        onFailure?.(info);
      } catch {
        // 同上
      }
    };

    const live = rest();
    if (live === undefined) {
      logger.warn(`${describe}失败：飞书凭据未配置`);
      report({ code: 'no-credentials', msg: '飞书凭据未配置' });
      return undefined;
    }
    const TRANSIENT_CODES = new Set([99991400, 99991663, 99991664]);
    for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await request(live);
        if (isOk(response)) return response;
        if (TRANSIENT_CODES.has(response?.code) && attempt < SEND_MAX_ATTEMPTS) {
          logger.warn(`${describe}触发限频/临时错误（code=${response?.code}），准备第 ${attempt + 1} 次重试`);
          await delay(SEND_RETRY_BASE_MS * attempt);
          continue;
        }
        const hint = FEISHU_ERROR_HINTS[response?.code];
        logger.warn(`${describe}被飞书拒绝：code=${response?.code} msg=${response?.msg}${hint ? `（${hint}）` : ''}`);
        report({ code: response?.code, msg: response?.msg });
        return undefined;
      } catch (error) {
        const status = error?.response?.status;
        const feishuCode = error?.response?.data?.code;
        const hint = FEISHU_ERROR_HINTS[feishuCode];
        if (attempt === SEND_MAX_ATTEMPTS) {
          logger.warn(`${describe}失败，已放弃（${attempt} 次）：${error?.message ?? error}${hint ? `（${hint}）` : ''}`);
          report({ code: feishuCode ?? status ?? 'exception', msg: error?.message ?? String(error) });
          return undefined;
        }
        logger.warn(`${describe}失败，准备第 ${attempt + 1} 次：${error?.message ?? error}${status ? `（HTTP ${status}）` : ''}${hint ? `（${hint}）` : ''}`);
        await delay(SEND_RETRY_BASE_MS * attempt);
      }
    }
    return undefined;
  }

  /**
   * 读机器人自己的信息（群聊里判断「有没有 @ 我」要用 open_id）。
   *
   * @returns `{ openId, name }`；读不到 undefined
   */
  async function getBotInfo() {
    const response = await call((live) => live.request({ method: 'GET', url: '/open-apis/bot/v3/info' }), '读机器人信息');
    const openId = response?.bot?.open_id;
    if (typeof openId !== 'string' || openId === '') return undefined;
    return { openId, name: String(response?.bot?.app_name ?? '') };
  }

  /**
   * 读一条消息（引用回复时用来取被引用消息的正文）。
   *
   * @param options.messageId 消息 ID
   * @returns 消息体；读不到 undefined
   */
  async function getMessage({ messageId }) {
    const response = await call(
      (live) => live.im.message.get({ path: { message_id: messageId } }),
      `读消息 ${messageId}`,
    );
    const items = response?.data?.items;
    return Array.isArray(items) && items.length > 0 ? items[0] : undefined;
  }

  /**
   * 上传一张本地图片，拿到 `image_key`（消息与卡片 `img` 元素共用）。
   *
   * 失败只返回原因、不抛错：调用方负责降级成文字。
   *
   * @param options.path 图片绝对路径
   * @returns `{ imageKey }` 或 `{ error }`
   */
  async function uploadImage({ path }) {
    const extension = extname(path).toLowerCase();
    if (!IMAGE_EXTENSIONS.includes(extension)) {
      return { error: `不支持的图片格式（${extension || '无扩展名'}）` };
    }
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      return { error: `读不到图片：${error?.message ?? error}` };
    }
    if (!info.isFile()) return { error: '不是文件' };
    if (info.size > IMAGE_MAX_BYTES) {
      return { error: `图片 ${(info.size / 1024 / 1024).toFixed(1)}MB，超过飞书 10MB 上限` };
    }
    const cacheKey = `${path}:${info.mtimeMs}:${info.size}`;
    const cached = imageCache.get(cacheKey);
    if (cached !== undefined) return { imageKey: cached };

    let bytes;
    try {
      bytes = await readFile(path);
    } catch (error) {
      return { error: `读不到图片：${error?.message ?? error}` };
    }
    const response = await call(
      (live) => live.im.image.create({ data: { image_type: 'message', image: bytes } }),
      `上传图片 ${basename(path)}`,
      // 这个接口的 SDK 直接把 `{ image_key }` 解出来，不像 message.create 那样包一层 data。
      (result) => typeof result?.image_key === 'string' || typeof result?.data?.image_key === 'string',
    );
    const imageKey = response?.image_key ?? response?.data?.image_key;
    if (typeof imageKey !== 'string' || imageKey === '') return { error: '飞书没有返回 image_key' };
    imageCache.set(cacheKey, imageKey);
    while (imageCache.size > IMAGE_CACHE_LIMIT) {
      const oldest = imageCache.keys().next().value;
      if (oldest === undefined) break;
      imageCache.delete(oldest);
    }
    return { imageKey };
  }

  /**
   * 把一张本地图片当独立图片消息发到某个 chat。
   *
   * @param options.chatId 会话 ID
   * @param options.path 图片绝对路径
   * @param options.uuid 幂等键
   * @returns `{ messageId }` 或 `{ error }`
   */
  async function sendImage({ chatId, path, uuid }) {
    const uploaded = await uploadImage({ path });
    if (uploaded.imageKey === undefined) return { error: uploaded.error };
    await throttle(chatId);
    const response = await call(
      (live) => live.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: IMAGE,
          content: JSON.stringify({ image_key: uploaded.imageKey }),
          ...(uuid ? { uuid } : {}),
        },
      }),
      `向 ${chatId} 发图片`,
    );
    const messageId = response?.data?.message_id;
    if (messageId === undefined) return { error: '图片消息没有发出去' };
    return { messageId };
  }

  /**
   * 主动发一张卡片到某个 chat。
   *
   * @param options.chatId 会话 ID
   * @param options.card 卡片对象
   * @param options.uuid 幂等键（1 小时内同 uuid 至多成功一条）
   * @returns 消息 ID；失败 undefined
   */
  async function sendCard({ chatId, card, uuid }) {
    await throttle(chatId);
    const response = await call(
      (live) => live.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: INTERACTIVE, content: JSON.stringify(card), ...(uuid ? { uuid } : {}) },
      }),
      `向 ${chatId} 发卡片`,
    );
    return response?.data?.message_id;
  }

  /**
   * 用 open_id 直接发一张卡片（给 owner 私聊发确认卡用）。
   *
   * @param options.openId 接收人的 open_id
   * @param options.card 卡片对象
   * @param options.uuid 幂等键
   * @returns 消息 ID；失败 undefined
   */
  async function sendCardToOpenId({ openId, card, uuid }) {
    await throttle(`openid:${openId}`);
    const response = await call(
      (live) => live.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: openId, msg_type: INTERACTIVE, content: JSON.stringify(card), ...(uuid ? { uuid } : {}) },
      }),
      `向 ${openId} 发卡片`,
    );
    return response?.data?.message_id;
  }

  /**
   * 回复某条消息（卡片）。
   *
   * @param options.chatId 会话 ID（只用于限频）
   * @param options.messageId 被回复的消息 ID
   * @param options.card 卡片对象
   * @param options.uuid 幂等键
   * @returns 消息 ID；失败 undefined
   */
  async function replyCard({ chatId, messageId, card, uuid }) {
    await throttle(chatId);
    const response = await call(
      (live) => live.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: INTERACTIVE, content: JSON.stringify(card), ...(uuid ? { uuid } : {}) },
      }),
      `回复 ${messageId} 的卡片`,
    );
    return response?.data?.message_id;
  }

  /**
   * 整张替换已发出的卡片。
   *
   * 失败不抛错，但返回明确的结构化结果，调用方必须处理：
   * - 成功：`{ ok: true, messageId }`
   * - 失败：`{ ok: false, messageId, error: { code, msg, message } }`
   *
   * @param options.messageId 卡片所在消息 ID
   * @param options.card 新卡片
   * @returns 结构化结果
   */
  async function patchCard({ messageId, card }) {
    /** 本次调用的失败明细（`call` 的 `onFailure` 会填进来）。 */
    let failure;
    const response = await call(
      (live) => live.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }),
      `更新卡片 ${messageId}`,
      isFeishuOk,
      { messageId, onFailure: (info) => { failure = info; } },
    );
    if (response === undefined) {
      const error = {
        code: failure?.code ?? 'unknown',
        msg: failure?.msg ?? '未知原因',
        message: failure?.message ?? '',
      };
      // 这行是 D4 的观测点：失败必须带 message_id / code / msg，不能只留一句笼统 warn。
      logger.warn(`卡片更新失败（message_id=${messageId}，code=${error.code}，msg=${error.msg}）`);
      return { ok: false, messageId, error };
    }
    return { ok: true, messageId };
  }

  /**
   * 发一条纯文本。
   *
   * @param options.chatId 会话 ID
   * @param options.text 文本
   * @param options.uuid 幂等键
   * @returns 消息 ID；失败 undefined
   */
  async function sendText({ chatId, text, uuid }) {
    await throttle(chatId);
    const response = await call(
      (live) => live.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }), ...(uuid ? { uuid } : {}) },
      }),
      `向 ${chatId} 发文本`,
    );
    return response?.data?.message_id;
  }

  /**
   * 下载一条消息里的附件/图片资源到本地文件（`im.v1.messageResource.get`）。
   *
   * 飞书机器人收到的图片必须走 `messages/:message_id/resources/:file_key?type=image` 下载，
   * 不能走只允许下载机器人自己上传图片的 `im.v1.image.get`。
   *
   * @param options.messageId 消息 ID
   * @param options.fileKey 图片 image_key 或文件 file_key
   * @param options.type `'image'`（默认）或 `'file'`
   * @param options.targetPath 保存到的本地绝对路径
   * @returns `{ path }` 或 `{ error }`
   */
  async function downloadMessageResource({ messageId, fileKey, type = 'image', targetPath }) {
    if (!messageId || !fileKey || !targetPath) {
      return { error: '缺少 messageId / fileKey / targetPath' };
    }
    const response = await call(
      (live) => live.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      }),
      `下载消息资源 ${messageId}/${fileKey}`,
      (result) =>
        typeof result?.writeFile === 'function' ||
        Buffer.isBuffer(result?.data) ||
        Buffer.isBuffer(result),
    );
    if (response === undefined) {
      return { error: '飞书没有返回消息资源（请检查 im:resource 或 im:message:readonly 权限）' };
    }
    try {
      const targetDir = dirname(targetPath);
      await mkdir(targetDir, { recursive: true });
      if (basename(targetDir) === '.lark-copilot-inbox') {
        await writeFile(`${targetDir}/.gitignore`, '*\n', { encoding: 'utf8', flag: 'wx' }).catch(() => {});
      }
      if (typeof response.writeFile === 'function') {
        await response.writeFile(targetPath);
      } else {
        const buf = Buffer.isBuffer(response) ? response : Buffer.from(response.data ?? '');
        await writeFile(targetPath, buf);
      }
      return { path: targetPath };
    } catch (error) {
      return { error: `保存资源失败：${error?.message ?? error}` };
    }
  }

  /**
   * 把指定卡片消息置顶到飞书会话顶部（`im.v1.chatTopNotice.putTopNotice`）。
   *
   * @param options.chatId 会话 ID
   * @param options.messageId 要置顶的卡片消息 ID
   * @returns 成功时 true
   */
  async function pinTopNotice({ chatId, messageId }) {
    if (!chatId || !messageId) return false;
    await throttle(chatId);
    const response = await call(
      (live) => live.im.chatTopNotice.putTopNotice({
        path: { chat_id: chatId },
        data: {
          chat_top_notice: [
            {
              action_type: '2',
              message_id: messageId,
            },
          ],
        },
      }),
      `置顶会话 ${chatId} 的总控卡 ${messageId}`,
    );
    return response !== undefined;
  }

  return {
    sendCard,
    sendCardToOpenId,
    replyCard,
    patchCard,
    sendText,
    uploadImage,
    sendImage,
    getMessage,
    getBotInfo,
    downloadMessageResource,
    pinTopNotice,
  };
}
