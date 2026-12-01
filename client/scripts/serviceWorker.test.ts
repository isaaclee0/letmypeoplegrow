import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(resolve('public/sw.js'), 'utf8');

function loadWorker() {
  const handlers = new Map<string, (event: any) => void>();
  const cache = { addAll: vi.fn().mockResolvedValue(undefined) };
  const caches = { open: async () => cache, match: vi.fn().mockResolvedValue(undefined) };
  const skipWaiting = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn();
  runInNewContext(source, {
    self: { addEventListener: (name, fn) => handlers.set(name, fn), skipWaiting },
    caches, fetch, URL, Response, console,
  });
  return { handlers, skipWaiting, cache, fetch };
}

it('waits for the update action after install and rejects an incomplete install', async () => {
  const { handlers, skipWaiting, cache } = loadWorker();
  const waitUntil = vi.fn();
  handlers.get('install')({ waitUntil });
  await waitUntil.mock.calls[0][0];
  expect(skipWaiting).not.toHaveBeenCalled();
  handlers.get('message')({ data: { type: 'SKIP_WAITING' }, waitUntil });
  expect(skipWaiting).toHaveBeenCalledOnce();

  cache.addAll.mockRejectedValueOnce(new Error('deployment interrupted'));
  handlers.get('install')({ waitUntil });
  await expect(waitUntil.mock.lastCall[0]).rejects.toThrow('deployment interrupted');
});

it('offers recovery when navigation reaches a temporarily unavailable container', async () => {
  const { handlers, fetch } = loadWorker();
  fetch.mockResolvedValue(new Response('Bad gateway', { status: 502 }));
  const respondWith = vi.fn();
  handlers.get('fetch')({
    request: { url: 'https://church.example/app/attendance', method: 'GET', mode: 'navigate' },
    respondWith,
  });
  const response = await respondWith.mock.calls[0][0];
  expect(response.status).toBe(200);
  expect(await response.text()).toMatch(/<button[^>]*>Retry<\/button>/);
});
