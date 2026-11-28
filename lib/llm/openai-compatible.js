// dsh-quorum / llm/openai-compatible.js —— 任意 OpenAI 兼容端点
//
// 只要能回 /chat/completions 就能接：官方 API、中转站、本地 vLLM / Ollama 的兼容层都行。
// 刻意不用任何 SDK：插件不该把宿主拖进依赖地狱，fetch 在 Node 18+ 是内置的。

export class QuorumLlmError extends Error {
  constructor(message, { status, retryable = false, detail } = {}) {
    super(message);
    this.name = 'QuorumLlmError';
    this.code = 'QUORUM_LLM_ERROR';
    this.status = status;
    this.retryable = retryable;
    this.detail = detail;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeBase(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) throw new QuorumLlmError('缺少 baseUrl（形如 https://api.example.com/v1）');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return '';
}

function extractText(payload) {
  const choice = payload?.choices?.[0];
  const message = choice?.message ?? {};
  const content = asText(message.content ?? choice?.text ?? '');
  if (content.trim()) return content;
  // 思考模型兜底：Ollama 兼容层把思维链放在 message.reasoning，vLLM / DeepSeek-R 系
  // 用 reasoning_content，还有的用 thinking。它们的 content 常常是空串——
  // 输出预算被思考吃掉时尤其如此。此时回退到思考过程，总比「整轮席位全失败」强。
  return asText(message.reasoning_content ?? message.reasoning ?? message.thinking ?? '');
}

/**
 * @param {object} options
 * @param {ReturnType<import('../config.js').resolveConfig>} options.config
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createHttpProvider({ config, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') {
    throw new QuorumLlmError('当前运行时没有 fetch，http provider 不可用');
  }
  const apiKey = config.apiKey || process.env[config.apiKeyEnv] || '';
  const url = normalizeBase(config.baseUrl);
  const model = config.model || 'deepseek-chat';

  async function once({ system, messages, maxTokens, temperature, signal }) {
    const body = {
      model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      max_tokens: Math.max(64, Math.round(maxTokens ?? 700)),
      temperature: typeof temperature === 'number' ? temperature : 0.3,
      // 本地思考模型（Ollama: qwen3.5 / glm 系）默认把预算全烧在思维链上、content 留空。
      // 配置里写 reasoningEffort: 'none' 时原样透传，让它们直接给答案。
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
      stream: false,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new QuorumLlmError(`上游返回 ${response.status}`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
          detail: text.slice(0, 400),
        });
      }

      const payload = await response.json();
      const text = extractText(payload);
      if (!text.trim()) throw new QuorumLlmError('上游返回空内容', { retryable: true });
      return {
        text,
        usage: {
          input: payload?.usage?.prompt_tokens ?? 0,
          output: payload?.usage?.completion_tokens ?? 0,
        },
      };
    } catch (error) {
      if (error instanceof QuorumLlmError) throw error;
      if (error?.name === 'AbortError') {
        throw new QuorumLlmError(`请求超时（${config.timeoutMs}ms）`, { retryable: true });
      }
      throw new QuorumLlmError(`请求失败：${String(error?.message ?? error)}`, { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  return {
    id: 'http',
    async complete(request) {
      let lastError;
      for (let attempt = 0; attempt <= config.retries; attempt++) {
        try {
          return await once(request);
        } catch (error) {
          lastError = error;
          if (!error?.retryable || attempt === config.retries) break;
          await sleep(300 * (attempt + 1));
        }
      }
      throw lastError;
    },
    info() {
      return { id: 'http', url, model, hasKey: Boolean(apiKey) };
    },
  };
}
