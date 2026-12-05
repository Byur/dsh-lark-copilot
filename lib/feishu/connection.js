/** 长连接：飞书 WSClient 的薄封装，带存活看门狗与状态回调。 */

import { createRequire } from 'node:module';

import { SUBSCRIBED_EVENTS } from './events.js';

/**
 * 飞书 SDK 在第一次建连时才加载。
 *
 * 原因：SDK 用 CommonJS 打包，顶层加载会带来不必要的主线程开销，也会让测试替身的模块解析钩子
 * （只对 ESM 生效）失灵；放进函数里按需加载，测试可以直接注入替身。
 *
 * @returns SDK 模块
 */
export function loadSdk() {
  // 测试注入口：测试在 `apply()` 之前放一个替身到这里（见 test/fake-sdk.mjs）。
  const sdk = globalThis.__dshLarkCopilotSdk;
  if (sdk !== undefined) return sdk;
  return createRequire(import.meta.url)('@larksuiteoapi/node-sdk');
}

/** 发出去的 ping 等这么久（秒）还没有任何回帧，就当连接死了，拆掉重连。 */
export const PING_TIMEOUT_SEC = 15;

/** 握手最多等这么久（毫秒），防止 DNS/代理卡住时无限挂着。 */
export const HANDSHAKE_TIMEOUT_MS = 20_000;

/**
 * 建一条长连接。
 *
 * @param deps.logger 日志
 * @param deps.getCredentials 取凭据：`() => ({ appId, appSecret })`
 * @param deps.onEvent 收到事件：`(type, payload) => Promise<any> | any`
 * @param deps.onStatus 连接状态变化：`(status) => void`，`status` 形如 `{ connected, error }`
 * @returns 连接句柄：`start` / `stop` / `restart`
 */
export function createConnection({ logger, getCredentials, onEvent, onStatus }) {
  let client = null;
  let key = '';
  /** start 的串行链：并发重连不会互相踩掉对方的 WSClient。 */
  let startChain = Promise.resolve();
  /** 已经 stop 过：排队中的 start 不能再建出一条迟到的连接（卸载/热重载时的竞态）。 */
  let stopped = false;

  /**
   * 关掉当前连接（不改 `stopped`；供「换凭据重建」与公开的 stop 复用）。
   */
  function closeCurrent() {
    const previous = client;
    client = null;
    key = '';
    onStatus?.({ connected: false });
    if (previous === null) return;
    try {
      previous.close({ force: true });
    } catch (error) {
      logger.warn(`关闭飞书长连接失败：${error?.message ?? error}`);
    }
  }

  /**
   * 关掉当前连接，并阻止排队中的 start 再建出迟到的连接。
   */
  function stop() {
    stopped = true;
    closeCurrent();
  }

  /**
   * 建连（凭据没变就不重建）。
   *
   * 串行化：保存配置、凭据变更事件、启动三处都可能同时触发重连；并发 stop/create 会
   * 互相踩掉对方的 WSClient，所以所有 start 排进同一条 Promise 链。
   *
   * @returns 建连完成时 resolve
   */
  async function start() {
    stopped = false;
    const job = startChain.then(doStart, doStart);
    startChain = job.catch(() => {});
    return job;
  }

  /** 真正建连（只由 `start()` 串行调用）。 */
  async function doStart() {
    // 排队期间可能已经 stop（插件卸载/热重载）：别再建一条迟到的长连接。
    if (stopped) return;
    const { appId, appSecret, domain = 'feishu' } = getCredentials();
    if (!appId || !appSecret) {
      onStatus?.({ connected: false, error: '飞书凭据未配置' });
      return;
    }
    const normalizedDomain = String(domain).toLowerCase() === 'lark' ? 'lark' : 'feishu';
    const nextKey = `${normalizedDomain}:${appId}:${appSecret}`;
    if (client !== null && key === nextKey) return;
    // 换凭据重建：只关旧连接，不能把 `stopped` 置真（否则本次 start 会被自己挡掉）。
    closeCurrent();
    key = nextKey;

    const { Domain, EventDispatcher, LoggerLevel, WSClient } = loadSdk();
    const sdkDomain = normalizedDomain === 'lark' ? Domain.Lark : Domain.Feishu;
    const dispatcher = new EventDispatcher({});
    for (const type of SUBSCRIBED_EVENTS) {
      dispatcher.register({
        [type]: async (payload) => {
          try {
            return await onEvent(type, payload);
          } catch (error) {
            logger.error(`处理 ${type} 时出错：${error?.stack ?? error?.message ?? error}`);
            return undefined;
          }
        },
      });
    }

    const ws = new WSClient({
      appId,
      appSecret,
      domain: sdkDomain,
      loggerLevel: LoggerLevel.info,
      autoReconnect: true,
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      wsConfig: { pingTimeout: PING_TIMEOUT_SEC },
      onReady: () => {
        logger.info('飞书长连接已建立');
        onStatus?.({ connected: true });
      },
      onReconnecting: () => {
        logger.warn('飞书长连接断开，开始重连');
        onStatus?.({ connected: false });
      },
      onReconnected: () => {
        logger.info('飞书长连接已重连');
        onStatus?.({ connected: true });
      },
      onError: (error) => {
        logger.error(`飞书长连接错误：${error?.message ?? error}`);
        onStatus?.({ connected: false, error: error?.message ?? String(error) });
      },
    });
    client = ws;
    if (stopped) {
      // stop 恰好发生在建 WSClient 之后：直接关掉，别让卸载后的实例留下一条连接。
      closeCurrent();
      return;
    }
    try {
      await ws.start({ eventDispatcher: dispatcher });
    } catch (error) {
      logger.error(`建立飞书长连接失败：${error?.message ?? error}`);
      onStatus?.({ connected: false, error: error?.message ?? String(error) });
    }
  }

  return {
    start,
    stop,
    async restart() {
      stop();
      await start();
    },
  };
}
