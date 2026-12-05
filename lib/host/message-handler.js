/** 入站消息处理：owner/群聊门禁 → 命令 → 意图路由 → Obsidian 速记或交给一轮执行器。 */

import { join } from 'node:path';
import { bindingKeyOf } from '../core/binding.js';
import { buildCard, button, buttonGroup, divider, markdown } from '../core/cards.js';
import { NOTE_MODE_DEFAULT_MINUTES, formatRemaining } from '../core/note-mode.js';
import { ROUTES, ROUTE_COMMANDS } from '../core/router.js';
import { cleanUserText, extractStandaloneUrl, parseCommand } from '../core/text.js';
import { errorMessage } from './services.js';
import { noteModeButton, parseNoteModeArg } from './note-mode-ui.js';

/**
 * 构造纯链接「超级剪藏舱」交互卡片：当用户在飞书随手甩入一个纯 URL 时弹出，一键选择处理方式。
 *
 * @param options.url 识别出的链接
 * @param options.messageId 触发的飞书消息 ID
 * @param options.key 绑定键
 * @returns 卡片对象
 */
export function buildUrlClipperCard({ url, messageId, key, hasNoteInbox = true }) {
  const buttons = [];
  if (hasNoteInbox) {
    buttons.push(
      button({
        name: 'clip_obsidian',
        text: '📥 存入速记待整理',
        type: 'primary',
        value: { tag: 'clip-url', action: 'obsidian', url, messageId, key },
      }),
    );
  }
  buttons.push(
    button({
      name: 'clip_defuddle',
      text: '📖 抓取全文并深度总结',
      type: hasNoteInbox ? 'default' : 'primary',
      value: { tag: 'clip-url', action: 'defuddle', url, messageId, key },
    }),
    button({
      name: 'clip_dsh',
      text: '💬 直接交主会话处理',
      value: { tag: 'clip-url', action: 'dsh', url, messageId, key },
    }),
  );
  return buildCard({
    title: '🔗 超级剪藏舱 · 收到链接',
    color: 'blue',
    elements: [
      markdown(`识别到外部链接：\n${url}\n\n请选择处理方式：`),
      divider(),
      ...buttonGroup(buttons),
    ],
  });
}

/**
 * 建消息处理器。
 *
 * @param deps.logger 日志
 * @param deps.refreshLocalConfig 热加载本机配置
 * @param deps.owner 取 owner open_id
 * @param deps.bootstrapOwner 首次私聊自举 owner
 * @param deps.groupGate 群聊门禁
 * @param deps.answerers 反问/审批应答句柄（自由文本答案要先在这里认领）
 * @param deps.notice 发提示卡
 * @param deps.handleCommand 文本命令处理器
 * @param deps.quotedContextOf 取引用消息上下文
 * @param deps.runtimeConfig 运行期配置
 * @param deps.intentRouter 意图路由器
 * @param deps.noteMode 速记模式状态机
 * @param deps.noteModeUi 速记模式 UI（`apply`，用于 `/note on|off|status`）
 * @param deps.obsidianInbox 待整理写入器
 * @param deps.routeHistory 跨路由短期历史
 * @param deps.saveRouteAction 记录卡片纠错上下文
 * @param deps.outbound 出站句柄
 * @param deps.binder 绑定器
 * @param deps.runTurn 跑一轮
 * @param deps.quoteSessionOf 查「被引用消息来自哪条会话」：message_id → sessionId（可选，通知与回答卡都覆盖）
 * @returns 处理函数 `(event) => Promise<void>`
 */
export function createMessageHandler({
  logger,
  stateDir = '',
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
}) {
  /**
   * 下载消息内附带的图片（支持纯图片消息与 post 富文本内嵌图片）。
   *
   * @param event 消息事件
   * @param targetDir 保存目录
   * @returns 下载成功的本地绝对路径数组
   */
  async function downloadInboundImages(event, targetDir) {
    const keys = Array.isArray(event?.imageKeys) ? event.imageKeys : [];
    if (keys.length === 0 || !targetDir || typeof outbound?.downloadMessageResource !== 'function') return [];
    const paths = [];
    for (const key of keys) {
      const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, '_');
      const targetPath = join(targetDir, `${event.messageId || Date.now()}_${safeKey}.png`);
      const res = await outbound.downloadMessageResource({
        messageId: event.messageId,
        fileKey: key,
        type: 'image',
        targetPath,
      });
      if (res?.path) {
        paths.push(res.path);
      } else {
        logger.warn(`下载飞书入站图片失败（${key}）：${res?.error ?? '未知原因'}`);
      }
    }
    return paths;
  }

  /**
   * 下载消息内附带的文档附件或原生语音条（`file` / `audio` / `media`）。
   *
   * @param event 消息事件
   * @param targetDir 保存目录
   * @returns `{ path, fileName, resourceType, durationMs? }[]`
   */
  async function downloadInboundAttachments(event, targetDir) {
    const list = Array.isArray(event?.attachments) ? event.attachments : [];
    if (list.length === 0 || !targetDir || typeof outbound?.downloadMessageResource !== 'function') return [];
    const saved = [];
    for (const item of list) {
      const safeName = String(item.fileName || item.fileKey).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
      const targetPath = join(targetDir, `${event.messageId || Date.now()}_${safeName}`);
      const res = await outbound.downloadMessageResource({
        messageId: event.messageId,
        fileKey: item.fileKey,
        type: 'file',
        targetPath,
      });
      if (res?.path) {
        saved.push({ ...item, path: res.path });
      } else {
        logger.warn(`下载飞书入站附件失败（${item.fileKey}）：${res?.error ?? '未知原因'}`);
      }
    }
    return saved;
  }
  /**
   * 处理一条私聊/群聊消息。
   *
   * @param event 归一化后的消息事件
   */
  return async function onMessage(event) {
    if (event.senderType === 'app') return;
    await refreshLocalConfig();

    // 挂着的自由文本反问：owner 在这个会话里的下一条普通消息就是答案。
    const rawText = typeof event.text === 'string' ? event.text.trim() : '';
    if (rawText !== '' && !rawText.startsWith('/') && event.senderOpenId === owner()
      && answerers.question.takeTextAnswer({
        chatId: event.chatId,
        senderOpenId: event.senderOpenId,
        text: rawText,
      })) {
      logger.info('这条消息被当作自由文本反问的答案');
      return;
    }

    const isGroup = event.chatType === 'group';
    // 群聊按「群」一条会话：忽略话题 ID，免得同一个群按话题裂成多条会话。
    const key = bindingKeyOf({
      appId: event.appId,
      tenantKey: event.tenantKey,
      chatId: event.chatId,
      threadId: isGroup ? '' : event.threadId,
    });

    if (!isGroup) {
      if (bootstrapOwner(event)) {
        const defaultWs = binder.chatConfigOf(event.chatId, 'p2p')?.workspacePath || '';
        const wsLine = defaultWs ? `\n默认工作区：\`${defaultWs}\`` : '';
        await notice(
          event.chatId,
          '已绑定',
          `这是你的私人 Agent。第一条消息会按配置里的工作区建会话。${wsLine}\n\n可随时点击下方快捷入口切换工作区或打开实况总控台：`,
          [
            button({
              name: 'welcome_ws_picker',
              text: '📁 切换工作区',
              value: { tag: 'workspace-switch', action: 'open', key },
            }),
            button({
              name: 'welcome_dashboard',
              text: '🎛️ 实况总控台',
              value: { tag: 'dashboard', action: 'refresh', key },
            }),
          ],
        );
      }
      const me = owner();
      if (me === '' || event.senderOpenId !== me) {
        logger.info(`拒绝非 owner 的消息（${event.senderOpenId || '未知'}）`);
        return;
      }
    } else if ((await groupGate.gate(event, key)) !== 'continue') {
      return;
    }
    const text = cleanUserText(event.text);
    const hasImages = Array.isArray(event.imageKeys) && event.imageKeys.length > 0;
    const hasAttachments = Array.isArray(event.attachments) && event.attachments.length > 0;
    if (text === '' && !hasImages && !hasAttachments) return;

    // 命令必须在建绑定之前处理：`/new`、`/stop`、`/status`、`/router` 都不该顺手建一条会话。
    const command = parseCommand(text);
    // `/note on|off|status` 是速记模式的开关；其余 `/note <内容>` 仍是单次写入。
    const noteModeArg = command !== undefined && command.name === 'note' ? parseNoteModeArg(command.arg) : undefined;
    if (noteModeArg !== undefined) {
      if (isGroup) {
        await notice(event.chatId, '群聊不支持速记模式', '速记模式只在私聊里开启，避免把群里的聊天全部写进笔记。');
        return;
      }
      await noteModeUi.apply(event.chatId, noteModeArg.action, noteModeArg.minutes);
      return;
    }
    let forcedRoute;
    let effectiveText = text;
    if (command !== undefined) {
      if (ROUTE_COMMANDS[command.name] === undefined) {
        // 群聊里命令只给 owner：`/new`、`/stop` 这类会动到整条会话。
        if (isGroup && event.senderOpenId !== owner()) {
          await notice(event.chatId, '只有 owner 能用命令', '群聊里的 /new、/switch、/stop、/router 只对 owner 生效。');
          return;
        }
        await handleCommand(event, key, command);
        return;
      }
      forcedRoute = ROUTE_COMMANDS[command.name];
      effectiveText = command.arg;
      if (isGroup && forcedRoute === ROUTES.OBSIDIAN && event.senderOpenId !== owner()) {
        await notice(event.chatId, '只有 owner 能写入待整理', '群聊里的 /note 命令只对 owner 生效。');
        return;
      }
    }

    // 引用回复时把被引用消息的正文补进这一轮，路由分类与模型都有上下文。
    const quoted = await quotedContextOf(event);
    if (forcedRoute !== undefined && effectiveText === '' && quoted === '' && !hasImages && !hasAttachments) {
      await notice(event.chatId, '缺少内容', `用法：/${command.name} <内容>（或先引用一条消息再发 /${command.name}）`);
      return;
    }

    const routerConfig = runtimeConfig.get().router;
    const hasNoteInbox = Boolean(routerConfig?.routes?.obsidian?.inboxDir);
    const isNoteModeActive = !isGroup && noteMode.isActive(event.chatId);

    // 超级剪藏舱：私聊发送纯 URL（未开启速记模式、无引用、非强制命令）时，弹出选择卡（未配置/未嗅探到速记目录时隐藏存入待整理按钮）。
    const standaloneUrl =
      !isGroup && !isNoteModeActive && forcedRoute === undefined && quoted === '' && !hasImages && !hasAttachments && !event.skipUrlClipper
        ? extractStandaloneUrl(effectiveText)
        : undefined;
    if (standaloneUrl !== undefined) {
      const clipCard = buildUrlClipperCard({
        url: standaloneUrl.url,
        messageId: event.messageId,
        key,
        hasNoteInbox,
      });
      await outbound.replyCard({ chatId: event.chatId, messageId: event.messageId, card: clipCard });
      return;
    }

    // 带图片或文档/语音附件的消息若不在速记模式或显式 /note 下，跳过本地小模型分类，直接交由主会话。
    const decision = (hasImages || hasAttachments) && forcedRoute === undefined && !isNoteModeActive
      ? {
          route: ROUTES.DSH,
          source: 'media-direct',
          confidence: 1,
          reason: '消息含图片或文件附件，直达主会话',
          needsCrossContext: false,
          obsidianItems: [],
        }
      : await intentRouter.decide({
          chatId: event.chatId,
          isGroup,
          text: effectiveText,
          quoted,
          hasImages: hasImages || hasAttachments,
          forcedRoute,
          noteMode: isNoteModeActive,
          config: routerConfig,
        });
    if (decision.source !== 'bypass') {
      logger.info(
        `意图路由：${decision.route}（${decision.source}，置信度 ${decision.confidence.toFixed(2)}${decision.reason ? `，${decision.reason}` : ''}）`,
      );
    }

    // 分支 A：Obsidian 速记（不建工作区绑定，直接写入当天文件并回带撤销/转交按钮的确认卡）。
    if (decision.route === ROUTES.OBSIDIAN) {
      const inboxDir = routerConfig.routes.obsidian.inboxDir;
      if (!inboxDir) {
        await notice(
          event.chatId,
          '未配置速记待整理目录',
          '请在 DSH「设置 → 飞书 Copilot」高级选项（或环境变量 LARK_COPILOT_OBSIDIAN_INBOX_DIR）中指定目录。',
        );
        return;
      }
      const downloadedObsidianImages = hasImages
        ? await downloadInboundImages(event, join(inboxDir, 'assets'))
        : [];
      const downloadedObsidianFiles = hasAttachments
        ? await downloadInboundAttachments(event, join(inboxDir, 'assets'))
        : [];
      const imageMarkdownItems = downloadedObsidianImages.map((imgPath) => `![](assets/${imgPath.split('/').pop()})`);
      const fileMarkdownItems = downloadedObsidianFiles.map(
        (att) => `[📎 ${att.fileName}](assets/${att.path.split('/').pop()})`,
      );
      const textItems = (decision.obsidianItems ?? []).filter(
        (item) => !((hasImages || hasAttachments) && effectiveText === '' && (item === '[图片]' || item === '[文件]' || item === '[语音]')),
      );
      const itemsToWrite = [...textItems, ...imageMarkdownItems, ...fileMarkdownItems];
      const written = await obsidianInbox.appendItems({
        inboxDir,
        items: itemsToWrite,
        messageId: event.messageId,
        quoted,
      });
      if (!written.ok) {
        await notice(event.chatId, '写入待整理失败', written.error || '未知错误');
        return;
      }
      routeHistory.record(event.chatId, {
        route: ROUTES.OBSIDIAN,
        user: effectiveText || quoted,
        assistant: `已记入 ${written.fileName}`,
      });
      saveRouteAction(event.messageId, {
        chatId: event.chatId,
        key,
        event,
        originalText: effectiveText,
        quoted,
        obsidianFilePath: written.filePath,
        obsidianFileName: written.fileName,
        obsidianItems: written.writtenItems,
        route: ROUTES.OBSIDIAN,
      });
      const dshLabel = routerConfig.routes.dsh.label || '主会话';
      // 速记模式下每条确认卡都带上剩余时间与「结束速记」，不用再翻命令。
      const noteState = noteMode.status(event.chatId);
      const trackedCount = noteState.active ? noteMode.record(event.chatId) : 0;
      const bullets = written.writtenItems.map((item) => `- ${item}`).join('\n');
      const noteLine = noteState.active
        ? `\n\n速记中 · 剩余 ${formatRemaining(noteState.remainingMs)} · 本次第 ${trackedCount} 条`
        : '';
      const footerButtons = [
        button({
          name: 'undo_note',
          text: '撤销写入',
          value: { tag: 'route', action: 'undo-note', messageId: event.messageId },
        }),
        button({
          name: 'note_to_dsh',
          text: `改交 ${dshLabel} 处理`,
          value: { tag: 'route', action: 'note-to-dsh', messageId: event.messageId },
        }),
      ];
      // 群聊不参与速记模式，确认卡也就不放这个入口。
      if (!isGroup) {
        footerButtons.push(
          noteState.active
            ? noteModeButton('结束速记', 'off')
            : noteModeButton(`开启速记 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'on'),
        );
      }
      const card = buildCard({
        title: noteState.active ? '速记中 · 已记入待整理' : `已记入待整理 · ${written.fileName}`,
        color: 'green',
        elements: [
          markdown(`${bullets}${noteLine}`),
          divider(),
          ...buttonGroup(footerButtons),
        ],
      });
      await outbound.replyCard({ chatId: event.chatId, messageId: event.messageId, card });
      return;
    }

    // 分支 B：主会话（DSH）或本地模型会话（LOCAL）。
    const binding = await binder
      .ensureBinding({
        key,
        appId: event.appId,
        tenantKey: event.tenantKey,
        chatId: event.chatId,
        chatType: event.chatType,
        threadId: event.threadId,
      })
      .catch(async (error) => {
        logger.warn(`建绑定失败：${errorMessage(error)}`);
        await notice(event.chatId, '无法建会话', errorMessage(error));
        return undefined;
      });
    if (binding === undefined) {
      await notice(event.chatId, '这个会话没有配置工作区', `请把 chat_id 「${event.chatId}」加到配置的 chats 里，指定 workspacePath。`);
      return;
    }

    const cross = decision.needsCrossContext
      ? routeHistory.crossContextFor(event.chatId, decision.route, { windowSec: routerConfig.contextWindowSec })
      : '';
    const imageInboxDir = binding.workspacePath
      ? join(binding.workspacePath, '.lark-copilot-inbox')
      : stateDir !== ''
        ? join(stateDir, 'inbound-images')
        : '';
    const downloadedImages = hasImages ? await downloadInboundImages(event, imageInboxDir) : [];
    const downloadedFiles = hasAttachments ? await downloadInboundAttachments(event, imageInboxDir) : [];
    const mediaAtRefs = [
      ...downloadedImages.map((imgPath) => `@"${imgPath}"`),
      ...downloadedFiles.map((att) => `@"${att.path}"`),
    ].join(' ');
    const defaultMediaPrompt =
      downloadedImages.length > 0
        ? '请查看并分析这张图片：'
        : downloadedFiles.length > 0
          ? '请读取并处理这个附件文件：'
          : '';
    // TODO(voice-note): 原生语音条（resourceType === 'audio'）转写提示词暂注释，待语音速记方案规划后启用。
    // : downloadedFiles.some((f) => f.resourceType === 'audio')
    //   ? '这是用户发来的飞书语音文件，请转写或处理：'
    const userBody = [effectiveText || defaultMediaPrompt, mediaAtRefs].filter(Boolean).join('\n');
    const promptText = [cross, quoted, userBody].filter(Boolean).join('\n\n');

    const routeCfg = routerConfig.routes[decision.route] ?? {};
    const dshLabel = routerConfig.routes.dsh?.label || '主会话';
    // 降级与规则结果是用户可见的事实：只有真的没经过分类器时才加标题前缀与说明行，
    // 正常分类路径保持干净，避免每条消息都顶着一行噪音。
    const fallbackNotes = decision.source === 'fallback'
      ? {
          cardTitlePrefix: '[飞书·兜底]',
          note: decision.reasonText || `本地分类器不可用，已直接走 ${dshLabel}`,
        }
      : decision.source === 'rule' && decision.noteAction === 'query'
        ? { cardTitlePrefix: '[飞书·读笔记]', note: '读取/整理笔记需要远端模型' }
        : { cardTitlePrefix: '', note: '' };
    const routeOption = decision.source === 'bypass'
      ? undefined
      : {
          kind: decision.route,
          label: routeCfg.label || (decision.route === ROUTES.LOCAL ? '本地模型' : '主会话'),
          provider: routeCfg.provider || '',
          model: routeCfg.model || '',
          permissionPreset: routeCfg.permissionPreset || '',
          agentPreset: routeCfg.agentPreset || '',
          titlePrefix: routeCfg.titlePrefix || '',
          cardTitlePrefix: fallbackNotes.cardTitlePrefix,
          note: fallbackNotes.note,
          canEscalate: decision.route === ROUTES.LOCAL,
          escalateLabel: dshLabel,
          originalText: effectiveText,
        };

    if (decision.route === ROUTES.LOCAL) {
      saveRouteAction(event.messageId, {
        chatId: event.chatId,
        key,
        event,
        originalText: effectiveText,
        quoted,
        route: ROUTES.LOCAL,
      });
    }

    // 引用的若是插件代发的通知/回答卡，这一轮回投给原会话，保住「谁发的谁回答」。
    const quotedSessionId = typeof quoteSessionOf === 'function' && typeof event.parentId === 'string' && event.parentId !== ''
      ? String((await quoteSessionOf(event.parentId)) ?? '')
      : '';
    await runTurn({
      binding,
      key,
      event,
      text: promptText,
      route: routeOption,
      sessionIdOverride: quotedSessionId,
    });
  };
}
