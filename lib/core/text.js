/** 文本处理：用户文本的解析、回答的清洗、卡片正文的截断。 */

import { ANSWER_MAX_CHARS } from '../common/constants.js';

/**
 * 去掉飞书群聊里的 @ 占位符（`@_user_1`）与零宽字符，压成干净的一句话。
 *
 * @param text 原始文本
 * @returns 干净文本
 */
export function cleanUserText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/@_user_\d+/g, ' ')
    .replace(/@_all/g, ' ')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * 解析命令：`/new`、`/switch xx`、`/stop`、`/status`、`/help`。
 *
 * @param text 干净的用户文本
 * @returns `{ name, arg }`；不是命令时返回 undefined
 */
export function parseCommand(text) {
  if (typeof text !== 'string') return undefined;
  const match = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return undefined;
  return { name: match[1].toLowerCase(), arg: (match[2] ?? '').trim() };
}

/**
 * 从助手消息里取可见正文（只要 text 块；思考与工具结果不上屏）。
 *
 * @param message 助手消息
 * @returns 正文
 */
export function textOfAssistantMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/**
 * 把回答压进卡片能装下的长度：超了就截断并附一句指路。
 *
 * @param text 完整回答
 * @param limit 字符上限
 * @returns 可以上屏的回答
 */
export function clampAnswer(text, limit = ANSWER_MAX_CHARS) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n…（内容过长已截断，完整回答请在 DSH Desktop 里查看该会话）`;
}

/**
 * 从会话标题投影里取一个可读标题；拿不到就返回空串。
 *
 * @param projection 投影值
 * @returns 标题
 */
export function titleOfProjection(projection) {
  return typeof projection?.title === 'string' ? projection.title : '';
}

/**
 * 回答里的图片引用：`![alt](path)`。
 *
 * 兼容 CommonMark 的几种写法：`![alt](<带 空格 的路径>)`、`![alt](path "title")`；
 * 裸路径不跨空白，够用且不误伤正文。
 */
const IMAGE_REF = /!\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

/**
 * 把回答正文切成文字段与图片段，供卡片做图文混排。
 *
 * 只认 markdown 图片语法：模型写 `![示意图](/abs/path.png)` 就够了，
 * 不会把正文里随便出现的路径当图片。
 *
 * @param text 回答正文
 * @returns 段数组：`{ type: 'text', text }` 或 `{ type: 'image', alt, path }`
 */
export function splitImageRefs(text) {
  const source = typeof text === 'string' ? text : '';
  const segments = [];
  let last = 0;
  for (const match of source.matchAll(IMAGE_REF)) {
    const at = match.index ?? 0;
    if (at > last) segments.push({ type: 'text', text: source.slice(last, at) });
    segments.push({ type: 'image', alt: match[1], path: (match[2] ?? match[3] ?? '').trim() });
    last = at + match[0].length;
  }
  if (last < source.length) segments.push({ type: 'text', text: source.slice(last) });
  return segments;
}

/**
 * 折叠块阈值：超过这么多行的 fenced 代码块自动收进飞书卡片 2.0 的 `collapsible_panel`。
 */
export const COLLAPSE_CODE_MIN_LINES = 18;

/**
 * 匹配 `<details><summary>标题</summary>正文</details>` 或超过阈值的 fenced 代码块 ` ```lang\n...\n``` `。
 */
const COLLAPSIBLE_BLOCK = /<details>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)<\/details>|```([^\r\n`]*)\r?\n([\s\S]*?)```/gi;

/**
 * 把一段纯文字切分成普通文本块与可折叠块（`<details>` 或超长代码块）。
 *
 * @param text 文本段
 * @param minCodeLines 触发折叠的最小代码行数（默认 `COLLAPSE_CODE_MIN_LINES`）
 * @returns `{ type: 'text', text }` 或 `{ type: 'collapsible', title, content }` 数组
 */
export function splitCollapsibleBlocks(text, minCodeLines = COLLAPSE_CODE_MIN_LINES) {
  const source = typeof text === 'string' ? text : '';
  if (source === '') return [];
  const out = [];
  let last = 0;

  const pushText = (chunk) => {
    if (chunk === '') return;
    if (out.length > 0 && out[out.length - 1].type === 'text') {
      out[out.length - 1].text += chunk;
    } else {
      out.push({ type: 'text', text: chunk });
    }
  };

  for (const match of source.matchAll(COLLAPSIBLE_BLOCK)) {
    const at = match.index ?? 0;
    const full = match[0];
    if (match[2] !== undefined) {
      // <details> 块
      if (at > last) pushText(source.slice(last, at));
      const summary = String(match[1] ?? '').replace(/<[^>]+>/g, '').trim() || '展开详情';
      const body = String(match[2] ?? '').trim();
      out.push({ type: 'collapsible', title: `📑 ${summary}`, content: body });
      last = at + full.length;
      continue;
    }
    // fenced code block
    const lang = String(match[3] ?? '').trim();
    const codeBody = String(match[4] ?? '');
    const lineCount = codeBody.replace(/\r?\n$/, '').split(/\r?\n/).length;
    if (lineCount >= minCodeLines) {
      if (at > last) pushText(source.slice(last, at));
      const langLabel = lang !== '' ? `${lang} 代码` : '代码/日志片段';
      out.push({
        type: 'collapsible',
        title: `📄 ${langLabel}（共 ${lineCount} 行 · 点击展开）`,
        content: full,
      });
      last = at + full.length;
    }
  }
  if (last < source.length) pushText(source.slice(last));
  return out;
}

/**
 * 提取回答末尾的快捷追问标记：
 * 支持 `[快捷回复: 选项A | 选项B]`、`[快捷追问: 选项A | 选项B]`、`[quick_replies: A | B]`（中英文冒号均可）。
 *
 * @param text 原始回答正文
 * @returns `{ cleanText, replies: string[] }`
 */
export function extractQuickReplies(text) {
  const source = typeof text === 'string' ? text : '';
  const pattern = /\n?[ \t]*\[(?:快捷回复|快捷追问|下一步建议|quick_replies)\s*[:：]\s*([^\]]+)\]\s*$/i;
  const match = pattern.exec(source);
  if (match === null) return { cleanText: source, replies: [] };
  const rawItems = match[1]
    .split(/[|｜]/)
    .map((item) => item.trim())
    .filter((item) => item !== '' && item.length <= 36)
    .slice(0, 4);
  if (rawItems.length === 0) return { cleanText: source, replies: [] };
  return {
    cleanText: source.slice(0, match.index).trimEnd(),
    replies: [...new Set(rawItems)],
  };
}

/**
 * 识别一条消息是否为「纯链接剪藏」（只有一个 HTTP(S) URL，或 URL + 末尾常见句末标点）。
 *
 * 保留 URL 内部合法的 `+` 与成对括号（如 Wikipedia 词条 `_(programming_language)`），
 * 仅剥掉句末标点与未配对的右括号。
 *
 * @param text 清洗后的用户文本
 * @returns `{ url, note }`；不是纯链接时返回 undefined
 */
export function extractStandaloneUrl(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed === '' || trimmed.startsWith('/')) return undefined;
  const urlMatch = /https?:\/\/[^\s<>"]+/.exec(trimmed);
  if (urlMatch === null) return undefined;
  let url = urlMatch[0].replace(/[，。！？、；：,.!?;:]+$/, '');
  while (url.endsWith(')')) {
    const opens = (url.match(/\(/g) ?? []).length;
    const closes = (url.match(/\)/g) ?? []).length;
    if (closes > opens) url = url.slice(0, -1).replace(/[，。！？、；：,.!?;:]+$/, '');
    else break;
  }
  const remainder = (trimmed.slice(0, urlMatch.index) + trimmed.slice(urlMatch.index + urlMatch[0].length)).trim();
  // 如果全是 URL 本身，即为纯链接投递
  if (remainder === '') return { url, note: '' };
  return undefined;
}
