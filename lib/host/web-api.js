/**
 * 宿主 HTTP 管理接口：给客户端设置页（`client.js`）提供状态查询、配置保存、凭证更新与长连接重连。
 *
 * 所有写接口都带同源/回环校验（参照 dshmarket 的 `sameOrigin` 设计）：
 * - Loopback Host (`127.0.0.1` / `localhost` / `[::1]`)，或省略 Host（Desktop 内置代理可能剥离）；
 * - 拒绝 `sec-fetch-site: cross-site` 与非同源 Origin；
 * - 配置里写出的密钥永远脱敏（仅返回 `appId` 与 `appSecretSet: boolean`）。
 *
 * @module host/web-api
 */

import { errorMessage } from './services.js';

const MAX_BODY_BYTES = 64 * 1024;

/**
 * 写 JSON 响应（禁止缓存）。
 *
 * @param res HTTP 响应
 * @param status 状态码
 * @param payload JSON 数据
 */
export function sendJson(res, status, payload) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

/**
 * 判断 Host 是否属于本机回环地址。
 *
 * @param host 请求头 Host
 * @returns 是否为回环
 */
export function isLoopbackHost(host) {
  if (typeof host !== 'string' || host === '') return false;
  const lower = host.toLowerCase();
  const hostname = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * 校验同源与宿主准入门禁：防跨站页 / DNS 重绑定 / 未登录会话改读本机配置。
 *
 * `hostFence` 为真表示宿主（`connection.requestRejection`）已经接管 Host 准入——
 * 此时插件不再自己判 Host，否则 `dsh web` 绑 LAN 网卡（Host 是网卡 IP、trustedHosts 为空）
 * 会被宿主放行、又被插件 403。跨站与 Origin 校验始终保留。
 *
 * @param req HTTP 请求
 * @param options.requestRejection 宿主 `connection.requestRejection(req)`（可选）
 * @param options.hostFence Host 准入门禁是否已由宿主负责
 * @param options.trustedHosts 宿主声明的可信 Host 列表（可选）
 * @param options.checkOrigin 是否检查 `Origin === Host`（写操作强制开启）
 * @returns 拒绝状态码（401/403）；通过时 undefined
 */
export function checkWebAccess(req, { requestRejection, hostFence, trustedHosts = [], checkOrigin = false } = {}) {
  const host = req.headers?.host;
  const delegated = typeof hostFence === 'function' ? hostFence() === true : typeof requestRejection === 'function';
  if (typeof requestRejection === 'function') {
    const rejection = requestRejection(req);
    if (rejection !== undefined) return rejection;
  }
  if (!delegated) {
    if (host !== undefined && !isLoopbackHost(host) && !isTrustedHost(host, trustedHosts)) {
      return 403;
    }
  }
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return 403;
  const origin = req.headers?.origin;
  if (checkOrigin && origin !== undefined) {
    try {
      if (new URL(origin).host !== host) return 403;
    } catch {
      return 403;
    }
  }
  return undefined;
}

/**
 * 判断 Host 是否命中宿主声明的 `trustedHosts`。
 *
 * @param host 请求头 Host
 * @param trustedHosts 宿主声明的受信任 Host 列表
 * @returns 命中时 true
 */
export function isTrustedHost(host, trustedHosts = []) {
  if (typeof host !== 'string' || host === '' || !Array.isArray(trustedHosts) || trustedHosts.length === 0) {
    return false;
  }
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  return trustedHosts.some((entry) => {
    if (typeof entry !== 'string' || entry === '') return false;
    try {
      const entryUrl = new URL(`http://${entry}`);
      return entryUrl.port === '' ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
    } catch {
      return false;
    }
  });
}

/**
 * 兼容保留：校验写请求是否同源。
 *
 * @param req HTTP 请求
 * @returns 允许时 true
 */
export function isSameOriginRequest(req) {
  return checkWebAccess(req, { checkOrigin: true }) === undefined;
}

/**
 * 读 JSON 请求体。
 *
 * @param req HTTP 请求
 * @returns 解析后的普通对象
 */
export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须是 JSON 对象');
  }
  return parsed;
}

/**
 * 在 `webServer` 上注册插件管理路由。
 *
 * @param deps.webServer 宿主 webServer 服务
 * @param deps.logger 日志
 * @param deps.getStatus 取当前完整状态快照（已脱敏）
 * @param deps.saveConfig 保存配置并应用（更新凭据/工作区/路由等，必要时重连）
 * @param deps.reconnect 主动重连飞书长连接
 * @param deps.resetOwner 清空已绑定 owner（下次私聊重新自举）
 * @returns 清理函数（取消所有注册路由）
 */
export function registerWebRoutes({
  webServer,
  logger,
  getStatus,
  saveConfig,
  reconnect,
  resetOwner,
  requestRejection,
  hostFence,
  trustedHosts,
}) {
  const admit = (req, res, checkOrigin = false) => {
    const rejection = checkWebAccess(req, {
      requestRejection: typeof requestRejection === 'function' ? requestRejection : undefined,
      hostFence: typeof hostFence === 'function' ? hostFence : undefined,
      trustedHosts: typeof trustedHosts === 'function' ? trustedHosts() : trustedHosts,
      checkOrigin,
    });
    if (rejection === undefined) return true;
    sendJson(res, rejection, {
      ok: false,
      error: rejection === 401 ? 'Unauthorized' : 'Forbidden: untrusted origin',
    });
    return false;
  };

  const routes = [
    {
      kind: 'exact',
      path: '/api/lark-copilot/status',
      handler: async (req, res) => {
        if (!admit(req, res, false)) return;
        try {
          sendJson(res, 200, { ok: true, ...(await getStatus()) });
        } catch (error) {
          logger?.warn?.(`读取管理状态失败：${errorMessage(error)}`);
          sendJson(res, 500, { ok: false, error: errorMessage(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/api/lark-copilot/config',
      handler: async (req, res) => {
        if (req.method === 'GET') {
          if (!admit(req, res, false)) return;
          try {
            sendJson(res, 200, { ok: true, ...(await getStatus()) });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: errorMessage(error) });
          }
          return;
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        if (!admit(req, res, true)) return;
        try {
          const body = await readJsonBody(req);
          const nextStatus = await saveConfig(body);
          sendJson(res, 200, { ok: true, ...nextStatus });
        } catch (error) {
          logger?.warn?.(`保存插件配置失败：${errorMessage(error)}`);
          sendJson(res, 400, { ok: false, error: errorMessage(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/api/lark-copilot/reconnect',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        if (!admit(req, res, true)) return;
        try {
          const nextStatus = await reconnect();
          sendJson(res, 200, { ok: true, ...nextStatus });
        } catch (error) {
          logger?.warn?.(`重连飞书长连接失败：${errorMessage(error)}`);
          sendJson(res, 500, { ok: false, error: errorMessage(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/api/lark-copilot/reset-owner',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        if (!admit(req, res, true)) return;
        try {
          const nextStatus = await resetOwner();
          sendJson(res, 200, { ok: true, ...nextStatus });
        } catch (error) {
          logger?.warn?.(`重置 owner 失败：${errorMessage(error)}`);
          sendJson(res, 500, { ok: false, error: errorMessage(error) });
        }
      },
    },
  ];

  const disposers = routes.map((route) => webServer.register(route));
  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 清理阶段忽略单条失败
      }
    }
  };
}
