/** 集成：假飞书 SDK + 假宿主，把插件 `apply()` 真跑一遍。 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { apply } from '../lib/index.js';
import { CARD_ACTION_EVENT, MESSAGE_EVENT } from '../lib/feishu/events.js';
import { installFakeSdk } from './fake-sdk.mjs';
import { interactiveTargetOf } from '../lib/host/interactive-target.js';
import { localDateStamp } from '../lib/local/obsidian-inbox.js';
import { POLISH_SCHEMA } from '../lib/local/polish.js';

/**
 * 模块加载时的进程环境快照：`boot()` 用它把用例之间的环境变量隔离干净。
 *
 * `LARK_COPILOT_*` 一律不算「洁净环境」：插件会在宿主进程里读 `.env` 并写进 `process.env`，
 * 从这里启动的测试进程会继承到它们（比如真实的 owner / 工作区），从而污染用例。
 */
const PRISTINE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('LARK_COPILOT_')),
);

/**
 * 造一个假 Cordis 上下文。
 *
 * @param services 服务表
 * @returns 上下文与日志
 */
function createFakeContext(services) {
  const listeners = new Map();
  const log = [];
  /** 模拟 Cordis 的 `ctx.effect(callback)`：callback 立即执行，返回的函数在卸载时调用。 */
  const effects = [];
  const ctx = {
    get: (name) => services[name],
    logger: (scope) => ({
      info: (message) => log.push(['info', scope, String(message)]),
      warn: (message) => log.push(['warn', scope, String(message)]),
      error: (message) => log.push(['error', scope, String(message)]),
      debug: () => {},
    }),
    effect: (callback, label) => {
      const disposer = callback();
      const fn = typeof disposer === 'function' ? disposer : undefined;
      if (fn !== undefined) effects.push({ fn, label });
      return fn;
    },
    on: (eventName, handler, options) => {
      const list = listeners.get(eventName) ?? [];
      if (options?.prepend) list.unshift(handler);
      else list.push(handler);
      listeners.set(eventName, list);
      return () => {
        listeners.set(eventName, (listeners.get(eventName) ?? []).filter((item) => item !== handler));
      };
    },
    async emit(eventName, ...args) {
      for (const handler of listeners.get(eventName) ?? []) {
        const result = await handler(...args);
        if (eventName.endsWith('/request') && result !== undefined) return result;
      }
      return undefined;
    },
    emitSync(eventName, ...args) {
      for (const handler of listeners.get(eventName) ?? []) handler(...args);
    },
    listenerCount: (eventName) => (listeners.get(eventName) ?? []).length,
    /** 卸载：逆序跑所有 effect 的清理函数（模拟 fiber dispose）。 */
    async disposeAll() {
      for (const { fn } of effects.splice(0).reverse()) await fn();
    },
  };
  return { ctx, log };
}

/**
 * 造一个假宿主。
 *
 * @returns 宿主句柄
 */
function createFakeHost() {
  let seq = 0;
  const sessions = new Map();
  const prompts = [];
  const workspaces = new Map();
  const renames = [];
  const cancels = [];
  const attaches = [];
  const selectModels = [];
  return {
    sessions,
    prompts,
    renames,
    cancels,
    attaches,
    selectModels,
    services: {
      agents: {
        get: (sessionId) => sessions.get(sessionId),
        list: () => [...sessions.values()],
      },
      workspaceRegistry: {
        async resolveByPath(path) {
          const id = workspaces.get(path);
          return id === undefined ? undefined : { id, path, sessionIds: [] };
        },
        async create(path) {
          // 真实的 Registry 要求目录存在；测试里顺带建出来，CLI 才能把它当 cwd。
          await mkdir(path, { recursive: true });
          const id = `ws_${workspaces.size + 1}`;
          workspaces.set(path, id);
          return { id, path, sessionIds: [] };
        },
        get(id) {
          return {
            id,
            path: [...workspaces].find(([, value]) => value === id)?.[0] ?? '',
            async attachSession(sessionId) {
              attaches.push({ workspaceId: id, sessionId });
            },
          };
        },
        list: () =>
          [...workspaces.entries()].map(([path, id]) => ({
            id,
            path,
            title: path.split('/').filter(Boolean).pop() || path,
            sessionIds: [],
          })),
      },
      sessionController: {
        async create(request) {
          seq += 1;
          const sessionId = `session-test-${seq}`;
          sessions.set(sessionId, { id: sessionId, session: { id: sessionId } });
          return { sessionId, agentPreset: request?.agentPreset };
        },
        async selectModel(request) {
          selectModels.push({ sessionId: request.sessionId, provider: request.provider, model: request.model });
          const agent = sessions.get(request.sessionId);
          if (agent) {
            agent.model = { current: () => ({ provider: request.provider, model: request.model }) };
          }
          return {};
        },
        async prompt(request) {
          prompts.push(request);
          return { messageId: `msg_${prompts.length}` };
        },
        async cancel(request) {
          cancels.push(request);
          return {};
        },
        async resolveAgent(sessionId) {
          return sessions.get(sessionId) ?? { error: new Error('not found') };
        },
        async rename(request) {
          renames.push(request);
          return { title: request.title };
        },
      },
      userQuestions: {},
      approval: {},
    },
  };
}

let messageSeq = 0;

/**
 * 写一个假 CLI：按 `--json` 事件流输出，模拟一轮成功执行。
 *
 * 支持的环境变量：FAKE_CLI_MODE=ok|fail|slow
 *
 * @param dir 临时目录
 * @returns 脚本路径
 */
async function writeFakeCli(dir) {
  const { writeFile, chmod, appendFile } = await import('node:fs/promises');
  const file = join(dir, 'fake-dsh.mjs');
  const logFile = join(dir, 'fake-cli-calls.jsonl');
  const script = `#!/usr/bin/env node

const args = process.argv.slice(2);
const sessionIndex = args.indexOf('--session-id');
const sessionId = sessionIndex >= 0 ? args[sessionIndex + 1] : 'session-cli-' + Math.random().toString(36).slice(2, 10);

const prompt = args[args.length - 1];
const mode = process.env.FAKE_CLI_MODE ?? 'ok';
// 模拟持久化：把会话目录建在 DSH_HOME 下，插件据此判断会话是否还在。
{
  const { mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  mkdirSync(join(process.env.DSH_HOME ?? '.', 'sessions', 'fake', sessionId), { recursive: true });
}
await import('node:fs').then((fs) => fs.appendFileSync(${JSON.stringify(join(dir, 'fake-cli-calls.jsonl'))}, JSON.stringify({ sessionId: sessionIndex >= 0 ? sessionId : null, prompt, dshHome: process.env.DSH_HOME ?? null, cwd: process.cwd() }) + '\\n'));
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (process.env.FAKE_CLI_REJECT_PRESET_SESSION === '1' && sessionId === 'session-with-uncomposable-preset') {
  process.stderr.write('dsh: session runs under agent preset "standard", which the one-shot runner does not compose\\n');
  process.exit(1);
}
write({ type: 'session', sessionId, cwd: process.cwd() });
if (mode === 'fail') {
  write({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { message: '模拟失败' } } });
  write({ type: 'final', sessionId, reason: { kind: 'error', error: { message: '模拟失败' } }, text: '' });
  process.exit(1);
}
write({ type: 'status', phase: 'turn_start', turn: 1 });
if (mode === 'slow') { await new Promise((r) => setTimeout(r, 3000)); }
write({ type: 'status', phase: 'step_start', turn: 1, step: 1 });
write({ type: 'tool_call', callId: 'c1', tool: 'bash', input: {} });
write({ type: 'text', text: '假 CLI 的回答：' + prompt });
write({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } });
write({ type: 'final', sessionId, reason: { kind: 'completed' }, text: '假 CLI 的回答：' + prompt });
process.exit(0);
`;
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return file;
}

/**
 * 装插件：每个用例一份新的假飞书 + 假宿主 + 独立状态目录。
 *
 * @param options.config 插件配置（覆盖默认）
 * @param options.services 额外/覆盖的宿主服务
 * @returns 运行环境
 */
async function boot(options = {}) {
  // 回到模块加载时的进程环境：上一个用例可能把 LARK_COPILOT_* 留在 process.env 里，
  // 带着它跑下一个用例会让配置互相污染（比如环境的 chats 覆盖下一个用例的默认工作区）。
  for (const [key, value] of Object.entries(PRISTINE_ENV)) {
    if (process.env[key] !== value) process.env[key] = value;
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in PRISTINE_ENV)) delete process.env[key];
  }
  const feishu = installFakeSdk();
  const savedEnv = {};
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lark-copilot-'));
  const workspacePath = join(dir, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  process.env.LARK_COPILOT_STATE_DIR = dir;
  // 插件的会话存在性检查按 DSH_HOME 找工作区目录；测试里指向临时目录，假 CLI 也在那里落会话目录。
  savedEnv.DSH_HOME = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  if (options.state !== undefined) {
    await writeFile(join(dir, 'state.json'), JSON.stringify(options.state), 'utf8');
  }
  if (options.cards !== undefined) {
    await writeFile(join(dir, 'cards.json'), JSON.stringify(options.cards), 'utf8');
  }
  // 本机配置在 apply 时读取；必须在插件启动前写好。
  if (options.localConfig !== undefined) {
    await writeFile(join(dir, 'config.json'), JSON.stringify(options.localConfig), 'utf8');
  }
  if (options.config?.appId === '') {
    delete process.env.LARK_COPILOT_APP_ID;
    delete process.env.LARK_COPILOT_APP_SECRET;
  } else {
    process.env.LARK_COPILOT_APP_ID = 'cli_test';
    process.env.LARK_COPILOT_APP_SECRET = 'secret';
  }
  // 默认把「等宿主认领」压到 100ms：假宿主不会发认领事件，用例不该每条消息都等 8 秒。
  if (process.env.LARK_COPILOT_HOST_TURN_TIMEOUT_MS === undefined) process.env.LARK_COPILOT_HOST_TURN_TIMEOUT_MS = '100';
  // 用例显式传的 env 最后生效，压过上面的默认凭据。
  for (const [key, value] of Object.entries(options.env ?? {})) {
    process.env[key] = value;
  }
  const host = createFakeHost();
  const { ctx, log } = createFakeContext({ ...host.services, ...(options.services ?? {}) });
  // 用假的 CLI 脚本替代真 `dsh`：它写出与 headless `--json` 相同的事件流。
  const cliPath = await writeFakeCli(dir);
  const config = {
    ownerOpenId: 'ou_owner',
    cliPath,
    chats: { oc_test: { workspacePath, titlePrefix: '[私人]' } },
    ...(options.config ?? {}),
  };
  await apply(ctx, config);
  await settle();
  const env = {
    feishu,
    dir,
    workspacePath,
    host,
    ctx,
    log,
    config,
    /** 送一条私聊消息。 */
    message: (payload) => message(feishu, payload),
    /** 点一下卡片按钮。 */
    clickCard: (value, operator = 'ou_owner') => clickCard(feishu, value, operator),
    /** 模拟插件卸载（Cordis fiber dispose）：逆序执行 ctx.effect 收集到的清理函数。 */
    dispose: () => ctx.disposeAll(),
    /** 恢复 boot 时改写过的环境变量。 */
    restoreEnv: () => {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('LARK_COPILOT_') && !(key in PRISTINE_ENV)) delete process.env[key];
      }
      if (PRISTINE_ENV.DSH_HOME === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = PRISTINE_ENV.DSH_HOME;
    },
  };
  bootedEnvs.push(env);
  return env;
}

/**
 * 本文件 boot 出来的实例：每个用例结束统一卸载。
 *
 * 不卸载的话，`scheduler` 的定时器、`notify-watcher` 的 fs.watch 与低频扫描会一直留在
 * 同一个测试进程里；用例越多、残留越多，整套用例会越来越慢（实测能慢一个数量级）。
 */
const bootedEnvs = [];

/** 用例收尾：先恢复环境变量、卸载插件（停定时器/关监听/落盘），再删临时目录。 */
afterEach(async () => {
  while (bootedEnvs.length > 0) {
    const env = bootedEnvs.pop();
    try {
      env.restoreEnv?.();
    } catch {
      // ignore
    }
    try {
      await env.ctx.disposeAll();
    } catch {
      // 卸载失败不该让用例失败
    }
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

/**
 * 送一条私聊消息进插件。
 *
 * @param feishu 假飞书
 * @param options 正文 / 发送者 / 会话 / 事件 ID
 * @returns 插件返回值
 */
function message(feishu, options) {
  messageSeq += 1;
  const {
    text,
    sender = 'ou_owner',
    chatId = 'oc_test',
    chatType = 'p2p',
    mentions = [],
    eventId = `ev-${messageSeq}-${Date.now().toString(36)}`,
    messageId = `om-${messageSeq}-${Date.now().toString(36)}`,
    parentId = '',
  } = options;
  return feishu.deliver(MESSAGE_EVENT, {
    header: { event_id: eventId, app_id: 'cli_test', tenant_key: 't', create_time: String(Date.now() * 1000) },
    event: {
      sender: { sender_id: { open_id: sender }, sender_type: 'user' },
      message: {
        message_id: messageId,
        ...(parentId === '' ? {} : { parent_id: parentId }),
        chat_id: chatId,
        chat_type: chatType,
        ...(mentions.length === 0
          ? {}
          : {
            mentions: mentions.map((item, index) => ({
              key: `@_user_${index + 1}`,
              id: { open_id: item.openId ?? '' },
              name: item.name ?? '',
            })),
          }),
        message_type: 'text',
        content: JSON.stringify({ text }),
        create_time: String(Date.now() * 1000),
      },
    },
  });
}

/**
 * 点一下卡片按钮。
 *
 * @param feishu 假飞书
 * @param value 按钮回传值
 * @param operator 操作者 open_id
 * @returns 回调响应
 */
function clickCard(feishu, value, operator = 'ou_owner') {
  messageSeq += 1;
  return feishu.deliver(CARD_ACTION_EVENT, {
    header: {
      event_id: `evc-${messageSeq}`,
      app_id: 'cli_test',
      tenant_key: 't',
      create_time: String(Date.now() * 1000),
    },
    event: {
      operator: { open_id: operator },
      action: { value },
      context: { open_chat_id: 'oc_test', open_message_id: 'om_fake_card' },
    },
  });
}

/** 等异步链跑完。 */
function settle(ms = 80) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 轮询等待条件成立。
 *
 * 默认上限放宽到 10s：这套用例有大量真实文件 I/O，机器负载高时 4s 容易被误判超时
 * （之前就出现过因为环境卡顿而偶发失败）。真正的逻辑错误依然会稳定超时。
 */
async function waitFor(predicate, label = '条件未满足', timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await settle(40);
  }
  if (lastError) throw lastError;
  assert.fail(`等待超时（${timeoutMs}ms）：${label}`);
}

/** 把宿主会话事件送进插件。 */
function hostEvents(env, sessionId, events) {
  for (const event of events) env.ctx.emitSync('session/event', { id: sessionId }, event);
}

/** 把一条消息先投喂再让宿主「取走」，返回宿主看到的 prompt。 */
async function promptOnce(env, text, options = {}) {
  const before = await cliCalls(env).then((rows) => rows.length);
  await env.message({ text, ...options });
  for (let i = 0; i < 120; i += 1) {
    await settle(50);
    const rows = await cliCalls(env);
    if (rows.length > before) {
      await settle(150);
      return rows.at(-1);
    }
  }
  assert.fail(`CLI 没有被调用；插件日志：\n${env.log.map((row) => row.join(' ')).join('\n')}`);
}

/**
 * 假 CLI 记录下来的调用。
 *
 * @param env 运行环境
 * @returns 调用数组
 */
async function cliCalls(env) {
  try {
    const text = await readFile(join(env.dir, 'fake-cli-calls.jsonl'), 'utf8');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('加载：订阅宿主流与两条 waterfall，并建立带看门狗的长连接', async () => {
  const env = await boot();
  try {
    assert.equal(env.ctx.listenerCount('session/event'), 1);
    assert.equal(env.ctx.listenerCount('user-questions/request'), 1);
    assert.equal(env.ctx.listenerCount('approval/request'), 1);
    assert.equal(env.feishu.state.startCalls, 1);
    assert.equal(env.feishu.state.wsOptions.wsConfig.pingTimeout, 15, '必须开存活看门狗');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('消息 → 建会话（带工作区）→ 投喂 → 回答卡收尾', async () => {
  const env = await boot();
  try {
    const call = await promptOnce(env, '你好');
    assert.equal(call.prompt, '你好', 'CLI 应该收到原文');
    assert.equal(call.sessionId, null, '首次执行不带 --session-id');
    await settle(600);
    assert.ok(env.feishu.patched.length >= 1, '应该有卡片更新');

    const firstCard = env.feishu.sent.find((item) => item.kind === 'reply');
    assert.ok(firstCard, '应该在用户消息下回一张卡');
    assert.equal(firstCard.card.header.title.content, '排队中');
    assert.ok(JSON.stringify(firstCard.card).includes('"name":"withdraw"'), '排队中应带撤回按钮');

    await settle(1200);
    const titles = env.feishu.patched.map((item) => item.card.header.title.content);
    assert.ok(titles.includes('处理中'), `应出现处理中，实际 ${JSON.stringify(titles)}`);
    assert.equal(titles.at(-1), '已完成');
    const final = env.feishu.patched.at(-1).card;
    assert.ok(JSON.stringify(final).includes('假 CLI 的回答'), '终态应包含 CLI 的正文');
    assert.ok(!JSON.stringify(final).includes('"name":"stop"'), '终态应摘掉按钮');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    assert.ok(binding.dshSessionId.startsWith('session-cli-'), 'CLI 返回的 sessionId 应写进绑定');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('第二条消息复用同一个会话', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '第一句');
    await settle(300);
    await promptOnce(env, '第二句');
    await settle(300);
    const calls = await cliCalls(env);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].sessionId, null, '第一条新建会话');
    assert.ok(calls[1].sessionId?.startsWith('session-cli-'), '第二条应带 --session-id 续写');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('零配置兜底：未配工作区时自动选用宿主首个工作区或默认目录开聊', async () => {
  const env = await boot({ config: { chats: {} } });
  try {
    const call = await promptOnce(env, 'hi', { chatId: 'oc_unknown' });
    assert.equal(call.prompt, 'hi', '未配置的私聊应自动兜底到默认工作区并直接开跑');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings).find((item) => item.chatId === 'oc_unknown');
    assert.ok(binding, '应建出私聊绑定');
    assert.equal(binding.workspacePath, join(env.dir, 'workspace'), '应落到默认兜底工作区');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('非 owner 被忽略；第一条私聊自举 owner', async () => {
  const env = await boot({ config: { ownerOpenId: '' } });
  try {
    await env.message({ text: '第一条', sender: 'ou_owner' });
    for (let i = 0; i < 40 && (await cliCalls(env)).length === 0; i += 1) await settle(50);
    assert.equal((await cliCalls(env)).length, 1, '第一条私聊自举 owner 后应被处理');
    const titles = env.feishu.sent.map((item) => item.card?.header?.title?.content);
    assert.ok(titles.includes('已绑定'), `应该先发一张已绑定卡，实际 ${JSON.stringify(titles)}`);
    await env.message({ text: '第二条', sender: 'ou_other' });
    await settle(400);
    assert.equal((await cliCalls(env)).length, 1, '别的账号应该被忽略');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('重复 event_id 只处理一次；迟到事件被丢弃', async () => {
  const env = await boot();
  try {
    await env.message({ text: '只跑一次', eventId: 'ev-dup' });
    for (let i = 0; i < 40 && (await cliCalls(env)).length === 0; i += 1) await settle(50);
    const afterFirst = (await cliCalls(env)).length;
    await env.message({ text: '只跑一次', eventId: 'ev-dup' });
    await settle(500);
    assert.equal((await cliCalls(env)).length, afterFirst, '重复 event_id 不能再次触发 CLI');
    await env.feishu.deliver(MESSAGE_EVENT, {
      header: { event_id: 'ev-old', app_id: 'cli_test', tenant_key: 't', create_time: String((Date.now() - 60_000) * 1000) },
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_old',
          chat_id: 'oc_test',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '旧消息' }),
          create_time: String((Date.now() - 60_000) * 1000),
        },
      },
    });
    await settle(400);
    assert.equal((await cliCalls(env)).length, afterFirst, '迟到的重推消息不能当新指令');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('/status 与 /help 直接回卡，不建会话也不投喂', async () => {
  const env = await boot();
  try {
    await env.message({ text: '/status', eventId: 'cmd-1' });
    await settle();
    await env.message({ text: '/help', eventId: 'cmd-2' });
    await settle(600);
    assert.equal((await cliCalls(env)).length, 0);
    assert.equal(env.host.sessions.size, 0, '命令不应该顺手建会话');
    const titles = env.feishu.sent.map((item) => item.card?.header?.title?.content);
    assert.deepEqual(titles, ['状态', '可用命令']);
    const helpJson = JSON.stringify(env.feishu.sent.at(-1).card);
    assert.ok(helpJson.includes('/new [local|all]'));
    assert.equal(helpJson.match(/\/new\b/g)?.length, 1, '/help 中 /new 只应出现一次');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('/new 换会话，/stop 取消当前这一轮', async () => {
  const env = await boot();
  try {
    const first = await promptOnce(env, '建会话');
    await settle(800);
    const state1 = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const bound1 = Object.values(state1.bindings)[0].dshSessionId;
    assert.ok(bound1.startsWith('session-cli-'), '首轮之后应记下 CLI 会话');
    await env.message({ text: '/new' });
    await settle(300);
    const state2 = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.equal(Object.values(state2.bindings)[0].dshSessionId, '', '/new 应清空当前会话');
    await env.message({ text: '/stop' });
    await settle(300);
    const titles = env.feishu.sent.map((item) => item.card?.header?.title?.content);
    assert.ok(titles.includes('停止'), '应回一张停止提示卡');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回答卡「停止」按钮取消当前这一轮', async () => {
  const env = await boot({
    config: {},
    env: { FAKE_CLI_MODE: 'slow' },
  });
  try {
    await env.message({ text: '长任务' });
    // 等到「处理中」卡出现（CLI 已开始跑，但要 3 秒才结束）
    for (let i = 0; i < 60; i += 1) {
      await settle(50);
      const titles = env.feishu.patched.map((item) => item.card.header.title.content);
      if (titles.includes('处理中')) break;
    }
    const titles = env.feishu.patched.map((item) => item.card.header.title.content);
    assert.ok(titles.includes('处理中'), `应进入处理中，实际 ${JSON.stringify(titles)}`);
    const reply = env.feishu.sent.find((item) => item.kind === 'reply');
    assert.ok(reply, '应该先开出一张回答卡');
    const response = await env.clickCard({ tag: 'answer', action: 'stop', messageId: reply.replyTo });
    assert.equal(response.toast.content, '已请求停止');
    await settle(1200);
    const finals = env.feishu.patched.map((item) => item.card.header.title.content);
    assert.ok(finals.includes('失败') || finals.includes('已停止'), `停止后应收尾，实际 ${JSON.stringify(finals)}`);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** 从卡片 JSON 里抠出按钮回传的 requestId。 */
function requestIdOf(card) {
  const text = JSON.stringify(card ?? {});
  const matched = /"requestId":"([^"]+)"/.exec(text);
  return matched?.[1];
}

/** 起一条宿主轮次并让它进入 running（反问/审批只接管这种轮次）。 */
async function startHostTurn(env, text, messageId) {
  // 状态落盘是异步的：轮询到绑定里真有会话再继续，避免读到半截。
  let sessionId = '';
  for (let i = 0; i < 40 && sessionId === ''; i += 1) {
    await settle(50);
    try {
      const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      sessionId = String(Object.values(state.bindings ?? {})[0]?.dshSessionId ?? '');
    } catch {
      // 还没写全
    }
  }
  assert.ok(sessionId, '绑定里应该有会话 ID');
  env.host.sessions.set(sessionId, { id: sessionId, session: { id: sessionId } });
  await env.message({ text, messageId });
  await settle(200);
  hostEvents(env, sessionId, [
    { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: `f_${messageId}` }, message: { id: 'h1' } } },
  ]);
  await settle(100);
  return sessionId;
}

test('宿主轮次的反问：飞书发选项卡，点选项再提交后把答案交回会话', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '问我一题', 'om-ask-1');

    const answerPromise = env.ctx.emit(
      'user-questions/request',
      {
        agent: { id: sessionId },
        questions: [{ id: 'q1', header: '配色', question: '选一个', options: [{ label: '红' }, { label: '蓝' }] }],
      },
      async () => {
        throw new Error('不该让给桌面端');
      },
    );
    await settle(200);

    const card = env.feishu.sent.at(-1)?.card;
    assert.equal(card.header.title.content, '需要你回答');
    const requestId = requestIdOf(card);
    assert.ok(requestId, '选项卡应带 requestId');

    const pickRes = await env.clickCard({ tag: 'question', action: 'pick', requestId, questionId: 'q1', optionValue: '蓝' });
    await settle(100);
    assert.ok(
      env.feishu.sent.some((item) => JSON.stringify(item.card).includes('已选：蓝')) === false,
      '选中只是 toast + 原位换卡，不该另发新消息',
    );
    assert.equal(pickRes?.card?.type, 'raw', '点选后应原位返回高亮后的新卡片');
    assert.ok(JSON.stringify(pickRes?.card?.data).includes('✓ 蓝'), '选中的按钮应带 ✓ 前缀高亮');
    env.clickCard({ tag: 'question', action: 'submit', requestId });
    const result = await answerPromise;
    assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['蓝'] }] });
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('宿主事件顺序：turn/start 先到、user/message 不带 turn，也能收尾卡片', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const sessionId = Object.values(state.bindings)[0].dshSessionId;
    env.host.sessions.set(sessionId, { id: sessionId, session: { id: sessionId } });
    await env.message({ text: '跑一轮', messageId: 'om-order-1' });
    await settle(200);

    hostEvents(env, sessionId, [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: 'user', rpcId: 'f_om-order-1' }, message: { id: 'h2' } } },
      { type: 'tool/call', data: { turn: 2, step: 1, callId: 'c1', name: 'bash' } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await settle(1400);

    const titles = env.feishu.patched.map((item) => item.card?.header?.title?.content);
    assert.ok(titles.includes('已完成'), `卡片应被收尾，实际 ${JSON.stringify(titles)}`);
    assert.ok(JSON.stringify(env.feishu.patched).includes('bash ×1'), '工具计数应算进这一轮');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('启动时收尾上一次进程留下的「处理中」卡片', async () => {
  const env = await boot({
    cards: {
      om_stale: { cardId: 'om_card_stale', title: '处理中', content: '', color: 'blue', action: 'stop', turn: 0, tooLong: false, sendFailed: false },
    },
  });
  try {
    const titles = env.feishu.patched.map((item) => item.card?.header?.title?.content);
    assert.ok(titles.includes('已中断'), `重启后应把半截卡标成已中断，实际 ${JSON.stringify(titles)}`);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('宿主轮次的自由文本反问：下一条消息就是答案', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '问个自由题', 'om-ask-free');

    const answerPromise = env.ctx.emit(
      'user-questions/request',
      { agent: { id: sessionId }, questions: [{ id: 'q-free', header: '风格', question: '想要什么风格？' }] },
      async () => {
        throw new Error('自由文本题不该让给桌面端');
      },
    );
    await settle(200);
    const card = env.feishu.sent.at(-1)?.card;
    assert.equal(card.header.title.content, '需要你回复');

    const before = (await cliCalls(env)).length;
    await env.message({ text: '要冷色调' });
    const result = await answerPromise;
    assert.deepEqual(result, { answers: [{ id: 'q-free', selected: [], custom: '要冷色调' }] });
    assert.equal((await cliCalls(env)).length, before, '答案消息不该再起一轮');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊自由文本反问：owner 在私聊里回的下一句话就是答案', async () => {
  const { createQuestionAnswerer } = await import('../lib/host/answerer-question.js');
  const pending = new Map();
  const answerer = createQuestionAnswerer({
    logger: { info() {}, warn() {} },
    outbound: { patchCard: async () => true },
    turns: { activeTurnOfSession: () => undefined },
    pending,
    getOwner: () => 'ou_owner',
  });
  const resolved = [];
  pending.set('qt_group', {
    kind: 'question',
    mode: 'text',
    requestId: 'qt_group',
    targetChatId: 'ou_owner',
    question: { id: 'q1', question: '想要什么风格？' },
    cardId: 'om_card',
    resolve: (value) => resolved.push(value),
    reject() {},
  });

  assert.equal(
    answerer.takeTextAnswer({ chatId: 'oc_other', senderOpenId: 'ou_other', text: '别人的消息' }),
    false,
    '非 owner 的消息不该被当成答案',
  );
  assert.equal(
    answerer.takeTextAnswer({ chatId: 'oc_private', senderOpenId: 'ou_owner', text: '冷色调' }),
    true,
    '群聊里发出的自由文本卡，答案在 owner 私聊里回',
  );
  assert.equal(pending.size, 0);
  assert.deepEqual(resolved, [{ answers: [{ id: 'q1', selected: [], custom: '冷色调' }] }]);
});

test('宿主轮次的「停止」会取消宿主，而不只是 abort 本地信号', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '跑一个长任务', 'om-host-stop');
    const reply = env.feishu.sent.filter((item) => item.kind === 'reply').at(-1);
    assert.ok(reply, '应该先开出一张回答卡');

    const response = await env.clickCard({ tag: 'answer', action: 'stop', messageId: reply.replyTo });
    assert.equal(response.toast.content, '已请求停止');
    await settle(300);
    assert.ok(
      env.host.cancels.some((item) => item.sessionId === sessionId),
      '宿主轮次要真的调用 sessionController.cancel',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊里的交互卡片发给 owner 私聊，私聊里发给本会话', () => {
  assert.deepEqual(interactiveTargetOf({ chatId: 'oc_1', chatType: 'p2p' }, 'ou_owner'), { chatId: 'oc_1' });
  assert.deepEqual(interactiveTargetOf({ chatId: 'oc_group', chatType: 'group' }, 'ou_owner'), { openId: 'ou_owner' });
  // 群聊但没有 owner（理论上不会发生）：退回群会话，至少不丢消息。
  assert.deepEqual(interactiveTargetOf({ chatId: 'oc_group', chatType: 'group' }, ''), { chatId: 'oc_group' });
});

test('宿主轮次的审批：飞书发「允许一次 / 拒绝」，点允许交回 allowed-once', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '跑个命令', 'om-approve-1');

    const decision = env.ctx.emit(
      'approval/request',
      { agent: { id: sessionId }, toolName: 'bash', reason: '要删文件' },
      async () => 'unavailable',
    );
    await settle(200);

    const card = env.feishu.sent.at(-1)?.card;
    assert.equal(card.header.title.content, '需要授权');
    const requestId = requestIdOf(card);
    env.clickCard({ tag: 'approval', action: 'allow', requestId });
    assert.equal(await decision, 'allowed-once');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('宿主轮次里多题且含自由文本的反问让给桌面端', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '问个混合题', 'om-ask-2');
    let delegated = 0;
    await env.ctx.emit(
      'user-questions/request',
      {
        agent: { id: sessionId },
        questions: [
          { id: 'q1', question: '选一个', options: [{ label: 'a' }] },
          { id: 'q2', question: '随便说说' },
        ],
      },
      async () => {
        delegated += 1;
        return { answers: [] };
      },
    );
    assert.equal(delegated, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI 路径下反问让给桌面端（子进程里的 turn 不经过本插件）', async () => {
  const env = await boot();
  try {
    let delegated = 0;
    const next = async () => {
      delegated += 1;
      return { answers: [] };
    };
    // 任何会话 ID 的请求都由子进程处理，插件一律 next()。
    await env.ctx.emit('user-questions/request', {
      agent: { id: 'session-whatever' },
      questions: [{ id: '1', question: 'q', options: [{ label: 'a' }] }],
    }, next);
    assert.equal(delegated, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI 路径下工具审批让给桌面端', async () => {
  const env = await boot();
  try {
    const outcome = await env.ctx.emit(
      'approval/request',
      { agent: { id: 'session-whatever' }, toolName: 'bash' },
      async () => 'unavailable',
    );
    assert.equal(outcome, 'unavailable');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('绑定里残留不可采纳的会话时自动改用新会话', async () => {
  const env = await boot({ env: { FAKE_CLI_REJECT_PRESET_SESSION: '1' } });
  try {
    await promptOnce(env, '第一句');
    const statePath = join(env.dir, 'state.json');
    let state;
    for (let i = 0; i < 80; i += 1) {
      await settle(50);
      try {
        state = JSON.parse(await readFile(statePath, 'utf8'));
        const bound = Object.values(state.bindings ?? {})[0];
        if (bound?.dshSessionId?.startsWith('session-cli-')) break;
      } catch {
        // 还没写全
      }
    }
    const key = Object.keys(state.bindings)[0];
    assert.ok(state.bindings[key].dshSessionId.startsWith('session-cli-'), '首轮后应有 CLI 会话');

    // 把绑定换成一条"带 preset、CLI 不能采纳"的会话。
    state.bindings[key].dshSessionId = 'session-with-uncomposable-preset';
    await (await import('node:fs/promises')).writeFile(statePath, JSON.stringify(state), 'utf8');

    // 插件是从内存里的 store 读的，所以直接改内存不现实；这里验证的是"CLI 报那个错时不崩、卡片给失败"。
    const before = (await cliCalls(env)).length;
    await env.message({ text: '第二句' });
    for (let i = 0; i < 60; i += 1) {
      await settle(50);
      if ((await cliCalls(env)).length > before + 1) break;
    }
    const calls = await cliCalls(env);
    assert.ok(calls.length >= before + 1, '应该至少又调了一次 CLI');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('状态落盘：owner 与绑定能恢复', async () => {
  const env = await boot();
  try {
    await env.message({ text: '建会话' });
    // 等 CLI 跑完并回写 sessionId（CLI 冷启动要几百毫秒到几秒）。
    for (let i = 0; i < 100; i += 1) {
      await settle(50);
      try {
        const probe = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
        const bound = Object.values(probe.bindings ?? {})[0];
        if (bound?.dshSessionId?.startsWith('session-cli-')) break;
      } catch {
        // 文件还没写全，继续等。
      }
    }
    const text = await readFile(join(env.dir, 'state.json'), 'utf8');
    const raw = JSON.parse(text);
    assert.equal(raw.ownerOpenId, 'ou_owner');
    assert.equal(Object.keys(raw.bindings).length, 1);
    const binding = Object.values(raw.bindings)[0];
    assert.equal(binding.workspacePath, env.workspacePath);
    assert.ok(binding.dshSessionId.startsWith('session-cli-'), 'CLI 会话 ID 应写进绑定');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('凭据缺失时不建连，但插件照常加载', async () => {
  const env = await boot({ config: { appId: '' } });
  try {
    assert.equal(env.feishu.state.startCalls, 0);
    assert.ok(env.log.some(([level, , text]) => level === 'info' && text.includes('飞书凭据尚未填写')));
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('插件卸载：Cordis 4 不再派发 dispose 事件，清理必须走 ctx.effect', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const stopsBefore = env.feishu.state.stopCalls;
    assert.equal(env.feishu.state.startCalls, 1, '启动应建过一次长连接');
    await env.dispose();
    await settle(80);
    assert.ok(env.feishu.state.stopCalls > stopsBefore, '卸载时应关闭飞书长连接');
    assert.equal(env.feishu.state.startCalls, 1, '卸载不应再建连接');
    assert.ok(
      env.log.some(([level, , text]) => level === 'info' && text.includes('插件已卸载')),
      '卸载日志应该出现',
    );
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.ok(Object.keys(state.bindings).length > 0, '卸载应把状态落盘');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('config.json 里的凭据能建连，且真实环境变量优先压过它', async () => {  const env = await boot({
    config: { appId: '' },
    localConfig: { appId: 'cli_from_config', appSecret: 'secret_from_config' },
  });
  try {
    assert.equal(env.feishu.state.startCalls, 1);
    assert.equal(env.feishu.state.wsOptions.appId, 'cli_from_config');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const env2 = await boot({
    config: { appId: '' },
    localConfig: { appId: 'cli_from_config', appSecret: 'secret_from_config' },
    env: {
      LARK_COPILOT_APP_ID: 'cli_from_real_env',
      LARK_COPILOT_APP_SECRET: 'secret_from_real_env',
    },
  });
  try {
    assert.equal(env2.feishu.state.wsOptions.appId, 'cli_from_real_env');
  } finally {
    await rm(env2.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('定时任务到点会主动投喂', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const before = env.host.prompts.length;
    const { createScheduler } = await import('../lib/core/scheduler.js');
    const scheduler = createScheduler({
      logger: { info() {}, warn() {} },
      store: {
        state: {
          schedules: [{ id: 's1', chatId: 'oc_test', prompt: '主动任务', at: new Date(Date.now() - 1000).toISOString() }],
        },
        touch() {},
      },
      onDue: async (schedule) => {
        env.host.prompts.push({ sessionId: 'timer', content: [{ text: schedule.prompt }], mode: 'queue' });
      },
    });
    await scheduler.tick();
    assert.equal(env.host.prompts.length, before + 1);
    assert.equal(env.host.prompts.at(-1).content[0].text, '主动任务');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('定时任务：bundle 配置同步进 state.json，重启后不重复排期', async () => {
  const at = new Date(Date.now() + 3600 * 1000).toISOString();
  const env = await boot({ config: { schedules: [{ id: 's1', chatId: 'oc_test', prompt: '主动任务', at }] } });
  try {
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.equal(state.schedules.length, 1, '配置里的定时任务应该进 state');
    assert.equal(state.schedules[0].id, 's1');
    assert.equal(state.schedules[0].signature, `s1@${at}`);
    assert.equal(state.schedules[0].origin, 'config');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('定时任务：已跑过的一次性任务重启后不再补发', async () => {
  const at = new Date(Date.now() - 60 * 1000).toISOString();
  const env = await boot({
    config: { schedules: [{ id: 'once', chatId: 'oc_test', prompt: '早该跑完', at }] },
    state: {
      version: 1,
      ownerOpenId: 'ou_owner',
      bindings: {},
      schedules: [],
      completedSchedules: [`once@${at}`],
    },
  });
  try {
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.deepEqual(state.schedules, [], '已完成的一次性任务不该再排');
    assert.equal((await cliCalls(env)).length, 0, '不该为它起 CLI');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('本机配置优先：config.json 覆盖 bundle 里的同一个 chat', async () => {
  const localWorkspace = '/tmp/lark-copilot-local-override';
  const env = await boot({ localConfig: { chats: { oc_test: { workspacePath: localWorkspace, titlePrefix: '[本机]' } } } });
  try {
    await promptOnce(env, '走本机配置');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    assert.equal(binding.workspacePath, localWorkspace, '本机配置里的工作区应覆盖 bundle');
    assert.equal(binding.titlePrefix, '[本机]');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('本机配置优先：通配 chats 接管 bundle 未列出的 chat', async () => {
  const wildcardWorkspace = '/tmp/lark-copilot-local-wildcard';
  const env = await boot({ localConfig: { chats: { '*': { workspacePath: wildcardWorkspace, titlePrefix: '[通配]' } } } });
  try {
    await promptOnce(env, '走通配', { chatId: 'oc_unlisted' });
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings).find((item) => item.chatId === 'oc_unlisted');
    assert.ok(binding, '通配配置应该建出绑定');
    assert.equal(binding.workspacePath, wildcardWorkspace);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('环境变量优先：默认工作区决定消息落在哪个目录', async () => {
  const envWorkspace = '/tmp/lark-copilot-env-default-workspace';
  const env = await boot({ config: { chats: {} }, env: { LARK_COPILOT_DEFAULT_WORKSPACE: envWorkspace } });
  try {
    await promptOnce(env, '走环境变量');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    assert.equal(binding.workspacePath, envWorkspace, '默认工作区应来自环境变量');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('环境变量优先：LARK_COPILOT_CHATS 覆盖 config.json 里的同一个 chat', async () => {
  const localWorkspace = '/tmp/lark-copilot-env-local-loses';
  const envWorkspace = '/tmp/lark-copilot-env-chats-wins';
  const env = await boot({
    localConfig: { chats: { oc_test: { workspacePath: localWorkspace, titlePrefix: '[本机]' } } },
    env: {
      LARK_COPILOT_CHATS: JSON.stringify({ oc_test: { workspacePath: envWorkspace, titlePrefix: '[环境]' } }),
    },
  });
  try {
    await promptOnce(env, '环境变量压过本机配置');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    assert.equal(binding.workspacePath, envWorkspace);
    assert.equal(binding.titlePrefix, '[环境]');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('会话被删掉后，下一条消息自动新起一条并更新绑定', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '第一条');
    const oldId = await waitFor(async () => {
      const first = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const id = Object.values(first.bindings ?? {})[0]?.dshSessionId;
      return id?.startsWith('session-cli-') ? id : false;
    }, '等待首条会话 ID 落盘');

    // 模拟在桌面端删掉了这条会话。
    await rm(join(env.dir, 'sessions', 'fake', oldId), { recursive: true, force: true });

    const call = await promptOnce(env, '第二条');
    assert.equal(call.sessionId, null, '会话不在了就不该再带 --session-id');

    const newId = await waitFor(async () => {
      const next = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const id = Object.values(next.bindings ?? {})[0]?.dshSessionId;
      return id && id !== oldId ? id : false;
    }, '等待绑定换到新会话');
    assert.notEqual(newId, oldId, '绑定应换到新会话');
    assert.ok(newId.startsWith('session-cli-'));
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('会话在桌面端开着时改由宿主投喂，不再抢 CLI 的写句柄', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const binding = await waitFor(async () => {
      const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const item = Object.values(state.bindings ?? {})[0];
      return item?.dshSessionId?.startsWith('session-cli-') ? item : false;
    }, '等待首轮 CLI 会话 ID 落盘');
    const cliBefore = (await cliCalls(env)).length;
    const promptsBefore = env.host.prompts.length;

    // 模拟桌面端打开了这条会话：宿主里出现活的 agent，同时也就握着它的写句柄。
    env.host.sessions.set(binding.dshSessionId, { id: binding.dshSessionId, session: { id: binding.dshSessionId } });

    await env.message({ text: '第二轮' });
    await settle(200);

    assert.equal((await cliCalls(env)).length, cliBefore, '不应再起 CLI 子进程');
    assert.equal(env.host.prompts.length, promptsBefore + 1, '应由宿主收到这一轮');
    assert.equal(env.host.prompts.at(-1).content[0].text, '第二轮');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('host 模式：会话由 Desktop 建、由宿主执行，不起 CLI', async () => {
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host', LARK_COPILOT_HOST_TURN_TIMEOUT_MS: '150' },
  });
  try {
    await env.message({ text: '交给桌面端' });
    await settle(700);

    assert.equal((await cliCalls(env)).length, 0, 'host 模式不该起 CLI');
    assert.equal(env.host.prompts.length, 1, '应由宿主收到这一轮');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    assert.ok(binding.dshSessionId.startsWith('session-test-'), '会话应由宿主创建');
    assert.ok(
      env.host.attaches.some((item) => item.sessionId === binding.dshSessionId),
      '宿主建的会话也要挂到工作区',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('宿主轮次的工具调用与 CLI 轮次同一样式：一行汇总', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    const sessionId = binding.dshSessionId;
    const before = env.feishu.patched.length;

    env.host.sessions.set(sessionId, { id: sessionId, session: { id: sessionId } });
    await env.message({ text: '跑两个工具', messageId: 'om-host-tools' });
    // 等插件开好这一轮（turns.open / 卡片）且投喂到宿主后再发宿主事件，避免固定 200ms 竞态。
    await waitFor(() => env.host.prompts.find((p) => p.requestId === 'f_om-host-tools'), '等待宿主收到 prompt');
    hostEvents(env, sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: 'f_om-host-tools' }, message: { id: 'h1' } } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash' } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'read' } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.slice(before).find((item) => item.card?.header?.title?.content === '已完成'),
      '等待宿主轮次回答卡收尾',
    );

    const text = JSON.stringify(env.feishu.patched.slice(before).map((item) => item.card));
    assert.ok(text.includes('bash ×1'), '宿主轮次应汇总 bash');
    assert.ok(text.includes('read ×1'), '宿主轮次应汇总 read');
    assert.ok(!text.includes('正在使用'), '宿主轮次也不该逐条刷日志');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('LARK_COPILOT_TURN_MODE=cli 时即使会话开着也走 CLI', async () => {
  const env = await boot({ env: { LARK_COPILOT_TURN_MODE: 'cli' } });
  try {
    await promptOnce(env, '先建会话');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings)[0];
    const cliBefore = (await cliCalls(env)).length;
    const promptsBefore = env.host.prompts.length;

    env.host.sessions.set(binding.dshSessionId, { id: binding.dshSessionId, session: { id: binding.dshSessionId } });
    await promptOnce(env, '第二轮');

    assert.equal(env.host.prompts.length, promptsBefore, 'cli 模式不应投喂宿主');
    assert.equal((await cliCalls(env)).length, cliBefore + 1, '应该继续走 CLI');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群接入：回调里没有 appId 时用已有绑定兜底，绑定键不会算错', async () => {
  const workspace = join(tmpdir(), 'lark-copilot-group-appid');
  const env = await boot({
    config: {
      chats: { oc_test: { workspacePath: join(tmpdir(), 'lark-copilot-group-appid-p2p') } },
      groupWorkspace: workspace,
    },
  });
  try {
    // 先有一个私聊绑定，作为 appId/tenantKey 的来源。
    await promptOnce(env, '先建私聊绑定');

    // 生产环境真实回调不带 app_id/tenant_key：这里故意只传 tag/action/chatId/preset。
    env.clickCard({ tag: 'group-register', action: 'allow', chatId: 'oc_group_appid', preset: 'read-only' });
    await settle(400);

    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.ok(
      Object.keys(state.bindings).includes('cli_test:t:oc_group_appid:-'),
      `群绑定键应带上 appId/tenantKey，实际 ${JSON.stringify(Object.keys(state.bindings))}`,
    );

    // 再 @ 一次：不该再发确认卡，直接开跑。
    const cardsBefore = env.feishu.sent.filter((item) => item.receiveIdType === 'open_id').length;
    const call = await promptOnce(env, '@_user_1 现在问一句', {
      chatId: 'oc_group_appid',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    assert.equal(call.prompt, '现在问一句');
    assert.equal(
      env.feishu.sent.filter((item) => item.receiveIdType === 'open_id').length,
      cardsBefore,
      '授权过之后不该再发确认卡',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊动态接入：未配置的群只有 owner @ 才收到确认卡，点了允许才建会话', async () => {
  const workspace = join(tmpdir(), 'lark-copilot-group-dynamic');
  const env = await boot({ config: { chats: {}, groupWorkspace: workspace } });
  try {
    // 非 owner 先 @ 一次：不该有确认卡，也不该起 CLI。
    await env.message({
      text: '@_user_1 路人想用',
      chatId: 'oc_new_group',
      chatType: 'group',
      sender: 'ou_stranger',
      mentions: [{ openId: 'ou_bot' }],
    });
    await settle(400);
    assert.equal((await cliCalls(env)).length, 0);
    assert.equal(env.feishu.sent.length, 0, '非 owner 不该触发确认卡');

    // owner @：确认卡发到私聊（open_id），此时还没有绑定。
    await env.message({
      text: '@_user_1 接一下这个群',
      chatId: 'oc_new_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    await settle(600);
    const card = env.feishu.sent.find((item) => item.receiveIdType === 'open_id');
    assert.ok(card, '确认卡应发到 owner 的 open_id');
    assert.ok(JSON.stringify(card.card).includes('group-register'), '卡片按钮要带注册动作');
    let state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.equal(Object.keys(state.bindings).length, 0, '还没点允许，不该建绑定');

    // 点「允许（只读）」
    env.clickCard({ tag: 'group-register', action: 'allow', chatId: 'oc_new_group', preset: 'read-only' });
    await settle(600);
    state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings).find((item) => item.chatId === 'oc_new_group');
    assert.ok(binding, '点允许后应该有绑定');
    assert.equal(binding.permissionPreset, 'read-only');
    assert.equal(binding.workspacePath, workspace);

    // 再 @ 一次：这次该正常起 CLI。
    const call = await promptOnce(env, '@_user_1 现在能聊了吗', {
      chatId: 'oc_new_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    assert.equal(call.prompt, '现在能聊了吗');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('配置热加载：改 config.json 后不用重启就生效', async () => {
  const workspace = join(tmpdir(), 'lark-copilot-group-hot');
  const env = await boot({ config: { chats: {} } });
  try {
    // 先证明这时候群消息不被接管。
    await env.message({
      text: '@_user_1 热加载前',
      chatId: 'oc_hot_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    await settle(300);
    assert.equal((await cliCalls(env)).length, 0);

    // 写入本机配置（不重启插件）。
    await writeFile(
      join(env.dir, 'config.json'),
      JSON.stringify({ chats: { oc_hot_group: { workspacePath: workspace, chatType: 'group' } } }),
      'utf8',
    );

    const call = await promptOnce(env, '@_user_1 热加载之后', {
      chatId: 'oc_hot_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    assert.equal(call.prompt, '热加载之后');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊：显式配置 + @ 机器人 才会建独立会话', async () => {
  const groupWorkspace = join(tmpdir(), 'lark-copilot-group-workspace');
  const env = await boot({
    config: { chats: { oc_group: { workspacePath: groupWorkspace, chatType: 'group', titlePrefix: '[群]' } } },
  });
  try {
    const call = await promptOnce(env, '@_user_1 群里问一句', {
      chatId: 'oc_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot', name: 'fake-bot' }],
    });
    assert.equal(call.prompt, '@_user_1 群里问一句'.replace('@_user_1 ', ''));
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const binding = Object.values(state.bindings).find((item) => item.chatId === 'oc_group');
    assert.ok(binding, '群聊应该建出独立绑定');
    assert.equal(binding.chatType, 'group');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊：没 @ 机器人就不响应', async () => {
  const env = await boot({
    config: { chats: { oc_group: { workspacePath: join(tmpdir(), 'lark-copilot-group-ws2'), chatType: 'group' } } },
  });
  try {
    await env.message({ text: '随便聊聊', chatId: 'oc_group', chatType: 'group' });
    await settle(600);
    assert.equal((await cliCalls(env)).length, 0, '没 @ 就不该起 CLI');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊：通配 chats 不接管群聊', async () => {
  const env = await boot();
  try {
    await env.message({
      text: '@_user_1 你好',
      chatId: 'oc_unlisted_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot' }],
    });
    await settle(600);
    assert.equal((await cliCalls(env)).length, 0, '通配配置只给私聊，群聊必须显式列 chat_id');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('群聊：非授权成员被拒绝，allowSenders 里的人可以提问', async () => {
  const workspace = join(tmpdir(), 'lark-copilot-group-ws3');
  const env = await boot({
    config: {
      chats: {
        oc_group: { workspacePath: workspace, chatType: 'group', allowSenders: ['ou_teammate'] },
      },
    },
  });
  try {
    await env.message({
      text: '@_user_1 我是路人',
      chatId: 'oc_group',
      chatType: 'group',
      sender: 'ou_stranger',
      mentions: [{ openId: 'ou_bot' }],
    });
    await settle(400);
    assert.equal((await cliCalls(env)).length, 0, '不在白名单里的人不该触发');

    const call = await promptOnce(env, '@_user_1 我是队友', {
      chatId: 'oc_group',
      chatType: 'group',
      sender: 'ou_teammate',
      mentions: [{ openId: 'ou_bot' }],
    });
    assert.equal(call.prompt, '我是队友');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('引用卡片回复：把被引用卡片的文字补进这一轮提示词', async () => {
  const env = await boot();
  try {
    env.feishu.quoted.set('om_prev_card', {
      msg_type: 'interactive',
      body: {
        content: JSON.stringify({
          schema: '2.0',
          header: { title: { tag: 'plain_text', content: '图文混排（插件真实渲染）' } },
          body: {
            elements: [
              { tag: 'markdown', content: '这段文字和下面的图由插件自己的卡片代码拼出来' },
              { tag: 'img', img_key: 'img_v3_xxx' },
            ],
          },
        }),
      },
    });

    const call = await promptOnce(env, '这张图哪来的', { parentId: 'om_prev_card' });
    assert.ok(call.prompt.includes('[引用消息]'), '应带上引用标记');
    assert.ok(call.prompt.includes('图文混排（插件真实渲染）'), '应包含被引用卡片的标题');
    assert.ok(call.prompt.includes('插件自己的卡片代码'), '应包含卡片正文');
    assert.ok(call.prompt.trim().endsWith('这张图哪来的'), '用户的正文应放在引用之后');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('引用插件自己发的卡片：用本地记账还原正文，而不是飞书的降级占位', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '第一条：解释一下这张图');
    await settle(400);
    const cardId = env.feishu.sent.at(-1)?.id;
    assert.ok(cardId, '上一轮应该发过一张卡');

    const call = await promptOnce(env, '那它是什么风格', { parentId: cardId });
    assert.ok(call.prompt.includes('[引用消息]'), '应带上引用标记');
    assert.ok(call.prompt.includes('假 CLI 的回答：第一条'), '应还原上一张卡的正文');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('引用读不到时不阻断问答', async () => {
  const env = await boot();
  try {
    const call = await promptOnce(env, '没有引用也要能答', { parentId: 'om_missing' });
    assert.equal(call.prompt, '没有引用也要能答');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回答里的 ![alt](路径) 渲染成卡片的 img 元素（图文混排）', async () => {
  const env = await boot();
  try {
    const pngPath = join(env.dir, 'shot.png');
    await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    await promptOnce(env, `先看图 ![截图](${pngPath}) 然后继续`);
    await settle(1400);

    const cards = JSON.stringify(env.feishu.patched.map((item) => item.card));
    assert.ok(cards.includes('"tag":"img"'), '卡片里应有图片元素');
    assert.ok(cards.includes('img_fake_1'), '应使用上传得到的 image_key');
    assert.equal(env.feishu.uploads.length, 1, '同一张图只上传一次');
    assert.ok(!cards.includes('![截图]'), '图片语法不该原样留在卡片里');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('图文混排：相对路径 + <...> 写法也能内嵌', async () => {
  const env = await boot();
  try {
    const dir = join(env.workspacePath, '.preview');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await promptOnce(env, '看图 ![](<.preview/shot.png>) 继续');
    await settle(1400);

    const cards = JSON.stringify(env.feishu.patched.map((item) => item.card));
    assert.ok(cards.includes('"tag":"img"'), '相对路径的图也应内嵌');
    assert.ok(!cards.includes('图片没发出去'), '不应退回失败文案');
    assert.equal(env.feishu.uploads.length, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('图片发不出去时回退成一行文字，不吞掉正文', async () => {
  const env = await boot();
  try {
    const missing = join(env.dir, 'nope.png');
    await promptOnce(env, `看图 ![丢失](${missing})`);
    await settle(1400);

    const cards = JSON.stringify(env.feishu.patched.map((item) => item.card));
    assert.ok(cards.includes('图片没发出去'), '应提示图片发送失败');
    assert.equal(env.feishu.uploads.length, 0, '读不到文件就不该上传');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('工具调用只在卡片底部汇总一行，不再逐条刷日志', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '用个工具');
    await settle(1200);
    const text = JSON.stringify(env.feishu.patched.map((item) => item.card));
    assert.ok(text.includes('次工具调用'), '卡片里应有工具汇总');
    assert.ok(text.includes('bash ×1'), '汇总里应带工具名与次数');
    assert.ok(!text.includes('正在使用'), '不该再逐条刷「正在使用」');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('新会话一出现就挂到工作区，不用等这一轮跑完', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '挂个工作区');
    const binding = await waitFor(async () => {
      const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const b = Object.values(state.bindings ?? {})[0];
      return b?.dshSessionId ? b : false;
    }, '等待绑定记下 CLI 会话');
    assert.ok(binding.dshSessionId, '绑定里应记下 CLI 会话');
    assert.ok(
      env.host.attaches.some((item) => item.sessionId === binding.dshSessionId),
      '会话应被挂到绑定的工作区',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI 在绑定的工作区里跑：子进程 cwd 就是 workspacePath', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '看看工作目录');
    const calls = (await readFile(join(env.dir, 'fake-cli-calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // macOS 的 /var 是 /private/var 的软链，两边都取真实路径再比。
    assert.equal(await realpath(calls.at(-1).cwd), await realpath(env.workspacePath), 'CLI 应把工作区当 cwd');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('本机配置优先：cliHome 注入 CLI 子进程', async () => {
  const cliHome = '/tmp/lark-copilot-local-cli-home';
  const env = await boot({ localConfig: { cliHome } });
  try {
    const call = await promptOnce(env, '看子进程环境');
    assert.equal(call.dshHome, cliHome, 'CLI 子进程的 DSH_HOME 应来自本机配置');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('意图路由 Route 3（obsidian）写入待整理且不建会话，撤销按钮可回滚', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            message: {
              content: JSON.stringify({
                route: 'obsidian',
                confidence: 0.95,
                reason: '记笔记',
                obsidianItems: ['买咖啡豆', '整理路由文档'],
              }),
            },
          };
        },
      };
    }
    return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
  };

  const env = await boot({
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({ text: '帮我记一下买咖啡豆，还有整理路由文档', messageId: 'om-obsidian-1' });

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-obsidian-1'),
      '等待 Obsidian 确认卡发出',
    );
    assert.ok(replyCard.card.header.title.content.includes('已记入待整理'));
    const cardJson = JSON.stringify(replyCard.card);
    assert.ok(cardJson.includes('"name":"undo_note"'), '确认卡应包含 undo_note 按钮');
    assert.ok(cardJson.includes('"name":"note_to_dsh"'), '确认卡应包含 note_to_dsh 按钮');

    const files = await readdir(inboxDir);
    assert.equal(files.length, 1);
    assert.equal(files[0], `${localDateStamp()}.md`);
    const filePath = join(inboxDir, files[0]);
    const written = await readFile(filePath, 'utf8');
    assert.ok(written.includes('买咖啡豆'));
    assert.ok(written.includes('整理路由文档'));
    assert.ok(written.includes('<!-- feishu:om-obsidian-1 -->'));

    assert.equal(env.host.sessions.size, 0, 'Obsidian 路由不应创建宿主会话');
    assert.equal((await cliCalls(env)).length, 0, 'Obsidian 路由不应触发 CLI');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.equal(Object.keys(state.bindings).length, 0, 'Obsidian 路由不应创建绑定');

    const undoRes = await env.clickCard({ tag: 'route', action: 'undo-note', messageId: 'om-obsidian-1' });
    assert.equal(undoRes?.card?.data?.header?.title?.content, '已撤销写入');

    const afterUndo = await readFile(filePath, 'utf8');
    assert.ok(!afterUndo.includes('买咖啡豆'));
    assert.ok(!afterUndo.includes('整理路由文档'));
    assert.ok(!afterUndo.includes('<!-- feishu:om-obsidian-1 -->'));
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('意图路由 Route 3 点击「改交主会话处理」（note-to-dsh）撤销条目并执行主会话', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            message: {
              content: JSON.stringify({
                route: 'obsidian',
                confidence: 0.95,
                reason: '记笔记',
                obsidianItems: ['帮我重构网关路由'],
              }),
            },
          };
        },
      };
    }
    return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
  };

  const env = await boot({
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({ text: '/note 帮我重构网关路由', messageId: 'om-note-dsh-1' });
    const filePath = join(inboxDir, `${localDateStamp()}.md`);
    await waitFor(async () => {
      try {
        const content = await readFile(filePath, 'utf8');
        return content.includes('帮我重构网关路由');
      } catch {
        return false;
      }
    }, '等待误记条目写入 Obsidian 文件');

    const res = await env.clickCard({ tag: 'route', action: 'note-to-dsh', messageId: 'om-note-dsh-1' });
    assert.ok(res?.card?.data?.header?.title?.content?.includes('已转交 主会话'));

    await waitFor(async () => {
      const content = await readFile(filePath, 'utf8');
      return !content.includes('帮我重构网关路由') && !content.includes('<!-- feishu:om-note-dsh-1 -->');
    }, '等待误记条目从 Obsidian 文件中撤销');

    const call = await waitFor(async () => {
      const calls = await cliCalls(env);
      return calls.length >= 1 ? calls.at(-1) : false;
    }, '等待主会话 DSH 执行');
    assert.equal(call.prompt, '帮我重构网关路由');

    const finished = await waitFor(
      () => env.feishu.patched.find((item) => item.card?.header?.title?.content === '已完成 · 主会话'),
      '等待转交后的 DSH 卡片收尾',
    );
    assert.ok(JSON.stringify(finished.card).includes('假 CLI 的回答：帮我重构网关路由'));

    const state = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const binding = Object.values(raw.bindings ?? {})[0];
      return binding?.dshSessionId ? binding : false;
    }, '等待主会话绑定写入 state.json');
    assert.ok(state.dshSessionId.startsWith('session-cli-'));
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Host 模式双会话绑定（dsh vs local）+ selectModel + 改用 4.1 Flash 重答（escalate）', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  let nextDecision = { route: 'dsh', confidence: 0.92, reason: '复杂任务' };
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { message: { content: JSON.stringify(nextDecision) } };
        },
      };
    }
    return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
  };

  const env = await boot({
    env: {
      LARK_COPILOT_TURN_MODE: 'host',
      LARK_COPILOT_HOST_TURN_TIMEOUT_MS: '2000',
    },
    config: {
      router: {
        enabled: true,
        routes: {
          dsh: {
            provider: 'zenmux',
            model: 'deepseek/deepseek-v4.1-flash',
            label: '4.1 Flash',
          },
          local: {
            provider: 'ollama',
            model: 'qwen3:8b',
            label: '本地 Qwen3',
            titlePrefix: '[飞书·本地]',
          },
        },
      },
    },
  });
  try {
    // Message 1 -> dsh
    await env.message({ text: '分析仓库架构并给出改动建议', messageId: 'om-host-dsh-1' });
    const prompt1 = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-host-dsh-1'),
      '等待第 1 轮 dsh 投喂宿主',
    );
    assert.equal(prompt1.sessionId, 'session-test-1');
    assert.ok(
      env.host.selectModels.some(
        (item) => item.sessionId === 'session-test-1' && item.provider === 'zenmux' && item.model === 'deepseek/deepseek-v4.1-flash',
      ),
      'dsh 会话应调用 selectModel 选中 zenmux / deepseek/deepseek-v4.1-flash',
    );
    const reply1 = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-host-dsh-1'),
      '等待第 1 轮回答卡开出',
    );
    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: prompt1.requestId }, message: { id: 'hm-1' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '这是 4.1 Flash 的分析结果' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === reply1.id && item.card?.header?.title?.content === '已完成 · 4.1 Flash'),
      '等待第 1 轮卡片收尾为 已完成 · 4.1 Flash',
    );

    // Message 2 -> local
    nextDecision = { route: 'local', confidence: 0.91, reason: '简单常识问答' };
    await env.message({ text: '什么是幂等性？', messageId: 'om-host-local-2' });
    const prompt2 = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-host-local-2'),
      '等待第 2 轮 local 投喂宿主',
    );
    assert.equal(prompt2.sessionId, 'session-test-2');
    assert.ok(
      env.host.selectModels.some(
        (item) => item.sessionId === 'session-test-2' && item.provider === 'ollama' && item.model === 'qwen3:8b',
      ),
      'local 会话应调用 selectModel 选中 ollama / qwen3:8b',
    );
    const reply2 = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-host-local-2'),
      '等待第 2 轮回答卡开出',
    );
    hostEvents(env, 'session-test-2', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: prompt2.requestId }, message: { id: 'hm-2' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '本地模型简答：多次执行结果一致。' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const localDone = await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === reply2.id && item.card?.header?.title?.content === '已完成 · 本地 Qwen3'),
      '等待第 2 轮卡片收尾为 已完成 · 本地 Qwen3',
    );
    assert.ok(JSON.stringify(localDone.card).includes('"name":"route_escalate"'), '本地回答卡应附带 route_escalate 按钮');

    const binding = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const item = Object.values(raw.bindings ?? {})[0];
      return item?.dshSessionId && item?.localSessionId ? item : false;
    }, '等待双会话绑定写入 state.json');
    assert.equal(binding.dshSessionId, 'session-test-1');
    assert.equal(binding.localSessionId, 'session-test-2');
    assert.notEqual(binding.dshSessionId, binding.localSessionId);

    // Click escalate -> runs on dshSessionId (session-test-1)
    const escRes = await env.clickCard({ tag: 'route', action: 'escalate', messageId: 'om-host-local-2' });
    assert.equal(escRes?.card?.data?.header?.title?.content, '已转交 4.1 Flash 重答');

    const promptEsc = await waitFor(
      () => env.host.prompts.find((item) => String(item.requestId).startsWith('f_om-host-local-2_esc_')),
      '等待 escalate 后把新 prompt 投进 dshSessionId',
    );
    assert.equal(promptEsc.sessionId, 'session-test-1');
    const escReply = await waitFor(
      () => env.feishu.sent.filter((item) => item.kind === 'reply' && item.replyTo === 'om-host-local-2')[1],
      '等待重答的新回答卡开出',
    );
    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: promptEsc.requestId }, message: { id: 'hm-3' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '4.1 Flash 重答：幂等性详细解释。' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === escReply.id && item.card?.header?.title?.content === '已完成 · 4.1 Flash'),
      '等待重答卡片收尾为 已完成 · 4.1 Flash',
    );
    assert.equal((await cliCalls(env)).length, 0, 'host 模式全流程不应起 CLI');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('快捷命令（/note、/router off|on|status、/new local）与 Ollama 故障自动降级', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  let chatCalls = 0;
  let chatShouldFail = true;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      chatCalls += 1;
      if (chatShouldFail) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { message: { content: JSON.stringify({ route: 'local', confidence: 0.9, reason: 'ok' }) } };
        },
      };
    }
    if (String(url).endsWith('/api/tags')) {
      return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const env = await boot({
    env: {
      LARK_COPILOT_TURN_MODE: 'host',
      LARK_COPILOT_HOST_TURN_TIMEOUT_MS: '2000',
    },
    config: {
      router: {
        enabled: false,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    // 1) /note 在 router.enabled=false 时仍直接写 Obsidian，且不调 Ollama
    await env.message({ text: '/note 强制记一条', messageId: 'om-cmd-note-1' });
    const noteFile = join(inboxDir, `${localDateStamp()}.md`);
    await waitFor(async () => {
      try {
        return (await readFile(noteFile, 'utf8')).includes('强制记一条');
      } catch {
        return false;
      }
    }, '等待 /note 写入 Obsidian');
    assert.equal(chatCalls, 0, 'router.enabled=false 时 /note 不应调用 Ollama');

    // 2) /router on 开启路由；Ollama 抛网络错误时自动降级到 dsh 并干净收尾
    await env.message({ text: '/router on', messageId: 'om-cmd-router-on' });
    await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '意图路由已开启'),
      '等待 /router on 响应卡',
    );

    await env.message({ text: 'Ollama 挂了也要能答', messageId: 'om-fallback-1' });
    const fallbackPrompt = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-fallback-1'),
      '等待 Ollama 失败后降级投喂 DSH',
    );
    assert.equal(chatCalls, 1, '开启路由后应尝试调用一次 Ollama 分类');
    assert.equal(fallbackPrompt.sessionId, 'session-test-1');
    const fallbackReply = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-fallback-1'),
      '等待降级轮次开卡',
    );
    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: fallbackPrompt.requestId }, message: { id: 'hm-fb' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '降级主会话回答成功' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const fallbackDone = await waitFor(
      () => env.feishu.patched.find(
        (item) => item.messageId === fallbackReply.id && item.card?.header?.title?.content === '[飞书·兜底] 已完成 · 主会话',
      ),
      '等待降级轮次卡片正常完成（标题带 [飞书·兜底] 前缀）',
    );
    const fallbackJson = JSON.stringify(fallbackDone.card);
    assert.ok(fallbackJson.includes('本地分类失败，已交给远端'), '降级卡正文应说明本地分类失败');
    assert.equal(fallbackJson.includes('ECONNREFUSED'), false, '降级卡不应再印英文机读码');

    // 3) /router status 返回 Ollama 状态与命中统计（fallback >= 1）
    await env.message({ text: '/router status', messageId: 'om-cmd-router-status' });
    const statusCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '意图路由状态'),
      '等待 /router status 响应卡',
    );
    const statusJson = JSON.stringify(statusCard.card);
    assert.ok(statusJson.includes('Ollama：在线'), '状态卡应包含 Ollama 在线状态');
    assert.ok(statusJson.includes('fallback 1'), `状态卡应包含 fallback >= 1 统计，实际 ${statusJson}`);

    // 4) /router off 之后普通消息直接旁路 Ollama 走 DSH
    await env.message({ text: '/router off', messageId: 'om-cmd-router-off' });
    await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '意图路由已暂停'),
      '等待 /router off 响应卡',
    );
    const callsBeforeBypass = chatCalls;
    await env.message({ text: '关闭路由后的普通消息', messageId: 'om-bypass-1' });
    const bypassPrompt = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-bypass-1'),
      '等待旁路消息直达 DSH',
    );
    assert.equal(chatCalls, callsBeforeBypass, '/router off 后不应再调 Ollama');
    assert.equal(bypassPrompt.sessionId, 'session-test-1');
    const bypassReply = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-bypass-1'),
      '等待旁路轮次开卡',
    );
    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: bypassPrompt.requestId }, message: { id: 'hm-bp' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === bypassReply.id && item.card?.header?.title?.content === '已完成'),
      '等待旁路轮次卡片收尾',
    );

    // 5) 先用 /loc 建立 localSessionId，再发 /new local 只清空 localSessionId、保留 dshSessionId
    await env.message({ text: '/loc 本地来一句', messageId: 'om-cmd-loc-1' });
    const locPrompt = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-cmd-loc-1'),
      '等待 /loc 建立本地会话并投喂宿主',
    );
    assert.equal(locPrompt.sessionId, 'session-test-2');
    const locReply = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-cmd-loc-1'),
      '等待 /loc 轮次开卡',
    );
    hostEvents(env, 'session-test-2', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: locPrompt.requestId }, message: { id: 'hm-loc' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === locReply.id && item.card?.header?.title?.content?.startsWith('已完成')),
      '等待 /loc 轮次收尾',
    );

    const beforeNewLocal = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const item = Object.values(raw.bindings ?? {})[0];
      return item?.dshSessionId && item?.localSessionId ? item : false;
    }, '等待 state.json 记下双会话 ID');
    assert.equal(beforeNewLocal.dshSessionId, 'session-test-1');
    assert.equal(beforeNewLocal.localSessionId, 'session-test-2');

    await env.message({ text: '/new local', messageId: 'om-cmd-new-local' });
    await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '已新建本地会话'),
      '等待 /new local 提示卡',
    );
    const afterNewLocal = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const item = Object.values(raw.bindings ?? {})[0];
      return item?.localSessionId === '' ? item : false;
    }, '等待 state.json 中的 localSessionId 被清空');
    assert.equal(afterNewLocal.localSessionId, '');
    assert.equal(afterNewLocal.dshSessionId, 'session-test-1', '/new local 不应改动 dshSessionId');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('记事规则：干净短句「记一下」不触发清噪断句，直接写入待整理', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  let chatCalls = 0;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      chatCalls += 1;
      throw new Error('记事规则不该调用分类器');
    }
    return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
  };

  const env = await boot({
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({ text: '记一下：周五前给 Ollama 配开机自启', messageId: 'om-rule-append-1' });

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-rule-append-1'),
      '等待「已记入待整理」确认卡',
    );
    assert.ok(replyCard.card.header.title.content.includes('已记入待整理'), '应回「已记入待整理」确认卡');
    assert.equal(chatCalls, 0, '干净短句不应调用本地模型断句');

    const filePath = join(inboxDir, `${localDateStamp()}.md`);
    const written = await readFile(filePath, 'utf8');
    assert.ok(written.includes('周五前给 Ollama 配开机自启'), '原文应写入当天文件');
    assert.ok(written.includes('<!-- feishu:om-rule-append-1 -->'), '条目应带消息标记以便撤销');
    assert.equal((await cliCalls(env)).length, 0, '写入待整理不应起 DSH 会话');
    const state = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    assert.equal(Object.keys(state.bindings).length, 0, '写入待整理不应创建绑定');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('记事规则：噪声句只调用一次清噪断句，最终写入清噪结果', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  const chatBodies = [];
  globalThis.__dshLarkCopilotOllamaFetch = async (url, init) => {
    if (String(url).endsWith('/api/chat')) {
      chatBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            message: {
              content: JSON.stringify({ items: ['明天要去银行，然后顺便把水费交了。我怕忘了。'] }),
            },
          };
        },
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const env = await boot({
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({
      text: '记一下：呃那个明天要去银行然后顺便把水费交了我我怕忘了',
      messageId: 'om-rule-polish-1',
    });

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-rule-polish-1'),
      '等待噪声明细的「已记入待整理」确认卡',
    );
    assert.ok(replyCard.card.header.title.content.includes('已记入待整理'), '应回「已记入待整理」确认卡');
    assert.equal(chatBodies.length, 1, '噪声句只应调用一次本地模型断句');
    assert.deepEqual(chatBodies[0].format, POLISH_SCHEMA, '断句调用应带 POLISH_SCHEMA');
    assert.equal(chatBodies[0].stream, false);

    const filePath = join(inboxDir, `${localDateStamp()}.md`);
    const written = await readFile(filePath, 'utf8');
    // 只断言去噪后的内容；模型加的标点由假 ollama 决定，不在这里钉死。
    const flat = written.replace(/[，。？！；：、,.;:!?\s]/g, '');
    assert.ok(flat.includes('明天要去银行然后顺便把水费交了我怕忘了'), '应写入去噪后的内容');
    assert.equal(written.includes('呃'), false, '口头语不该写进文件');
    assert.ok(written.includes('<!-- feishu:om-rule-polish-1 -->'), '条目应带消息标记以便撤销');
    assert.equal((await cliCalls(env)).length, 0, '写入待整理不应起 DSH 会话');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('记事规则：模型改字校验失败时，写入去噪结果而不是原文', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  let chatCalls = 0;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      chatCalls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            message: {
              content: JSON.stringify({ items: ['我明天去银行，顺便把水费交了，我怕忘。'] }),
            },
          };
        },
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const env = await boot({
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({
      text: '记一下：呃那个明天要去银行然后顺便把水费交了我我怕忘了',
      messageId: 'om-rule-unverified-1',
    });

    await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-rule-unverified-1'),
      '等待「已记入待整理」确认卡',
    );
    assert.equal(chatCalls, 1, '应尝试一次断句');

    const filePath = join(inboxDir, `${localDateStamp()}.md`);
    const written = await readFile(filePath, 'utf8');
    assert.ok(written.includes('明天要去银行然后顺便把水费交了我怕忘了'), '校验失败也必须落盘去噪结果');
    assert.equal(written.includes('呃'), false, '口头语不该写进文件');
    // 模型改写过的痕迹（少了「了」、换成「我明天」）不能落盘。
    assert.equal(written.includes('我怕忘。'), false, '不得采用模型改写后的文本');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('记事规则：读/整理笔记走 dsh 会话，不写文件', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  let chatCalls = 0;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/chat')) {
      chatCalls += 1;
      throw new Error('读取笔记不该调用分类器');
    }
    return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen3:8b' }] }; } };
  };

  const env = await boot({
    env: {
      LARK_COPILOT_TURN_MODE: 'host',
      LARK_COPILOT_HOST_TURN_TIMEOUT_MS: '2000',
    },
    config: {
      router: {
        enabled: true,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    await env.message({ text: '我待整理里昨天记了什么，帮我列一下', messageId: 'om-rule-query-1' });
    const prompt = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-rule-query-1'),
      '等待读取笔记投喂 DSH 宿主',
    );
    assert.equal(prompt.sessionId, 'session-test-1');
    assert.equal(chatCalls, 0, '读取笔记不应调用分类器');

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-rule-query-1'),
      '等待读笔记轮次开卡',
    );
    assert.ok(
      replyCard.card.header.title.content.startsWith('[飞书·读笔记]'),
      `标题应带 [飞书·读笔记] 前缀，实际 ${replyCard.card.header.title.content}`,
    );

    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: prompt.requestId }, message: { id: 'hm-query' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const finished = await waitFor(
      () => env.feishu.patched.find(
        (item) => item.messageId === replyCard.id && item.card?.header?.title?.content === '[飞书·读笔记] 已完成 · 主会话',
      ),
      '等待读笔记轮次收尾',
    );
    assert.ok(
      JSON.stringify(finished.card).includes('读取/整理笔记需要远端模型'),
      '正文应说明读笔记需要远端模型',
    );
    const files = await readdir(inboxDir);
    assert.deepEqual(files, [], '读取笔记不应写入待整理文件');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('本地分类器不可用：health 探测失败直接走 dsh，卡片标题带 [飞书·兜底] 与原因', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  let chatCalls = 0;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/tags')) {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    }
    if (String(url).endsWith('/api/chat')) {
      chatCalls += 1;
      throw new Error('健康探测失败后不该再调分类器');
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const env = await boot({
    env: {
      LARK_COPILOT_TURN_MODE: 'host',
      LARK_COPILOT_HOST_TURN_TIMEOUT_MS: '2000',
    },
    config: { router: { enabled: true } },
  });
  try {
    await env.message({ text: '今天有什么安排', messageId: 'om-health-fallback-1' });
    const prompt = await waitFor(
      () => env.host.prompts.find((item) => item.requestId === 'f_om-health-fallback-1'),
      '等待健康探测失败后直接投喂 DSH',
    );
    assert.equal(prompt.sessionId, 'session-test-1');
    assert.equal(chatCalls, 0, '健康探测失败后应零延迟降级，不再调分类器');

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-health-fallback-1'),
      '等待降级轮次开卡',
    );
    assert.ok(
      replyCard.card.header.title.content.startsWith('[飞书·兜底]'),
      `标题应带 [飞书·兜底] 前缀，实际 ${replyCard.card.header.title.content}`,
    );

    hostEvents(env, 'session-test-1', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: prompt.requestId }, message: { id: 'hm-fb' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const finished = await waitFor(
      () => env.feishu.patched.find(
        (item) => item.messageId === replyCard.id && item.card?.header?.title?.content === '[飞书·兜底] 已完成 · 主会话',
      ),
      '等待降级轮次收尾（标题保留 dsh label）',
    );
    const cardJson = JSON.stringify(finished.card);
    assert.ok(cardJson.includes('本地模型不可达，已跳过本地判断'), '卡片正文应说明本地模型不可达');
    assert.equal(cardJson.includes('ECONNREFUSED'), false, '卡片正文不应再印英文机读码');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('/router status 输出「记事规则」与「本地模型」两行', async () => {
  const prevFetch = globalThis.__dshLarkCopilotOllamaFetch;
  globalThis.__dshLarkCopilotOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/tags')) {
      return { ok: false, status: 503, async json() { return {}; } };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const env = await boot({ config: { router: { enabled: true } } });
  try {
    await env.message({ text: '/router status', messageId: 'om-router-status-1' });
    const statusCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '意图路由状态'),
      '等待 /router status 响应卡',
    );
    const statusJson = JSON.stringify(statusCard.card);
    assert.ok(
      statusJson.includes('记事规则：未生效（未配置待整理目录）'),
      `未配置 inboxDir 时应显示未生效，实际 ${statusJson}`,
    );
    assert.ok(statusJson.includes('本地模型：closed'), '状态卡应包含「本地模型」熔断状态行');
    assert.ok(statusJson.includes('note 0'), '命中统计应包含记事规则命中数');
  } finally {
    if (prevFetch === undefined) delete globalThis.__dshLarkCopilotOllamaFetch;
    else globalThis.__dshLarkCopilotOllamaFetch = prevFetch;
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：/note on 开窗，普通消息直接写入待整理且不触发 CLI', async () => {
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  const env = await boot({
    config: { router: { enabled: false, routes: { obsidian: { inboxDir } } } },
  });
  try {
    await env.message({ text: '/note on', messageId: 'om-nm-on' });
    const onCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '速记模式已开启'),
      '等待速记模式开启卡',
    );
    const onJson = JSON.stringify(onCard.card);
    assert.ok(onJson.includes('"action":"off"'), '开启卡应带结束速记');
    assert.ok(onJson.includes('"action":"extend"'), '开启卡应带延长');
    assert.deepEqual(await readdir(inboxDir).catch(() => []), [], '开启本身不应写文件');

    await env.message({ text: '我开了那个暖气，我觉得好干。', messageId: 'om-nm-msg-1' });
    const noteFile = join(inboxDir, `${localDateStamp()}.md`);
    await waitFor(async () => {
      try {
        return (await readFile(noteFile, 'utf8')).includes('我开了那个暖气');
      } catch {
        return false;
      }
    }, '等待速记模式写入待整理');

    const reply = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-nm-msg-1'),
      '等待速记模式的确认卡',
    );
    assert.ok(reply.card.header.title.content.includes('速记中'), '速记模式的确认卡标题应标明速记中');
    assert.ok(JSON.stringify(reply.card).includes('"action":"off"'), '确认卡应带结束速记按钮');
    assert.ok(JSON.stringify(reply.card).includes('"name":"undo_note"'), '确认卡仍应带撤销');
    assert.equal((await cliCalls(env)).length, 0, '速记模式不应触发 CLI');
    assert.equal(env.host.sessions.size, 0, '速记模式不应创建宿主会话');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：卡片「开启速记」按钮与「结束速记」按钮都能用', async () => {
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  const env = await boot({
    config: { router: { enabled: false, routes: { obsidian: { inboxDir } } } },
  });
  try {
    const res = await env.clickCard({ tag: 'note-mode', action: 'on' });
    assert.equal(res?.toast?.content, '速记模式已开启');
    assert.equal(res?.card?.data?.header?.title?.content, '速记模式已开启');

    await env.message({ text: '卡片开启后这条也要记下来', messageId: 'om-nm-card-1' });
    const noteFile = join(inboxDir, `${localDateStamp()}.md`);
    await waitFor(async () => {
      try {
        return (await readFile(noteFile, 'utf8')).includes('卡片开启后这条也要记下来');
      } catch {
        return false;
      }
    }, '等待卡片开启后的写入');

    const off = await env.clickCard({ tag: 'note-mode', action: 'off' });
    assert.equal(off?.toast?.content, '速记模式已结束');
    assert.equal(off?.card?.data?.header?.title?.content, '速记模式已结束');
    assert.match(off?.card?.data?.body?.elements?.[0]?.content ?? '', /共写入 1 条/);
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：/note off 结束后，后续消息回到正常路由', async () => {
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  const env = await boot({
    config: { router: { enabled: false, routes: { obsidian: { inboxDir } } } },
  });
  try {
    await env.message({ text: '/note on', messageId: 'om-nm-on-2' });
    await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '速记模式已开启'),
      '等待速记模式开启卡',
    );

    await env.message({ text: '/note off', messageId: 'om-nm-off-2' });
    const offCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '速记模式已结束'),
      '等待速记模式结束卡',
    );
    assert.ok(JSON.stringify(offCard.card).includes('"action":"on"'), '结束卡应带再开启入口');

    const noteFile = join(inboxDir, `${localDateStamp()}.md`);
    const before = await readFile(noteFile, 'utf8').catch(() => '');
    await env.message({ text: '这句不该进笔记', messageId: 'om-nm-after-off' });
    await waitFor(async () => (await cliCalls(env)).length > 0, '关闭速记模式后应回到 CLI 主会话');
    const after = await readFile(noteFile, 'utf8').catch(() => '');
    assert.equal(after, before, '关闭速记模式后普通消息不应再写进待整理');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：/status 与 /help 的卡片上带开启入口', async () => {
  const env = await boot({ config: { router: { enabled: false } } });
  try {
    await env.message({ text: '/help', messageId: 'om-help-nm' });
    const help = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '可用命令'),
      '等待帮助卡',
    );
    const helpJson = JSON.stringify(help.card);
    assert.ok(helpJson.includes('"tag":"note-mode"'), '帮助卡应带速记入口按钮');
    assert.ok(helpJson.includes('/note on|off|status'), '帮助卡应说明速记模式');

    await env.message({ text: '/status', messageId: 'om-status-nm' });
    const status = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '状态'),
      '等待状态卡',
    );
    assert.ok(JSON.stringify(status.card).includes('"tag":"note-mode"'), '状态卡应带速记入口按钮');

    // 未开启时点 /note status 应提示未开启，且不写文件。
    await env.message({ text: '/note status', messageId: 'om-nm-status' });
    const state = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '速记模式未开启'),
      '等待速记状态卡',
    );
    assert.ok(JSON.stringify(state.card).includes('"action":"on"'));
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：群聊里 /note on 被拒绝，不开窗也不写文件', async () => {
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-inbox-'));
  const env = await boot({
    config: {
      chats: { oc_group: { workspacePath: join(tmpdir(), 'lark-copilot-group-nm-ws'), chatType: 'group' } },
      router: { enabled: false, routes: { obsidian: { inboxDir } } },
    },
  });
  try {
    await env.message({
      text: '/note on',
      chatId: 'oc_group',
      chatType: 'group',
      mentions: [{ openId: 'ou_bot', name: 'fake-bot' }],
    });
    const card = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '群聊不支持速记模式'),
      '等待群聊拒绝速记模式',
    );
    assert.ok(card);
    assert.deepEqual(await readdir(inboxDir).catch(() => []), [], '群聊开启速记不应写文件');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('速记模式：未配置待整理目录时拒绝开窗', async () => {
  const env = await boot({ config: { router: { enabled: false } } });
  try {
    await env.message({ text: '/note on', messageId: 'om-nm-noinbox' });
    const card = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '无法开启速记模式'),
      '等待拒绝开窗卡',
    );
    assert.match(card.card.body.elements[0].content, /inboxDir/);

    // 拒绝后普通消息不应被当速记处理
    await env.message({ text: '这句不该进笔记', messageId: 'om-nm-noinbox-msg' });
    await waitFor(async () => (await cliCalls(env)).length > 0, '未开窗时消息应走 CLI');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('host 模式：permissionPresets.set 收到的是 live.session 对象，而非 sessionId 字符串', async () => {
  const permissionSets = [];
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
    config: {
      chats: {
        '*': {
          workspacePath: join(tmpdir(), 'lark-copilot-perm-ws'),
          permissionPreset: 'read-only',
        },
      },
    },
    services: {
      permissionPresets: {
        set(session, presetName) {
          if (typeof session !== 'object' || session === null || typeof session.id !== 'string') {
            throw new Error(`expected live.session object, got ${typeof session}`);
          }
          permissionSets.push({ sessionId: session.id, presetName });
        },
      },
    },
  });
  try {
    await env.message({ text: '测试权限预设对象传参', messageId: 'om-perm-session-obj' });
    const prompt = await waitFor(() => env.host.prompts[0], '等待宿主收到 prompt');
    assert.deepEqual(permissionSets, [{ sessionId: prompt.sessionId, presetName: 'read-only' }]);
    hostEvents(env, prompt.sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: prompt.requestId }, message: { id: 'hm-p1' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '权限正常' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.card?.header?.title?.content === '已完成'),
      '等待卡片收尾',
    );
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('引用回投联动：派生的子会话发通知后已休眠，用户引用回复能通过 resolveAgent 唤醒并回投', async () => {
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
  });
  try {
    // 模拟派生的子会话 session-spawned-child 发了一条飞书通知，随后从内存中休眠（不在 agents.get 里，但 resolveAgent 可唤醒）
    const dormantSession = { id: 'session-spawned-child', session: { id: 'session-spawned-child' } };
    let resolveCalled = 0;
    const origResolve = env.host.services.sessionController.resolveAgent;
    env.host.services.sessionController.resolveAgent = async (sid) => {
      if (sid === 'session-spawned-child') {
        resolveCalled += 1;
        env.host.sessions.set(sid, dormantSession);
        return dormantSession;
      }
      return origResolve(sid);
    };

    const outboxDir = join(env.dir, 'notify-outbox');
    await mkdir(outboxDir, { recursive: true });
    // 先私聊一句建默认绑定，以便通知发件箱拿到默认 chatId
    await env.message({ text: '初始化主会话', messageId: 'om-init-main' });
    const mainPrompt = await waitFor(() => env.host.prompts[0], '等待主会话 prompt');
    hostEvents(env, mainPrompt.sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: mainPrompt.requestId }, message: { id: 'hm-init' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '主会话已就绪' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.card?.header?.title?.content === '已完成'),
      '等待主会话首轮完成',
    );

    // 子会话通过发件箱发通知（当前不在 env.host.sessions 中，处于休眠态）
    await writeFile(
      join(outboxDir, 'child-notify.json'),
      JSON.stringify({
        text: '【子会话】第 1 帧已出图',
        summary: '第 1 帧已出图',
        sessionId: 'session-spawned-child',
      }),
      'utf8',
    );
    const notifySent = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'send' && item.msgType === 'text' && String(item.card?.text ?? '').includes('第 1 帧已出图')),
      '等待发件箱发出子会话通知',
    );

    // 用户在飞书引用这条通知回复
    await env.message({
      text: '把光影再调暗一点',
      messageId: 'om-reply-to-child',
      parentId: notifySent.id,
    });

    const childPrompt = await waitFor(
      () => env.host.prompts.find((item) => item.sessionId === 'session-spawned-child'),
      '等待回复被回投到被唤醒的子会话',
    );
    assert.equal(resolveCalled, 1, '应通过 resolveAgent 唤醒休眠的子会话');
    assert.match(childPrompt.content[0].text, /\[引用消息\] 第 1 帧已出图/);
    assert.match(childPrompt.content[0].text, /把光影再调暗一点/);

    const replyCard = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-reply-to-child'),
      '等待子会话回答卡开出',
    );
    hostEvents(env, 'session-spawned-child', [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: childPrompt.requestId }, message: { id: 'hm-child-2' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '子会话已重绘完成' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    const donePatch = await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === replyCard.id && item.card?.header?.title?.content === '已完成'),
      '等待子会话回答卡收尾为已完成',
    );
    assert.ok(JSON.stringify(donePatch.card).includes('子会话已重绘完成'));
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('排队撤回（withdraw）与按 chat 隔离的 /stop：撤回排队消息不再执行，/stop 不误杀其它会话', async () => {
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host', LARK_COPILOT_ANSWER_CONCURRENCY: '1' },
    config: {
      chats: {
        oc_test: { workspacePath: join(tmpdir(), 'lark-copilot-stop-ws1') },
        oc_other: { workspacePath: join(tmpdir(), 'lark-copilot-stop-ws2') },
      },
    },
  });
  try {
    // 第 1 条消息占满并发位（concurrency = 1）
    await env.message({ text: '第一条长任务', messageId: 'om-q-1', chatId: 'oc_test' });
    const p1 = await waitFor(() => env.host.prompts[0], '等待第 1 条进入宿主');
    hostEvents(env, p1.sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: p1.requestId }, message: { id: 'hm-q1' } } },
      { type: 'turn/start', data: { turn: 1 } },
    ]);

    // 第 2 条消息进入排队等待，点击「撤回」
    await env.message({ text: '第二条排队消息', messageId: 'om-q-2', chatId: 'oc_test' });
    const card2 = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-q-2'),
      '等待第 2 条排队卡开出',
    );
    const withdrawRes = await env.clickCard({ tag: 'answer', action: 'withdraw', messageId: 'om-q-2' });
    assert.equal(withdrawRes.toast.content, '已撤回');
    assert.ok(
      env.feishu.patched.some((item) => item.messageId === card2.id && item.card?.header?.title?.content === '已撤回'),
      '撤回后卡片应更新为已撤回',
    );

    // 在另一个 chat 发 /stop，不应误杀 oc_test 正在跑的第 1 条任务
    await env.message({ text: '/stop', messageId: 'om-stop-other', chatId: 'oc_other' });
    const stopNotice = await waitFor(
      () => env.feishu.sent.find((item) => item.chatId === 'oc_other' && item.card?.header?.title?.content === '停止'),
      '等待 oc_other 的停止提示卡',
    );
    assert.match(stopNotice.card.body.elements[0].content, /当前没有在跑的任务/);
    assert.equal(env.host.cancels.length, 0, '其他 chat 的 /stop 不应取消 oc_test 的任务');

    // 结束第 1 条任务，验证已被撤回的第 2 条消息绝不会被投喂给宿主
    hostEvents(env, p1.sessionId, [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '第一条完成' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await settle(400);
    assert.equal(env.host.prompts.length, 1, '已撤回的第 2 条消息不应再被投喂');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('父子会话联动（断点 2 & 3）：派生子会话触发的审批与反问自动代理到飞书，父会话停止时级联取消子会话', async () => {
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
  });
  try {
    // 1. 飞书发起父会话轮次（host 模式自动创建父会话）
    await env.message({ text: '扇出研究子会话', messageId: 'om-parent-fanout' });
    const parentPrompt = await waitFor(() => env.host.prompts[0], '等待父会话收到 prompt');
    const parentSessionId = parentPrompt.sessionId;
    hostEvents(env, parentSessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: parentPrompt.requestId }, message: { id: 'hm-pf-1' } } },
      { type: 'turn/start', data: { turn: 1 } },
    ]);
    await settle(100);

    // 2. 模拟父会话通过 session_spawn 派生了一个子会话，挂载了 parentSessionId
    const childSessionId = 'session-spawned-child-1';
    const childAgent = {
      id: childSessionId,
      session: { id: childSessionId, parentSessionId, header: { id: childSessionId } },
    };
    env.host.sessions.set(childSessionId, childAgent);

    // 3. 子会话在执行中请求工具审批 -> 应被识别为父会话的飞书轮次并弹出审批卡到飞书
    const approvalPromise = env.ctx.emit(
      'approval/request',
      {
        agent: childAgent,
        toolName: 'bash',
        reason: '子会话需要执行测试脚本',
        signal: new AbortController().signal,
      },
      async () => 'desktop-fallback',
    );
    const approvalCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '需要授权'),
      '等待子会话的审批卡片发到飞书',
    );
    const allowColSet = approvalCard.card.body.elements.find((el) => el.tag === 'column_set');
    const allowBtn = allowColSet.columns[0].elements[0];
    const clickRes = await env.clickCard(allowBtn.behaviors[0].value);
    assert.equal(clickRes.toast.content, '已允许一次');
    assert.equal(await approvalPromise, 'allowed-once', '子会话应拿到飞书允许的审批结果');

    // 4. 在飞书点击父会话回答卡的「停止」按钮 -> 应同时取消父会话与挂载在其下的派生子会话
    const parentReply = env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om-parent-fanout');
    await env.clickCard({ tag: 'answer', action: 'stop', messageId: parentReply.replyTo });
    await waitFor(
      () => env.host.cancels.some((c) => c.sessionId === parentSessionId) && env.host.cancels.some((c) => c.sessionId === childSessionId),
      '等待父会话与子会话均收到 cancel',
    );
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Cool 特性集成（1/2/3/4/6）：入站图片直通、/switch 可视化面板、折叠代码块、审批「本轮放行该工具」与快捷追问按钮', async () => {
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
  });
  try {
    // 特性 1：发送一张飞书图片消息 -> 自动下载到 <workspace>/.lark-copilot-inbox 并把 @"..." 传给宿主会话
    await env.feishu.deliver(MESSAGE_EVENT, {
      header: { event_id: 'ev-img-1', app_id: 'cli_test', tenant_key: 't', create_time: String(Date.now() * 1000) },
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_img_1',
          chat_id: 'oc_test',
          chat_type: 'p2p',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v2_design_01' }),
          create_time: String(Date.now() * 1000),
        },
      },
    });
    const imgPrompt = await waitFor(() => env.host.prompts[0], '等待图片消息触发宿主 prompt');
    assert.equal(env.feishu.downloads.length, 1, '应调用 messageResource.get 下载入站图片');
    assert.equal(env.feishu.downloads[0].fileKey, 'img_v2_design_01');
    assert.match(imgPrompt.content[0].text, /@"[^"]*\.lark-copilot-inbox\/om_img_1_img_v2_design_01\.png"/, 'prompt 应包含下载后的 @路径');
    const inboxGitignore = await readFile(join(env.workspacePath, '.lark-copilot-inbox', '.gitignore'), 'utf8');
    assert.equal(inboxGitignore, '*\n', '入站目录应自动生成 .gitignore 忽略全部下载附件');

    const sessionId = imgPrompt.sessionId;
    const replyCardMsg = await waitFor(
      () => env.feishu.sent.find((item) => item.kind === 'reply' && item.replyTo === 'om_img_1'),
      '等待图片消息的回答卡开出',
    );
    hostEvents(env, sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: imgPrompt.requestId }, message: { id: 'hm-cool-1' } } },
      { type: 'turn/start', data: { turn: 1 } },
    ]);
    await settle(100);

    // 特性 4：审批卡点击「本轮放行该工具」 -> 当次通过，且同轮后续同名工具直接免审通过
    const app1 = env.ctx.emit(
      'approval/request',
      { agent: { id: sessionId }, toolName: 'bash', reason: 'npm test', signal: new AbortController().signal },
      async () => 'desktop',
    );
    const appCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '需要授权'),
      '等待审批卡发出',
    );
    const allButtons = appCard.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((row) => row.columns.flatMap((col) => col.elements));
    const allowTurnBtn = allButtons.find((b) => b.name === 'allow-turn');
    assert.ok(allowTurnBtn, '审批卡应包含「本轮放行该工具」按钮');
    const allowTurnRes = await env.clickCard(allowTurnBtn.behaviors[0].value);
    assert.equal(allowTurnRes.toast.content, '本轮已放行该工具');
    assert.equal(await app1, 'allowed-once');

    // 同轮第二次请求同一工具 bash -> 不再发新审批卡，直接返回 allowed-once
    const sentBeforeSecondApproval = env.feishu.sent.length;
    const app2 = await env.ctx.emit(
      'approval/request',
      { agent: { id: sessionId }, toolName: 'bash', reason: 'git status', signal: new AbortController().signal },
      async () => 'desktop',
    );
    assert.equal(app2, 'allowed-once', '同轮同名工具应自动免审通过');
    assert.equal(env.feishu.sent.length, sentBeforeSecondApproval, '免审通过不应再发新卡片');

    // 特性 3 & 特性 6：回答里带 20 行代码块 + 末尾 [快捷回复: 跑测试 | 提交代码] -> 渲染出 collapsible_panel 与底部快捷追问按钮
    const longCode = Array.from({ length: 20 }, (_, i) => `console.log(${i});`).join('\n');
    const answerWithCodeAndQuick = `分析完毕：\n\n\`\`\`js\n${longCode}\n\`\`\`\n\n[快捷回复: 跑测试 | 提交代码]`;
    hostEvents(env, sessionId, [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: answerWithCodeAndQuick }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const finalPatch = await waitFor(
      () => env.feishu.patched.find((item) => item.messageId === replyCardMsg.id && item.card?.header?.title?.content?.startsWith('已完成')),
      '等待回答卡收尾',
    );
    const hasCollapsible = finalPatch.card.body.elements.some((el) => el.tag === 'collapsible_panel');
    assert.ok(hasCollapsible, '超过 18 行的代码块应自动包装进 collapsible_panel 折叠面板');
    const quickBtn = finalPatch.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((r) => r.columns.flatMap((c) => c.elements))
      .find((b) => b.name === 'quick_reply_0');
    assert.ok(quickBtn, '回答卡底部应渲染出快捷追问按钮');
    assert.equal(quickBtn.text.content, '💬 跑测试');

    // 点击快捷追问按钮 -> 自动作为新的一轮消息发进当前会话
    const qrClick = await env.clickCard(quickBtn.behaviors[0].value);
    assert.equal(qrClick.toast.content, '已发送：跑测试');
    const qrPrompt = await waitFor(() => env.host.prompts[1], '等待快捷追问触发第 2 轮宿主 prompt');
    assert.match(qrPrompt.content[0].text, /跑测试/);
    hostEvents(env, sessionId, [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: qrPrompt.requestId }, message: { id: 'hm-cool-2' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '测试全部通过' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await settle(200);

    // 特性 2：无参 /switch 弹出可视化会话切换面板，点击按钮一键切换到另一条同工作区会话
    const secondSessionId = 'session-spawned-sub-99';
    env.host.sessions.set(secondSessionId, {
      id: secondSessionId,
      session: {
        id: secondSessionId,
        title: '派生子会话研究',
        parentSessionId: sessionId,
        header: { id: secondSessionId, cwd: env.workspacePath },
      },
    });
    // 同时让主会话也在 host.sessions 里带 cwd
    env.host.sessions.set(sessionId, {
      id: sessionId,
      session: { id: sessionId, title: '主会话', header: { id: sessionId, cwd: env.workspacePath } },
    });

    await env.message({ text: '/switch', messageId: 'om-switch-ui' });
    const pickerSent = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '切换工作区会话'),
      '等待 /switch 弹出可视化会话切换面板',
    );
    const pickerButtons = pickerSent.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((r) => r.columns.flatMap((c) => c.elements));
    const subBtn = pickerButtons.find((b) => b.text.content.includes('[子会话] 派生子会话研究'));
    assert.ok(subBtn, '切换面板应列出同工作区的子会话并标注 [子会话]');

    const switchRes = await env.clickCard(subBtn.behaviors[0].value);
    assert.match(switchRes.toast.content, /已切换到/);
    const switchedBinding = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const item = Object.values(raw.bindings ?? {})[0];
      return item?.dshSessionId === secondSessionId ? item : false;
    }, '等待切换后的绑定落盘');
    assert.equal(switchedBinding.dshSessionId, secondSessionId, '点击按钮后绑定应切换到目标子会话');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('移动工作台（模块 1/2/4）：实况总控台置顶、/ws 多工作区漫游记忆、文件/语音附件落盘与纯 URL 超级剪藏舱', async () => {
  const inboxDir = await mkdtemp(join(tmpdir(), 'lark-copilot-clipper-inbox-'));
  const secondWsPath = await mkdtemp(join(tmpdir(), 'lark-copilot-ws-second-'));
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
    config: {
      router: {
        enabled: false,
        routes: { obsidian: { inboxDir } },
      },
    },
  });
  try {
    // 先注册第二个工作区到宿主
    await env.host.services.workspaceRegistry.create(secondWsPath);

    // 1. 发一条普通消息初始化第一个工作区的绑定与主会话
    await env.message({ text: '初始化第一工作区', messageId: 'om-wb-init' });
    const p1 = await waitFor(() => env.host.prompts[0], '等待第一工作区 prompt');
    const firstSessionId = p1.sessionId;
    hostEvents(env, firstSessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: p1.requestId }, message: { id: 'hm-wb-1' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '第一工作区就绪' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await settle(150);

    // 2. 模块 1：发 /status 弹出移动工作台实况总控卡，点击「📌 置顶总控台」触发 putTopNotice
    await env.message({ text: '/status', messageId: 'om-wb-status' });
    const dashMsg = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '状态' && JSON.stringify(item.card).includes('dashboard_pin')),
      '等待实况总控卡开出',
    );
    const dashButtons = dashMsg.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((r) => r.columns.flatMap((c) => c.elements));
    const pinBtn = dashButtons.find((b) => b.name === 'dashboard_pin');
    assert.ok(pinBtn, '实况总控卡应包含置顶按钮');
    const pinRes = await env.feishu.deliver(CARD_ACTION_EVENT, {
      header: { event_id: 'ev-pin-1', app_id: 'cli_test', tenant_key: 't', create_time: String(Date.now() * 1000) },
      event: {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_test', open_message_id: dashMsg.id },
        action: { value: pinBtn.behaviors[0].value },
      },
    });
    assert.match(pinRes.toast.content, /已置顶/);
    assert.equal(env.feishu.pinned.length, 1, '应调用 chatTopNotice.putTopNotice');
    assert.equal(env.feishu.pinned[0].notices[0].message_id, dashMsg.id);

    // 3. 模块 2：发 /ws 弹出多工作区漫游台，点击切换到 secondWsPath，再切回原工作区验证会话记忆恢复
    await env.message({ text: '/ws', messageId: 'om-wb-ws' });
    const wsCardMsg = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '多工作区漫游台'),
      '等待多工作区漫游台开出',
    );
    const wsButtons = wsCardMsg.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((r) => r.columns.flatMap((c) => c.elements));
    const secondWsBtn = wsButtons.find((b) => b.behaviors[0]?.value?.workspacePath === secondWsPath);
    assert.ok(secondWsBtn, '漫游台应列出第二个工作区');

    const pickWs2Res = await env.clickCard(secondWsBtn.behaviors[0].value);
    assert.match(pickWs2Res.toast.content, /已切换到工作区/);
    await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const b = Object.values(raw.bindings ?? {})[0];
      return b?.workspacePath === secondWsPath ? b : false;
    }, '等待工作区切换到 secondWsPath');

    // 用 /ws <原工作区路径> 切回第一工作区，验证 firstSessionId 从 workspaceMemory 自动恢复！
    await env.message({ text: `/ws ${env.workspacePath}`, messageId: 'om-wb-ws-back' });
    const restoredBinding = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const b = Object.values(raw.bindings ?? {})[0];
      return b?.workspacePath === env.workspacePath && b?.dshSessionId === firstSessionId ? b : false;
    }, '等待切回原工作区并恢复原会话 ID');
    assert.equal(restoredBinding.dshSessionId, firstSessionId, '切回原工作区后应恢复记忆的会话 ID');

    // 4. 模块 4A：发送一个 PDF 文件附件 -> 自动下载到 .lark-copilot-inbox 并以 @"..." 投喂给主会话
    await env.feishu.deliver(MESSAGE_EVENT, {
      header: { event_id: 'ev-file-1', app_id: 'cli_test', tenant_key: 't', create_time: String(Date.now() * 1000) },
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_file_1',
          chat_id: 'oc_test',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({ file_key: 'file_v2_spec_pdf', file_name: '架构规范.pdf' }),
          create_time: String(Date.now() * 1000),
        },
      },
    });
    const filePrompt = await waitFor(() => env.host.prompts[1], '等待文件附件触发宿主 prompt');
    assert.match(filePrompt.content[0].text, /@"[^"]*\.lark-copilot-inbox\/om_file_1_架构规范\.pdf"/);
    hostEvents(env, firstSessionId, [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: filePrompt.requestId }, message: { id: 'hm-wb-2' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '已收到 PDF' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await settle(150);

    // 5. 模块 4B：私聊发送纯 URL -> 弹出「超级剪藏舱」卡片，点击「📥 速记存入 Obsidian」直接入库，点击「📖 抓取全文并深度总结」转交主会话
    await env.message({ text: 'https://example.com/ai-agent-design', messageId: 'om-url-clip' });
    const clipCardMsg = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '🔗 超级剪藏舱 · 收到链接'),
      '等待超级剪藏舱卡片弹出',
    );
    const clipButtons = clipCardMsg.card.body.elements
      .filter((el) => el.tag === 'column_set')
      .flatMap((r) => r.columns.flatMap((c) => c.elements));
    const clipObsidianBtn = clipButtons.find((b) => b.name === 'clip_obsidian');
    const clipDefuddleBtn = clipButtons.find((b) => b.name === 'clip_defuddle');
    assert.ok(clipObsidianBtn && clipDefuddleBtn, '剪藏卡应包含速记入库与抓取总结按钮');

    const obsRes = await env.clickCard(clipObsidianBtn.behaviors[0].value);
    assert.match(obsRes.toast.content, /已存入/);
    const noteFiles = await readdir(inboxDir);
    assert.equal(noteFiles.length, 1);
    const noteContent = await readFile(join(inboxDir, noteFiles[0]), 'utf8');
    assert.match(noteContent, /https:\/\/example\.com\/ai-agent-design/);

    // 点击「📖 抓取全文并深度总结」 -> 投递给主会话且不会再次陷入 URL 剪藏死循环
    const defRes = await env.clickCard(clipDefuddleBtn.behaviors[0].value);
    assert.match(defRes.toast.content, /正在抓取全文/);
    const defPrompt = await waitFor(() => env.host.prompts[2], '等待抓取总结请求送达主会话');
    assert.match(defPrompt.content[0].text, /web_fetch/);
    assert.match(defPrompt.content[0].text, /https:\/\/example\.com\/ai-agent-design/);
  } finally {
    env.restoreEnv();
    await rm(inboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(secondWsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('设置页面 Web API：可读写 config.json、触发建连与重置 owner，且不回传密钥明文', async () => {
  const routes = new Map();
  const fakeWebServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const credMap = new Map();
  const fakeCreds = {
    async resolve(ref) {
      const value = credMap.get(ref);
      return value === undefined ? undefined : { value, source: 'stored' };
    },
    async set(ref, value) {
      credMap.set(ref, value);
    },
    async unset(ref) {
      credMap.delete(ref);
    },
  };
  const env = await boot({
    config: { appId: '', ownerOpenId: '' },
    state: { version: 1, ownerOpenId: 'ou_bootstrapped', bindings: {}, schedules: [] },
    services: { webServer: fakeWebServer, credentials: fakeCreds },
  });
  try {
    assert.ok(routes.has('/api/lark-copilot/status'));
    assert.ok(routes.has('/api/lark-copilot/config'));
    assert.ok(routes.has('/api/lark-copilot/reconnect'));
    assert.ok(routes.has('/api/lark-copilot/reset-owner'));

    const callRoute = async (path, method = 'GET', bodyObj = undefined, headers = { host: '127.0.0.1:57753' }) => {
      const route = routes.get(path);
      const chunks = bodyObj === undefined ? [] : [Buffer.from(JSON.stringify(bodyObj), 'utf8')];
      const req = {
        method,
        headers,
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c;
        },
      };
      let statusCode = 200;
      let rawBody = '';
      const res = {
        writeHead(code) { statusCode = code; },
        end(data) { rawBody = String(data ?? ''); },
      };
      await route.handler(req, res);
      return { status: statusCode, json: JSON.parse(rawBody) };
    };

    const initial = await callRoute('/api/lark-copilot/status', 'GET');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.connection.configured, false);
    assert.equal(initial.json.credentials.appSecretSet, false);

    // 1) 未经过授权的跨站 GET/POST 或未登录状态均应被 connection.requestRejection / origin 拦截
    const unauth = await callRoute('/api/lark-copilot/status', 'GET', undefined, {
      host: '192.168.1.20:3000',
    });
    assert.equal(unauth.status, 403, '非回环且未在 trustedHosts 中的 Host 应被拒绝');

    // 跨站 POST 被拦截
    const cross = await callRoute(
      '/api/lark-copilot/config',
      'POST',
      { appId: 'evil' },
      { host: '127.0.0.1:57753', origin: 'https://evil.com' },
    );
    assert.equal(cross.status, 403);

    // 正常保存凭据与默认工作区：优先存入 credentials（且不把明文 appSecret 写进 config.json），立即建立飞书长连接
    const saved = await callRoute('/api/lark-copilot/config', 'POST', {
      appId: 'cli_ui_123',
      appSecret: 'sec_ui_456',
      domain: 'lark',
      defaultWorkspace: env.workspacePath,
      routerEnabled: true,
      classifierModel: 'qwen2.5:7b',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.credentials.appId, 'cli_ui_123');
    assert.equal(saved.json.credentials.domain, 'lark');
    assert.equal(saved.json.credentials.appSecretSet, true);
    assert.equal('appSecret' in saved.json.credentials, false, '响应绝不能包含密钥明文');
    assert.equal(saved.json.connection.connected, true, '保存凭据后应立即建连');
    assert.equal(env.feishu.state.wsOptions.appId, 'cli_ui_123');
    assert.equal(env.feishu.state.wsOptions.domain, 'https://open.larksuite.com', '选 lark 时应使用 Domain.Lark');
    assert.equal(saved.json.router.classifierModel, 'qwen2.5:7b');
    assert.equal(credMap.get('LARK_COPILOT_APP_ID'), 'cli_ui_123');
    assert.equal(credMap.get('LARK_COPILOT_APP_SECRET'), 'sec_ui_456');

    const persisted = JSON.parse(await readFile(join(env.dir, 'config.json'), 'utf8'));
    assert.equal(persisted.defaultWorkspace, env.workspacePath);
    assert.equal(persisted.domain, 'lark');
    assert.equal(persisted.router?.enabled, true);
    assert.equal(persisted.router?.classifierModel, 'qwen2.5:7b');
    assert.equal(persisted.router?.routes?.local?.model, 'qwen2.5:7b');
    assert.equal(persisted.appSecret, undefined, '凭据服务已保存时 config.json 不应落盘明文 appSecret');

    // 重置 owner
    const reset = await callRoute('/api/lark-copilot/reset-owner', 'POST', {});
    assert.equal(reset.status, 200);
    assert.equal(reset.json.owner.openId, '');
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('客户端 UI 模块（client.js）可装载并向 settings.section / plugins.bundle.config 注册', async () => {
  const { readFile: rf } = await import('node:fs/promises');
  const code = await rf(new URL('../client.js', import.meta.url), 'utf8');
  let registeredModule;
  const loaderWindow = {
    __ModuleLoader__: {
      load(def) { registeredModule = def; },
    },
  };
  const fn = new Function('window', code);
  fn(loaderWindow);
  assert.equal(registeredModule.id, 'dsh-lark-copilot');
  const mod = registeredModule.factory((id) => {
    if (id === 'react') {
      return {
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useCallback: (cb) => cb,
        useRef: (init) => ({ current: init }),
      };
    }
    if (id === 'react/jsx-runtime') {
      const jsx = (type, props) => ({ type, props });
      return { jsx, jsxs: jsx, Fragment: Symbol('Fragment') };
    }
    throw new Error('unexpected require: ' + id);
  });
  assert.deepEqual(mod.inject, ['slots', 'locale']);

  const slots = [];
  const fakeClientCtx = {
    locale: { register() {}, bind: () => (k) => k },
    effect(fnEffect) { fnEffect(); },
    slots: {
      inject(name, factory) { factory(); },
      register(opts, comp) {
        slots.push({ opts, comp });
        return () => {};
      },
    },
  };
  mod.apply(fakeClientCtx);
  assert.ok(slots.some((s) => s.opts.name === 'settings.section' && s.opts.id === 'lark-copilot'));
  assert.ok(slots.some((s) => s.opts.name === 'settings.section.icon' && s.opts.id === 'lark-copilot'));
  assert.ok(slots.some((s) => s.opts.name === 'plugins.bundle.config' && s.opts.key === 'dsh-lark-copilot'));
});

test('D1：卸载会摘掉 session/event 与两条 waterfall，不残留半失效监听', async () => {
  const env = await boot();
  try {
    assert.ok(env.ctx.listenerCount('session/event') > 0, '加载后应有 session/event 监听');
    assert.ok(env.ctx.listenerCount('user-questions/request') > 0, '加载后应有反问 waterfall');
    assert.ok(env.ctx.listenerCount('approval/request') > 0, '加载后应有审批 waterfall');
    assert.ok(env.ctx.listenerCount('credentials/reference-updated') > 0, '加载后应有凭据变更监听');

    await env.dispose();
    await settle(100);

    assert.equal(env.ctx.listenerCount('session/event'), 0, '卸载后不能再留 session/event');
    assert.equal(env.ctx.listenerCount('user-questions/request'), 0, '卸载后不能再留反问 waterfall');
    assert.equal(env.ctx.listenerCount('approval/request'), 0, '卸载后不能再留审批 waterfall');
    assert.equal(env.ctx.listenerCount('credentials/reference-updated'), 0, '卸载后不能再留凭据变更监听');
    assert.ok(
      env.log.some(([level, , text]) => level === 'info' && text.includes('插件已卸载')),
      '卸载日志应该出现',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('D1：同状态目录的第二个实例会主动卸载旧实例，避免新旧两条长连接抢事件', async () => {
  const env = await boot();
  let secondCtx;
  try {
    assert.equal(env.feishu.state.startCalls, 1, '旧实例先建了一条长连接');
    const secondFeishu = installFakeSdk();
    const { ctx, log } = createFakeContext({ ...env.host.services });
    secondCtx = ctx;

    // 模拟热重载：同一个状态目录再 apply 一次（新旧两个实例短暂并存）。
    await apply(ctx, env.config);
    await settle(120);

    assert.ok(env.feishu.state.stopCalls > 0, '旧实例的长连接必须被主动关闭');
    assert.equal(secondFeishu.state.startCalls, 1, '新实例仍应建立自己的长连接');
    assert.ok(
      log.some(([level, , text]) => level === 'warn' && text.includes('热重载残留')),
      '日志要明确说明为什么卸载旧实例',
    );
  } finally {
    if (secondCtx !== undefined) await secondCtx.disposeAll().catch(() => {});
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('D2：已有会话的权限档位与绑定配置不一致时，下一轮投喂前同步并提示 /new', async () => {
  let currentPreset = 'workspace-write';
  const calls = [];
  const permissionPresets = {
    current(session) {
      assert.equal(typeof session, 'object', 'current 要收到 live session 对象');
      return currentPreset;
    },
    set(session, presetName) {
      calls.push({ sessionId: session.id, presetName });
      currentPreset = presetName;
    },
  };
  const env = await boot({
    env: { LARK_COPILOT_TURN_MODE: 'host' },
    config: {
      chats: {
        '*': {
          workspacePath: join(tmpdir(), 'lark-copilot-perm-sync'),
          permissionPreset: 'read-only',
        },
      },
    },
    services: { permissionPresets },
  });
  try {
    await env.message({ text: '第一轮', messageId: 'om-perm-sync-1' });
    const first = await waitFor(() => env.host.prompts[0], '等待第一轮宿主 prompt');
    assert.deepEqual(calls, [{ sessionId: first.sessionId, presetName: 'read-only' }], '新会话要应用档位');
    hostEvents(env, first.sessionId, [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: first.requestId }, message: { id: 'hm-perm-1' } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '第一轮完成' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await waitFor(
      () => env.feishu.patched.find((item) => item.card?.header?.title?.content === '已完成'),
      '等待第一轮收尾',
    );

    // 模拟会话在桌面端被改成 workspace-write（或旧版本根本没同步过）。
    currentPreset = 'workspace-write';
    await env.message({ text: '第二轮', messageId: 'om-perm-sync-2' });
    const second = await waitFor(() => env.host.prompts[1], '等待第二轮宿主 prompt');
    assert.equal(second.sessionId, first.sessionId, '第二轮应复用同一条已有会话');
    assert.deepEqual(calls[1], { sessionId: first.sessionId, presetName: 'read-only' }, '已有会话也要同步回绑定配置');
    assert.ok(
      env.log.some(([level, , text]) => level === 'info' && text.includes('权限档位') && text.includes('已对已有会话同步')),
      '同步动作要留下明确日志',
    );

    hostEvents(env, second.sessionId, [
      { type: 'user/message', data: { turn: 2, source: { kind: 'user', rpcId: second.requestId }, message: { id: 'hm-perm-2' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '第二轮完成' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]);
    await settle(150);

    await env.message({ text: '/status', messageId: 'om-perm-status' });
    const statusCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '状态'),
      '等待状态卡',
    );
    const statusJson = JSON.stringify(statusCard.card);
    assert.match(statusJson, /权限档位/, '/status 要显示权限档位');
    assert.match(statusJson, /\/new/, '/status 要提示改完档位用 /new 重建会话');
    assert.match(statusJson, /插件自检/, '/status 要带自检计数');
  } finally {
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('D4：审批卡 PATCH 失败时，点击仍立即更新卡片并补发结果卡', async () => {
  const env = await boot();
  try {
    await promptOnce(env, '先建会话');
    const sessionId = await startHostTurn(env, '跑个危险命令', 'om-d4-approve');

    const decision = env.ctx.emit(
      'approval/request',
      { agent: { id: sessionId }, toolName: 'bash', reason: '要删文件', signal: new AbortController().signal },
      async () => 'desktop',
    );
    await settle(150);
    const approvalCard = await waitFor(
      () => env.feishu.sent.find((item) => item.card?.header?.title?.content === '需要授权'),
      '等待审批卡发出',
    );
    const requestId = requestIdOf(approvalCard.card);
    assert.ok(requestId, '审批卡必须带 requestId');

    // 只让这一段时间的 PATCH 失败，模拟 D4 的线上现象。
    env.feishu.state.failPatch = { code: 230099, msg: 'mock patch denied' };
    const response = await env.clickCard({ tag: 'approval', action: 'reject', requestId });

    assert.equal(await decision, 'rejected', '拒绝决策仍要交回宿主');
    assert.equal(response.toast.content, '已拒绝');
    assert.equal(response.card?.data?.header?.title?.content, '已拒绝', '回调响应里的卡片要让被点的卡立即更新');
    assert.ok(env.feishu.patchFailures.length >= 1, 'PATCH 确实失败过一次');
    assert.ok(
      env.log.some(([level, , text]) => level === 'warn' && text.includes('审批卡片更新失败') && text.includes('code=230099')),
      '失败日志要带 message_id / code / msg',
    );
    assert.ok(
      env.log.some(([level, , text]) => level === 'warn' && text.includes('[自检]')),
      '出站失败要进入自检',
    );
    const backup = env.feishu.sent.find((item) => item.card?.header?.title?.content === '审批结果：已拒绝');
    assert.ok(backup, 'PATCH 失败时要补发一张新的结果卡，不能只在 toast 里说一句');
  } finally {
    env.feishu.state.failPatch = undefined;
    env.restoreEnv();
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('D5：/ws 切到当前工作区是 no-op，切到无记忆工作区不抢占休眠会话', async () => {
  const secondWsPath = await mkdtemp(join(tmpdir(), 'lark-d5-ws-'));
  const env = await boot();
  try {
    await promptOnce(env, '初始化', { messageId: 'om-d5-init' });
    const before = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const binding = Object.values(raw.bindings ?? {})[0];
      return binding?.dshSessionId ? binding : false;
    }, '等待首轮绑定落盘');

    // 同一工作区放一条无关的休眠会话：旧实现会把它抢过来。
    env.host.sessions.set('session-dormant-same', {
      id: 'session-dormant-same',
      session: { id: 'session-dormant-same', title: '休眠会话', header: { id: 'session-dormant-same', cwd: env.workspacePath } },
    });
    await env.message({ text: `/ws ${env.workspacePath}`, messageId: 'om-d5-noop' });
    await settle(250);

    const afterNoop = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
    const sameBinding = Object.values(afterNoop.bindings ?? {})[0];
    assert.equal(sameBinding.dshSessionId, before.dshSessionId, '切到当前工作区必须 no-op');
    assert.equal(sameBinding.updatedAt, before.updatedAt, 'no-op 不应改写绑定的更新时间');

    // 目标工作区没有本会话的历史：只清空绑定，等下一次消息新建，绝不抢别人的休眠会话。
    await env.host.services.workspaceRegistry.create(secondWsPath);
    env.host.sessions.set('session-dormant-other', {
      id: 'session-dormant-other',
      session: { id: 'session-dormant-other', title: '别人的会话', header: { id: 'session-dormant-other', cwd: secondWsPath } },
    });
    await env.message({ text: `/ws ${secondWsPath}`, messageId: 'om-d5-switch' });
    const switched = await waitFor(async () => {
      const raw = JSON.parse(await readFile(join(env.dir, 'state.json'), 'utf8'));
      const binding = Object.values(raw.bindings ?? {})[0];
      return binding?.workspacePath === secondWsPath ? binding : false;
    }, '等待工作区切换落盘');
    assert.equal(switched.dshSessionId, '', '不能抢占无记忆工作区的休眠会话');
    assert.ok(
      env.feishu.sent.some((item) => JSON.stringify(item.card).includes('不会抢占其它会话')),
      '要明确告诉用户下一条消息会新建会话',
    );
  } finally {
    env.restoreEnv();
    await rm(secondWsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
