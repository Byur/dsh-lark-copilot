/** 插件自检：记录入站、开卡、出站与半失效症状，让「插件哑了」不再只能靠用户发现。 */

/** 最近失败明细最多留多少条（只是给人看的线索，不参与业务判断）。 */
const RECENT_FAILURE_LIMIT = 20;

/**
 * 把失败明细压成一行日志（含 message_id / code / msg，方便直接 grep）。
 *
 * @param entry 失败明细
 * @returns 日志片段
 */
function describeFailure(entry) {
  const parts = [];
  if (entry.operation) parts.push(`操作=${entry.operation}`);
  if (entry.messageId) parts.push(`message_id=${entry.messageId}`);
  if (entry.feishuMessageId && entry.feishuMessageId !== entry.messageId) parts.push(`feishu_message_id=${entry.feishuMessageId}`);
  if (entry.sessionId) parts.push(`session=${entry.sessionId}`);
  if (entry.requestId) parts.push(`request_id=${entry.requestId}`);
  if (entry.cardId) parts.push(`cardId=${entry.cardId}`);
  if (entry.code !== undefined) parts.push(`code=${entry.code}`);
  if (entry.msg) parts.push(`msg=${entry.msg}`);
  if (entry.message) parts.push(`message=${entry.message}`);
  if (entry.reason) parts.push(`原因=${entry.reason}`);
  return parts.join('，');
}

/**
 * 建一个自检记录器。
 *
 * 它不是业务状态的来源，只是把「有消息进来、没卡片出去」这类半失效信号落到日志与
 * `/status` 里：热重载后旧实例残留时，卡片与反问会一起哑掉，这时日志里至少能立刻看到
 * `[自检]` 失败或「宿主 user/message 找不到回答卡」。
 *
 * @param options.logger 日志
 * @param options.now 取当前时间（测试可注入）
 * @returns 记录器：`onInboundMessage` / `onTurnStarted` / `onCardOpened` / `onCardOpenFailed`
 *   / `onOutboundFailure` / `onOrphanHostMessage` / `snapshot`
 */
export function createSelfCheck({ logger, now = () => Date.now() } = {}) {
  const counters = {
    inboundMessages: 0,
    turnsStarted: 0,
    cardsOpened: 0,
    cardOpenFailures: 0,
    outboundFailures: 0,
    cardPatchFailures: 0,
    cardSendFailures: 0,
    orphanHostMessages: 0,
    failures: 0,
  };
  let lastInboundAt = 0;
  let lastCardOpenedAt = 0;
  let lastFailureAt = 0;
  /** 最近失败明细：`snapshot()` 里带出去，设置页/状态卡不用翻日志也能看到线索。 */
  const recentFailures = [];

  /**
   * 记一条失败：计数、留明细、打一条带 `[自检]` 前缀的警告。
   *
   * @param kind 失败类别（人话）
   * @param detail 明细字段
   */
  function noteFailure(kind, detail = {}) {
    const entry = { kind, at: now(), ...detail };
    counters.failures += 1;
    lastFailureAt = entry.at;
    recentFailures.push(entry);
    while (recentFailures.length > RECENT_FAILURE_LIMIT) recentFailures.shift();
    const described = describeFailure(entry);
    logger?.warn?.(`[自检] ${kind}${described === '' ? '' : `（${described}）`}`);
  }

  return {
    /**
     * 收到一条飞书消息（命令、速记、普通任务都算）。
     *
     * @param detail `{ messageId, chatId }`
     */
    onInboundMessage(detail = {}) {
      counters.inboundMessages += 1;
      lastInboundAt = now();
      void detail;
    },

    /**
     * 插件决定为一条消息跑一轮（在开卡之前调用）。
     *
     * @param detail `{ messageId, chatId }`
     */
    onTurnStarted(detail = {}) {
      counters.turnsStarted += 1;
      void detail;
    },

    /**
     * 回答卡成功开出。
     *
     * @param detail `{ messageId, cardId }`
     */
    onCardOpened(detail = {}) {
      counters.cardsOpened += 1;
      lastCardOpenedAt = now();
      void detail;
    },

    /**
     * 回答卡没开出来（这是「这一轮根本没走到开卡」的直接证据）。
     *
     * @param detail `{ messageId, chatId, reason }`
     */
    onCardOpenFailed(detail = {}) {
      counters.cardOpenFailures += 1;
      noteFailure('回答卡没开出来', detail);
    },

    /**
     * 出站失败（发卡/回复/更新/图片等统一由 outbound 上报）。
     *
     * @param detail `{ operation, messageId, code, msg, message }`
     */
    onOutboundFailure(detail = {}) {
      counters.outboundFailures += 1;
      const operation = String(detail.operation ?? '');
      if (operation.includes('更新卡片')) counters.cardPatchFailures += 1;
      else if (operation.includes('卡片') || operation.includes('回复') || operation.includes('文本')) counters.cardSendFailures += 1;
      noteFailure(`出站失败：${operation || '未知操作'}`, detail);
    },

    /**
     * 宿主发来 `user/message`（说明这一轮确实被认领了），但本地没有对应的回答卡记录。
     *
     * 典型原因是卡片开出失败，或者处理这条消息的是另一个半失效的插件实例。
     *
     * @param detail `{ sessionId, feishuMessageId, requestId }`
     */
    onOrphanHostMessage(detail = {}) {
      counters.orphanHostMessages += 1;
      noteFailure('宿主 user/message 找不到回答卡（可能开卡失败或另一个实例在消费事件）', detail);
    },

    /**
     * 当前计数快照（给 `/status`、设置页与测试用）。
     *
     * @returns 快照对象
     */
    snapshot() {
      return {
        ...counters,
        lastInboundAt,
        lastCardOpenedAt,
        lastFailureAt,
        recentFailures: recentFailures.map((entry) => ({ ...entry })),
      };
    },
  };
}
