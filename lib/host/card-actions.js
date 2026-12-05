/** 卡片回调：速记开关、群接入、反问/审批、纠错转交、停止与撤回。 */

import { NOTE_MODE_DEFAULT_MINUTES } from '../core/note-mode.js';
import { ROUTES } from '../core/router.js';
import { textCard, toastResponse } from '../core/cards.js';
import { buildDashboardCard, buildSwitchPickerCard, buildWorkspacePickerCard, countRunningForChat } from './commands.js';
import { errorMessage } from './services.js';

/**
 * 建卡片回调处理器。
 *
 * @param deps.logger 日志
 * @param deps.refreshLocalConfig 热加载本机配置
 * @param deps.owner 取 owner open_id
 * @param deps.noteMode 速记模式状态机
 * @param deps.noteModeUi 速记模式 UI（`button` / `card`）
 * @param deps.runtimeConfig 运行期配置
 * @param deps.groupGate 群聊门禁（接入确认卡）
 * @param deps.answerers 反问/审批应答句柄
 * @param deps.routeActions 卡片纠错上下文（feishuMessageId → 记录）
 * @param deps.obsidianInbox 待整理写入器（撤销用）
 * @param deps.intentRouter 意图路由器（记一次用户纠错）
 * @param deps.binder 绑定器
 * @param deps.runTurn 跑一轮
 * @param deps.notice 发提示卡
 * @param deps.cards 回答卡句柄
 * @param deps.turns 轮次注册表
 * @param deps.runningRuns 正在跑的执行表
 * @param deps.getSelfCheck 取插件自检快照（可选）
 * @returns 处理函数 `(event) => Promise<object>`
 */
export function createCardActionHandler({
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
  isConnected = () => true,
  getRouterStatus,
  getSelfCheck,
  runTurn,
  onMessage,
  notice,
  cards,
  turns,
  runningRuns,
}) {
  /**
   * 处理卡片回传。
   *
   * @param event 归一化后的卡片事件
   * @returns 回调响应
   */
  return async function onCardAction(event) {
    await refreshLocalConfig();
    const me = owner();
    const value = event.value ?? {};
    const isOperatorOwner = me !== '' && event.operatorOpenId === me;
    if (!isOperatorOwner) {
      // 群聊白名单成员允许点击自己会话里的「快捷追问（quick-reply）」以及回答卡上的「停止/撤回（answer）」
      let allowedGroupMember = false;
      if ((value.tag === 'quick-reply' || value.tag === 'answer') && event.chatId) {
        const groupCfg = binder.chatConfigOf?.(event.chatId, 'group');
        const hitBinding = Object.values(binder.listAll?.() ?? {}).find((b) => b?.chatId === event.chatId);
        const allowList = groupCfg?.allowSenders ?? hitBinding?.allowSenders ?? [];
        if (Array.isArray(allowList) && allowList.includes(event.operatorOpenId)) {
          allowedGroupMember = true;
        }
      }
      if (!allowedGroupMember) {
        return toastResponse('仅管理员（Owner）可执行此操作', 'warning');
      }
    }
    if (value.tag === 'note-mode') {
      const chatId = event.chatId;
      if (chatId === '') return toastResponse('这条操作缺少会话信息', 'warning');
      const action = String(value.action ?? '');
      if (action === 'on') {
        if (!runtimeConfig.get().router?.routes?.obsidian?.inboxDir) {
          return toastResponse('未配置速记待整理目录，无法开启', 'warning');
        }
        noteMode.enable(chatId);
        return toastResponse('速记模式已开启', 'success', noteModeUi.card(chatId));
      }
      if (action === 'extend') {
        noteMode.extend(chatId);
        return toastResponse(`已延长 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'success', noteModeUi.card(chatId));
      }
      if (action === 'off') {
        const before = noteMode.disable(chatId);
        return toastResponse(
          '速记模式已结束',
          'info',
          textCard({
            title: '速记模式已结束',
            content: before.active
              ? `本次速记共写入 ${before.count} 条。之后的消息恢复正常路由。`
              : '速记模式本来就没有开启。',
            buttons: [noteModeUi.button(`再开启 ${NOTE_MODE_DEFAULT_MINUTES} 分钟`, 'on')],
          }),
        );
      }
      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag === 'group-register') return await groupGate.handleCard(event, value);
    if (value.tag === 'workspace-switch') {
      const targetKey = String(value.key ?? '');
      if (targetKey === '') return toastResponse('缺少会话绑定信息', 'warning');
      const inferredChatType =
        value.chatType === 'group' ||
        binder.get(targetKey)?.chatType === 'group' ||
        binder.chatConfigOf?.(event.chatId, 'group') !== undefined
          ? 'group'
          : 'p2p';
      if (value.action === 'open') {
        const listed = (await binder.listAvailableWorkspaces?.(targetKey)) ?? { binding: binder.get(targetKey), workspaces: [] };
        return toastResponse('请选择要切换的工作区', 'info', buildWorkspacePickerCard({
          key: targetKey,
          binding: listed.binding,
          workspaces: listed.workspaces,
          chatType: inferredChatType,
        }));
      }
      if (value.action === 'pick') {
        const targetPath = String(value.workspacePath ?? '').trim();
        const switched = await binder.switchWorkspace?.(targetKey, targetPath, {
          appId: event.appId,
          tenantKey: event.tenantKey,
          chatId: event.chatId,
          chatType: inferredChatType,
          threadId: '',
        });
        if (switched === undefined || switched.error !== undefined) {
          return toastResponse(switched?.error ?? '切换工作区失败', 'warning');
        }
        const listed = (await binder.listAvailableWorkspaces?.(targetKey)) ?? { binding: switched.binding, workspaces: [] };
        if (switched.noop === true) {
          return toastResponse('已经在当前工作区（绑定未改动）', 'info', buildWorkspacePickerCard({
            key: targetKey,
            binding: listed.binding,
            workspaces: listed.workspaces,
            chatType: inferredChatType,
          }));
        }
        const sessionNote = switched.binding.dshSessionId === ''
          ? '；该工作区没有本会话的历史，下一条消息会新建会话（未抢占其它会话）'
          : '';
        return toastResponse(
          `已切换到工作区 ${switched.binding.workspacePath.split('/').filter(Boolean).pop()}${sessionNote}`,
          'success',
          buildWorkspacePickerCard({
            key: targetKey,
            binding: listed.binding,
            workspaces: listed.workspaces,
            chatType: inferredChatType,
          }),
        );
      }
      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag === 'dashboard') {
      const targetKey = String(value.key ?? '');
      const buildLatestDashboard = async () => {
        const routerStatus = typeof getRouterStatus === 'function' ? getRouterStatus() : undefined;
        const routerCfg = routerStatus?.config ?? runtimeConfig.get().router;
        const wsListed = (await binder.listAvailableWorkspaces?.(targetKey)) ?? { binding: binder.get(targetKey), workspaces: [] };
        return buildDashboardCard({
          key: targetKey,
          chatType: wsListed.binding?.chatType ?? 'p2p',
          binding: wsListed.binding,
          workspaces: wsListed.workspaces,
          runningCount: countRunningForChat(runningRuns, turns, event.chatId || wsListed.binding?.chatId || ''),
          isConnected: isConnected(),
          routerCfg,
          healthSnapshot: routerStatus?.health,
          selfCheck: typeof getSelfCheck === 'function' ? getSelfCheck() : undefined,
        });
      };
      if (value.action === 'refresh') {
        return toastResponse('实况已刷新', 'success', await buildLatestDashboard());
      }
      if (value.action === 'pin') {
        if (!event.chatId || !event.messageId || typeof outbound?.pinTopNotice !== 'function') {
          return toastResponse('当前环境不支持置顶消息', 'warning');
        }
        const ok = await outbound.pinTopNotice({ chatId: event.chatId, messageId: event.messageId });
        return toastResponse(
          ok ? '📌 已置顶到聊天顶部' : '置顶失败（请检查机器人群置顶权限）',
          ok ? 'success' : 'warning',
          await buildLatestDashboard(),
        );
      }
      if (value.action === 'stop') {
        let cancelled = 0;
        for (const [runId, controller] of runningRuns.entries()) {
          if (turns?.byFeishuMessage !== undefined) {
            const msgId = runId.startsWith('run_') ? runId.slice(4) : '';
            const turn = msgId !== '' ? turns.byFeishuMessage(msgId) : undefined;
            if (turn !== undefined && turn.chatId !== event.chatId) continue;
          }
          controller.abort();
          cancelled += 1;
        }
        return toastResponse(
          cancelled > 0 ? `已停止 ${cancelled} 个任务` : '当前没有在跑的任务',
          'info',
          await buildLatestDashboard(),
        );
      }
      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag === 'clip-url') {
      const url = String(value.url ?? '').trim();
      const targetKey = String(value.key ?? '');
      if (url === '' || event.chatId === '') return toastResponse('无效的链接', 'warning');
      if (value.action === 'obsidian') {
        const inboxDir = runtimeConfig.get().router?.routes?.obsidian?.inboxDir;
        if (!inboxDir) {
          return toastResponse('未配置速记待整理目录（inboxDir）', 'warning');
        }
        const written = await obsidianInbox.appendItems({
          inboxDir,
          items: [`🔗 剪藏链接：${url}`],
          messageId: String(value.messageId || event.messageId || ''),
        });
        if (!written.ok) return toastResponse(written.error || '写入失败', 'warning');
        return toastResponse(
          `已存入 ${written.fileName}`,
          'success',
          textCard({
            title: `📥 已剪藏到待整理 · ${written.fileName}`,
            content: `- 🔗 ${url}`,
            color: 'green',
          }),
        );
      }
      if (value.action === 'defuddle' || value.action === 'dsh') {
        const prompt = value.action === 'defuddle'
          ? `请抓取并阅读以下链接的正文内容（优先使用已安装的网页提取工具或 web_fetch），提炼核心摘要、关键洞察与结构化要点：\n${url}`
          : url;
        if (typeof onMessage === 'function') {
          const syntheticId = `om_clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          void onMessage({
            kind: 'message',
            eventId: `ev_${syntheticId}`,
            appId: event.appId,
            tenantKey: event.tenantKey,
            chatId: event.chatId,
            chatType: 'p2p',
            threadId: '',
            messageId: syntheticId,
            parentId: '',
            messageType: 'text',
            imageKeys: [],
            attachments: [],
            mentions: [],
            senderOpenId: event.operatorOpenId,
            senderType: 'user',
            text: `/dsh ${prompt}`,
            skipUrlClipper: true,
            timeMs: Date.now(),
          }).catch((error) => logger.warn(`链接剪藏投递失败：${errorMessage(error)}`));
        }
        const actionTitle = value.action === 'defuddle' ? '📖 正在抓取全文并提炼总结' : '💬 已转交主会话处理';
        return toastResponse(
          actionTitle,
          'info',
          textCard({
            title: actionTitle,
            content: `目标链接：${url}\n\n请查看下方新生成的回答卡。`,
            color: 'blue',
          }),
        );
      }
      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag === 'session-switch') {
      const targetKey = String(value.key ?? '');
      if (targetKey === '') return toastResponse('缺少会话绑定信息', 'warning');
      if (value.action === 'open') {
        const listed = await binder.listWorkspaceSessions?.(targetKey);
        if (listed === undefined || listed.error !== undefined) {
          return toastResponse(listed?.error ?? '无法列出工作区会话', 'warning');
        }
        return toastResponse('请选择要切换的会话', 'info', buildSwitchPickerCard({
          key: targetKey,
          binding: listed.binding,
          sessions: listed.sessions,
        }));
      }
      if (value.action === 'pick') {
        const targetSessionId = String(value.sessionId ?? '').trim();
        const result = await binder.switchSession(targetKey, targetSessionId);
        if (result.error !== undefined) return toastResponse(result.error, 'warning');
        const listed = await binder.listWorkspaceSessions?.(targetKey);
        const updatedCard = listed && !listed.error
          ? buildSwitchPickerCard({ key: targetKey, binding: listed.binding, sessions: listed.sessions })
          : textCard({
              title: '已切换会话',
              content: `当前绑定到：\`${result.binding.dshSessionId}\`（${result.binding.title || '无标题'}）`,
              color: 'green',
            });
        return toastResponse(`已切换到 ${result.binding.title || result.binding.dshSessionId.slice(0, 16)}`, 'success', updatedCard);
      }
      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag === 'question') return answerers.question.handleCard(value);
    if (value.tag === 'approval') return answerers.approval.handleCard(value);
    if (value.tag === 'quick-reply') {
      const replyText = String(value.text ?? '').trim();
      if (replyText === '' || event.chatId === '') return toastResponse('无效的快捷回复', 'warning');
      if (typeof onMessage === 'function') {
        const prevTurn = value.messageId ? turns.byFeishuMessage(String(value.messageId)) : undefined;
        let inferredChatType = prevTurn?.chatType;
        let inferredAppId = event.appId;
        let inferredTenantKey = event.tenantKey;
        if (!inferredChatType || !inferredAppId || !inferredTenantKey) {
          const hitBinding = Object.values(binder.listAll?.() ?? {}).find((b) => b?.chatId === event.chatId);
          if (hitBinding) {
            inferredChatType = inferredChatType || hitBinding.chatType;
            inferredAppId = inferredAppId || hitBinding.appId;
            inferredTenantKey = inferredTenantKey || hitBinding.tenantKey;
          }
        }
        const isGroupChat = inferredChatType === 'group';
        const botInfo = isGroupChat && typeof groupGate?.botIdentity === 'function'
          ? await groupGate.botIdentity().catch(() => ({ openId: '' }))
          : { openId: '' };
        const syntheticId = `om_qr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        void onMessage({
          kind: 'message',
          eventId: `ev_${syntheticId}`,
          appId: inferredAppId || '',
          tenantKey: inferredTenantKey || '',
          chatId: event.chatId,
          chatType: isGroupChat ? 'group' : 'p2p',
          threadId: '',
          messageId: syntheticId,
          parentId: event.messageId || '',
          messageType: 'text',
          imageKeys: [],
          // 群聊开启 requireMention 时需要带上真实机器人 openId（或兜底占位）以通过 groupGate
          mentions: isGroupChat ? [{ openId: botInfo.openId || '', key: '@_user_1', name: 'bot' }] : [],
          senderOpenId: event.operatorOpenId,
          senderType: 'user',
          text: replyText,
          timeMs: Date.now(),
        }).catch((error) => logger.warn(`快捷追问投递失败：${errorMessage(error)}`));
      }
      return toastResponse(`已发送：${replyText}`, 'success');
    }
    if (value.tag === 'route') {
      const msgId = String(value.messageId ?? '');
      const actionRec = routeActions.get(msgId);
      if (actionRec === undefined) return toastResponse('这条操作已过期', 'info');

      const routerConfig = runtimeConfig.get().router;
      const dshCfg = routerConfig.routes.dsh ?? {};
      const dshLabel = dshCfg.label || '主会话';
      const buildDshRoute = () => ({
        kind: ROUTES.DSH,
        label: dshLabel,
        provider: dshCfg.provider || '',
        model: dshCfg.model || '',
        permissionPreset: dshCfg.permissionPreset || '',
        agentPreset: dshCfg.agentPreset || '',
        titlePrefix: dshCfg.titlePrefix || '',
        canEscalate: false,
        escalateLabel: '',
        originalText: actionRec.originalText,
        escalated: true,
      });

      if (value.action === 'undo-note') {
        const res = await obsidianInbox.removeItems({ filePath: actionRec.obsidianFilePath, messageId: msgId });
        routeActions.delete(msgId);
        return toastResponse(
          res.removedCount > 0 ? '已从待整理撤销' : '未找到对应条目',
          res.ok ? 'success' : 'warning',
          textCard({
            title: '已撤销写入',
            content: res.removedCount > 0
              ? `已撤销 ${res.removedCount} 条记录（${actionRec.obsidianFileName}）。`
              : '文件中已不存在对应条目。',
            color: 'grey',
          }),
        );
      }

      if (value.action === 'note-to-dsh') {
        await obsidianInbox.removeItems({ filePath: actionRec.obsidianFilePath, messageId: msgId }).catch(() => {});
        intentRouter.recordOverride();
        routeActions.delete(msgId);
        const promptText = [actionRec.quoted, actionRec.originalText].filter(Boolean).join('\n\n');
        const dshRoute = buildDshRoute();
        void (async () => {
          let binding;
          try {
            binding = await binder.ensureBinding({
              key: actionRec.key,
              appId: actionRec.event.appId,
              tenantKey: actionRec.event.tenantKey,
              chatId: actionRec.event.chatId,
              chatType: actionRec.event.chatType,
              threadId: actionRec.event.threadId,
            });
          } catch (error) {
            logger.warn(`转交处理建绑定失败：${errorMessage(error)}`);
            await notice(actionRec.chatId, '无法建会话', errorMessage(error));
            return;
          }
          if (binding === undefined) {
            await notice(
              actionRec.chatId,
              '这个会话没有配置工作区',
              `请把 chat_id 「${actionRec.event.chatId}」加到配置的 chats 里，指定 workspacePath。`,
            );
            return;
          }
          await runTurn({ binding, key: actionRec.key, event: actionRec.event, text: promptText, route: dshRoute });
        })().catch((error) => logger.warn(`转交 ${dshLabel} 处理失败：${errorMessage(error)}`));
        return toastResponse(
          '已撤销误记并转交处理',
          'info',
          textCard({
            title: `已转交 ${dshLabel}`,
            content: '已撤回刚才误记的待整理条目，正在用远端模型重新处理。',
            color: 'blue',
          }),
        );
      }

      if (value.action === 'escalate') {
        intentRouter.recordOverride();
        routeActions.delete(msgId);
        const promptText = [actionRec.quoted, actionRec.originalText].filter(Boolean).join('\n\n');
        const dshRoute = buildDshRoute();
        void (async () => {
          let binding = binder.get(actionRec.key);
          if (binding === undefined) {
            binding = await binder.ensureBinding({
              key: actionRec.key,
              appId: actionRec.event.appId,
              tenantKey: actionRec.event.tenantKey,
              chatId: actionRec.event.chatId,
              chatType: actionRec.event.chatType,
              threadId: actionRec.event.threadId,
            });
          }
          if (binding === undefined) {
            await notice(
              actionRec.chatId,
              '这个会话没有配置工作区',
              `请把 chat_id 「${actionRec.event.chatId}」加到配置的 chats 里，指定 workspacePath。`,
            );
            return;
          }
          await runTurn({ binding, key: actionRec.key, event: actionRec.event, text: promptText, route: dshRoute });
        })().catch((error) => logger.warn(`转交 ${dshLabel} 重答失败：${errorMessage(error)}`));
        return toastResponse(
          `已转交 ${dshLabel} 重答`,
          'info',
          textCard({
            title: `已转交 ${dshLabel} 重答`,
            content: '正在用远端模型为你重新生成回答（请查看下方新卡片）。',
            color: 'blue',
          }),
        );
      }

      return toastResponse('不认识的操作', 'warning');
    }
    if (value.tag !== 'answer') return toastResponse('不认识的操作', 'warning');

    const record = cards.get(String(value.messageId ?? ''));
    if (record === undefined) return toastResponse('这张卡片已经结束了', 'info');
    const turn = turns.byFeishuMessage(String(value.messageId ?? ''));
    const sessionId = turn?.sessionId;
    if (sessionId === undefined) return toastResponse('找不到对应的会话', 'warning');

    if (value.action === 'stop') {
      const controller = runningRuns.get(`run_${value.messageId}`);
      if (controller === undefined) return toastResponse('这一轮已经结束了', 'info');
      await cards.replace(value.messageId, textCard({ title: '正在停止', content: '已请求停止当前这一轮。', color: 'grey' }), '正在停止');
      controller.abort();
      return toastResponse('已请求停止', 'info');
    }
    if (value.action === 'withdraw') {
      const controller = runningRuns.get(`run_${value.messageId}`);
      if (controller !== undefined) {
        if (turn?.hostMessageId) {
          await host?.removeQueued?.(sessionId, turn.hostMessageId).catch(() => {});
          controller.abort();
        } else {
          return toastResponse('已经开跑，只能停止', 'warning');
        }
      } else if (turn?.hostMessageId) {
        await host?.removeQueued?.(sessionId, turn.hostMessageId).catch(() => {});
      }
      await cards.replace(
        value.messageId,
        textCard({ title: '已撤回', content: '这条排队中的消息已撤回。', color: 'grey' }),
        '已撤回',
      );
      cards.drop(value.messageId);
      turns.finish(turn, 'withdrawn');
      return toastResponse('已撤回', 'success');
    }
    return toastResponse('不认识的操作', 'warning');
  };
}
