// @vitest-environment-options {"url":"https://church.example/"}
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PWAUpdateProvider } from './PWAUpdateContext';
import PWAUpdateNotification from '../components/PWAUpdateNotification';

function mountApp(alreadyWaiting: boolean) {
  const active = { scriptURL: 'https://church.example/sw.js' };
  const worker = Object.assign(new EventTarget(), { state: 'installed', postMessage: vi.fn() });
  const registration = Object.assign(new EventTarget(), {
    active,
    installing: null,
    waiting: alreadyWaiting ? worker : null,
    unregister: vi.fn(),
    update: vi.fn().mockResolvedValue(undefined),
  });
  const container = Object.assign(new EventTarget(), {
    controller: active,
    register: vi.fn().mockResolvedValue(registration),
    getRegistrations: vi.fn().mockResolvedValue([registration]),
  });
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
  vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { serviceWorker: container }));
  const view = render(<PWAUpdateProvider><PWAUpdateNotification /></PWAUpdateProvider>);
  return { registration, worker, container, view };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('offers an already waiting update after page load and activates it only on tap', async () => {
  const { registration, worker } = mountApp(true);
  const button = await screen.findByRole('button', { name: /update now/i });
  expect(registration.unregister).not.toHaveBeenCalled();
  expect(worker.postMessage).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
});

it('finds an update installed while suspended even if the page missed its install event', async () => {
  const { container, registration, worker, view } = mountApp(false);
  await waitFor(() => expect(container.register).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();

  registration.waiting = worker;
  act(() => window.dispatchEvent(new Event('pageshow')));
  expect(await screen.findByRole('button', { name: /update now/i })).toBeVisible();
  view.unmount();
  registration.update.mockClear();
  window.dispatchEvent(new Event('pageshow'));
  expect(registration.update).not.toHaveBeenCalled();
});

it('lets the user uncover the navigation and carry on with the current version', async () => {
  const { worker, registration } = mountApp(true);
  fireEvent.click(await screen.findByRole('button', { name: /later/i }));
  expect(screen.queryByRole('button', { name: /update now/i })).toBeNull();
  expect(worker.postMessage).not.toHaveBeenCalled();

  registration.waiting = Object.assign(new EventTarget(), { state: 'installed', postMessage: vi.fn() });
  act(() => window.dispatchEvent(new Event('pageshow')));
  expect(await screen.findByRole('button', { name: /update now/i })).toBeVisible();
});
