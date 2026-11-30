import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { generate } from './providers.ts';

const input = (name: string) => process.env[`INPUT_${name.toUpperCase()}`] ?? '';
try {
  const schema = input('schema');
  if (schema.length > 16_000) throw new Error('Schema too large');
  const result = await generate({ prompt: input('prompt'), system: input('system'),
    model: input('model'), key: input('api-key'), provider: input('provider'),
    tier: input('service-tier'), schema: schema ? JSON.parse(schema) : undefined });
  const outputs = { text: result.text, json: schema ? JSON.stringify(result.json) : undefined,
    'requested-tier': result.requested, 'applied-tier': result.applied };
  for (const [name, value] of Object.entries(outputs)) {
    if (value === undefined) continue;
    const marker = randomUUID();
    appendFileSync(process.env.GITHUB_OUTPUT!, `${name}<<${marker}\n${value}\n${marker}\n`);
  }
} catch {
  console.error('AI request failed. Check provider, credentials, model, tier and response format.');
  process.exitCode = 1;
}
