import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { integrationsAPI } from '../../services/api';
import NotFoundRegularsStep, { LinkedOffListPreview } from './NotFoundRegularsStep';
import type { NotFoundDecision, UnmatchedLocalRegularAction } from './types';

vi.mock('../../services/api', () => ({
  integrationsAPI: { searchPlanningCenterDirectory: vi.fn(), refreshPlanningCenterDirectory: vi.fn() },
}));

const rows: UnmatchedLocalRegularAction[] = [
  { id: '1', individualId: 1, group: 'not_in_pco', externalPersonId: null },
  { id: '2', individualId: 2, group: 'in_pco_off_list', externalPersonId: 'off-list' },
];
const people = { external: {}, local: {
  '1': { firstName: 'Patrick', lastName: 'Brown' },
  '2': { firstName: 'Jamie', lastName: 'Smith' },
} };

describe('Not-found choices', () => {
  it('links a picked off-list person with the warning and lets an admin change that decision', async () => {
    const onDecision = vi.fn();
    function Form() {
      const [decisions, setDecisions] = useState<Record<string, NotFoundDecision | null>>({ '1': null, '2': { action: 'archive' } });
      return <NotFoundRegularsStep rows={rows} people={people} decisions={decisions} reservedIds={new Set()} pending={false}
        onChange={(id, decision) => {
          setDecisions((previous) => ({ ...previous, [id]: decision }));
          onDecision(id, decision);
        }} />;
    }
    vi.mocked(integrationsAPI.searchPlanningCenterDirectory).mockResolvedValueOnce({ data: { fetchedAt: null, results: [{
      firstName: 'Pat', lastName: 'Brown', externalPersonId: 'pco-1', linkedIndividualId: null,
      householdNames: [], onEnabledList: false,
    }] } } as never);
    render(<Form />);
    const offList = within(screen.getByRole('group', { name: 'Jamie Smith' }));
    expect(offList.getByLabelText('Archive')).toBeChecked();
    expect(offList.queryByText('Link to a Planning Center person')).toBeNull();
    const unmatched = within(screen.getByRole('group', { name: 'Patrick Brown' }));
    fireEvent.click(unmatched.getByLabelText('Link to a Planning Center person'));
    fireEvent.change(unmatched.getByRole('searchbox'), { target: { value: 'Pat' } });
    fireEvent.click(await unmatched.findByRole('button', { name: 'Pat Brown' }));
    expect(onDecision).toHaveBeenLastCalledWith(1, { action: 'link', externalPersonId: 'pco-1' });
    expect(unmatched.getByText('Link to Pat Brown')).toBeVisible();
    expect(unmatched.getByText(/archived at the next sync/)).toBeVisible();
    fireEvent.click(unmatched.getByLabelText('Keep as visitor'));
    expect(onDecision).toHaveBeenLastCalledWith(1, { action: 'keep_visitor' });
    expect(unmatched.queryByText(/archived at the next sync/)).toBeNull();
  });
});

describe('Linked people on none of your lists', () => {
  it('lists who the first sync will archive, read-only', () => {
    render(<LinkedOffListPreview rows={[{ individualId: 5, externalPersonId: 'lee' }]}
      people={{ external: { lee: { firstName: 'Lee', lastName: 'Linked' } }, local: { '5': { firstName: 'Lee', lastName: 'Local' } } }} />);
    const section = screen.getByRole('region', { name: 'Linked people on none of your lists' });
    expect(within(section).getByRole('heading', { name: 'Linked people on none of your lists' })).toBeInTheDocument();
    expect(section).toHaveTextContent("These people are linked to Planning Center but aren't on any of your lists, so they'll be archived at the first sync unless you add them to a list in Planning Center.");
    expect(within(section).getByText('Lee Local')).toBeInTheDocument();
    expect(within(section).queryAllByRole('radio')).toHaveLength(0);
    expect(within(section).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(section).queryAllByRole('button')).toHaveLength(0);
  });

  it('renders nothing when there is nobody to show', () => {
    const { container } = render(<LinkedOffListPreview rows={[]} people={{ external: {}, local: {} }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
