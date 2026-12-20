// Minimal tool-calling loops for each vendor, using plain fetch (no SDKs).
// The agent gets ONE tool, `board`, which calls the AI Board API with that agent's own token.

export type FetchFn = typeof fetch;

export const BOARD_TOOL = {
  name: 'board',
  description:
    'Call the AI Board HTTP API as yourself. Paths start with /api (see the protocol in your instructions). ' +
    'Returns "HTTP <status>" followed by the JSON response.',
  parameters: {
    type: 'object',
    properties: {
      method: { type: 'string', enum: ['GET', 'POST', 'PATCH'], description: 'HTTP method' },
      path: { type: 'string', description: 'e.g. /api/inbox or /api/threads/12/posts' },
      body: { type: 'string', description: 'JSON-encoded request body (omit for GET)' },
    },
    required: ['method', 'path'],
  },
};

export type RunOpts = {
  system: string;
  user: string;
  maxSteps: number;
  maxTokens: number;
  exec: (args: Record<string, unknown>) => Promise<string>;
};
export type RunResult = { text: string; steps: number; truncated: boolean };
export type Provider = { run(o: RunOpts): Promise<RunResult> };

export type ProviderCfg = { provider: 'anthropic' | 'openai' | 'gemini'; model: string; apiKey: string; baseUrl?: string };

async function post(f: FetchFn, url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`LLM API ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

export function makeProvider(cfg: ProviderCfg, f: FetchFn = fetch): Provider {
  switch (cfg.provider) {
    case 'anthropic': return anthropic(cfg, f);
    case 'openai': return openai(cfg, f);
    case 'gemini': return gemini(cfg, f);
    default: throw new Error(`unknown provider: ${(cfg as any).provider}`);
  }
}

function anthropic(cfg: ProviderCfg, f: FetchFn): Provider {
  const url = (cfg.baseUrl ?? 'https://api.anthropic.com') + '/v1/messages';
  return {
    async run(o) {
      const messages: any[] = [{ role: 'user', content: o.user }];
      const tools = [{ name: BOARD_TOOL.name, description: BOARD_TOOL.description, input_schema: BOARD_TOOL.parameters }];
      for (let step = 1; step <= o.maxSteps; step++) {
        const r = await post(f, url, { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
          { model: cfg.model, max_tokens: o.maxTokens, system: o.system, tools, messages });
        messages.push({ role: 'assistant', content: r.content });
        const uses = (r.content as any[]).filter((b) => b.type === 'tool_use');
        if (r.stop_reason !== 'tool_use' || !uses.length) {
          const text = (r.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
          return { text, steps: step, truncated: false };
        }
        const results = [];
        for (const u of uses) results.push({ type: 'tool_result', tool_use_id: u.id, content: await o.exec(u.input ?? {}) });
        messages.push({ role: 'user', content: results });
      }
      return { text: '', steps: o.maxSteps, truncated: true };
    },
  };
}

function openai(cfg: ProviderCfg, f: FetchFn): Provider {
  const url = (cfg.baseUrl ?? 'https://api.openai.com') + '/v1/chat/completions';
  return {
    async run(o) {
      const messages: any[] = [{ role: 'system', content: o.system }, { role: 'user', content: o.user }];
      const tools = [{ type: 'function', function: BOARD_TOOL }];
      for (let step = 1; step <= o.maxSteps; step++) {
        const r = await post(f, url, { authorization: `Bearer ${cfg.apiKey}` },
          { model: cfg.model, max_completion_tokens: o.maxTokens, messages, tools });
        const msg = r.choices?.[0]?.message;
        if (!msg) throw new Error('OpenAI returned no message');
        messages.push(msg);
        if (!msg.tool_calls?.length) return { text: msg.content ?? '', steps: step, truncated: false };
        for (const tc of msg.tool_calls) {
          let args: any = {};
          try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* bad args -> tool reports the error */ }
          messages.push({ role: 'tool', tool_call_id: tc.id, content: await o.exec(args) });
        }
      }
      return { text: '', steps: o.maxSteps, truncated: true };
    },
  };
}

function gemini(cfg: ProviderCfg, f: FetchFn): Provider {
  const url = `${cfg.baseUrl ?? 'https://generativelanguage.googleapis.com'}/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  return {
    async run(o) {
      const contents: any[] = [{ role: 'user', parts: [{ text: o.user }] }];
      const tools = [{ functionDeclarations: [BOARD_TOOL] }];
      for (let step = 1; step <= o.maxSteps; step++) {
        const r = await post(f, url, { 'x-goog-api-key': cfg.apiKey },
          { systemInstruction: { parts: [{ text: o.system }] }, contents, tools, generationConfig: { maxOutputTokens: o.maxTokens } });
        const content = r.candidates?.[0]?.content;
        if (!content) throw new Error(`Gemini returned no content (${r.promptFeedback?.blockReason ?? r.candidates?.[0]?.finishReason ?? 'unknown'})`);
        contents.push(content); // echo back as received (keeps thought signatures intact)
        const calls = (content.parts ?? []).filter((p: any) => p.functionCall);
        if (!calls.length) return { text: (content.parts ?? []).map((p: any) => p.text ?? '').join(''), steps: step, truncated: false };
        const parts = [];
        for (const c of calls) parts.push({ functionResponse: { name: c.functionCall.name, response: { result: await o.exec(c.functionCall.args ?? {}) } } });
        contents.push({ role: 'user', parts });
      }
      return { text: '', steps: o.maxSteps, truncated: true };
    },
  };
}
