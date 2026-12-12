// The AI model behind voice ordering, behind one small interface so the provider is a setting.
//
//   const llm = createLlm(config.llm);
//   const { text, toolCalls } = await llm.chat({ system, messages, tools });
//
// Messages use a neutral shape that each adapter translates:
//   { role: 'user', text }
//   { role: 'assistant', text, toolCalls: [{ id, name, input }] }
//   { role: 'tool', results: [{ id, name, content, isError }] }
// Tools: { name, description, parameters (JSON Schema) }.
//
// Providers:
//   anthropic          Claude Messages API
//   openai-compatible  Any Chat Completions API with tool calling: OpenAI, OpenRouter, Groq, Together,
//                      Mistral, DeepSeek, and local servers such as Ollama, LM Studio or vLLM.

export const LLM_PROVIDERS = ['anthropic', 'openai-compatible'];

export function createLlm(cfg, fetchImpl = fetch) {
  switch (cfg.provider) {
    case 'anthropic':
      return new AnthropicLlm(cfg, fetchImpl);
    case 'openai-compatible':
      return new OpenAICompatibleLlm(cfg, fetchImpl);
    default:
      throw new Error(`Unknown LLM_PROVIDER "${cfg.provider}". Use one of: ${LLM_PROVIDERS.join(', ')}`);
  }
}

async function post(fetchImpl, url, headers, body, label) {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

class AnthropicLlm {
  constructor(cfg, fetchImpl) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  toRequest({ system, messages, tools, maxTokens }) {
    const out = [];
    for (const m of messages) {
      if (m.role === 'user') out.push({ role: 'user', content: m.text });
      else if (m.role === 'assistant') {
        const content = [];
        if (m.text) content.push({ type: 'text', text: m.text });
        for (const c of m.toolCalls || []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} });
        out.push({ role: 'assistant', content });
      } else if (m.role === 'tool') {
        out.push({ role: 'user', content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: Boolean(r.isError) })) });
      }
    }
    const t = tools.map((x) => ({ name: x.name, description: x.description, input_schema: x.parameters }));
    // The system prompt and tool list never change, so mark them for prompt caching (cheaper repeat reads).
    if (t.length) t.at(-1).cache_control = { type: 'ephemeral' };
    return {
      model: this.cfg.model,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: out,
      tools: t,
    };
  }

  async chat({ system, messages, tools, maxTokens = 600 }) {
    const json = await post(
      this.fetch,
      `${this.cfg.baseUrl}/v1/messages`,
      { 'x-api-key': this.cfg.apiKey, 'anthropic-version': '2023-06-01' },
      this.toRequest({ system, messages, tools, maxTokens }),
      'Anthropic API',
    );
    const blocks = json.content || [];
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim(),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input || {} })),
    };
  }
}

class OpenAICompatibleLlm {
  constructor(cfg, fetchImpl) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  toRequest({ system, messages, tools, maxTokens }) {
    const out = [{ role: 'system', content: system }];
    for (const m of messages) {
      if (m.role === 'user') out.push({ role: 'user', content: m.text });
      else if (m.role === 'assistant') {
        const msg = { role: 'assistant', content: m.text || null };
        if (m.toolCalls?.length) {
          msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input || {}) } }));
        }
        out.push(msg);
      } else if (m.role === 'tool') {
        for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content });
      }
    }
    return {
      model: this.cfg.model,
      max_tokens: maxTokens,
      messages: out,
      tools: tools.map((x) => ({ type: 'function', function: { name: x.name, description: x.description, parameters: x.parameters } })),
    };
  }

  async chat({ system, messages, tools, maxTokens = 600 }) {
    const headers = this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {};
    const json = await post(this.fetch, `${this.cfg.baseUrl}/chat/completions`, headers, this.toRequest({ system, messages, tools, maxTokens }), 'LLM API');
    const msg = json.choices?.[0]?.message || {};
    return {
      text: String(msg.content || '').trim(),
      toolCalls: (msg.tool_calls || []).map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.function?.name,
        input: parseArgs(c.function?.arguments),
      })),
    };
  }
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
