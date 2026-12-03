const endpoints = {
  gateway: 'https://ai-gateway.vercel.sh/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
} as const;

export type Request = {
  provider?: string; model: string; key: string; system?: string;
  prompt: string; schema?: Record<string, unknown>; tier?: string;
};

export async function boundedText(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Response exceeds download limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export async function generate(input: Request, send = fetch) {
  const provider = input.provider || 'gateway';
  if (!Object.hasOwn(endpoints, provider)) throw new Error('Unknown provider');
  const tier = input.tier || (provider === 'gateway' ? 'flex' : 'default');
  if (!['flex', 'default'].includes(tier) || (provider !== 'gateway' && tier !== 'default')) {
    throw new Error('Invalid service tier for this provider');
  }
  if (!input.key || !input.model || !input.prompt || input.prompt.length > 80_000 ||
      (input.system?.length ?? 0) > 10_000) throw new Error('Missing or oversized AI input');
  const response = await send(endpoints[provider as keyof typeof endpoints], {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: { authorization: `Bearer ${input.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: input.model, max_completion_tokens: 2500,
      messages: [...(input.system ? [{ role: 'system', content: input.system }] : []),
        { role: 'user', content: input.prompt }],
      ...(tier === 'flex' ? { providerOptions: { gateway: { serviceTier: 'flex' } } } : {}),
      ...(input.schema ? { response_format: { type: 'json_schema', json_schema: {
        name: 'result', strict: true, schema: input.schema,
      } } } : {}),
    }),
  });
  if (!response.ok) throw new Error(`Model request failed (HTTP ${response.status})`);
  const data = JSON.parse(await boundedText(response, 256_000));
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  if (choice?.finish_reason !== 'stop' || typeof text !== 'string' || !text.trim() || text.length > 16_000) {
    throw new Error('Model response was incomplete, empty or oversized');
  }
  const applied = ['flex', 'default', 'priority', 'standard'].includes(data.service_tier) ? data.service_tier : 'unknown';
  return { text, json: input.schema ? JSON.parse(text) as unknown : undefined, requested: tier, applied };
}
