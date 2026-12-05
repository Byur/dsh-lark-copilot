/** 状态存储：一个 JSON 文件，原子写（tmp + rename），读写都在内存里做。 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { NOTIFICATION_LIMIT, SEEN_EVENT_LIMIT } from '../common/constants.js';
import { withFileLock } from './file-lock.js';

/** 状态文件的当前结构版本；结构变化时加一，读到更新的版本就拒绝加载。 */
export const STATE_VERSION = 1;

/** 记住多少个已跑完的一次性任务签名（够覆盖配置里所有任务即可，超出丢最早的）。 */
const COMPLETED_SCHEDULE_LIMIT = 200;

/**
 * 通知记录的两个容量桶：私聊与群聊分开计数，群里的高频通知挤不掉私聊的回投记录。
 *
 * @param record 通知记录
 * @returns 桶名
 */
export function notificationBucketOf(record) {
  return record?.chatType === 'group' ? 'group' : 'p2p';
}

/**
 * 按桶裁掉过旧的通知记录：每个桶各自保留 `NOTIFICATION_LIMIT` 条，先进先出。
 *
 * @param state 状态对象（原地修改）
 */
export function trimNotifications(state) {
  const entries = Object.entries(state.notifications);
  if (entries.length === 0) return;

  const buckets = { p2p: [], group: [] };
  for (const entry of entries) buckets[notificationBucketOf(entry[1])].push(entry);

  let overflowed = false;
  const kept = [];
  for (const list of Object.values(buckets)) {
    if (list.length <= NOTIFICATION_LIMIT) {
      kept.push(...list);
      continue;
    }
    overflowed = true;
    list.sort((a, b) => Number(a[1].createdAt ?? 0) - Number(b[1].createdAt ?? 0));
    kept.push(...list.slice(-NOTIFICATION_LIMIT));
  }
  if (!overflowed) return;

  // 重建时按进入顺序排，引用时按 messageId 查，顺序只影响淘汰与可读性。
  kept.sort((a, b) => Number(a[1].createdAt ?? 0) - Number(b[1].createdAt ?? 0));
  state.notifications = Object.fromEntries(kept);
}

/**
 * 造一份空状态。
 *
 * @returns 空状态对象
 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    ownerOpenId: '',
    bindings: {},
    schedules: [],
    /** 已跑完的一次性任务签名（`id@at`）：重启后不再补发同一件任务。 */
    completedSchedules: [],
    /** 插件代发出去的通知：message_id → { sessionId, chatId, chatType, summary }，用于引用回复回投与卡片摘要。 */
    notifications: {},
  };
}

/**
 * 把读到的对象补成合法状态：缺的字段补默认值，版本不认识就报错（不静默丢数据）。
 *
 * @param raw 从磁盘读出来的对象
 * @returns 结构完整的状态
 */
export function normalizeState(raw) {
  if (raw === null || typeof raw !== 'object') return emptyState();
  const version = typeof raw.version === 'number' ? raw.version : STATE_VERSION;
  if (version > STATE_VERSION) {
    throw new Error(`state.json 的版本 ${version} 比本插件支持的 ${STATE_VERSION} 新，拒绝加载以免丢数据`);
  }
  const state = emptyState();
  if (typeof raw.ownerOpenId === 'string') state.ownerOpenId = raw.ownerOpenId;
  if (raw.bindings !== null && typeof raw.bindings === 'object') {
    for (const [key, value] of Object.entries(raw.bindings)) {
      if (value === null || typeof value !== 'object') continue;
      state.bindings[key] = { ...value, key };
    }
  }
  if (Array.isArray(raw.schedules)) {
    state.schedules = raw.schedules.filter((item) => item !== null && typeof item === 'object');
  }
  if (Array.isArray(raw.completedSchedules)) {
    state.completedSchedules = raw.completedSchedules
      .filter((item) => typeof item === 'string' && item !== '')
      .slice(-COMPLETED_SCHEDULE_LIMIT);
  }
  if (raw.notifications !== null && typeof raw.notifications === 'object' && !Array.isArray(raw.notifications)) {
    for (const [messageId, value] of Object.entries(raw.notifications)) {
      if (messageId === '' || value === null || typeof value !== 'object') continue;
      // 缺 chatType 的记录按私聊归档，等下一次发送时再被覆盖成真实类型。
      state.notifications[messageId] = { chatType: 'p2p', ...value, messageId };
    }
    trimNotifications(state);
  }
  return state;
}

/**
 * 新建一个状态存储。读一次磁盘，之后都在内存里改，`save()` 落盘。
 *
 * @param options.dir 状态目录
 * @param options.logger 日志
 * @returns 存储句柄
 */
export function createStore({ dir, logger }) {
  const file = join(dir, 'state.json');
  let state = emptyState();
  let dirty = false;
  /** 写盘队列：所有 save 按顺序排进来，并发调用不会抢同一个临时文件。 */
  let queue = Promise.resolve();
  /** 临时文件名里的自增序号：同一毫秒内的两次写盘也不会重名。 */
  let tmpSeq = 0;
  /** 事件去重（内存）：飞书的重推窗口是 7.5 小时，重启后补推的那批靠时间戳丢弃。 */
  const seenEventIds = new Set();
  const seenQueue = [];

  /**
   * 从磁盘加载；文件不存在就按空状态处理，解析失败则备份坏文件后重置。
   */
  async function load() {
    try {
      const text = await readFile(file, 'utf8');
      state = normalizeState(JSON.parse(text));
      logger?.info?.(`已加载状态：${Object.keys(state.bindings).length} 个绑定、${state.schedules.length} 个定时任务`);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        state = emptyState();
        return;
      }
      const backup = `${file}.corrupt-${Date.now()}`;
      logger?.warn?.(`状态文件解析失败（${error?.message ?? error}），已备份到 ${backup} 并重置`);
      try {
        await rename(file, backup);
      } catch {
        // 备份失败也只能继续：保留内存里的空状态。
      }
      state = emptyState();
    }
  }

  /**
   * 读盘上的状态；文件不存在或解析失败都返回 undefined（合并时当作没有）。
   *
   * @returns 盘上的状态
   */
  async function readDiskState() {
    try {
      return normalizeState(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return undefined;
    }
  }

  /**
   * 把盘上已有、内存里没有的条目补进来。
   *
   * 只合并**只增不减**的两类记录：`notifications`（按 messageId）与
   * `completedSchedules`（按签名）。绑定与定时任务仍以本实例内存为准——
   * 它们是会被显式删除的，合并会把这些删除又救回来。
   *
   * @param disk 盘上的状态
   */
  function mergeFromDisk(disk) {
    if (disk === undefined) return;
    for (const [messageId, record] of Object.entries(disk.notifications ?? {})) {
      if (state.notifications[messageId] === undefined) state.notifications[messageId] = record;
    }
    trimNotifications(state);

    const known = new Set(state.completedSchedules);
    for (const signature of disk.completedSchedules ?? []) {
      if (known.has(signature)) continue;
      state.completedSchedules.push(signature);
      known.add(signature);
    }
    while (state.completedSchedules.length > COMPLETED_SCHEDULE_LIMIT) state.completedSchedules.shift();
  }

  /**
   * 落盘：排进写盘队列，前一条写完再写这一条。
   *
   * 写之前先持锁读一次盘、把别的实例（热重载残留的旧 fiber）刚写进去的通知记录并进来，
   * 再做原子替换。否则两个实例交替整文件覆盖，先写的那份记录会被后写的快照抹掉。
   *
   * @param force 没有脏标记也强制写一次（首次启动用）
   * @returns 写完后 resolve
   */
  async function save(force = false) {
    // force：首次启动要无条件落一次盘，否则 owner 与绑定要等第一次 touch 才有文件。
    if (!dirty && !force) return;
    dirty = false;
    const job = queue.then(async () => {
      await withFileLock(
        file,
        async () => {
          mergeFromDisk(await readDiskState());
          // 合并之后再裁一次：盘上可能本来就没有记录（首次写盘），但内存里可能已经超过上限。
          trimNotifications(state);
          const snapshot = JSON.stringify(state, null, 2);
          await mkdir(dirname(file), { recursive: true });
          tmpSeq += 1;
          const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${tmpSeq}`;
          await writeFile(tmp, snapshot, 'utf8');
          await rename(tmp, file);
        },
        { logger },
      );
    });
    // 队列自己吞掉错误：一次写盘失败不该卡死后面的写盘。
    queue = job.catch(() => {});
    await job;
  }

  /** 标脏并异步落盘；调用方不必等。 */
  function touch() {
    dirty = true;
    save().catch((error) => logger?.warn?.(`状态落盘失败：${error?.message ?? error}`));
  }


  /**
   * 等所有在途写盘完成（插件卸载、测试收尾时调用）。
   *
   * @returns 写完后 resolve
   */
  async function flush() {
    await queue;
    if (dirty) await save();
  }

  /**
   * 记下一个已经处理过的一次性定时任务签名：重启后不再补发同一件任务。
   *
   * @param signature 任务签名（`id@at`）；不是字符串时忽略
   */
  function markScheduleCompleted(signature) {
    if (typeof signature !== 'string' || signature === '') return;
    const list = Array.isArray(state.completedSchedules) ? state.completedSchedules : [];
    if (list.includes(signature)) return;
    list.push(signature);
    while (list.length > COMPLETED_SCHEDULE_LIMIT) list.shift();
    state.completedSchedules = list;
    touch();
  }

  /**
   * 记一个见过的事件 ID，并返回它是不是新的。
   *
   * @param eventId 事件唯一 ID
   * @returns 第一次见到时 true
   */
  function rememberEvent(eventId) {
    if (typeof eventId !== 'string' || eventId === '') return true;
    if (seenEventIds.has(eventId)) return false;
    seenEventIds.add(eventId);
    seenQueue.push(eventId);
    while (seenQueue.length > SEEN_EVENT_LIMIT) {
      const evicted = seenQueue.shift();
      seenEventIds.delete(evicted);
    }
    return true;
  }

  /**
   * 按 messageId 查一条通知记录；内存中未命中时兜底读一次盘并合并（接收外部进程如 context-hub 写入的通知记录）。
   *
   * @param messageId 飞书消息 ID
   * @returns 通知记录；没有时 undefined
   */
  async function lookupNotification(messageId) {
    if (typeof messageId !== 'string' || messageId === '') return undefined;
    if (state.notifications?.[messageId] !== undefined) return state.notifications[messageId];
    const disk = await readDiskState();
    if (disk !== undefined) mergeFromDisk(disk);
    return state.notifications?.[messageId];
  }

  return {
    load,
    save,
    touch,
    flush,
    markScheduleCompleted,
    rememberEvent,
    lookupNotification,
    get state() {
      return state;
    },
  };
}
