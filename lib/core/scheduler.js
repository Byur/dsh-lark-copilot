/** 调度：持久化的定时任务，错过了只补最新一次。 */

/**
 * 算一个任务下一次该跑的时间（严格大于 `now`）。
 *
 * @param schedule 任务记录
 * @param now 当前时间（毫秒）
 * @returns 下一次时间（毫秒）；不会再有时 undefined
 */
export function nextDueAt(schedule, now) {
  if (typeof schedule.at === 'string') {
    const at = Date.parse(schedule.at);
    return Number.isFinite(at) ? at : undefined;
  }
  const every = Number(schedule.everySeconds ?? 0);
  if (!Number.isFinite(every) || every < 60) return undefined;
  const anchor = Date.parse(schedule.anchorAt ?? schedule.createdAt ?? '');
  const base = Number.isFinite(anchor) ? anchor : now;
  if (now < base) return base;
  const slots = Math.floor((now - base) / (every * 1000)) + 1;
  return base + slots * every * 1000;
}

/**
 * 判断一条重复任务此刻是否已经到点：距上次执行已过一个及以上周期。
 *
 * @param schedule 任务记录
 * @param now 当前时间（毫秒）
 * @returns 到点时 true
 */
export function isRecurringDue(schedule, now) {
  if (typeof schedule.at === 'string') return false;
  const every = Number(schedule.everySeconds ?? 0);
  if (!Number.isFinite(every) || every < 60) return false;
  const last = Date.parse(schedule.lastRunAt ?? '');
  const anchor = Date.parse(schedule.anchorAt ?? schedule.createdAt ?? '');
  const since = Number.isFinite(last) ? last : Number.isFinite(anchor) ? anchor : now;
  return now - since >= every * 1000;
}

/**
 * 判断一条一次性任务此刻是否已到点。
 *
 * @param schedule 任务记录
 * @param now 当前时间（毫秒）
 * @returns 到点时 true
 */
export function isOneShotDue(schedule, now) {
  if (typeof schedule.at !== 'string') return false;
  const at = Date.parse(schedule.at);
  return Number.isFinite(at) && at <= now;
}

/**
 * 校验并补全一条定时任务配置。
 *
 * @param input 用户给的任务
 * @returns `{ schedule }` 或 `{ error }`
 */
export function normalizeSchedule(input) {
  if (input === null || typeof input !== 'object') return { error: '定时任务必须是对象' };
  const id = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : '';
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (id === '') return { error: '定时任务缺少 id' };
  if (chatId === '') return { error: `定时任务 ${id} 缺少 chatId` };
  if (prompt === '') return { error: `定时任务 ${id} 缺少 prompt` };
  const hasAt = typeof input.at === 'string' && input.at.trim() !== '';
  const hasEvery = input.everySeconds !== undefined;
  if (hasAt === hasEvery) return { error: `定时任务 ${id} 必须且只能给 at 或 everySeconds 之一` };
  if (hasAt && !Number.isFinite(Date.parse(input.at))) return { error: `定时任务 ${id} 的 at 不是合法时间` };
  if (hasEvery) {
    const every = Number(input.everySeconds);
    if (!Number.isFinite(every) || every < 60) return { error: `定时任务 ${id} 的 everySeconds 至少 60` };
  }
  const now = new Date().toISOString();
  return {
    schedule: {
      id,
      chatId,
      prompt,
      ...(typeof input.title === 'string' && input.title.trim() !== '' ? { title: input.title.trim() } : {}),
      enabled: input.enabled !== false,
      createdAt: now,
      ...(hasAt ? { at: input.at.trim() } : { everySeconds: Number(input.everySeconds), anchorAt: now }),
    },
  };
}

/**
 * 一条配置任务的身份：一次性任务用 `id@at`，周期任务用 `id#everySeconds`。
 *
 * 用它判断「这条一次性任务是不是已经跑过」：改了 `at` 就是另一件任务，重启后会重新排期。
 *
 * @param schedule 任务记录
 * @returns 签名字符串
 */
export function scheduleSignature(schedule) {
  if (typeof schedule?.at === 'string') return `${String(schedule.id)}@${schedule.at}`;
  return `${String(schedule?.id)}#${String(schedule?.everySeconds)}`;
}

/**
 * 把配置里的定时任务同步进状态文件。
 *
 * 配置（bundle / local-config.json）只描述「要跑什么」，`state.json` 存运行历史
 * （`lastRunAt`、`completedSchedules`）。规则：
 * - 配置里新增的 id → 排进 `state.schedules`；
 * - 已存在的 id → 只更新 chatId / prompt / 时间字段，保留 `lastRunAt` 与 `createdAt`；
 * - 配置里删掉的 id → 从 `state.schedules` 里移除（`origin: 'config'` 的条目以配置为准）；
 * - 已经跑过的一次性任务（签名在 `completedSchedules` 里）不再加入，避免每次重启重发。
 *
 * @param options.store 状态存储
 * @param options.schedules 配置里的定时任务数组
 * @param options.logger 日志
 * @returns 有变动的任务数
 */
export function mergeConfiguredSchedules({ store, schedules, logger }) {
  if (!Array.isArray(schedules)) return 0;
  const completed = new Set(
    Array.isArray(store.state.completedSchedules) ? store.state.completedSchedules : [],
  );
  const desired = new Map();
  /** 配置写坏了、但 id 还在的任务：保留 state 里那一份，不要因为一次改错就把它删掉。 */
  const keep = new Set();
  for (const input of schedules) {
    const normalized = normalizeSchedule(input);
    if (normalized.error !== undefined) {
      logger?.warn?.(`定时任务配置被忽略：${normalized.error}`);
      if (typeof input?.id === 'string' && input.id !== '') keep.add(input.id);
      continue;
    }
    const next = normalized.schedule;
    const signature = scheduleSignature(next);
    if (next.at !== undefined && completed.has(signature)) continue;
    // 同 id 写了两次：后一条生效。
    desired.set(next.id, { next, signature });
  }

  let changed = 0;
  const kept = [];
  for (const item of store.state.schedules) {
    if (item?.origin !== 'config') {
      kept.push(item);
      continue;
    }
    const target = desired.get(item.id);
    if (target === undefined) {
      if (keep.has(item.id)) kept.push(item);
      else changed += 1;
      continue;
    }
    const merged = mergeOne(item, target.next, target.signature);
    if (!sameSchedule(item, merged)) changed += 1;
    kept.push(merged);
    desired.delete(item.id);
  }
  for (const target of desired.values()) {
    kept.push({ ...target.next, signature: target.signature, origin: 'config' });
    changed += 1;
  }

  if (changed > 0) {
    store.state.schedules = kept;
    store.touch();
    logger?.info?.(`定时任务配置已同步（${changed} 条变动）`);
  }
  return changed;
}

/**
 * 把配置字段合进一条已有任务，保留运行历史。
 *
 * @param existing 状态里的任务
 * @param next 归一化后的配置任务
 * @param signature 新的签名
 * @returns 合并后的任务
 */
function mergeOne(existing, next, signature) {
  const merged = {
    ...existing,
    chatId: next.chatId,
    prompt: next.prompt,
    enabled: next.enabled,
    signature,
    origin: 'config',
  };
  if (next.title === undefined) delete merged.title;
  else merged.title = next.title;
  if (next.at !== undefined) {
    merged.at = next.at;
    delete merged.everySeconds;
    delete merged.anchorAt;
  } else {
    delete merged.at;
    // 周期没变就保留原锚点，免得每次重启都把相位往后挪。
    if (existing.everySeconds !== next.everySeconds) {
      merged.everySeconds = next.everySeconds;
      merged.anchorAt = existing.lastRunAt ?? next.anchorAt;
    }
  }
  return merged;
}

/**
 * 两条任务在「配置可决定」的字段上是否一致。
 *
 * @param left 任务 A
 * @param right 任务 B
 * @returns 一致时 true
 */
function sameSchedule(left, right) {
  return left.chatId === right.chatId
    && left.prompt === right.prompt
    && left.enabled === right.enabled
    && left.title === right.title
    && left.at === right.at
    && left.everySeconds === right.everySeconds
    && left.signature === right.signature;
}

/**
 * 建调度器：定时扫一遍，到点的交给 `onDue`。
 *
 * @param deps.logger 日志
 * @param deps.store 状态存储
 * @param deps.onDue 到点回调：`(schedule) => Promise<void>`
 * @param deps.intervalMs 扫描间隔
 * @returns 调度器
 */
export function createScheduler({ logger, store, onDue, intervalMs = 30_000 }) {
  let timer = null;
  let running = false;

  /**
   * 扫一遍：一次性任务到点就跑并删除；重复任务按周期补一次（只补最新）。
   */
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      const oneShots = store.state.schedules.filter((item) => item.enabled !== false && isOneShotDue(item, now));
      const recurring = store.state.schedules.filter((item) => item.enabled !== false && isRecurringDue(item, now));
      if (oneShots.length > 0) {
        store.state.schedules = store.state.schedules.filter((item) => !oneShots.includes(item));
        store.touch();
      }
      for (const schedule of [...oneShots, ...recurring]) {
        schedule.lastRunAt = new Date().toISOString();
        store.touch();
        try {
          logger.info(`定时任务 ${schedule.id} 触发`);
          await onDue(schedule);
        } catch (error) {
          logger.warn(`定时任务 ${schedule.id} 执行失败：${error?.message ?? error}`);
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer !== null) return;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      // 启动时先补一遍错过的任务：合盖/重启期间到点的一次性任务不该白丢。
      void tick();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    tick,
  };
}
