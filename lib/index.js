/** 插件入口：把飞书长连接、绑定、回答卡、反问/审批应答、调度器与设置界面串起来。 */

import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import Schema from '@deepseek-ai/schemastery';

import {
  APP_ID_ENV,
  APP_ID_REF,
  APP_SECRET_ENV,
  APP_SECRET_REF,
  DOMAIN_ENV,
  LOGGER_NAME,
  PLUGIN_NAME,
  STALE_EVENT_MS,
  STATE_DIR_ENV,
} from './common/constants.js';
import { createBinder } from './core/binding.js';
import { loadLocalConfig, statLocalConfig, updateLocalConfig } from './core/config-store.js';
import { createStore } from './core/store.js';
import { createSelfCheck } from './core/self-check.js';
import { createInstanceGuard } from './core/instance-guard.js';
import { createTurnRegistry } from './core/turns.js';
import { createScheduler, mergeConfiguredSchedules } from './core/scheduler.js';
import { composeChats, readEnvConfig } from './core/env-config.js';
import { textCard, toastResponse } from './core/cards.js';
import { createIntentRouter, createRouteHistory, normalizeRouterConfig } from './core/router.js';
import { createNoteMode } from './core/note-mode.js';
import { createOllamaClient } from './local/ollama.js';
import { createHealthMonitor } from './local/ollama-health.js';
import { createObsidianInbox, detectObsidianVaults } from './local/obsidian-inbox.js';
import { CARD_ACTION_EVENT, MESSAGE_EVENT, normalizeEvent } from './feishu/events.js';
import { createConnection } from './feishu/connection.js';
import { createOutbound } from './feishu/outbound.js';
import { createSessionBridge } from './host/session.js';
import { createCommandHandler } from './host/commands.js';
import { createGroupGate } from './host/group-gate.js';
import { createQuotedContext } from './host/quoted-context.js';
import { createNotifyWatcher } from './host/notify-watcher.js';
import { createNotifyTool } from './host/notify-tool.js';
import { createSessionEventHandler } from './host/session-events.js';
import { createTurnRunner } from './host/turn-runner.js';
import { createCliExecutor, resolveCliPath } from './host/cli-executor.js';
import { createAnswerCards, flushAllAnswerCards } from './host/answer-cards.js';
import { createApprovalAnswerer, APPROVAL_EVENT } from './host/answerer-approval.js';
import { createQuestionAnswerer, USER_QUESTIONS_EVENT } from './host/answerer-question.js';
import { createMessageHandler } from './host/message-handler.js';
import { createCardActionHandler } from './host/card-actions.js';
import { createNoteModeUi } from './host/note-mode-ui.js';
import { createScheduleRunner } from './host/schedule-runner.js';
import { registerWebRoutes } from './host/web-api.js';

/** 插件名（loader 条目的 name）。 */
export const name = PLUGIN_NAME;

/** 插件声明的必需依赖：Agent 注册表、会话控制器、工作区注册表。 */
export const inject = ['agents', 'sessionController', 'workspaceRegistry'];

/**
 * 导出 Config schema：DSH loader 对带 `config:` 的插件条目要求导出 `Config`，
 * 同时保留极简配置兼容。
 */
export const Config = Schema.any();

/** 并发上限的默认值：同时最多跑几条飞书会话（每条会话内部的轮次本来就串行）。 */
const DEFAULT_MAX_CONCURRENT = 3;

/** 默认要从凭据存储注入 CLI 子进程的常见 provider key；配置里的 `cliEnvRefs` 可以覆盖。 */
const DEFAULT_CLI_ENV_REFS = [
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
];

/**
 * 读一个 config 字段：volatile 字段在 loader 下是带 `get()` 的引用。
 *
 * @param value 字段值
 * @param fallback 缺省值
 * @returns 实际值
 */
export function readConfigField(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get() ?? fallback;
  }
  return value ?? fallback;
}

/**
 * 取状态目录：环境变量优先，其次 `$DSH_HOME/lark-copilot`。
 *
 * @returns 目录路径
 */
function stateDirOf() {
  const override = process.env[STATE_DIR_ENV];
  if (override) return override;
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'lark-copilot');
}

/**
 * 插件入口。
 *
 * @param ctx Cordis 上下文
 * @param config 插件条目配置（可为空）
 */
export async function apply(ctx, config = {}) {
  const logger = ctx.logger(LOGGER_NAME);
  // 环境变量只作为高级覆盖层：DSH 启动器（dsh-app-boot）本身已把 $DSH_HOME/.env 与进程环境合并进 process.env。
  const envConfig = readEnvConfig(process.env, logger);

  // ---------- 配置 ----------
  /** 本机私有配置（仓库外）：`$DSH_HOME/lark-copilot/config.json`。 */
  let localConfig = {};

  /**
   * 取一项配置：本机配置优先，其次 bundle 配置。
   *
   * @param key 配置字段名
   * @param fallback 缺省值
   * @returns 实际值
   */
  function configValue(key, fallback) {
    const local = localConfig[key];
    if (local !== undefined && local !== null) return readConfigField(local, fallback);
    return readConfigField(config[key], fallback);
  }

  /** 运行时开关覆盖：`/router on|off` 设置，`undefined` 时用配置文件。 */
  let routerEnabledOverride;

  const stateDir = stateDirOf();
  const fallbackWorkspacePath = join(stateDir, 'workspace');
  const defaultCliHome = join(stateDir, 'cli-home');

  /** 取默认工作区路径（显式配置优先，不强制拦截）。 */
  function configuredDefaultWorkspace() {
    const fromLocal = typeof localConfig.defaultWorkspace === 'string' ? localConfig.defaultWorkspace.trim() : '';
    const fromBundle = String(readConfigField(config.defaultWorkspace, '') || '').trim();
    const fromEnv = envConfig.defaultChat?.workspacePath ?? '';
    return fromEnv || fromLocal || fromBundle;
  }

  const runtimeConfig = {
    get() {
      const bundledChats = readConfigField(config.chats, {}) ?? {};
      const localChats = localConfig.chats !== null && typeof localConfig.chats === 'object' && !Array.isArray(localConfig.chats)
        ? localConfig.chats
        : {};
      const router = normalizeRouterConfig(readConfigField(config.router, {}), localConfig.router, process.env);
      if (routerEnabledOverride !== undefined) router.enabled = routerEnabledOverride;
      return {
        // chats 逐键浅合并：bundle → 本机配置 → 环境变量，后面的层覆盖前面的；`'*'` 再叠平铺默认值。
        chats: composeChats(bundledChats, localChats, envConfig),
        defaultWorkspacePath: configuredDefaultWorkspace(),
        fallbackWorkspacePath,
        ownerOpenId: envConfig.ownerOpenId ?? configValue('ownerOpenId', ''),
        schedules: configValue('schedules', []),
        answerConcurrency:
          envConfig.answerConcurrency ?? (Number(configValue('answerConcurrency', DEFAULT_MAX_CONCURRENT)) || DEFAULT_MAX_CONCURRENT),
        router,
      };
    },
  };

  /** 从宿主凭据服务读到的凭据缓存；`undefined` 表示还没读。 */
  let storedCredentials;

  /**
   * 读凭据：从宿主凭据存储（`$DSH_HOME/.credentials.yaml`）缓存一份，供 `credentials()` 合成。
   *
   * 注意：测试里若显式传入 `config.appId === ''`（用于验证未配置凭据场景）且未设置环境变量，
   * 仅当宿主有 `credentials` 服务时才从其读取。
   */
  async function loadCredentials() {
    const credentials = ctx.get('credentials');
    let stored = { appId: '', appSecret: '', refs: {} };
    if (credentials !== undefined) {
      // 1) 飞书凭据。
      try {
        const [a, s] = await Promise.all([
          credentials.resolve(APP_ID_REF),
          credentials.resolve(APP_SECRET_REF),
        ]);
        stored.appId = String(a?.value ?? '');
        stored.appSecret = String(s?.value ?? '');
      } catch (error) {
        logger.warn(`读取飞书凭据失败，回退到环境变量：${error?.message ?? error}`);
      }
      // 2) CLI 子进程要用的 provider key（apiKeyEnv 只认进程环境）。
      const wanted = configValue('cliEnvRefs', DEFAULT_CLI_ENV_REFS);
      const refs = Array.isArray(wanted) && wanted.length > 0 ? wanted : DEFAULT_CLI_ENV_REFS;
      for (const ref of refs) {
        if (typeof ref !== 'string' || ref === '') continue;
        try {
          const resolved = await credentials.resolve(ref);
          if (typeof resolved?.value === 'string' && resolved.value !== '') stored.refs[ref] = resolved.value;
        } catch {
          // 缺就缺：子进程那边会报缺凭据。
        }
      }
    }
    storedCredentials = stored;
  }

  /**
   * 给 CLI 子进程的环境变量。
   *
   * 默认自动落在 `<stateDir>/cli-home`（无需用户手配），保证 Desktop 沙箱下子进程有可写 DSH_HOME。
   *
   * @returns 环境变量表
   */
  function effectiveCliHome() {
    const explicit = String(process.env.LARK_COPILOT_CLI_HOME || configValue('cliHome', '') || '').trim();
    if (explicit !== '') return explicit;
    // 只有当状态目录本身就位于自定义的 DSH_HOME 下（如测试隔离目录），才直接沿用该 DSH_HOME；
    // 正常 Desktop 运行时默认给子进程一个独立的 <stateDir>/cli-home，避免写权限冲突。
    if (process.env.DSH_HOME && stateDir === process.env.DSH_HOME) return process.env.DSH_HOME;
    return defaultCliHome;
  }

  function cliEnv() {
    const home = effectiveCliHome();
    const env = home === '' ? {} : { DSH_HOME: home };
    const wanted = configValue('cliEnvRefs', DEFAULT_CLI_ENV_REFS);
    const refs = Array.isArray(wanted) && wanted.length > 0 ? wanted : DEFAULT_CLI_ENV_REFS;
    for (const ref of refs) {
      if (typeof ref !== 'string' || ref === '') continue;
      if (typeof process.env[ref] === 'string' && process.env[ref] !== '') continue;
      const value = storedCredentials?.refs?.[ref];
      if (typeof value === 'string' && value !== '') env[ref] = value;
    }
    return env;
  }

  /**
   * 同步取凭据（连接层与出站层都用这个）：环境变量 > 凭据服务 > 本机 config.json / bundle config。
   *
   * 环境变量最优先，便于运维在 `.env` 里临时覆盖界面里保存的值。
   *
   * @returns `{ appId, appSecret }`
   */
  function credentials() {
    const stored = storedCredentials ?? { appId: '', appSecret: '' };
    const appId = (process.env[APP_ID_ENV] || '').trim() || stored.appId || String(configValue('appId', '') || '').trim();
    const appSecret = (process.env[APP_SECRET_ENV] || '').trim() || stored.appSecret || String(configValue('appSecret', '') || '').trim();
    const rawDomain = (process.env[DOMAIN_ENV] || '').trim() || String(configValue('domain', 'feishu') || 'feishu').trim();
    const domain = rawDomain.toLowerCase() === 'lark' ? 'lark' : 'feishu';
    return { appId: String(appId), appSecret: String(appSecret), domain };
  }

  // ---------- 状态 ----------
  localConfig = (await loadLocalConfig(stateDir, logger)).data;

  /** 上次读到的本机配置文件修改时间；变了（含新建或删除）就重读，改配置不用重启。 */
  let localConfigMtime = (await statLocalConfig(stateDir)).mtimeMs;

  /**
   * 热加载本机配置：`config.json` 的 mtime 变了（或文件被新建/删除）就重读。
   *
   * @returns 读完后 resolve
   */
  async function refreshLocalConfig() {
    const info = await statLocalConfig(stateDir);
    if (info.mtimeMs === localConfigMtime) return;
    localConfigMtime = info.mtimeMs;
    localConfig = (await loadLocalConfig(stateDir, logger)).data;
    logger.info('本机配置已热加载');
    const updatedOwner = runtimeConfig.get().ownerOpenId;
    if (updatedOwner !== '' && store.state.ownerOpenId !== updatedOwner) {
      store.state.ownerOpenId = updatedOwner;
      store.touch();
    }
    mergeConfiguredSchedules({ store, schedules: runtimeConfig.get().schedules, logger });
  }

  // 先把状态目录建出来：这是"插件确实跑起来了"的第一个可观测证据，也免得首轮绑定前目录不存在。
  await mkdir(stateDir, { recursive: true });
  /** 单实例守卫：热重载残留的旧实例会被主动卸载，跨进程重复实例会在日志里明确告警。 */
  const instanceGuard = createInstanceGuard({ stateDir, logger });
  /** 自检：开卡/出站失败、宿主消息找不到卡片等「半失效」信号统一落日志。 */
  const selfCheck = createSelfCheck({ logger });
  const store = createStore({ dir: stateDir, logger });
  await store.load();
  // 配置里显式给了 owner 就以配置为准：状态文件里那份是上次自举留下的，换配置后不应继续压着它。
  const configuredOwner = runtimeConfig.get().ownerOpenId;
  if (configuredOwner !== '' && store.state.ownerOpenId !== configuredOwner) {
    store.state.ownerOpenId = configuredOwner;
    store.touch();
  }
  // 配置里的定时任务同步进 state.json：配置只描述「跑什么」，state 存 lastRunAt 与已完成签名。
  mergeConfiguredSchedules({ store, schedules: runtimeConfig.get().schedules, logger });

  /** 取宿主服务；缺席返回 undefined（插件不因为可选服务缺席而挂掉）。 */
  const getService = (service) => ctx.get(service);

  const host = createSessionBridge({ ctx, logger, getService });

  const binder = createBinder({ logger, store, host, config: runtimeConfig });
  const outbound = createOutbound({
    logger,
    getCredentials: credentials,
    onFailure: (info) => selfCheck.onOutboundFailure(info),
  });
  const cards = createAnswerCards({ logger, outbound, stateDir });
  await cards.load();

  /**
   * 通知发件箱：任意会话写 `<stateDir>/notify-outbox/*.json`，插件代发并记录来源会话，
   * 用户引用那条通知回复时按 message_id 回投给原会话。
   */
  const notifier = createNotifyWatcher({
    outbound,
    store,
    stateDir,
    logger,
    getChatId: () => {
      const explicit = String(process.env.LARK_COPILOT_NOTIFY_CHAT_ID ?? '').trim();
      if (explicit !== '') return explicit;
      for (const binding of Object.values(store.state.bindings ?? {})) {
        if (binding?.chatType === 'p2p' && typeof binding.chatId === 'string' && binding.chatId !== '') return binding.chatId;
      }
      return '';
    },
  });
  const notifyOf = (messageId) => notifier.lookup(messageId);
  /** 被引用的消息来自哪条会话：通知记录优先，其次回答卡记账。 */
  const quoteSessionOf = async (messageId) => {
    const notified = await notifyOf(messageId);
    if (typeof notified?.sessionId === 'string' && notified.sessionId !== '') return notified.sessionId;
    const card = cards.recall(messageId);
    return typeof card?.sessionId === 'string' ? card.sessionId : '';
  };

  /** Agent 工具：会话内直接发飞书，不经过文件发件箱（tools 服务可选，缺席时静默跳过）。 */
  const notifyTool = createNotifyTool({ notifier, logger });
  const pending = new Map();
  const turns = createTurnRegistry({ persist: () => store.touch() });

  /** 正在跑的 CLI 执行：runId → AbortController（停止按钮用）。 */
  const runningRuns = new Map();

  /** CLI 执行器：用 `dsh --profile headless` 子进程真正跑一轮。 */
  const executor = createCliExecutor({
    logger,
    getConfig: () => ({
      cliPath: resolveCliPath(process.env.LARK_COPILOT_CLI || configValue('cliPath', '')),
      cwd: process.cwd(),
      timeoutMs: Number(process.env.LARK_COPILOT_RUN_TIMEOUT_MS || configValue('runTimeoutMs', 600000)) || 600000,
      profile: process.env.LARK_COPILOT_CLI_PROFILE || configValue('cliProfile', 'headless') || 'headless',
      extraEnv: cliEnv(),
    }),
  });
  const parentOfSession = (sid) => {
    const live = getService('agents')?.get?.(sid);
    return String(live?.session?.parentSessionId ?? live?.session?.header?.parentSessionId ?? '');
  };
  const answerers = {
    question: createQuestionAnswerer({ logger, outbound, turns, pending, getOwner: () => owner(), parentOf: parentOfSession }),
    approval: createApprovalAnswerer({ logger, outbound, turns, pending, getOwner: () => owner(), parentOf: parentOfSession }),
  };

  /** 运行期状态：连接状态、连接状态文案、在跑的会话。 */
  const runtime = {
    connected: false,
    connecting: false,
    lastError: '',
    lastConnectedAt: '',
  };

  // ---------- 组合子模块 ----------
  /** 意图路由：本地 Ollama 分类器、Obsidian 速记、跨路由短期历史、卡片纠错缓存。 */
  const ollama = createOllamaClient({
    fetchImpl: (...args) => (globalThis.__dshLarkCopilotOllamaFetch ?? globalThis.fetch)(...args),
  });
  const obsidianInbox = createObsidianInbox();
  const routeHistory = createRouteHistory();
  const healthMonitor = createHealthMonitor({ ollama });
  const intentRouter = createIntentRouter({ ollama, history: routeHistory, logger, health: healthMonitor });
  /** 速记模式窗口（内存态，进程重启即失效）。 */
  const noteMode = createNoteMode();
  /** feishuMessageId → 卡片纠错/撤销上下文（上限 100 条）。 */
  const routeActions = new Map();

  function saveRouteAction(messageId, entry) {
    if (typeof messageId !== 'string' || messageId === '') return;
    routeActions.set(messageId, entry);
    while (routeActions.size > 100) {
      const oldest = routeActions.keys().next().value;
      if (oldest === undefined) break;
      routeActions.delete(oldest);
    }
  }

  function onTurnFinished({ turn, text }) {
    if (turn === undefined) return;
    runningRuns.delete(`run_${turn.feishuMessageId}`);
    routeHistory.record(turn.chatId, {
      route: turn.routeKind || 'dsh',
      user: turn.originalText || turn.text,
      assistant: text,
    });
  }

  /** 引用回复的上下文（通知记录优先，不依赖 im:message:readonly）。 */
  const quotedContextOf = createQuotedContext({ cards, outbound, notifyOf, stateDir });
  /** 文本命令。 */
  const handleCommand = createCommandHandler({
    binder,
    notice,
    sendCard,
    runningRuns,
    turns,
    getOwner: () => owner(),
    isConnected: () => runtime.connected,
    getRouterConfig: () => runtimeConfig.get().router,
    setRouterEnabled: (enabled) => {
      routerEnabledOverride = enabled;
    },
    getRouterStatus: () => ({
      config: runtimeConfig.get().router,
      override: routerEnabledOverride,
      stats: intentRouter.stats,
      health: healthMonitor.snapshot(),
    }),
    getSelfCheck: () => selfCheck.snapshot(),
    ollama,
  });
  /** 宿主会话事件。 */
  const onSessionEvent = createSessionEventHandler({ turns, cards, answerers, logger, selfCheck, onTurnFinished });
  /** 群聊门禁与动态接入。 */
  const groupGate = createGroupGate({
    store,
    binder,
    outbound,
    logger,
    getOwner: () => owner(),
    getGroupWorkspace: () => groupWorkspacePath(),
    notice,
    registrationEnabled: () => {
      if (String(process.env.LARK_COPILOT_GROUP_REGISTRATION ?? '').toLowerCase() === 'off') return false;
      const val = configValue('groupRegistration', true);
      return val !== false && String(val).toLowerCase() !== 'off' && String(val).toLowerCase() !== 'false';
    },
  });
  /** 一轮的执行器。 */
  const runTurn = createTurnRunner({
    logger,
    binder,
    host,
    cards,
    turns,
    executor,
    runningRuns,
    answerers,
    selfCheck,
    getRuntimeConfig: () => runtimeConfig.get(),
    getService,
    getCliHome: () => effectiveCliHome(),
    onTurnFinished,
  }).run;

  // ---------- owner ----------
  function owner() {
    return store.state.ownerOpenId || runtimeConfig.get().ownerOpenId || '';
  }

  function bootstrapOwner(event) {
    if (owner() !== '' || event.chatType !== 'p2p' || event.senderOpenId === '') return false;
    store.state.ownerOpenId = event.senderOpenId;
    store.touch();
    logger.info(`owner 自举：${event.senderOpenId}（之后只认这个账号）`);
    return true;
  }

  // ---------- 发送小工具 ----------
  async function sendCard(chatId, card, label) {
    const messageId = await outbound.sendCard({ chatId, card });
    if (messageId === undefined) {
      logger.warn(`卡片「${label}」没发到 ${chatId}（可能是限频，或飞书凭据失效）`);
    }
    return messageId;
  }

  async function notice(chatId, title, content, buttons) {
    return sendCard(chatId, textCard({ title, content, buttons }), title);
  }

  /**
   * 群聊默认落到哪个工作区：`groupWorkspace` → 环境变量 → 私聊默认工作区 → 宿主首个工作区 → 自动兜底目录。
   *
   * @returns 目录路径
   */
  function groupWorkspacePath() {
    const configured = String(process.env.LARK_COPILOT_GROUP_WORKSPACE || configValue('groupWorkspace', '') || '').trim();
    if (configured !== '') return configured;
    const cfg = runtimeConfig.get();
    const wildcard = cfg.chats?.['*'];
    if (typeof wildcard?.workspacePath === 'string' && wildcard.workspacePath.trim() !== '') {
      return wildcard.workspacePath.trim();
    }
    if (cfg.defaultWorkspacePath) return cfg.defaultWorkspacePath;
    const firstHostWs = host.listWorkspaces?.().find((ws) => typeof ws?.path === 'string' && ws.path.trim() !== '')?.path ?? '';
    return firstHostWs || cfg.fallbackWorkspacePath || '';
  }

  // ---------- 消息 / 卡片 / 调度 ----------
  const noteModeUi = createNoteModeUi({
    noteMode,
    getRouterConfig: () => runtimeConfig.get().router,
    notice,
    sendCard,
  });

  const onMessage = createMessageHandler({
    logger,
    stateDir,
    refreshLocalConfig,
    owner,
    bootstrapOwner,
    groupGate,
    answerers,
    notice,
    handleCommand,
    quotedContextOf,
    runtimeConfig,
    intentRouter,
    noteMode,
    noteModeUi,
    obsidianInbox,
    routeHistory,
    saveRouteAction,
    outbound,
    binder,
    runTurn,
    quoteSessionOf,
  });

  const onCardAction = createCardActionHandler({
    logger,
    refreshLocalConfig,
    owner,
    noteMode,
    noteModeUi,
    runtimeConfig,
    groupGate,
    answerers,
    routeActions,
    obsidianInbox,
    intentRouter,
    binder,
    host,
    outbound,
    isConnected: () => runtime.connected,
    getRouterStatus: () => ({
      config: runtimeConfig.get().router,
      override: routerEnabledOverride,
      stats: intentRouter.stats,
      health: healthMonitor.snapshot(),
    }),
    getSelfCheck: () => selfCheck.snapshot(),
    runTurn,
    onMessage,
    notice,
    cards,
    turns,
    runningRuns,
  });

  const onScheduleDue = createScheduleRunner({ logger, store, binder, host, executor, outbound, notice });
  const scheduler = createScheduler({ logger, store, onDue: onScheduleDue });

  // ---------- 接入 ----------
  async function onFeishuEvent(type, payload) {
    const event = normalizeEvent(type, payload);
    if (event === undefined) return undefined;
    if (event.timeMs !== undefined && Date.now() - event.timeMs > STALE_EVENT_MS) {
      logger.info(`丢弃迟到事件 ${type}（${Date.now() - event.timeMs}ms 前）`);
      return type === CARD_ACTION_EVENT ? toastResponse('这条交互已过期', 'warning') : undefined;
    }
    logger.info(`收到事件 ${type} id=${event.eventId} chat=${event.chatId ?? ''} sender=${event.senderOpenId ?? event.operatorOpenId ?? ''}`);
    if (event.eventId !== '' && !store.rememberEvent(event.eventId)) {
      logger.info(`重复事件，忽略：${event.eventId}`);
      return type === CARD_ACTION_EVENT ? toastResponse('已处理过', 'info') : undefined;
    }
    if (type === MESSAGE_EVENT) {
      selfCheck.onInboundMessage({ messageId: event.messageId, chatId: event.chatId });
      void onMessage(event).catch((error) => logger.warn(`处理消息失败：${error?.message ?? error}`));
      return undefined;
    }
    if (type === CARD_ACTION_EVENT) {
      try {
        return await onCardAction(event);
      } catch (error) {
        logger.warn(`处理卡片回调失败：${error?.message ?? error}`);
        return toastResponse('处理失败，请重试', 'error');
      }
    }
    return undefined;
  }

  function onConnectionStatus(status) {
    runtime.connected = status.connected === true;
    runtime.connecting = false;
    if (status.connected === true) {
      runtime.lastError = '';
      runtime.lastConnectedAt = new Date().toISOString();
    } else if (status.error) {
      runtime.lastError = status.error;
    }
  }

  const connection = createConnection({
    logger,
    getCredentials: credentials,
    onEvent: onFeishuEvent,
    onStatus: onConnectionStatus,
  });

  async function ensureConnectionStarted() {
    const { appId, appSecret } = credentials();
    if (!appId || !appSecret) {
      connection.stop();
      runtime.connected = false;
      runtime.connecting = false;
      runtime.lastError = '飞书凭据未配置';
      return;
    }
    runtime.connecting = true;
    runtime.lastError = '';
    await connection.start();
    // 假 SDK 在 start() 里同步触发 onReady()，不会触发连接失败；若是真 WSClient 异步完成，
    // 只有仍在 connecting 且未 connected 时才需兜底复位。
    if (!runtime.connected) runtime.connecting = false;
  }

  /** 构造返回给设置界面的状态快照（不泄露出 App Secret 明文）。 */
  async function buildAdminStatus() {
    const creds = credentials();
    const cfg = runtimeConfig.get();
    const workspaces = host.listWorkspaces();
    const effectiveDefaultWs =
      cfg.defaultWorkspacePath ||
      (typeof cfg.chats?.['*']?.workspacePath === 'string' ? cfg.chats['*'].workspacePath : '') ||
      workspaces[0]?.path ||
      cfg.fallbackWorkspacePath;
    const bindings = Object.values(store.state.bindings ?? {});
    const regRaw = configValue('groupRegistration', true);
    const groupRegistration =
      String(process.env.LARK_COPILOT_GROUP_REGISTRATION ?? '').toLowerCase() !== 'off' &&
      regRaw !== false &&
      String(regRaw).toLowerCase() !== 'off' &&
      String(regRaw).toLowerCase() !== 'false';

    const obsidianSniffed = await detectObsidianVaults().catch(() => ({
      detected: false,
      vaults: [],
      recommendedInboxDir: '',
    }));
    const localModelProbe = await ollama
      .healthCheck({ baseUrl: cfg.router.ollamaBaseUrl, timeoutMs: 400 })
      .catch(() => ({ ok: false, models: [] }));

    return {
      connection: {
        configured: Boolean(creds.appId && creds.appSecret),
        connected: runtime.connected,
        connecting: runtime.connecting,
        lastError: runtime.lastError,
        lastConnectedAt: runtime.lastConnectedAt,
      },
      credentials: {
        appId: creds.appId,
        appSecretSet: Boolean(creds.appSecret),
        domain: creds.domain,
      },
      owner: {
        openId: owner(),
        // 只有「环境变量钉死」的 owner 不能被界面重置；写在 config.json 里的可以。
        fromConfig: Boolean(envConfig.ownerOpenId),
      },
      workspace: {
        selected: cfg.defaultWorkspacePath || '',
        effective: effectiveDefaultWs,
        fallback: cfg.fallbackWorkspacePath,
        available: workspaces,
      },
      group: {
        registrationEnabled: groupRegistration,
        boundCount: bindings.filter((item) => item?.chatType === 'group').length,
      },
      router: {
        enabled: cfg.router.enabled,
        ollamaBaseUrl: cfg.router.ollamaBaseUrl,
        classifierModel: cfg.router.classifierModel,
        inboxDir: cfg.router.routes?.obsidian?.inboxDir ?? '',
        localOnline: localModelProbe.ok === true,
        availableModels: Array.isArray(localModelProbe.models) ? localModelProbe.models : [],
      },
      obsidian: {
        detected: obsidianSniffed.detected,
        vaults: obsidianSniffed.vaults,
        recommendedInboxDir: obsidianSniffed.recommendedInboxDir,
      },
      stats: {
        bindingsCount: bindings.length,
        schedulesCount: Array.isArray(store.state.schedules) ? store.state.schedules.length : 0,
        runningCount: runningRuns.size,
        selfCheck: selfCheck.snapshot(),
        bindingConflicts: typeof store.bindingConflicts === 'function' ? store.bindingConflicts() : 0,
      },
      stateDir,
    };
  }

  /** 保存从客户端设置页传来的配置，并按需写入凭据存储 & 重连飞书。 */
  async function saveAdminConfig(body) {
    const appId = typeof body.appId === 'string' ? body.appId.trim() : undefined;
    const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : undefined;
    const domain = typeof body.domain === 'string' && body.domain.trim() !== ''
      ? (body.domain.trim().toLowerCase() === 'lark' ? 'lark' : 'feishu')
      : undefined;
    const clearAppSecret = body.clearAppSecret === true;
    const prevCreds = credentials();

    // 1) 若 DSH credentials 服务支持写入，则同步保存进凭据存储；否则落入 config.json（0600）。
    const credSvc = ctx.get('credentials');
    const credsChanged =
      (appId !== undefined && appId !== prevCreds.appId) ||
      (appSecret !== undefined && appSecret !== '') ||
      (domain !== undefined && domain !== prevCreds.domain) ||
      clearAppSecret;

    let secretStoredInCredSvc = false;
    if (credSvc !== undefined && typeof credSvc.set === 'function') {
      const clearCred = async (ref) => {
        if (typeof credSvc.unset === 'function') {
          await credSvc.unset(ref).catch(() => {});
        } else {
          await credSvc.set(ref, '').catch(() => {});
        }
      };
      if (appId !== undefined && appId !== '') {
        await credSvc.set(APP_ID_REF, appId).catch(() => {});
      } else if (appId === '') {
        await clearCred(APP_ID_REF);
      }
      if (clearAppSecret) {
        await clearCred(APP_SECRET_REF);
        secretStoredInCredSvc = true;
      } else if (appSecret !== undefined && appSecret !== '') {
        await credSvc.set(APP_SECRET_REF, appSecret)
          .then(() => { secretStoredInCredSvc = true; })
          .catch(() => {});
      }
    }

    // 2) 更新 $DSH_HOME/lark-copilot/config.json（保留用户的 chats/schedules/router 其余高级字段）。
    //    若密钥已由 DSH credentials 服务托管，则清理 config.json 中的明文 appSecret，避免两份落盘。
    const nextLocal = await updateLocalConfig(
      stateDir,
      (draft) => {
        if (appId !== undefined) draft.appId = appId;
        if (domain !== undefined) draft.domain = domain;
        if (clearAppSecret || secretStoredInCredSvc) delete draft.appSecret;
        else if (appSecret !== undefined && appSecret !== '') draft.appSecret = appSecret;
        if (typeof body.defaultWorkspace === 'string') {
          draft.defaultWorkspace = body.defaultWorkspace.trim();
        }
        if (typeof body.groupRegistration === 'boolean') {
          draft.groupRegistration = body.groupRegistration;
        }
        if (typeof body.routerEnabled === 'boolean') {
          draft.router = { ...(draft.router ?? {}), enabled: body.routerEnabled };
          routerEnabledOverride = undefined;
        }
        if (typeof body.ollamaBaseUrl === 'string') {
          const trimmedUrl = body.ollamaBaseUrl.trim();
          const prevRouter = { ...(draft.router ?? {}) };
          if (trimmedUrl === '') delete prevRouter.ollamaBaseUrl;
          else prevRouter.ollamaBaseUrl = trimmedUrl;
          draft.router = prevRouter;
        }
        if (typeof body.classifierModel === 'string') {
          const trimmedModel = body.classifierModel.trim();
          const prevRouter = { ...(draft.router ?? {}) };
          const prevRoutes = { ...(prevRouter.routes ?? {}) };
          const prevLocal = { ...(prevRoutes.local ?? {}) };
          if (trimmedModel === '') {
            delete prevRouter.classifierModel;
            delete prevLocal.model;
          } else {
            prevRouter.classifierModel = trimmedModel;
            prevLocal.model = trimmedModel;
          }
          prevRoutes.local = prevLocal;
          prevRouter.routes = prevRoutes;
          draft.router = prevRouter;
        }
        if (typeof body.inboxDir === 'string') {
          const prevRouter = draft.router ?? {};
          const prevRoutes = prevRouter.routes ?? {};
          const prevObs = prevRoutes.obsidian ?? {};
          draft.router = {
            ...prevRouter,
            routes: { ...prevRoutes, obsidian: { ...prevObs, inboxDir: body.inboxDir.trim() } },
          };
        }
        return draft;
      },
      logger,
    );

    localConfig = nextLocal;
    localConfigMtime = (await statLocalConfig(stateDir)).mtimeMs;

    // 3) 重新拉取凭据；若凭据改变或显式要求重连，则重启长连接。
    await loadCredentials();
    if (credsChanged || body.reconnect === true) {
      connection.stop();
      await ensureConnectionStarted();
    }
    return buildAdminStatus();
  }

  // ---------- 早注册清理 ----------
  // Cordis 4 不再派发 `dispose` 事件（只有 `internal/plugin` / `loader/partial-dispose`），
  // 可靠做法是 `ctx.effect(() => 清理函数)`：effect 的返回值会在 fiber 卸载时被调用。
  // 精简宿主（测试替身）没有 effect 时才退回 ctx.on('dispose')。
  const disposers = [];
  let disposed = false;

  /** 卸载清理：停定时器、断长连接、作废在跑轮次、落盘。 */
  async function teardown() {
    if (disposed) return;
    disposed = true;
    await instanceGuard.release();
    scheduler.stop();
    notifier.stop();
    connection.stop();
    answerers.question.dispose();
    answerers.approval.dispose();
    turns.clear();
    for (const controller of runningRuns.values()) {
      try {
        controller.abort();
      } catch {
        // ignore abort errors
      }
    }
    executor.dispose?.();
    for (const dispose of disposers.splice(0)) {
      try {
        // inject 返回的 fiber.dispose 可能是异步的；等它跑完再落盘，避免清理与 flush 交错。
        await dispose?.();
      } catch (error) {
        logger.warn(`清理订阅失败：${error?.message ?? error}`);
      }
    }
    try {
      await flushAllAnswerCards();
      await store.flush();
    } catch (error) {
      logger.warn(`卸载落盘失败：${error?.message ?? error}`);
    }
    logger.info('插件已卸载');
  }

  // 先登记卸载清理，再拿实例身份：acquire 可能等待旧实例 teardown（落盘/断连），
  // 这期间如果本 fiber 被取消，effect 已经挂好，锁和监听不会漏。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => teardown(), 'dsh-lark-copilot: teardown');
  } else {
    ctx.on('dispose', () => void teardown());
  }

  // 如果同一状态目录里还活着一个旧实例（热重载没跑干净），这里会主动调它的 teardown，
  // 避免旧实例继续占着飞书长连接、把事件抢走。必须在订阅与建连之前做，否则新旧两条
  // 连接会同时存在一段时间。
  await instanceGuard.acquire({ shutdown: () => teardown() });

  // 旧实例的 teardown 可能刚刚把最新的 state.json / cards.json 落盘；重新读一次，
  // 别让本实例继续使用 acquire 之前的旧快照（否则下一次落盘会把旧实例的收尾记录盖掉）。
  await store.load();
  const ownerAfterHandover = runtimeConfig.get().ownerOpenId;
  if (ownerAfterHandover !== '' && store.state.ownerOpenId !== ownerAfterHandover) {
    store.state.ownerOpenId = ownerAfterHandover;
    store.touch();
  }
  mergeConfiguredSchedules({ store, schedules: runtimeConfig.get().schedules, logger });
  await cards.load();

  disposers.push(ctx.on('session/event', onSessionEvent));
  if (getService('userQuestions') !== undefined) {
    disposers.push(ctx.on(USER_QUESTIONS_EVENT, (request, next) => answerers.question.onRequest(request, next), { prepend: true }));
    logger.info(`已订阅 ${USER_QUESTIONS_EVENT}`);
  } else {
    logger.warn('宿主没有 userQuestions 服务：反问不会弹到飞书');
  }
  if (getService('approval') !== undefined) {
    disposers.push(ctx.on(APPROVAL_EVENT, (request, next) => answerers.approval.onRequest(request, next), { prepend: true }));
    logger.info(`已订阅 ${APPROVAL_EVENT}`);
  } else {
    logger.warn('宿主没有 approval 服务：审批不会弹到飞书');
  }

  // 可选服务：tools（注册 feishu_notify 工具，缺席时不影响插件激活）。
  if (typeof ctx.inject === 'function') {
    const injected = ctx.inject(['tools'], (toolCtx) => {
      if (toolCtx.tools === undefined || typeof toolCtx.tools.register !== 'function') return;
      const disposeTool = toolCtx.tools.register(notifyTool);
      logger.info('已注册 Agent 工具 feishu_notify（会话内直连发飞书）');
      toolCtx.effect?.(() => () => disposeTool?.());
    });
    // Cordis 的 ctx.inject 返回 Fiber 包装对象（有 .dispose），不是函数。
    if (typeof injected === 'function') disposers.push(injected);
    else if (typeof injected?.dispose === 'function') disposers.push(() => injected.dispose());
  } else if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
    const disposeTool = ctx.tools.register(notifyTool);
    disposers.push(disposeTool);
    logger.info('已注册 Agent 工具 feishu_notify（会话内直连发飞书）');
  }

  // 可选服务：credentials 变更监听（在别的界面或命令行更新密钥后自动重连）。
  disposers.push(
    ctx.on('credentials/reference-updated', (ref) => {
      if (ref === APP_ID_REF || ref === APP_SECRET_REF) {
        void (async () => {
          await loadCredentials();
          if (disposed) return;
          connection.stop();
          await ensureConnectionStarted();
        })();
      }
    }),
  );

  // 可选服务：webServer（给客户端设置界面提供本机管理 API）。
  // 宿主自己的 `connection.requestRejection` 已经负责 Host/登录/网卡绑定等准入；
  // 它存在时把 Host 门禁交给宿主，插件只额外补跨站与 Origin 校验（dsh web 绑 LAN 网卡时不再被误杀）。
  const webHandlers = {
    getStatus: buildAdminStatus,
    saveConfig: saveAdminConfig,
    reconnect: async () => {
      await loadCredentials();
      connection.stop();
      await ensureConnectionStarted();
      return buildAdminStatus();
    },
    resetOwner: async () => {
      store.state.ownerOpenId = '';
      store.touch();
      await store.flush();
      localConfig = await updateLocalConfig(stateDir, (draft) => ({ ...draft, ownerOpenId: '' }), logger);
      localConfigMtime = (await statLocalConfig(stateDir)).mtimeMs;
      return buildAdminStatus();
    },
    requestRejection: (req) => getService('connection')?.requestRejection?.(req),
    hostFence: () => typeof getService('connection')?.requestRejection === 'function',
    trustedHosts: () => {
      const conn = getService('connection');
      const list = Array.isArray(conn?.trustedHosts) ? [...conn.trustedHosts] : [];
      const bindHost = getService('webServer')?.host;
      if (typeof bindHost === 'string' && bindHost !== '' && bindHost !== '0.0.0.0' && bindHost !== '::') list.push(bindHost);
      return list;
    },
  };
  if (typeof ctx.inject === 'function') {
    const injected = ctx.inject(['webServer'], (webCtx) => {
      if (webCtx.webServer === undefined) return;
      const disposeRoutes = registerWebRoutes({
        webServer: webCtx.webServer,
        logger,
        ...webHandlers,
      });
      webCtx.effect?.(() => disposeRoutes);
    });
    if (typeof injected === 'function') disposers.push(injected);
    else if (typeof injected?.dispose === 'function') disposers.push(() => injected.dispose());
  } else if (getService('webServer') !== undefined) {
    disposers.push(
      registerWebRoutes({
        webServer: getService('webServer'),
        logger,
        ...webHandlers,
      }),
    );
  }

  // ---------- 启动 ----------
  await loadCredentials();
  if (disposed) return;
  await cards.reconcileStale();
  if (disposed) return;
  scheduler.start();
  notifier.start();
  const initialCreds = credentials();
  if (!initialCreds.appId || !initialCreds.appSecret) {
    logger.info(`飞书凭据尚未填写：可在 DSH 设置 → 飞书 Copilot 中填写（或配置 ${APP_ID_ENV} / ${APP_SECRET_ENV}）`);
  } else {
    await ensureConnectionStarted();
  }

  if (!disposed) await store.save(true);

  logger.info(`插件已加载（状态目录 ${stateDir}，owner ${owner() || '未绑定'}${configuredOwner !== '' ? '，来自配置' : ''}）`);
}
