import { appendFileSync, readFileSync } from 'node:fs';
import { boundedText } from './providers.ts';

export const env = process.env;
export const id = (value: unknown) => {
  const text = String(value ?? '');
  if (!/^[1-9]\d{0,15}$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('Invalid GitHub ID');
  return text;
};
export function event() {
  return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8'));
}
export function trustedDefault() {
  if (!env.DEFAULT_BRANCH || env.GITHUB_REF !== `refs/heads/${env.DEFAULT_BRANCH}`) {
    throw new Error('Run from the default branch');
  }
}
export async function github(path: string, options: { method?: string; body?: unknown; accept?: string } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') || !env.GH_TOKEN || !/^\/[a-z]/.test(path)) {
    throw new Error('Invalid GitHub API context');
  }
  return fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`, {
    method: options.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: options.accept ?? 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}
export async function api(path: string, options?: Parameters<typeof github>[1]) {
  const res = await github(path, options);
  if (!res.ok) throw new Error(`GitHub API failed (HTTP ${res.status})`);
  const text = await boundedText(res, 2_000_000);
  return text ? JSON.parse(text) : null;
}
export function plain(value: string) {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/[&<>@:\[\]!]/g,
    char => `&#${char.charCodeAt(0)};`);
}
export function summary(title: string, body: string) {
  appendFileSync(env.GITHUB_STEP_SUMMARY!, `## ${title}\n\n<pre>${plain(body)}</pre>\n`);
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}
export function short(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || !value.trim()) throw new Error('Invalid response text');
  return value;
}
