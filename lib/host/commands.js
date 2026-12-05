/** 文本命令：`/new`、`/switch`、`/stop`、`/status`、`/router`、`/help`。只对 owner 生效。 */

import { DEFAULT_PERMISSION_PRESET } from '../common/constants.js';
import { NOTE_MODE_DEFAULT_MINUTES } from '../core/note-mode.js';
import { buildCard, button, buttonGroup, buttonStack, divider, markdown } from '../core/cards.js';

/**
 * 统计某个飞书会话（chatId）当前在跑的任务数；不传 chatId 时返回全局在跑数。
 *
 * @param runningRuns 在跑任务 Map（`run_${feishuMessageId}` → AbortController）
 * @param turns 轮次注册表
 * @param chatId 目标飞书会话 ID
 * @returns 在跑任务数
 */
export function countRunningForChat(runningRuns, turns, chatId = '') {
  if (!runningRuns || typeof runningRuns.keys !== 'function') return 0;
  if (!chatId || typeof turns?.byFeishuMessage !== 'function') return runningRuns.size ?? 0;
  let count = 0;
  for (const runId of runningRuns.keys()) {
    const msgId = String(runId).startsWith('run_') ? String(runId).slice(4) : '';
    const turn = msgId !== '' ? turns.byFeishuMessage(msgId) : undefined;
    if (turn !== undefined && turn.chatId !== chatId) continue;
    count += 1;
  }
  return count;
}

/**
 * 构造多工作区漫游面板卡片（`/ws`）。
 *
 * @param options.key 绑定键
 * @param options.binding 当前绑定
 * @param options.workspaces 可用工作区列表
 * @returns 卡片对象
 */
export function buildWorkspacePickerCard({ key, binding, workspaces, chatType }) {
  const effectiveChatType = chatType || binding?.chatType || 'p2p';
  const list = Array.isArray(workspaces) ? workspaces : [];
  if (list.length === 0) {
    return buildCard({
      title: '切换工作区',
      color: 'blue',
      elements: [markdown('当前宿主没有已注册的工作区，可用 `/ws </abs/path>` 直接挂载新目录。')],
    });
  }
  const lines = [
    `当前工作区：\`${binding?.workspacePath || '（未绑定）'}\``,
    `当前会话：\`${binding?.dshSessionId || '（待新建）'}\``,
    '',
    '点击下方工作区即可一键漫游切换（自动恢复你在该工作区上次活跃的会话）：',
  ];
  const buttons = list.map((ws, idx) => {
    const prefix = ws.active ? '✓ ' : '📁 ';
    const countLabel = ws.sessionCount > 0 ? ` · ${ws.sessionCount} 会话` : '';
    return button({
      name: `ws_pick_${idx}`,
      text: `${prefix}${ws.title}${countLabel}`,
      type: ws.active ? 'primary' : 'default',
      width: 'fill',
      value: {
        tag: 'workspace-switch',
        action: 'pick',
        key,
        chatType: effectiveChatType,
        workspacePath: ws.path,
      },
    });
  });
  return buildCard({
    title: '多工作区漫游台',
    color: 'blue',
    elements: [
      markdown(lines.join('\n')),
      divider(),
      ...buttonStack(buttons),
    ],
  });
}

/**
 * 构造移动工作台「实况总控台」卡片（`/status` 或 `/panel`）。
 *
 * @param options.key 绑定键
 * @param options.chatType 会话类型
 * @param options.binding 当前绑定
 * @param options.workspaces 可用工作区列表
 * @param options.runningCount 当前在跑的任务数
 * @param options.isConnected 长连接状态
 * @param options.routerCfg 意图路由配置
 * @param options.healthSnapshot 本地模型健康状态
 * @param options.selfCheck 插件自检快照（可选）
 * @returns 卡片对象
 */
export function buildDashboardCard({
  key,
  chatType = 'p2p',
  binding,
  workspaces = [],
  runningCount = 0,
  isConnected = true,
  routerCfg,
  healthSnapshot,
  selfCheck,
}) {
  const connBadge = isConnected ? '🟢 在线' : '🔴 离线';
  const runBadge = runningCount > 0 ? `⚡ ${runningCount} 个任务执行中` : '💤 空闲待命';
  const localHealthBadge = routerCfg?.enabled
    ? (healthSnapshot?.state === 'open' ? '🟠 熔断降级中' : '🟢 本地路由开启')
    : '⚪ 路由未开启';
  const wsSummary = workspaces.length > 0
    ? workspaces.map((w) => `${w.active ? '👉 ' : ''}\`${w.title}\`(${w.sessionCount})`).join(' · ')
    : (binding?.workspacePath ? `\`${binding.workspacePath}\`` : '（无）');

  const lines = [
    `**状态**：${connBadge} ｜ **负载**：${runBadge}`,
    `**当前工作区**：\`${binding?.workspacePath || '（未绑定）'}\``,
    `**当前会话**：\`${binding?.dshSessionId || '（待新建）'}\`${binding?.title ? `（${binding.title}）` : ''}`,
    binding?.localSessionId ? `**本地会话**：\`${binding.localSessionId}\`` : '',
    `**权限档位**：\`${binding?.permissionPreset || DEFAULT_PERMISSION_PRESET}\` ｜ **意图路由**：${localHealthBadge}`,
    '> 权限档位会在下一轮投喂前同步到当前会话；改完档位若没生效，发送 `/new` 重建会话。',
    selfCheck === undefined
      ? ''
      : `**插件自检**：入站 ${selfCheck.inboundMessages ?? 0} · 开卡 ${selfCheck.cardsOpened ?? 0} · 失败 ${selfCheck.failures ?? 0}${selfCheck.orphanHostMessages > 0 ? ` · 孤儿轮次 ${selfCheck.orphanHostMessages}` : ''}`,
    `**工作区一览**：${wsSummary}`,
  ].filter(Boolean);

  const actionButtons = [];
  if (chatType !== 'group') {
    actionButtons.push(
      button({
        name: 'note_mode_on',
        text: `开启速记 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`,
        type: 'primary',
        value: { tag: 'note-mode', action: 'on' },
      }),
    );
  }
  if (binding) {
    actionButtons.push(
      button({
        name: 'open_switch_picker',
        text: '🎛️ 切换会话',
        value: { tag: 'session-switch', action: 'open', key },
      }),
    );
  }
  actionButtons.push(
    button({
      name: 'open_ws_picker',
      text: '📁 切换工作区',
      value: { tag: 'workspace-switch', action: 'open', key, chatType },
    }),
    button({
      name: 'dashboard_refresh',
      text: '🔄 刷新实况',
      value: { tag: 'dashboard', action: 'refresh', key },
    }),
    button({
      name: 'dashboard_pin',
      text: '📌 置顶总控台',
      value: { tag: 'dashboard', action: 'pin', key },
    }),
  );
  if (runningCount > 0) {
    actionButtons.push(
      button({
        name: 'dashboard_stop_all',
        text: `🛑 停止任务 (${runningCount})`,
        type: 'danger',
        value: { tag: 'dashboard', action: 'stop', key },
      }),
    );
  }

  return buildCard({
    title: '状态',
    color: runningCount > 0 ? 'blue' : 'wathet',
    elements: [
      markdown(lines.join('\n')),
      divider(),
      ...buttonGroup(actionButtons),
    ],
  });
}

/**
 * 构造可视化会话切换面板卡片（包含主会话与派生的子会话）。
 *
 * @param options.key 绑定键
 * @param options.binding 当前绑定
 * @param options.sessions 同工作区最近会话列表
 * @returns 卡片对象
 */
export function buildSwitchPickerCard({ key, binding, sessions }) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (list.length === 0) {
    return buildCard({
      title: '切换会话',
      color: 'blue',
      elements: [
        markdown(`工作区：\`${binding?.workspacePath ?? ''}\`\n\n当前工作区还没有可切换的会话，发一条普通消息即可创建。`),
      ],
    });
  }
  const lines = [
    `工作区：\`${binding?.workspacePath ?? ''}\``,
    `当前绑定：\`${binding?.dshSessionId || '（未建会话）'}\``,
    '',
    '点击下方按钮即可一键切换当前飞书窗口绑定的会话：',
  ];
  const buttons = list.map((item, idx) => {
    const shortId = item.id.replace(/^session-/, '').slice(0, 8);
    const kindTag = item.parentSessionId ? '[子会话] ' : '';
    const rawTitle = (item.title || '无标题会话').trim();
    const clippedTitle = rawTitle.length > 20 ? `${rawTitle.slice(0, 19)}…` : rawTitle;
    const prefix = item.active ? '✓ ' : '';
    return button({
      name: `switch_session_${idx}`,
      text: `${prefix}${kindTag}${clippedTitle} (${shortId})`,
      type: item.active ? 'primary' : 'default',
      width: 'fill',
      value: {
        tag: 'session-switch',
        action: 'pick',
        key,
        sessionId: item.id,
      },
    });
  });
  return buildCard({
    title: '切换工作区会话',
    color: 'blue',
    elements: [
      markdown(lines.join('\n')),
      divider(),
      ...buttonStack(buttons),
    ],
  });
}

/**
 * 建命令处理器。
 *
 * @param deps.binder 绑定器
 * @param deps.notice 发提示卡
 * @param deps.runningRuns 正在跑的执行表（停止用）
 * @param deps.turns 轮次注册表（按当前会话过滤 /stop，可选）
 * @param deps.getOwner 取 owner open_id
 * @param deps.isConnected 长连接是否已建立
 * @param deps.getRouterConfig 取当前意图路由配置（可选）
 * @param deps.setRouterEnabled 运行期开关意图路由（可选）
 * @param deps.getRouterStatus 取意图路由状态与命中统计（可选）
 * @param deps.getSelfCheck 取插件自检快照（可选）
 * @param deps.ollama Ollama 客户端（健康探测用，可选）
 * @returns 处理函数 `(event, key, command) => Promise<void>`
 */
export function createCommandHandler({
  binder,
  notice,
  sendCard,
  runningRuns,
  turns,
  getOwner,
  isConnected,
  getRouterConfig,
  setRouterEnabled,
  getRouterStatus,
  getSelfCheck,
  ollama,
}) {
  /**
   * 给切换/绑定类提示补一行权限说明：已有会话会在下一轮投喂前同步，未生效时用 `/new` 兜底。
   *
   * @param binding 当前绑定
   * @returns 提示行（没有档位时空串）
   */
  function permissionHint(binding) {
    const preset = typeof binding?.permissionPreset === 'string' ? binding.permissionPreset : '';
    if (preset === '') return '';
    return `\n权限档位：${preset}（下一轮自动同步；改完未生效请 /new）`;
  }
  return async function handleCommand(event, key, command) {
    const binding = binder.get(key);
    // 速记入口直接挂在帮助卡与状态卡上：群聊不参与速记模式，所以只在私聊放。
    // 当显式传入了 router 配置且未开启路由但 inboxDir 为空时，只有真的完全禁用才隐藏；默认私聊仍保留入口。
    const noteEntry = event.chatType === 'group'
      ? undefined
      : [button({
          name: 'note_mode_on',
          text: `开启速记 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`,
          type: 'primary',
          value: { tag: 'note-mode', action: 'on' },
        })];
    switch (command.name) {
      case 'new': {
        // CLI 路径下"新建会话"= 清空绑定里的 sessionId，下一条消息会让 CLI 建一条新会话。
        if (binding === undefined) {
          await notice(event.chatId, '还没有绑定', '先发一条消息建绑定。');
          return;
        }
        const target = (command.arg || '').trim().toLowerCase();
        if (target === 'local') {
          binder.clearSessionId(key, 'local');
          await notice(event.chatId, '已新建本地会话', `下一条本地路由消息会开一条新会话\n工作区：${binding.workspacePath}`);
          return;
        }
        if (target === 'all') {
          binder.clearSessionId(key, 'dsh');
          binder.clearSessionId(key, 'local');
          await notice(event.chatId, '已新建全部会话', `主会话与本地会话已清空，下一条消息会各自开新会话\n工作区：${binding.workspacePath}`);
          return;
        }
        if (target === '' || target === 'dsh') {
          binder.clearSessionId(key, 'dsh');
          await notice(event.chatId, '已新建会话', `下一条消息会开一条新会话\n工作区：${binding.workspacePath}`);
          return;
        }
        await notice(event.chatId, '用法', '/new [dsh|local|all]');
        return;
      }
      case 'ws':
      case 'workspace': {
        const arg = (command.arg || '').trim();
        if (arg === '') {
          const listed = (await binder.listAvailableWorkspaces?.(key)) ?? { binding, workspaces: [] };
          const card = buildWorkspacePickerCard({
            key,
            binding: listed.binding,
            workspaces: listed.workspaces,
            chatType: event.chatType,
          });
          if (typeof sendCard === 'function') {
            await sendCard(event.chatId, card, '多工作区漫游台');
          } else {
            await notice(event.chatId, '多工作区漫游台', `共 ${listed.workspaces.length} 个工作区`);
          }
          return;
        }
        const switched = await binder.switchWorkspace?.(key, arg, event);
        if (switched === undefined || switched.error !== undefined) {
          await notice(event.chatId, '切换工作区失败', switched?.error ?? '不支持切换工作区');
          return;
        }
        if (switched.noop === true) {
          await notice(
            event.chatId,
            '已经在当前工作区',
            `当前工作区：${switched.binding.workspacePath}\n当前会话：${switched.binding.dshSessionId || '（待新建）'}（绑定未改动）`,
          );
          return;
        }
        const sessionLine = switched.binding.dshSessionId
          ? switched.binding.dshSessionId
          : '（没有本会话的历史，下一条消息新建，不会抢占其它会话）';
        await notice(
          event.chatId,
          '已切换工作区',
          `当前工作区：${switched.binding.workspacePath}\n当前会话：${sessionLine}${permissionHint(switched.binding)}`,
        );
        return;
      }
      case 'switch': {
        const arg = (command.arg || '').trim();
        if (arg === '') {
          const listed = await binder.listWorkspaceSessions?.(key);
          if (listed === undefined || listed.error !== undefined) {
            await notice(event.chatId, '切换会话', listed?.error ?? '用法：/switch <会话ID 前缀>');
            return;
          }
          const card = buildSwitchPickerCard({ key, binding: listed.binding, sessions: listed.sessions });
          if (typeof sendCard === 'function') {
            await sendCard(event.chatId, card, '切换工作区会话');
          } else {
            await notice(event.chatId, '切换工作区会话', `当前共有 ${listed.sessions.length} 条会话`);
          }
          return;
        }
        const result = await binder.switchSession(key, arg);
        await notice(
          event.chatId,
          '切换会话',
          result.error ?? `现在绑定到 ${result.binding.dshSessionId}（${result.binding.title || '无标题'}）${permissionHint(result.binding)}`,
        );
        return;
      }
      case 'stop': {
        const stopAll = (command.arg || '').trim().toLowerCase() === 'all';
        let cancelled = 0;
        for (const [runId, controller] of runningRuns.entries()) {
          if (!stopAll && turns?.byFeishuMessage !== undefined) {
            const msgId = runId.startsWith('run_') ? runId.slice(4) : '';
            const turn = msgId !== '' ? turns.byFeishuMessage(msgId) : undefined;
            if (turn !== undefined && turn.chatId !== event.chatId) continue;
          }
          controller.abort();
          cancelled += 1;
        }
        await notice(event.chatId, '停止', cancelled > 0 ? `已请求停止 ${cancelled} 个执行` : '当前没有在跑的任务');
        return;
      }
      case 'router': {
        const sub = (command.arg || 'status').trim().toLowerCase();
        if (sub === 'on') {
          setRouterEnabled?.(true);
          await notice(event.chatId, '意图路由已开启', '本次运行期间将由意图路由器自动分流（支持 /note、/loc、/dsh 强制指定）。');
          return;
        }
        if (sub === 'off') {
          setRouterEnabled?.(false);
          await notice(event.chatId, '意图路由已暂停', '本次运行期间所有普通消息直接交由主会话（DSH）处理；仍可使用 /note、/loc、/dsh。');
          return;
        }
        if (sub !== '' && sub !== 'status') {
          await notice(event.chatId, '用法', '/router [status|on|off]');
          return;
        }
        if (typeof getRouterStatus !== 'function') {
          await notice(event.chatId, '意图路由', '路由状态不可用。');
          return;
        }
        const { config: cfg, override, stats, health: healthSnapshot } = getRouterStatus();
        const probe = ollama
          ? await ollama.healthCheck({ baseUrl: cfg.ollamaBaseUrl })
          : { ok: false, error: '未初始化 Ollama 客户端' };
        const overrideNote = override === undefined ? '' : '（运行时覆盖）';
        const switchLine = `开关：${cfg.enabled ? '开启' : '关闭'}${overrideNote}${cfg.groupEnabled ? ' · 群聊已启用' : ''}`;
        const modelList = Array.isArray(probe.models) && probe.models.length > 0
          ? `：${probe.models.slice(0, 6).join(', ')}${probe.models.length > 6 ? '…' : ''}`
          : '';
        const ollamaLine = probe.ok
          ? `Ollama：在线（${cfg.ollamaBaseUrl}，已装 ${probe.models?.length ?? 0} 个模型${modelList}）`
          : `Ollama：离线（${cfg.ollamaBaseUrl}，${probe.error || '不可用'}）`;
        const classifierLine = `分类模型：${cfg.classifierModel}（超时 ${cfg.timeoutMs}ms，保活 ${cfg.keepAlive}）`;
        const noteRuleLine = cfg.enabled === false
          ? '记事规则：未生效（路由已关闭）'
          : !cfg.routes?.obsidian?.inboxDir
            ? '记事规则：未生效（未配置待整理目录）'
            : '记事规则：开启（“记一下/备忘/灵感…” 直达待整理，不经过分类器）';
        // 健康快照来自 createHealthMonitor：熔断打开时给剩余冷却秒数，命令层不用自己再探一次。
        const localHealthLine = healthSnapshot === undefined || healthSnapshot === null
          ? '本地模型：未知'
          : `本地模型：${healthSnapshot.state === 'open' ? 'open' : 'closed'}（连续失败 ${healthSnapshot.failures ?? 0} 次，剩余 ${Math.max(
            0,
            Math.ceil((Number(healthSnapshot.openUntil ?? 0) - Date.now()) / 1000),
          )}s 后重试）`;
        const dshDesc = [cfg.routes?.dsh?.provider, cfg.routes?.dsh?.model].filter(Boolean).join('/') || '默认';
        const localDesc = [cfg.routes?.local?.provider, cfg.routes?.local?.model].filter(Boolean).join('/') || '默认';
        const obsidianDesc = cfg.routes?.obsidian?.inboxDir || '（未配置 inboxDir）';
        const routesLine = [
          '路由配置：',
          `- dsh（${cfg.routes?.dsh?.label || '主会话'}）：${dshDesc}`,
          `- local（${cfg.routes?.local?.label || '本地模型'}）：${localDesc}`,
          `- obsidian（${cfg.routes?.obsidian?.label || '待整理'}）：${obsidianDesc}`,
        ].join('\n');
        const statsLine = `命中统计：dsh ${stats?.dsh ?? 0} · local ${stats?.local ?? 0} · obsidian ${stats?.obsidian ?? 0} · fallback ${stats?.fallback ?? 0} · note ${stats?.note ?? 0} · override ${stats?.override ?? 0}`;
        await notice(event.chatId, '意图路由状态', [switchLine, ollamaLine, classifierLine, noteRuleLine, localHealthLine, routesLine, statsLine].join('\n'));
        return;
      }
      case 'panel':
      case 'dashboard':
      case 'status': {
        const routerStatus = typeof getRouterStatus === 'function' ? getRouterStatus() : undefined;
        const routerCfg = routerStatus?.config ?? (typeof getRouterConfig === 'function' ? getRouterConfig() : undefined);
        const wsListed = (await binder.listAvailableWorkspaces?.(key)) ?? { binding, workspaces: [] };
        const dashCard = buildDashboardCard({
          key,
          chatType: event.chatType,
          binding: wsListed.binding ?? binding,
          workspaces: wsListed.workspaces,
          runningCount: countRunningForChat(runningRuns, turns, event.chatId),
          isConnected: isConnected(),
          routerCfg,
          healthSnapshot: routerStatus?.health,
          selfCheck: typeof getSelfCheck === 'function' ? getSelfCheck() : undefined,
        });
        if (typeof sendCard === 'function') {
          await sendCard(event.chatId, dashCard, '状态');
        } else {
          await notice(event.chatId, '状态', `绑定：${binding?.dshSessionId || '（还没有）'}\n连接：${isConnected() ? '已连接' : '未连接'}`, noteEntry);
        }
        return;
      }
      case 'help':
      default: {
        const helpLines = [
          '/new [local|all] —— 在当前工作区新建会话（默认主会话，local 重置本地会话）',
          '/ws [路径或名称] —— 打开多工作区漫游面板或直接切换到指定工作区',
          '/switch [会话ID前缀] —— 打开可视化会话切换面板或按前缀切换会话',
          '/stop [all] —— 停止当前会话（或全部）正在运行的任务',
          '/status（或 /panel） —— 打开移动工作台实况总控卡（支持一键置顶）',
          '/help —— 这份说明',
          '/note <内容> —— 直接追加到速记待整理',
          `/note on|off|status —— 速记模式：窗口内每条消息直接写入待整理（默认 ${NOTE_MODE_DEFAULT_MINUTES} 分钟）`,
          '/loc <内容> —— 直接交给本地模型回答',
          '/dsh <内容> —— 直接交给主会话处理',
          '/router [on|off|status] —— 查看或开关意图路由',
        ];
        await notice(event.chatId, '可用命令', helpLines.join('\n'), noteEntry);
      }
    }
  };
}
