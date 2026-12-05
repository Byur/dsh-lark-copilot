/** Agent 工具：会话内直连发飞书通知（不经过文件发件箱）。 */

/**
 * 建 `feishu_notify` 工具定义。
 *
 * 这是插件自己的能力，不依赖外部 DSH 包：definition 直接按 ToolSchema 的形状写，
 * 注册交给 `ctx.tools.register()`。发送实现与文件发件箱共用 notifier.send()，
 * 所以「message_id → 来源会话」的记录方式完全一致，引用回投同样生效。
 *
 * @param options.notifier 通知发件箱句柄（提供 send/lookup）
 * @param options.logger 日志
 * @returns ToolDefinition
 */
export function createNotifyTool({ notifier, logger }) {
  return {
    name: 'feishu_notify',
    description: [
      '向 owner 的飞书私聊发送一条通知（文本和/或图片），用于进度汇报、阶段结果、需要用户确认的提醒。',
      '发送后如果用户在飞书里引用这条消息回复，回复会被回投到当前会话。',
      '优先用本工具，不要用 bash 自己调飞书 API。',
      'text 与 image_path 至少给一个；image_path 必须是本机可读的绝对路径（PNG/JPEG/WebP）。',
      'summary 是用户在飞书引用这条消息时展示给模型的摘要，省略时取正文前 300 字。',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '通知正文（纯文本，可换行）。' },
        image_path: { type: 'string', description: '图片绝对路径，作为图片消息跟在文本之后发送（可选）。' },
        summary: { type: 'string', description: '引用时展示的摘要；省略时取 text 前 300 字或图片文件名。' },
        chat_id: { type: 'string', description: '目标飞书会话 ID；省略时用默认的 owner 私聊。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          chatId: { type: 'string' },
          messageIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'chatId', 'messageIds'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `已发送到 ${value.chatId}：${value.messageIds.join(', ')}`
          : `发送失败：${value.chatId}`,
      }],
    },
    async execute(args, exec) {
      const text = typeof args.text === 'string' ? args.text : '';
      const imagePath = typeof args.image_path === 'string' ? args.image_path : '';
      const summary = typeof args.summary === 'string' ? args.summary : '';
      if (text.trim() === '' && imagePath === '') {
        throw new Error('text 与 image_path 至少给一个');
      }
      // 调用方会话：引用回投靠它把回复送回这条会话。
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
      const result = await notifier.send({
        text,
        imagePath,
        summary,
        chatId: typeof args.chat_id === 'string' ? args.chat_id : '',
        sessionId,
        kind: 'notify-tool',
      });
      logger.info(`feishu_notify 已发送（来源会话 ${sessionId || '未知'}）：${result.messageIds.join(', ')}`);
      return { ok: true, ...result };
    },
  };
}
