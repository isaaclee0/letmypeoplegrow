import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PcoPersonPicker, { PcoListMembershipNotice } from './PcoPersonPicker';
import { integrationsAPI, type PlanningCenterDirectoryPerson } from '../../services/api';

vi.mock('../../services/api', () => ({
  integrationsAPI: { searchPlanningCenterDirectory: vi.fn(), refreshPlanningCenterDirectory: vi.fn() },
}));

const pat: PlanningCenterDirectoryPerson = {
  externalPersonId: 'pco-1', firstName: 'Pat', lastName: 'Brown', status: 'active', isChild: false,
  householdNames: ['Brown household'], linkedIndividualId: null, linkedIndividualName: null, onEnabledList: false,
};

describe('Planning Center directory picker', () => {
  it('debounces the search, names disabled links and reruns the search after a refresh', async () => {
    const onSelect = vi.fn();
    const fetchedAt = new Date().toISOString();
    const linked = { ...pat, externalPersonId: 'pco-2', linkedIndividualId: 81, linkedIndividualName: 'Patrick Brown' };
    vi.mocked(integrationsAPI.searchPlanningCenterDirectory)
      .mockResolvedValueOnce({ data: { fetchedAt, results: [linked] } } as never)
      .mockResolvedValueOnce({ data: { fetchedAt, results: [pat] } } as never);
    vi.mocked(integrationsAPI.refreshPlanningCenterDirectory).mockResolvedValueOnce({ data: { fetchedAt, count: 1 } } as never);
    render(<PcoPersonPicker onSelect={onSelect} />);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'P' } });
    fireEvent.change(search, { target: { value: 'Pa' } });
    expect(integrationsAPI.searchPlanningCenterDirectory).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: 'Pat' } });
    const disabled = await screen.findByRole('button', { name: /Pat Brown.*Linked to Patrick Brown/ });
    expect(disabled).toBeDisabled();
    expect(integrationsAPI.searchPlanningCenterDirectory).toHaveBeenCalledExactlyOnceWith('Pat');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    const option = await screen.findByRole('button', { name: /Pat Brown/, });
    await waitFor(() => expect(option).toBeEnabled());
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith(pat);
    expect(screen.getByText('Updated just now')).toBeVisible();
  });

  it('distinguishes known absence from unknown list membership', () => {
    const { rerender } = render(<PcoListMembershipNotice person={pat} />);
    expect(screen.getByText(/archived at the next sync/)).toBeVisible();
    rerender(<PcoListMembershipNotice person={{ ...pat, onEnabledList: null }} />);
    expect(screen.getByText(/List membership is unknown/)).toBeVisible();
    expect(screen.queryByText(/archived/)).toBeNull();
    rerender(<PcoListMembershipNotice person={{ ...pat, onEnabledList: true }} />);
    expect(screen.queryByText(/List membership/)).toBeNull();
  });
});
