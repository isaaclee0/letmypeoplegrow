import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Layout from './Layout';
import SettingsPage from '../pages/SettingsPage';
import { aiAPI, gatheringsAPI, settingsAPI } from '../services/api';

const checkInsState = vi.hoisted(() => ({ isLocked: false }));
const authState = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 1,
      role: authState.role,
      firstName: 'Test',
      lastName: 'User',
      gatheringAssignments: [],
      unreadNotifications: 0,
    },
    logout: vi.fn(),
    updateUser: vi.fn(),
  }),
}));

vi.mock('../contexts/CheckInsContext', () => ({
  useCheckIns: () => checkInsState,
}));

vi.mock('../contexts/WebSocketContext', () => ({
  useWebSocket: () => ({ isOfflineMode: false, connectionStatus: 'connected' }),
}));

vi.mock('../contexts/PWAUpdateContext', () => ({
  usePWAUpdate: () => ({ updateAvailable: false, performUpdate: vi.fn() }),
}));

vi.mock('./ChurchSwitcher', () => ({ default: () => null }));

function renderLayout() {
  window.history.replaceState(null, '', '/app');
  return render(
    <BrowserRouter>
      <Routes>
        <Route path="/app" element={<Layout />}>
          <Route index element={<div data-testid="page-content">Page content</div>} />
          <Route path="profile" element={<Navigate to="/app/settings?tab=myinfo" replace />} />
          <Route path="settings" element={<SettingsPage />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

afterEach(() => {
  checkInsState.isLocked = false;
  authState.role = 'admin';
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

it('links both attendance-taker menus to My Info', async () => {
  authState.role = 'attendance_taker';
  vi.spyOn(aiAPI, 'getStatus').mockResolvedValue({ data: { configured: false } } as never);
  vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue({ data: { gatherings: [] } } as never);
  vi.spyOn(settingsAPI, 'getAll').mockResolvedValue({ data: { settings: {} } } as never);
  renderLayout();

  const links = screen.getAllByRole('navigation').map(menu => within(menu).getByRole('link', { name: 'My Info' }));
  expect(links).toHaveLength(2);
  fireEvent.click(links[0]);
  expect(await screen.findByRole('textbox', { name: 'First Name' })).toHaveValue('Test');
  expect(window.location.pathname + window.location.search).toBe('/app/settings?tab=myinfo');
  for (const link of links) expect(link).toHaveAttribute('aria-current', 'page');

  fireEvent.click(screen.getByRole('button', { name: 'General' }));
  fireEvent.click(links[1]);
  expect(await screen.findByRole('textbox', { name: 'First Name' })).toHaveValue('Test');
});

describe('Layout mobile page gutters', () => {
  it.each([
    ['normal pages', false],
    ['locked check-in pages', true],
  ])('uses compact mobile padding for %s', async (_description, isLocked) => {
    checkInsState.isLocked = isLocked;
    vi.spyOn(aiAPI, 'getStatus').mockResolvedValue({ data: { configured: false } } as never);
    vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue({ data: { gatherings: [] } } as never);

    renderLayout();

    const content = await screen.findByTestId('page-content');
    expect(content.parentElement).toHaveClass('px-2', 'sm:px-6', 'md:px-8');
  });
});
