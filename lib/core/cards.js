/** 飞书卡片 JSON 2.0：回答卡、反问卡、审批卡、通知卡，以及体积与回调响应的工具函数。 */

import { CARD_COLORS, CARD_MAX_BYTES } from '../common/constants.js';

/** 卡片 JSON 版本。 */
export const CARD_SCHEMA = '2.0';

/** 按钮回传行为的类型。 */
const CALLBACK = 'callback';

/**
 * 量一张卡片序列化后的字节数。
 *
 * @param card 卡片对象
 * @returns 字节数
 */
export function cardBytes(card) {
  return new TextEncoder().encode(JSON.stringify(card)).length;
}

/**
 * 造一张卡片的外壳：标题栏 + 一组内容元素，`update_multi` 打开以便之后整张替换。
 *
 * @param options.title 标题栏文字
 * @param options.color 标题栏颜色（`CARD_COLORS` 里的值）
 * @param options.elements 内容元素
 * @returns 卡片对象
 */
export function buildCard({ title, color = 'grey', elements }) {
  return {
    schema: CARD_SCHEMA,
    config: { update_multi: true, wide_screen_mode: true },
    header: {
      template: color,
      title: { tag: 'plain_text', content: title },
    },
    body: {
      direction: 'vertical',
      elements,
    },
  };
}

/**
 * 造一个 markdown 正文元素。
 *
 * @param content markdown 文本
 * @returns 卡片元素
 */
export function markdown(content) {
  return { tag: 'markdown', content };
}

/**
 * 造一个分割线元素（用于分隔回答正文与底部工具栏/操作按钮）。
 *
 * @returns 卡片元素
 */
export function divider() {
  return { tag: 'hr' };
}

/**
 * 造一个飞书卡片 2.0 折叠面板（`collapsible_panel`）：默认收起长代码块或补充详情，保持手机端一屏可读。
 *
 * @param options.title 面板标题
 * @param options.content 面板内部的 Markdown 正文（若不传 elements）
 * @param options.elements 面板内部的元素列表（可选）
 * @param options.expanded 初始是否展开（默认 false）
 * @returns 折叠面板元素
 */
export function collapsiblePanel({ title, content = '', elements, expanded = false }) {
  const inner = Array.isArray(elements) && elements.length > 0 ? elements : [markdown(content === '' ? ' ' : content)];
  return {
    tag: 'collapsible_panel',
    expanded: Boolean(expanded),
    header: {
      title: {
        tag: 'plain_text',
        content: String(title || '展开详情'),
      },
    },
    border: { color: 'grey', corner_radius: '6px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: inner,
  };
}

/**
 * 造一个按钮。
 *
 * @param options.name 组件名（同一张卡里唯一）
 * @param options.text 按钮文字
 * @param options.type 样式（`primary` / `danger` / `default`）
 * @param options.value 点击后回传给服务端的值
 * @param options.width 按钮宽度（如 `'fill'` 独占整列宽度）
 * @returns 按钮元素
 */
export function button({ name, text, type = 'default', value, width }) {
  return {
    tag: 'button',
    name,
    type,
    ...(typeof width === 'string' && width !== '' ? { width } : {}),
    text: { tag: 'plain_text', content: text },
    behaviors: [{ type: CALLBACK, value }],
  };
}

/**
 * 估算按钮文案的视觉字符宽度（中日韩字符算 2，ASCII 算 1）。
 *
 * @param text 按钮文字
 * @returns 视觉宽度单位
 */
export function buttonVisualUnits(text) {
  let units = 0;
  for (const ch of String(text ?? '')) {
    units += ch.charCodeAt(0) > 0xff ? 2 : 1;
  }
  return units;
}

/**
 * 造一个图片元素（`img_key` 来自 `im/v1/images` 上传）。
 *
 * @param options.imgKey 图片 key
 * @param options.alt 替代文字（读屏与加载失败时用）
 * @returns 卡片元素
 */
export function imgElement({ imgKey, alt = '' }) {
  return {
    tag: 'img',
    img_key: imgKey,
    preview: true,
    // 完整展示不裁剪：成品图不该被按卡片比例切掉。
    scale_type: 'fit_horizontal',
    alt: { tag: 'plain_text', content: alt === '' ? '图片' : alt },
  };
}

/**
 * 把按钮排成一行等宽列（适合 1~2 个短按钮并排）。
 *
 * @param buttons 按钮元素
 * @returns 分栏元素
 */
export function buttonRow(buttons) {
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    columns: buttons.map((item) => ({ tag: 'column', width: 'weighted', weight: 1, elements: [{ width: 'fill', ...item }] })),
  };
}

/**
 * 把按钮纵向堆叠，每个按钮独占一行通栏（适合移动端长文本选项或多操作按钮）。
 *
 * @param buttons 按钮元素
 * @returns 卡片元素数组
 */
export function buttonStack(buttons) {
  return buttons.map((item) => buttonRow([{ ...item, width: 'fill' }]));
}

/**
 * 移动端自适应按钮排版：
 * - 1 个按钮：单行通栏；
 * - 2 个按钮且文案都不超长（≤22 视觉单位，约 11 个汉字）：一行两列并排；
 * - 3 个按钮且都很短（≤10 视觉单位，约 5 个汉字，如「红 / 蓝 / 绿」）：一行三列；
 * - 其余情况（含较长按钮或 ≥3 个操作按钮）：尽量把相邻两个中短按钮（各自 ≤20 且合计 ≤34 单位）配成一行两列，超长按钮独占一行通栏，避免手机端把长文字压扁截断。
 *
 * @param buttons 按钮元素数组
 * @returns 卡片元素数组（一个或多个 `column_set`）
 */
export function buttonGroup(buttons) {
  const list = Array.isArray(buttons) ? buttons.filter(Boolean) : [];
  if (list.length === 0) return [];
  if (list.length === 1) return [buttonRow(list)];
  const units = list.map((item) => buttonVisualUnits(item?.text?.content ?? ''));
  if (list.length === 2 && units.every((u) => u <= 22)) {
    return [buttonRow(list)];
  }
  if (list.length === 3 && units.every((u) => u <= 10)) {
    return [buttonRow(list)];
  }
  const rows = [];
  let i = 0;
  while (i < list.length) {
    const cur = units[i];
    const next = i + 1 < list.length ? units[i + 1] : Infinity;
    if (cur <= 20 && next <= 20 && cur + next <= 34) {
      rows.push(buttonRow([list[i], list[i + 1]]));
      i += 2;
    } else {
      rows.push(buttonRow([list[i]]));
      i += 1;
    }
  }
  return rows;
}

/**
 * 造一张纯文字卡片（状态终态、提示、通知都用它）。
 *
 * @param options.title 标题
 * @param options.content 正文（markdown）
 * @param options.color 标题栏颜色
 * @param options.buttons 正文下方的按钮（可选，自适应排成一行或多行）
 * @returns 卡片对象
 */
export function textCard({ title, content, color = CARD_COLORS.notice, buttons }) {
  const elements = content === '' ? [markdown(' ')] : [markdown(content)];
  if (Array.isArray(buttons) && buttons.length > 0) elements.push(...buttonGroup(buttons));
  return buildCard({ title, color, elements });
}

/**
 * 造回答卡：标题随状态变，正文是已产出的回答；排队中带「撤回」，处理中带「停止」，终态可带额外按钮。
 *
 * @param options.messageId 触发这次回答的飞书消息 ID（按钮回传要用）
 * @param options.title 状态标题
 * @param options.color 标题栏颜色
 * @param options.content 正文
 * @param options.action 按钮：`stop` / `withdraw` / 无
 * @param options.activity 工具活动的单行摘要（放在正文之后，别抢回答的位置）
 * @param options.elements 已经排好的正文元素（图文混排用；给了就不看 `content`）
 * @param options.footerButtons 终态底部附加按钮（如一键切换模型重答）
 * @returns 卡片对象
 */
export function answerCard({ messageId, title, color, content, action, activity, elements: body, footerButtons }) {
  const elements = body === undefined
    ? [markdown(content === '' ? '…' : content)]
    : [...body];
  if (typeof activity === 'string' && activity !== '') {
    elements.push(markdown(activity));
  }
  if (action === 'stop') {
    elements.push(buttonRow([
      button({ name: 'stop', text: '停止', type: 'danger', value: { tag: 'answer', action: 'stop', messageId } }),
    ]));
  }
  if (action === 'withdraw') {
    elements.push(buttonRow([
      button({ name: 'withdraw', text: '撤回', value: { tag: 'answer', action: 'withdraw', messageId } }),
    ]));
  }
  if (action === undefined && Array.isArray(footerButtons) && footerButtons.length > 0) {
    elements.push(...buttonGroup(footerButtons));
  }
  return buildCard({ title, color, elements });
}

/**
 * 把回调响应包成「弹 toast + 可选换卡」。
 *
 * @param toast 提示文字
 * @param type toast 类型（`info` / `success` / `error` / `warning`）
 * @param card 可选的新卡片
 * @returns 回调响应体
 */
export function toastResponse(toast, type = 'info', card) {
  return {
    toast: { type, content: toast },
    ...(card === undefined ? {} : { card: { type: 'raw', data: card } }),
  };
}

export { CARD_MAX_BYTES };
