/** 绑定：把飞书会话（chat/thread）解析到 Workspace 与 DSH Session，并按需创建会话。 */

import { mkdir } from 'node:fs/promises';
import { DEFAULT_AGENT_PRESET, DEFAULT_PERMISSION_PRESET, DEFAULT_TITLE_PREFIX } from '../common/constants.js';

/**
 * 造一个给人看的本地时间戳（`MM-DD HH:mm`），用于会话标题。
 *
 * 用 `toISOString()` 会得到 UTC，和你手机上看到的时间差 8 小时，所以这里按运行环境的本地时区格式化。
 *
 * @param date 时刻，默认当前
 * @returns 形如 `11-17 13:15`
 */
export function localStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 造绑定键：应用 + 租户 + 会话 + 话题（没有话题用 `-`）。
 *
 * @param options.appId 应用 ID
 * @param options.tenantKey 租户 key
 * @param options.chatId 会话 ID
 * @param options.threadId 话题 ID
 * @returns 绑定键
 */
export function bindingKeyOf({ appId, tenantKey, chatId, threadId }) {
  return [appId, tenantKey, chatId, threadId || '-'].join(':');
}

/**
 * 把一个 chat 的显式配置补全成默认值；配置里没写 workspacePath 时返回 undefined。
 *
 * @param config 用户给的该 chat 的配置
 * @returns 完整的频道配置；没配工作区时不返回
 */
export function normalizeChatConfig(config) {
  if (config === null || typeof config !== 'object') return undefined;
  if (typeof config.workspacePath !== 'string' || config.workspacePath.trim() === '') return undefined;
  return {
    workspacePath: config.workspacePath.trim(),
    // 群聊里除了 owner，还允许哪些 open_id 提问；空数组 = 只认 owner。
    allowSenders: Array.isArray(config.allowSenders) ? config.allowSenders.filter((id) => typeof id === 'string' && id !== '') : [],
    chatType: config.chatType === 'group' ? 'group' : 'p2p',
    permissionPreset: config.permissionPreset || DEFAULT_PERMISSION_PRESET,
    agentPreset: config.agentPreset || DEFAULT_AGENT_PRESET,
    provider: typeof config.provider === 'string' ? config.provider : '',
    model: typeof config.model === 'string' ? config.model : '',
    titlePrefix: typeof config.titlePrefix === 'string' ? config.titlePrefix : DEFAULT_TITLE_PREFIX,
    requireMention: config.requireMention !== false,
  };
}

/**
 * 判断两个目录路径是否指向同一个工作区（只做末尾斜杠归一化，不碰文件系统）。
 *
 * @param left 路径一
 * @param right 路径二
 * @returns 相同（或都为空）时 true
 */
function sameDirectory(left, right) {
  const normalize = (value) => String(value ?? '').trim().replace(/\/+$/, '');
  return normalize(left) !== '' && normalize(left) === normalize(right);
}

/**
 * 建绑定器：查绑定、建会话、改标题、切换会话。
 *
 * @param deps.logger 日志
 * @param deps.store 状态存储
 * @param deps.host 宿主服务入口（`host/session.js`）
 * @param deps.config 运行期配置（可读 `chats`）
 * @returns 绑定器
 */
export function createBinder({ logger, store, host, config }) {
  /**
   * 某个 chat 的配置：优先精确匹配 chatId，其次按 chatType 给默认。
   *
   * 开箱即用兜底：若没有任何显式私聊工作区配置（也没有 `chats['*'].workspacePath`），
   * 且当前 `chatType !== 'group'`，尝试从宿主已注册工作区列表挑第一个，或者退回到
   * 默认工作区目录（`defaultFallbackWorkspacePath`），让用户无需先配环境变量就能开聊。
   *
   * @param chatId 飞书会话 ID
   * @param chatType `p2p` / `group`
   * @returns 频道配置；没配时候 undefined
   */
  function chatConfigOf(chatId, chatType = 'p2p') {
    const cfg = config.get();
    const chats = cfg.chats ?? {};
    // 精确匹配优先；通配项 `'*'` 只给私聊用——群聊必须显式列 chat_id，避免被加进群就自动接管。
    const exact = normalizeChatConfig(chats[chatId]);
    if (exact !== undefined) return exact;
    if (chatType === 'group') return undefined;
    const wildcard = normalizeChatConfig(chats['*']);
    if (wildcard !== undefined) return wildcard;

    // 零配置兜底：优先使用宿主里已存在的第一个非空工作区，否则使用插件默认工作区目录。
    const configuredDefault = typeof cfg.defaultWorkspacePath === 'string' ? cfg.defaultWorkspacePath.trim() : '';
    const firstHostWs = host.listWorkspaces?.().find((ws) => typeof ws?.path === 'string' && ws.path.trim() !== '')?.path ?? '';
    const autoPath = configuredDefault || firstHostWs || (typeof cfg.fallbackWorkspacePath === 'string' ? cfg.fallbackWorkspacePath.trim() : '');
    if (autoPath === '') return undefined;
    const baseWildcard = chats['*'] !== null && typeof chats['*'] === 'object' ? chats['*'] : {};
    return normalizeChatConfig({ ...baseWildcard, workspacePath: autoPath });
  }

  /**
   * 读全部绑定（只读视图）。
   *
   * @returns 绑定字典
   */
  function listAll() {
    return store.state.bindings ?? {};
  }

  /**
   * 读一个绑定。
   *
   * @param key 绑定键
   * @returns 绑定；没有时 undefined
   */
  function get(key) {
    return store.state.bindings[key];
  }

  /**
   * 确保 Workspace 存在并拿到它的 id 与规范路径。
   *
   * @param workspacePath 绝对路径
   * @returns `{ workspaceId, workspacePath }`
   */
  async function ensureWorkspace(workspacePath) {
    const resolved = await host.resolveWorkspace(workspacePath);
    if (resolved !== undefined) return resolved;
    return await host.createWorkspace(workspacePath);
  }

  /**
   * 为一轮新的飞书会话建绑定：先解析 Workspace，再在它下面建 Session。
   *
   * @param options.key 绑定键
   * @param options.appId 应用 ID
   * @param options.tenantKey 租户
   * @param options.chatId 会话 ID
   * @param options.chatType 私聊/群聊
   * @param options.threadId 话题 ID
   * @param options.channelConfig 该 chat 的配置
   * @returns 绑定
   */
  async function createBinding({ key, appId, tenantKey, chatId, chatType, threadId, channelConfig }) {
    await mkdir(channelConfig.workspacePath, { recursive: true }).catch(() => {});
    const workspace = await ensureWorkspace(channelConfig.workspacePath);
    // 会话本身由 CLI 第一次执行时创建（`dsh --profile headless --json "<prompt>"` 的返回里带 sessionId），
    // 这里只登记绑定与工作区；dshSessionId 先留空。
    const now = new Date().toISOString();
    const binding = {
      key,
      appId,
      tenantKey,
      chatId,
      chatType,
      ...(threadId ? { threadId } : {}),
      workspaceId: workspace.workspaceId,
      workspacePath: workspace.workspacePath,
      dshSessionId: '',
      localSessionId: '',
      agentPreset: channelConfig.agentPreset,
      permissionPreset: channelConfig.permissionPreset,
      allowSenders: channelConfig.allowSenders,
      title: '',
      titlePrefix: channelConfig.titlePrefix,
      provider: channelConfig.provider,
      model: channelConfig.model,
      createdAt: now,
      updatedAt: now,
    };
    store.state.bindings[key] = binding;
    store.touch();
    logger.info(`已为 ${chatId} 建绑定（工作区 ${workspace.workspacePath}，会话由 CLI 首次执行时创建）`);
    return binding;
  }

  /**
   * 直接给一个群建绑定（确认卡里点「允许」之后用，不依赖 `chats` 配置）。
   *
   * @param options.key 绑定键
   * @param options.appId 应用 ID
   * @param options.tenantKey 租户
   * @param options.chatId 群会话 ID
   * @param options.workspacePath 工作区路径
   * @param options.permissionPreset 权限档位
   * @param options.titlePrefix 标题前缀
   * @returns 绑定
   */
  async function registerGroup({ key, appId, tenantKey, chatId, workspacePath, permissionPreset, titlePrefix = '[群]' }) {
    const channelConfig = normalizeChatConfig({
      workspacePath,
      chatType: 'group',
      permissionPreset,
      titlePrefix,
      allowSenders: [],
    });
    if (channelConfig === undefined) throw new Error('注册群需要有效的 workspacePath');
    return await createBinding({ key, appId, tenantKey, chatId, chatType: 'group', threadId: '', channelConfig });
  }

  /**
   * 取绑定；没有就按配置新建。配置里没有这个 chat 时返回 undefined（由调用方拒绝）。
   *
   * @param options 同 createBinding
   * @returns 绑定；未配置该 chat 时 undefined
   */
  async function ensureBinding(options) {
    const existing = get(options.key);
    if (existing !== undefined) return existing;
    const channelConfig = chatConfigOf(options.chatId, options.chatType);
    if (channelConfig === undefined) return undefined;
    return await createBinding({ ...options, chatType: channelConfig.chatType, channelConfig });
  }

  /**
   * 列出宿主所有可用工作区（合并宿主注册表 + 绑定表 + 配置里的工作区），用于 `/ws` 多工作区漫游面板。
   *
   * @param key 当前绑定键
   * @returns `{ binding, workspaces }`
   */
  async function listAvailableWorkspaces(key) {
    const binding = get(key);
    const byPath = new Map();
    for (const ws of host.listWorkspaces?.() ?? []) {
      byPath.set(ws.path, {
        id: ws.id,
        path: ws.path,
        title: ws.title || ws.path.split('/').filter(Boolean).pop() || ws.path,
        sessionCount: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
      });
    }
    const configuredChats = config.get()?.chats ?? {};
    for (const cfg of Object.values(configuredChats)) {
      const p = typeof cfg?.workspacePath === 'string' ? cfg.workspacePath.trim() : '';
      if (p !== '' && !byPath.has(p)) {
        byPath.set(p, {
          id: '',
          path: p,
          title: p.split('/').filter(Boolean).pop() || p,
          sessionCount: 0,
        });
      }
    }
    if (binding?.workspacePath && !byPath.has(binding.workspacePath)) {
      byPath.set(binding.workspacePath, {
        id: binding.workspaceId || '',
        path: binding.workspacePath,
        title: binding.workspacePath.split('/').filter(Boolean).pop() || binding.workspacePath,
        sessionCount: 1,
      });
    }
    const allSessions = await host.listSessions?.() ?? [];
    for (const ws of byPath.values()) {
      const matchedCount = allSessions.filter((s) => s.cwd === ws.path).length;
      if (matchedCount > ws.sessionCount) ws.sessionCount = matchedCount;
    }
    const workspaces = [...byPath.values()].map((ws) => ({
      ...ws,
      active: binding?.workspacePath === ws.path,
    }));
    return { binding, workspaces };
  }

  /**
   * 把当前聊天漫游切换到另一个工作区（`/ws <路径或名称>` 或点击工作区面板按钮）。
   * 自动在 `binding.workspaceMemory` 中保存旧工作区的 `{ dshSessionId, localSessionId, title }`，
   * 若目标工作区之前绑定过会话则自动恢复，切回不丢上下文。
   *
   * @param key 绑定键
   * @param targetQuery 目标工作区的绝对路径、目录名或标题
   * @param eventContext 当还没有绑定时用于初始化绑定的事件元信息（可选）
   * @returns `{ binding, restored }` 或 `{ error }`
   */
  async function switchWorkspace(key, targetQuery, eventContext) {
    const query = String(targetQuery ?? '').trim();
    if (query === '') return { error: '请指定要切换的工作区路径或名称' };

    const { workspaces } = await listAvailableWorkspaces(key);
    const lower = query.toLowerCase();
    const matched =
      workspaces.find((w) => w.path === query) ??
      workspaces.find((w) => w.title.toLowerCase() === lower || w.path.split('/').filter(Boolean).pop()?.toLowerCase() === lower) ??
      workspaces.find((w) => w.path.toLowerCase().includes(lower) || w.title.toLowerCase().includes(lower));

    const targetPath = matched ? matched.path : (query.startsWith('/') ? query : '');
    if (targetPath === '') {
      return { error: `找不到匹配「${query}」的工作区` };
    }

    let resolvedWs;
    try {
      resolvedWs = await ensureWorkspace(targetPath);
    } catch (error) {
      return { error: `无法切换到工作区 ${targetPath}：${error?.message ?? error}` };
    }

    let binding = get(key);
    if (binding === undefined) {
      if (eventContext === undefined) return { error: '还没有绑定，请先发一条消息或提供会话上下文' };
      const fallbackCfg = chatConfigOf(eventContext.chatId, eventContext.chatType) ?? normalizeChatConfig({ workspacePath: resolvedWs.workspacePath });
      binding = await createBinding({
        key,
        appId: eventContext.appId,
        tenantKey: eventContext.tenantKey,
        chatId: eventContext.chatId,
        chatType: eventContext.chatType,
        threadId: eventContext.threadId,
        channelConfig: { ...fallbackCfg, workspacePath: resolvedWs.workspacePath },
      });
      return { binding, restored: false };
    }

    // 点自己当前所在的工作区不该改绑定：以前这里会继续往下走，把绑定改成该工作区里
    // 「最近的一条」会话（很可能是另一条休眠会话），造成磁盘绑定与实跑会话不一致。
    if (sameDirectory(binding.workspacePath, resolvedWs.workspacePath)) {
      logger.info(`绑定 ${key} 已经在工作区 ${resolvedWs.workspacePath}，切换为 no-op（绑定未改动）`);
      return { binding, restored: false, noop: true };
    }

    binding.workspaceMemory ??= {};
    if (binding.workspacePath) {
      binding.workspaceMemory[binding.workspacePath] = {
        dshSessionId: binding.dshSessionId || '',
        localSessionId: binding.localSessionId || '',
        title: binding.title || '',
      };
    }

    const remembered = binding.workspaceMemory[resolvedWs.workspacePath];
    let nextDshSessionId = remembered?.dshSessionId || '';
    let nextTitle = remembered?.title || '';

    // 只恢复「本会话在这个工作区用过的」会话；不拿 allSessions.find(...) 随手抢占别人的休眠会话。
    // 恢复前校验它确实仍属于目标工作区，避免落到已经被删掉/移走的旧 ID 上。
    if (nextDshSessionId !== '') {
      const sessions = await host.listSessions?.() ?? [];
      const targetSessions = sessions.filter((item) => item.cwd === resolvedWs.workspacePath);
      const stillThere = targetSessions.length === 0 || targetSessions.some((item) => item.id === nextDshSessionId);
      if (!stillThere) {
        logger.warn(`工作区记忆里的会话 ${nextDshSessionId} 已不在 ${resolvedWs.workspacePath}，清空绑定，下一条消息新建会话`);
        nextDshSessionId = '';
        nextTitle = '';
      }
    }

    if (nextDshSessionId === '') {
      logger.info(`工作区 ${resolvedWs.workspacePath} 没有本会话的历史，清空会话绑定；下一条消息新建，不抢占其它会话`);
    }

    binding.workspaceId = resolvedWs.workspaceId;
    binding.workspacePath = resolvedWs.workspacePath;
    binding.dshSessionId = nextDshSessionId;
    binding.localSessionId = remembered?.localSessionId || '';
    binding.title = nextTitle;
    binding.updatedAt = new Date().toISOString();
    store.touch();
    logger.info(`绑定 ${key} 漫游切换到工作区 ${resolvedWs.workspacePath}（会话 ${nextDshSessionId || '待新建'}）`);
    return { binding, restored: nextDshSessionId !== '', cleared: nextDshSessionId === '' };
  }

  /**
   * 列出当前绑定工作区下最近活跃的会话（用于 `/switch` 可视化切换面板）。
   *
   * @param key 绑定键
   * @param limit 最多返回几条（默认 6）
   * @returns `{ binding, sessions }` 或 `{ error }`
   */
  async function listWorkspaceSessions(key, limit = 6) {
    const binding = get(key);
    if (binding === undefined) return { error: '还没有绑定，先发一条消息建会话' };
    const all = await host.listSessions();
    const matched = all.filter((item) => item.cwd === binding.workspacePath);
    if (
      binding.dshSessionId &&
      !matched.some((item) => item.id === binding.dshSessionId)
    ) {
      matched.unshift({
        id: binding.dshSessionId,
        cwd: binding.workspacePath,
        title: binding.title || '当前主会话',
        parentSessionId: '',
        updatedAt: Date.now(),
      });
    }
    return {
      binding,
      sessions: matched.slice(0, Math.max(1, limit)).map((item) => ({
        ...item,
        active: item.id === binding.dshSessionId,
      })),
    };
  }

  /**
   * 把绑定切到同工作区里的另一条会话（`/switch`）。
   *
   * @param key 绑定键
   * @param sessionId 目标会话 ID
   * @returns `{ binding }` 或 `{ error }`
   */
  async function switchSession(key, sessionId) {
    const binding = get(key);
    if (binding === undefined) return { error: '还没有会话，先发一条消息建会话' };
    const id = sessionId.trim();
    if (id === '') return { error: '用法：/switch <会话ID 前缀>' };
    const found = await host.findByIdPrefix(id);
    if (found === undefined) return { error: `找不到会话 ${id}` };
    if (found.cwd !== binding.workspacePath) {
      return { error: `会话 ${found.id} 属于 ${found.cwd}，不在当前工作区 ${binding.workspacePath}` };
    }
    binding.dshSessionId = found.id;
    binding.title = found.title;
    binding.updatedAt = new Date().toISOString();
    store.touch();
    logger.info(`绑定 ${key} 切到会话 ${found.id}`);
    return { binding };
  }

  /**
   * 把会话 ID 记到绑定上（支持主会话 `dsh` 与本地会话 `local` 两个槽位）。
   *
   * @param key 绑定键
   * @param sessionId 会话 ID（空串忽略，清空请用 `clearSessionId`）
   * @param slot `'dsh'`（默认）或 `'local'`
   */
  function attachSessionId(key, sessionId, slot = 'dsh') {
    const binding = get(key);
    if (binding === undefined || typeof sessionId !== 'string' || sessionId === '') return;
    const field = slot === 'local' ? 'localSessionId' : 'dshSessionId';
    binding[field] = sessionId;
    binding.updatedAt = new Date().toISOString();
    store.touch();
    logger.info(`绑定 ${key} 记下${slot === 'local' ? '本地' : ' CLI '}会话 ${sessionId}`);
  }

  /**
   * 清空绑定的会话 ID（`/new` 或会话失效重置时用）。
   *
   * @param key 绑定键
   * @param slot `'dsh'`（默认）或 `'local'`
   */
  function clearSessionId(key, slot = 'dsh') {
    const binding = get(key);
    if (binding === undefined) return;
    const field = slot === 'local' ? 'localSessionId' : 'dshSessionId';
    binding[field] = '';
    binding.updatedAt = new Date().toISOString();
    store.touch();
  }

  return {
    get,
    listAll,
    ensureBinding,
    registerGroup,
    listAvailableWorkspaces,
    switchWorkspace,
    listWorkspaceSessions,
    switchSession,
    chatConfigOf,
    attachSessionId,
    clearSessionId,
  };
}
