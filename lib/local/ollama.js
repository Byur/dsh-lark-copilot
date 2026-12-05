/** 本地模型 HTTP 客户端：同时支持 Ollama 原生接口（`/api/chat` + `/api/tags`）与 OpenAI 兼容接口（LM Studio / vLLM / llama.cpp 等 `/v1/chat/completions` + `/v1/models`）。 */

/** 默认本地模型服务地址（Ollama）。 */
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

/** 默认保活时长：与 Route 2 复用同一个本地模型，避免频繁重载显存/内存。 */
export const DEFAULT_KEEP_ALIVE = '30m';

/**
 * 规范化基础 URL（去掉末尾斜杠）。
 *
 * @param baseUrl 配置的基础地址
 * @returns 规范化 URL
 */
export function normalizeBaseUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' && baseUrl.trim() !== '' ? baseUrl.trim() : DEFAULT_OLLAMA_BASE_URL;
  return raw.replace(/\/+$/, '');
}

/**
 * 判断基础地址是否为显式 OpenAI 兼容端点（如 `http://127.0.0.1:1234/v1`）。
 *
 * @param baseUrl 基础地址
 * @returns 是否以 `/v1` 结尾
 */
export function isOpenAiCompatibleUrl(baseUrl) {
  return /\/v1$/i.test(normalizeBaseUrl(baseUrl));
}

/**
 * 从模型响应正文里提取 JSON 对象：兼容包裹的 `<think>...</think>` 与 markdown 代码块。
 *
 * @param content 助手输出文本
 * @returns 解析后的对象；解析失败返回 undefined
 */
export function parseJsonObject(content) {
  if (typeof content !== 'string') return undefined;
  const trimmed = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (trimmed === '') return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // 尝试提取 ```json ... ``` 或首尾大括号片段。
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced !== null ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 建本地模型轻量客户端（兼容 Ollama 原生与 OpenAI `/v1` 兼容推理端）。
 *
 * @param options.fetchImpl 可注入的 fetch（测试用，默认 `globalThis.fetch`）
 * @returns 客户端句柄：`chatJson()`、`healthCheck()`
 */
export function createOllamaClient({ fetchImpl = globalThis.fetch } = {}) {
  /**
   * 调 `/api/chat`（Ollama）或 `/v1/chat/completions`（OpenAI 兼容，如 LM Studio / vLLM / llama.cpp）获取结构化 JSON 输出。
   *
   * @param options.baseUrl 服务地址（若以 `/v1` 结尾则直接走 OpenAI 兼容协议）
   * @param options.model 模型名（如 `qwen3:8b`）
   * @param options.messages 对话消息数组
   * @param options.schema JSON Schema（Ollama `format`）
   * @param options.timeoutMs 超时毫秒数
   * @param options.keepAlive 保活时长
   * @param options.apiKey 可选 Bearer API Key（OpenAI 兼容服务常用）
   * @returns `{ ok, data?, raw?, durationMs, error? }`
   */
  async function chatJson({
    baseUrl = DEFAULT_OLLAMA_BASE_URL,
    model,
    messages,
    schema,
    timeoutMs = 3000,
    keepAlive = DEFAULT_KEEP_ALIVE,
    apiKey = '',
  }) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, durationMs: 0, error: '当前运行环境缺少 fetch' };
    }
    if (typeof model !== 'string' || model.trim() === '') {
      return { ok: false, durationMs: 0, error: '未配置 Ollama 分类模型' };
    }
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || 3000));
    timer.unref?.();

    const cleanBase = normalizeBaseUrl(baseUrl);
    const useOpenAi = isOpenAiCompatibleUrl(cleanBase);
    const headers = {
      'content-type': 'application/json',
      ...(typeof apiKey === 'string' && apiKey.trim() !== '' ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
    };

    try {
      const endpoint = useOpenAi ? `${cleanBase}/chat/completions` : `${cleanBase}/api/chat`;
      const reqBody = useOpenAi
        ? {
            model: model.trim(),
            stream: false,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages,
          }
        : {
            model: model.trim(),
            stream: false,
            think: false,
            keep_alive: keepAlive,
            ...(schema !== undefined ? { format: schema } : {}),
            options: { temperature: 0 },
            messages,
          };

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(reqBody),
      });
      if (!response.ok) {
        return {
          ok: false,
          durationMs: Date.now() - startedAt,
          error: `Ollama HTTP ${response.status}`,
        };
      }
      const payload = await response.json();
      const raw = useOpenAi
        ? String(payload?.choices?.[0]?.message?.content ?? '')
        : String(payload?.message?.content ?? '');
      const data = parseJsonObject(raw);
      if (data === undefined) {
        return {
          ok: false,
          raw,
          durationMs: Date.now() - startedAt,
          error: 'Ollama 返回内容不是合法 JSON 对象',
        };
      }
      return { ok: true, data, raw, durationMs: Date.now() - startedAt };
    } catch (error) {
      const aborted = error?.name === 'AbortError';
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        error: aborted ? `Ollama 分类超时（${timeoutMs}ms）` : String(error?.message ?? error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 探测本地模型服务是否在线及已加载的模型列表（支持 Ollama `/api/tags` 与 OpenAI 兼容 `/v1/models`）。
   *
   * @param options.baseUrl 服务地址
   * @param options.timeoutMs 超时毫秒数
   * @param options.apiKey 可选 Bearer API Key
   * @returns `{ ok, models?, error? }`
   */
  async function healthCheck({ baseUrl = DEFAULT_OLLAMA_BASE_URL, timeoutMs = 1500, apiKey = '' } = {}) {
    if (typeof fetchImpl !== 'function') return { ok: false, error: '缺少 fetch' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || 1500));
    timer.unref?.();

    const cleanBase = normalizeBaseUrl(baseUrl);
    const useOpenAi = isOpenAiCompatibleUrl(cleanBase);
    const headers = typeof apiKey === 'string' && apiKey.trim() !== ''
      ? { authorization: `Bearer ${apiKey.trim()}` }
      : undefined;

    try {
      const endpoint = useOpenAi ? `${cleanBase}/models` : `${cleanBase}/api/tags`;
      const response = await fetchImpl(endpoint, {
        method: 'GET',
        ...(headers ? { headers } : {}),
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
      const payload = await response.json();
      const models = useOpenAi
        ? (Array.isArray(payload?.data)
            ? payload.data.map((item) => String(item?.id ?? item?.name ?? '')).filter((name) => name !== '')
            : [])
        : (Array.isArray(payload?.models)
            ? payload.models.map((item) => String(item?.name ?? item?.id ?? '')).filter((name) => name !== '')
            : []);
      return { ok: true, models };
    } catch (error) {
      return { ok: false, error: error?.name === 'AbortError' ? '连接超时' : String(error?.message ?? error) };
    } finally {
      clearTimeout(timer);
    }
  }

  return { chatJson, healthCheck };
}
