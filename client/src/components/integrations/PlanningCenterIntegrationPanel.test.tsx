import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gatheringsAPI, integrationsAPI, peopleSyncAPI, settingsAPI } from '../../services/api';
import PlanningCenterIntegrationPanel from './PlanningCenterIntegrationPanel';
import PeopleSourceControl from '../peopleSync/PeopleSourceControl';
import type { PeopleSyncBatch, PeopleSyncSettings } from '../peopleSync/types';

const { mockNavigate } = vi.hoisted(() => ({ mockNavigate: vi.fn() }));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mockNavigate,
}));

vi.mock('../../services/api', () => ({
  integrationsAPI: {
    getPlanningCenterSyncBatches: vi.fn(), getPlanningCenterSyncStats: vi.fn(),
    getCheckinAvailability: vi.fn(), authorizePlanningCenter: vi.fn(),
    disconnectPlanningCenter: vi.fn(), deletePlanningCenterSyncBatch: vi.fn(), getPlanningCenterBatchRemovalImpact: vi.fn(), applyPlanningCenterRemoval: vi.fn(),
    getPlanningCenterBatchPlan: vi.fn(), previewPlanningCenterLinkCorrections: vi.fn(),
    applyPlanningCenterBatch: vi.fn(),
  },
  peopleSyncAPI: {
    getRuns: vi.fn(),
    discardSourceDraft: vi.fn(), disableAuthority: vi.fn(), updateSettings: vi.fn(), previewAuthority: vi.fn(),
    cancelAuthorityPreview: vi.fn(), applyAuthority: vi.fn(),
  },
  gatheringsAPI: { getAll: vi.fn() },
  settingsAPI: {
    getIntegrationSettings: vi.fn(), updateIntegrationSettings: vi.fn(),
    getMedicalBadgeAppearances: vi.fn(), refreshMedicalNoteStatuses: vi.fn(),
  },
}));
vi.mock('../PCOCheckinImport', () => ({ default: () => null }));
vi.mock('../planningCenter/PlanningCenterBatchEditor', () => ({
  default: ({ onSaved, onCancel }: { onSaved: (savedBatch: PeopleSyncBatch) => void; onCancel: () => void }) => (
    <div>
      Batch editor
      <button type="button" onClick={() => onSaved({ id: 48 } as PeopleSyncBatch)}>Save mocked batch</button>
      <button type="button" onClick={onCancel}>Cancel</button>
    </div>
  ),
}));
vi.mock('../peopleSync/AuthorityReviewWorkspace', () => ({
  default: ({ onApplied }: { onApplied: () => void | Promise<void> }) => (
    <button type="button" onClick={() => void onApplied()}>Complete authority review</button>
  ),
}));

const settings: PeopleSyncSettings = {
  authorityProvider: 'none', pendingAuthorityProvider: null, elvantoIncludeContacts: true,
  elvantoAlignPeopleType: true, syncEnabled: true, peopleEditingLocked: true,
  fullReconciliationFrequency: 'weekly', fullReconciliationDay: 1,
};
const batch = {
  id: 12, provider: 'planning_center', name: 'Members', enabled: true,
  source: { kind: 'planning_center_list', externalId: 'list-1', name: 'Members', memberCount: 12, providerRefreshedAt: null },
  sourceRevision: 2,
  draftSource: { kind: 'planning_center_list', externalId: 'list-2', name: 'New members', memberCount: 8, providerRefreshedAt: null },
  draftSourceBaseRevision: 2, draftSourceUpdatedAt: '2026-07-29T00:00:00.000Z', needsSourceReview: true,
  initialSourceReviewPending: false, sourceStatus: 'available', sourceStatusCheckedAt: null, sourceStatusErrorCode: null,
  operationalState: 'source_review_required', reviewable: true, runnable: false,
  defaultPeopleType: 'regular', gatheringTypeId: null, gatheringAutoRemoveEnabled: false,
  scheduleEnabled: false, scheduleFrequency: 'weekly', scheduleDay: 1, legacyProviderBatchId: null,
  lastExternalWatermark: null, lastSyncAt: null, lastSyncResult: null,
} as PeopleSyncBatch;

function renderPanel({
  status = {},
  peopleSyncSettings = { ...settings, authorityProvider: 'planning_center' },
}: {
  status?: Record<string, unknown>;
  peopleSyncSettings?: PeopleSyncSettings;
} = {}) {
  return render(<PlanningCenterIntegrationPanel
    status={{ enabled: true, connected: true, loading: false, planningCenterAccount: 'Example church', ...status }}
    refreshStatus={vi.fn()} onBack={vi.fn()} peopleSyncSettings={peopleSyncSettings} peopleSyncStatus="known"
    providerConnections={{ planning_center: true, elvanto: true }} peopleSyncBatchRevision={0} refreshPeopleSync={vi.fn()} retryPeopleSync={vi.fn()}
  />);
}

describe('PlanningCenterIntegrationPanel source drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(peopleSyncAPI.getRuns).mockResolvedValue({ data: { success: true, runs: [] } } as never);
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({ data: { batches: [batch] } });
    vi.mocked(integrationsAPI.getPlanningCenterSyncStats).mockResolvedValue({ data: { totalPeople: 0, syncedPeople: 0 } });
    vi.mocked(integrationsAPI.getCheckinAvailability).mockResolvedValue({ data: { available: false, hasImported: false, peopleLinked: true } });
    vi.mocked(settingsAPI.getIntegrationSettings).mockResolvedValue({ data: { planningCenterSyncEnabled: true, planningCenterTrackBackgroundChecks: false } });
    vi.mocked(gatheringsAPI.getAll).mockResolvedValue({ data: { gatheringTypes: [] } });
    vi.mocked(settingsAPI.getMedicalBadgeAppearances).mockResolvedValue({ data: { appearances: [] } });
    vi.mocked(integrationsAPI.getPlanningCenterBatchPlan).mockReturnValue(new Promise(() => {}));
  });

  it.each([
    [false, 2, 'Finish setup'], [false, 0, 'Finish setup'], [true, 1, 'Review them'], [true, 0, null],
  ] as const)('shows the appropriate regulars review for confirmed=%s and unlinked=%s', async (confirmed, count, action) => {
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'planning_center', authoritativeRulesConfirmed: confirmed, unlinkedActiveRegulars: count } });
    await screen.findByText('Members');
    if (!action) {
      expect(screen.queryByRole('region', { name: 'Planning Center regulars' })).toBeNull();
      return;
    }
    const banner = screen.getByRole('region', { name: 'Planning Center regulars' });
    if (count === 0) expect(banner).not.toHaveTextContent(/linked to Planning Center/);
    else expect(banner).toHaveTextContent(count === 1 ? "1 regular isn't linked" : `${count} regulars aren't linked`);
    if (confirmed) expect(banner).toHaveTextContent("They won't be archived automatically until you decide.");
    await userEvent.click(within(banner).getByRole('button', { name: action }));
    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/setup-review');
  });

  it('shows one integration review action for multiple lists and keeps configuration separate', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({ data: { batches: [batch, { ...batch, id: 13, name: 'Youth' }] } });
    renderPanel();
    await screen.findByText('Youth');
    expect(screen.getAllByRole('button', { name: 'Review & sync' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(2);
    expect(screen.getByText('Synced lists')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review & sync' }));
    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/review');
  });

  it.each([
    { ...settings, authorityProvider: 'planning_center', pendingAuthorityProvider: 'elvanto' },
    settings,
  ] as PeopleSyncSettings[])('does not offer ordinary sync while the people authority is unsettled', async (peopleSyncSettings) => {
    renderPanel({ peopleSyncSettings });
    await screen.findByText('Members');
    expect(screen.queryByRole('button', { name: 'Review & sync' })).not.toBeInTheDocument();
  });

  it('shows a pending List change and discards that draft without removing the batch', async () => {
    vi.mocked(peopleSyncAPI.discardSourceDraft).mockResolvedValue({ data: { batch } });
    renderPanel();
    expect(await screen.findByText('Members')).toBeInTheDocument();
    expect(screen.getByText(/Needs full review/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard source draft' }));
    await waitFor(() => expect(peopleSyncAPI.discardSourceDraft).toHaveBeenCalledWith('planning_center', 12));
  });

  it('can reauthenticate the active source without disconnecting and can retry an authorization error', async () => {
    vi.mocked(integrationsAPI.authorizePlanningCenter).mockRejectedValueOnce({
      response: { data: { error: 'Authorization temporarily unavailable.' } },
    }).mockReturnValueOnce(new Promise(() => {}));
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'planning_center' } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Reconnect Planning Center' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Authorization temporarily unavailable.');
    expect(screen.getByRole('switch', { name: 'Use Planning Center as source of truth' })).toBeChecked();
    expect(integrationsAPI.disconnectPlanningCenter).not.toHaveBeenCalled();
    expect(peopleSyncAPI.disableAuthority).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reconnect Planning Center' }));
    expect(screen.getByRole('button', { name: 'Reconnecting…' })).toBeDisabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the combined review without fetching or rendering a review inline when automatic sync is off', async () => {
    const user = userEvent.setup();
    vi.mocked(settingsAPI.getIntegrationSettings).mockResolvedValue({
      data: { planningCenterSyncEnabled: false, planningCenterTrackBackgroundChecks: false },
    });
    renderPanel();
    const reviewButton = await screen.findByRole('button', { name: 'Review & sync' });
    expect(reviewButton).toHaveClass('rounded-md', 'bg-green-600', 'text-white');

    await user.click(reviewButton);

    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/review');
    expect(integrationsAPI.getPlanningCenterBatchPlan).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Planning Center batch sync review' })).not.toBeInTheDocument();
  });

  it('keeps active batches reviewable using the server-provided controls', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, draftSource: null, draftSourceBaseRevision: null, draftSourceUpdatedAt: null, needsSourceReview: false, operationalState: 'active', reviewable: true, runnable: true }] },
    });
    renderPanel();

    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review & sync' })).toBeInTheDocument();
  });

  it('keeps prepared batches editable while waiting for an authority switch', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, operationalState: 'prepared', reviewable: false, runnable: false }] },
    });
    renderPanel();

    expect(await screen.findByText('Prepared for source switch')).toBeInTheDocument();
    expect(screen.getByText('Switch source of truth to activate this batch.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard source draft' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review & sync' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
  });

  it('keeps the active batch active after pausing people sync', async () => {
    vi.mocked(peopleSyncAPI.updateSettings).mockResolvedValue({ data: {} } as never);
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches)
      .mockResolvedValueOnce({ data: { batches: [{ ...batch, draftSource: null, needsSourceReview: false, operationalState: 'active' }] } })
      .mockResolvedValueOnce({ data: { batches: [{ ...batch, draftSource: null, needsSourceReview: false, operationalState: 'active' }] } });
    function Harness() {
      const [peopleSyncSettings, setPeopleSyncSettings] = useState<PeopleSyncSettings>({ ...settings, authorityProvider: 'planning_center' });
      const [peopleSyncBatchRevision, setPeopleSyncBatchRevision] = useState(0);
      return <PlanningCenterIntegrationPanel
        status={{ enabled: true, connected: true, loading: false, planningCenterAccount: 'Example church' }}
        refreshStatus={vi.fn()} onBack={vi.fn()} peopleSyncSettings={peopleSyncSettings} peopleSyncStatus="known"
        providerConnections={{ planning_center: true, elvanto: true }} peopleSyncBatchRevision={peopleSyncBatchRevision}
        refreshPeopleSync={async () => {
          setPeopleSyncSettings((current) => ({ ...current, syncEnabled: false }));
          setPeopleSyncBatchRevision((revision) => revision + 1);
        }}
        retryPeopleSync={vi.fn()}
      />;
    }
    render(<Harness />);

    expect(await screen.findByText('Active')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Use Planning Center as source of truth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pause sync' }));

    await waitFor(() => expect(peopleSyncAPI.updateSettings).toHaveBeenCalledWith({ syncEnabled: false }));
    await waitFor(() => expect(integrationsAPI.getPlanningCenterSyncBatches).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Active')).toBeInTheDocument();
  });

  it('places the active PCO sync switch beside Disconnect and keeps editing below batches', async () => {
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'planning_center' } });

    await screen.findByText('Members');
    const headerActions = screen.getByRole('button', { name: 'Disconnect' }).parentElement;
    expect(headerActions).not.toBeNull();
    const syncSwitch = within(headerActions!).getByRole('switch', { name: 'Use Planning Center as source of truth' });
    expect(syncSwitch).toBeChecked();
    expect(syncSwitch).toHaveAttribute('title', 'Toggle to enable or disable all syncing with Planning Center');
    expect(screen.getByRole('switch', { name: 'Lock People page editing' })).toBeChecked();
  });

  it('refreshes the former provider batch to the server-derived prepared state after the real source-control switch', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches)
      .mockResolvedValueOnce({ data: { batches: [{ ...batch, draftSource: null, needsSourceReview: false, operationalState: 'active' }] } })
      .mockResolvedValueOnce({ data: { batches: [{ ...batch, draftSource: null, needsSourceReview: false, operationalState: 'prepared' }] } });
    function Harness() {
      const [peopleSyncSettings, setPeopleSyncSettings] = useState<PeopleSyncSettings>({ ...settings, authorityProvider: 'planning_center' });
      const [peopleSyncBatchRevision, setPeopleSyncBatchRevision] = useState(0);
      const refreshPeopleSync = async () => {
        setPeopleSyncSettings((current) => ({ ...current, authorityProvider: 'elvanto' }));
        setPeopleSyncBatchRevision((revision) => revision + 1);
      };
      return <>
        <PeopleSourceControl
          provider="elvanto"
          batches={[{ ...batch, id: 13, provider: 'elvanto', source: { ...batch.source!, kind: 'elvanto_category' } }]}
          settings={peopleSyncSettings}
          connections={{ planning_center: true, elvanto: true }}
          onRefresh={refreshPeopleSync}
        />
        <PlanningCenterIntegrationPanel
          status={{ enabled: true, connected: true, loading: false, planningCenterAccount: 'Example church' }}
          refreshStatus={vi.fn()} onBack={vi.fn()} peopleSyncSettings={peopleSyncSettings} peopleSyncStatus="known"
          providerConnections={{ planning_center: true, elvanto: true }} peopleSyncBatchRevision={peopleSyncBatchRevision}
          refreshPeopleSync={refreshPeopleSync} retryPeopleSync={vi.fn()}
        />
      </>;
    }
    render(<Harness />);

    expect(await screen.findByText('Active')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Use Elvanto as source of truth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Complete authority review' }));

    await waitFor(() => expect(integrationsAPI.getPlanningCenterSyncBatches).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Prepared for source switch')).toBeInTheDocument();
  });

  it('uses the server reviewability flag for source review batches', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, operationalState: 'source_review_required', reviewable: true, runnable: false }] },
    });
    renderPanel();

    expect(await screen.findByText('Source review required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review & sync' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
  });

  it('shows the server-provided disabled state without review controls', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, enabled: false, operationalState: 'disabled', reviewable: false, runnable: false }] },
    });
    renderPanel();

    expect(await screen.findByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review & sync' })).not.toBeInTheDocument();
  });

  it('keeps a disabled batch draft actionable without presenting it as a source review', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, enabled: false, operationalState: 'disabled', reviewable: false, runnable: false }] },
    });
    renderPanel();

    expect(await screen.findByText('Disabled')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard source draft' })).toBeInTheDocument();
    expect(screen.queryByText(/Needs full review/)).not.toBeInTheDocument();
  });

  it('opens one combined authority review after creating the first batch with no source of truth', async () => {
    renderPanel({ peopleSyncSettings: settings });
    await screen.findByText('Members');

    fireEvent.click(screen.getByRole('button', { name: 'Add list' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save mocked batch' }));

    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/authority-review?reason=first-batch');
    expect(integrationsAPI.getPlanningCenterBatchPlan).not.toHaveBeenCalled();
  });

  it('opens combined review after creating another batch for the active authority', async () => {
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'planning_center' } });
    await screen.findByText('Members');

    fireEvent.click(screen.getByRole('button', { name: 'Add list' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save mocked batch' }));

    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/review');
  });

  it('opens the reviewed switch flow when another provider is authoritative', async () => {
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'elvanto' } });
    await screen.findByText('Members');

    fireEvent.click(screen.getByRole('button', { name: 'Add list' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save mocked batch' }));

    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/authority-review?reason=first-batch');
    expect(integrationsAPI.getPlanningCenterBatchPlan).not.toHaveBeenCalled();
  });

  it('opens combined review after saving an existing list draft', async () => {
    renderPanel();
    await screen.findByText('Members');

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save mocked batch' }));

    expect(mockNavigate).toHaveBeenCalledWith('/app/settings/integrations/planning-center/review');
  });

  it('opens the editor inside the selected list and returns focus to Edit on cancel', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({ data: { batches: [batch, { ...batch, id: 13, name: 'Youth' }] } });
    renderPanel();
    await screen.findByText('Youth');
    const [members, youth] = screen.getAllByRole('listitem');
    const youthEdit = within(youth).getByRole('button', { name: 'Edit' });

    await userEvent.click(within(members).getByRole('button', { name: 'Edit' }));
    expect(within(members).getByText('Batch editor')).toBeInTheDocument();
    await userEvent.click(youthEdit);
    const editor = within(youth).getByRole('region', { name: 'Edit Youth' });
    expect(editor).toHaveFocus();
    expect(within(members).queryByText('Batch editor')).not.toBeInTheDocument();

    await userEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    expect(youthEdit).toHaveFocus();
    expect(screen.queryByText('Batch editor')).not.toBeInTheDocument();
  });

  it('retains modern batch edit and delete mutations beside dedicated review navigation', async () => {
    vi.mocked(integrationsAPI.deletePlanningCenterSyncBatch).mockResolvedValue({ data: { success: true } });
    renderPanel();

    expect(await screen.findByText('Members')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByText('Batch editor')).toBeInTheDocument();
    vi.mocked(integrationsAPI.getPlanningCenterBatchRemovalImpact).mockResolvedValue({ data: { onlyOnThisList: 3 } } as any);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText(/3 people are only on this list\./)).toBeInTheDocument();
    expect(integrationsAPI.deletePlanningCenterSyncBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete list' }));

    await waitFor(() => expect(integrationsAPI.deletePlanningCenterSyncBatch).toHaveBeenCalledWith(12));
    await waitFor(() => expect(integrationsAPI.getPlanningCenterSyncBatches).toHaveBeenCalledTimes(2));
  });

  it('confirms list deletion without a count when the impact lookup fails', async () => {
    vi.mocked(integrationsAPI.deletePlanningCenterSyncBatch).mockResolvedValue({ data: { success: true } });
    vi.mocked(integrationsAPI.getPlanningCenterBatchRemovalImpact).mockRejectedValue(new Error('boom'));
    renderPanel();
    expect(await screen.findByText('Members')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('The number of people only on this list is unknown.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete list' }));
    await waitFor(() => expect(integrationsAPI.deletePlanningCenterSyncBatch).toHaveBeenCalledWith(12));
  });

  it('omits the archive line when nobody is only on the list', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterBatchRemovalImpact).mockResolvedValue({ data: { onlyOnThisList: 0 } } as any);
    renderPanel();
    expect(await screen.findByText('Members')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('No one is only on this list.')).toBeInTheDocument();
    expect(screen.queryByText(/archived at the next sync/)).not.toBeInTheDocument();
  });

  it('shows source check errors with their safe code instead of calling the source missing', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, sourceStatus: 'error', sourceStatusErrorCode: 'SYNC_SOURCE_CHECK_FAILED' }] },
    });
    renderPanel();

    expect(await screen.findByText('Source check failed · SYNC_SOURCE_CHECK_FAILED')).toBeInTheDocument();
    expect(screen.queryByText('Source missing')).not.toBeInTheDocument();
  });

  it('explains a stale source-draft action when its batch has been retired', async () => {
    vi.mocked(peopleSyncAPI.discardSourceDraft).mockRejectedValue({
      response: { data: { code: 'PCO_LEGACY_BATCH_RETIRED', error: 'Batch retired.' } },
    });
    renderPanel();

    expect(await screen.findByText('Members')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard source draft' }));

    expect(await screen.findByText('This legacy batch has been retired. Reload the page to view or delete it.')).toBeInTheDocument();
  });

  it('renders a historical object sync result without crashing the integration page', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: {
        batches: [{
          ...batch,
          lastSyncAt: '2026-07-29T01:30:00.000Z',
          lastSyncResult: { addPeople: 2, updateManagedFields: 1 },
        }],
      },
    });

    renderPanel();

    expect(await screen.findByText('Members')).toBeInTheDocument();
    expect(screen.getByText(/2 people added · 1 person updated/)).toBeInTheDocument();
  });

  it('shows the applied totals and a previous plain-text result on the correct list cards', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [
        { ...batch, lastSyncAt: '2026-12-02T00:00:00Z', lastSyncResult: {
          status: 'review_required', counts: { archive: 3, reactivate: 1, pendingArchives: 6 } } },
        { ...batch, id: 13, name: 'Youth', lastSyncAt: '2026-12-02T00:00:00Z', lastSyncResult: 'applied' },
        { ...batch, id: 14, name: 'Leaders', lastSyncAt: '2026-12-02T00:00:00Z', lastSyncResult: {
          status: 'applied', counts: { familyNamesUpdated: 1 } } },
      ] },
    } as never);
    renderPanel();
    expect(await screen.findByText(/Run total · 3 people archived · 1 person reactivated · 6 archives awaiting review/)).toBeInTheDocument();
    expect(screen.getByText(/Last run .*applied\./)).toBeInTheDocument();
    expect(screen.getByText(/Run total · 1 family renamed/)).toBeInTheDocument();
  });

  it('shows committed lifecycle changes when another decision in the run still requires review', async () => {
    const common = { provider: 'planning_center', startedAt: '2026-12-03T02:34:00Z', status: 'review_required' };
    const counts = { archive: 1, reactivate: 2, familyConflicts: 2 };
    vi.mocked(peopleSyncAPI.getRuns).mockResolvedValue({ data: { runs: [
      { ...common, id: 8, counts: { ...counts, pendingArchives: 0, pendingReactivations: 0 } },
      { ...common, id: 7, counts },
    ] } } as never);
    renderPanel();
    const history = within(screen.getByRole('region', { name: 'Recent Planning Center runs' }));
    expect(await history.findByText('1 person archived · 2 people reactivated')).toBeVisible();
    expect(history.getByText(/1 archive · 2 reactivations recorded.*older run/)).toBeVisible();
    expect(history.queryByText(/awaiting review/)).toBeNull();
  });

  it('keeps final-list archives on hold until selected people are approved', async () => {
    const startedAt = '2026-12-03T02:34:00Z';
    const held = { id: 5, provider: 'planning_center', status: 'review_required', startedAt, counts: { archive: 0, pendingArchives: 1, pendingReactivations: 2 } };
    const legacy = { ...held, id: 4, counts: { archive: 8 } };
    const applied = { ...held, id: 6, status: 'applied', counts: { archive: 1, reactivate: 2 } };
    vi.mocked(peopleSyncAPI.getRuns)
      .mockResolvedValueOnce({ data: { runs: [held, legacy] } } as never)
      .mockResolvedValue({ data: { runs: [applied, held, legacy] } } as never);
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [], pendingRemoval: { id: 'r1', listName: 'Members', people: [{ individualId: 7, name: 'Jo Young' }] } },
    } as never);
    const apply = vi.spyOn(integrationsAPI, 'applyPlanningCenterRemoval').mockResolvedValue({ data: { archived: 1 } } as never);
    renderPanel();
    const history = within(screen.getByRole('region', { name: 'Recent Planning Center runs' }));
    expect(await history.findByText('0 people archived · 1 archive awaiting review · 2 reactivations awaiting review')).toBeVisible();
    expect(history.getByText(/8 archives recorded.*older run/)).toBeVisible();
    expect(history.queryByText(/8 people archived/)).toBeNull();
    expect(history.getAllByText('review required')).toHaveLength(2);
    expect(history.getAllByRole('time')[0]).toHaveAttribute('datetime', startedAt);
    expect(peopleSyncAPI.getRuns).toHaveBeenCalledWith(10, 'planning_center');
    fireEvent.click(await screen.findByRole('button', { name: 'Review people' }));
    expect(screen.getByRole('button', { name: 'Archive selected (0)' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Leave for now' }));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review people' }));
    fireEvent.click(screen.getByLabelText('Jo Young'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive selected (1)' }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith('r1', [7]));
    expect(await history.findByText('1 person archived · 2 people reactivated')).toBeVisible();
  });

  it('renders retired legacy batches as history and confirms deletion using the canonical batch id', async () => {
    const legacyBatch = {
      ...batch,
      id: 53,
      name: 'Old membership filters',
      gatheringTypeId: 8,
      scheduleEnabled: true,
      scheduleFrequency: 'daily' as const,
      priorScheduleEnabled: true,
      priorScheduleFrequency: 'monthly' as const,
      priorScheduleDay: 15,
      legacyProviderBatchId: 41,
      lastSyncAt: '2026-07-28T01:30:00.000Z',
      lastSyncResult: { addPeople: 2 },
    } as PeopleSyncBatch;
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({ data: { batches: [batch, legacyBatch] } });
    vi.mocked(integrationsAPI.deletePlanningCenterSyncBatch).mockResolvedValue({ data: { success: true } });

    renderPanel();

    expect(await screen.findByText('Synced lists')).toBeInTheDocument();
    expect(screen.getByText('Retired legacy batches')).toBeInTheDocument();
    expect(screen.getByText('Old membership filters')).toBeInTheDocument();
    expect(screen.getByText(/no longer runs/i)).toBeInTheDocument();
    expect(screen.getByText(/Prior settings: scheduled monthly \(day 15\)/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Review & sync' })).toHaveLength(1);

    const legacyCard = screen.getByText('Old membership filters').closest('li');
    expect(legacyCard).not.toBeNull();
    fireEvent.click(within(legacyCard!).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('Delete retired legacy batch?')).toBeInTheDocument();
    expect(screen.getByText(/People already imported and gathering assignments already created will remain/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete retired batch' }));
    await waitFor(() => expect(integrationsAPI.deletePlanningCenterSyncBatch).toHaveBeenCalledWith(53));
  });

  it('shows Never run in legacy history when a retired batch has no last run', async () => {
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, id: 53, name: 'Old membership filters', legacyProviderBatchId: 41, lastSyncAt: null }] },
    });
    renderPanel();

    expect(await screen.findByText('Old membership filters')).toBeInTheDocument();
    expect(screen.getByText('Last run Never run.')).toBeInTheDocument();
  });

  it('keeps a rejected retired-batch delete visible and disables repeat confirmation while it is pending', async () => {
    let rejectDelete: (reason: unknown) => void = () => {};
    vi.mocked(integrationsAPI.getPlanningCenterSyncBatches).mockResolvedValue({
      data: { batches: [{ ...batch, id: 53, name: 'Old membership filters', legacyProviderBatchId: 41 }] },
    });
    vi.mocked(integrationsAPI.deletePlanningCenterSyncBatch).mockImplementation(() => new Promise((_, reject) => {
      rejectDelete = reject;
    }) as never);
    renderPanel();

    expect(await screen.findByText('Old membership filters')).toBeInTheDocument();
    fireEvent.click(within(screen.getByText('Old membership filters').closest('li')!).getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete retired batch' }));
    expect(screen.getByRole('button', { name: 'Deleting retired batch…' })).toBeDisabled();

    rejectDelete({ response: { data: { error: 'Could not delete this old batch.' } } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete this old batch.');
    expect(screen.getByRole('button', { name: 'Delete retired batch' })).toBeEnabled();
  });

  it('offers reconnect when stored Planning Center credentials need replacement', async () => {
    // Catches recovery state being rendered as an ordinary first-time connection.
    vi.mocked(integrationsAPI.authorizePlanningCenter).mockResolvedValue({ data: { authUrl: '#pco-oauth' } });
    renderPanel({ status: { connected: false, reconnectRequired: true, connectionErrorCode: 'SYNC_SOURCE_AUTH' } });

    expect(screen.getByRole('button', { name: 'Reconnect Planning Center' })).toBeEnabled();
    expect(screen.getByText(/Lists, batches, and linked people/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Planning Center' }));
    await waitFor(() => expect(integrationsAPI.authorizePlanningCenter).toHaveBeenCalledTimes(1));
  });

  it('keeps the initial connect wording when no reconnect is required', () => {
    // Catches a missing connection being incorrectly presented as credential recovery.
    renderPanel({ status: { connected: false, reconnectRequired: false, connectionErrorCode: null } });

    expect(screen.getByRole('button', { name: 'Connect Planning Center' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect Planning Center' })).not.toBeInTheDocument();
  });

  it('does not offer Planning Center as a people source before it is connected', () => {
    // Catches the authority control leaking into the pre-connection setup view.
    renderPanel({ status: { connected: false } });

    expect(screen.queryByText('People source control')).not.toBeInTheDocument();
  });

  it("shows What you'll get before connection and hides it after connection", async () => {
    // Catches introductory benefits continuing to occupy the connected management view.
    const disconnected = renderPanel({ status: { connected: false } });
    expect(screen.getByRole('heading', { name: "What you'll get" })).toBeInTheDocument();

    disconnected.unmount();
    renderPanel();
    await screen.findByText('Members');
    expect(screen.queryByRole('heading', { name: "What you'll get" })).not.toBeInTheDocument();
  });

  it('does not block reconnect when Planning Center is authoritative', () => {
    // Catches the destructive Disconnect guard leaking into the non-destructive reconnect flow.
    renderPanel({
      status: { connected: false, reconnectRequired: true, connectionErrorCode: 'SYNC_SOURCE_AUTH' },
      peopleSyncSettings: { ...settings, authorityProvider: 'planning_center' },
    });

    expect(screen.getByRole('button', { name: 'Reconnect Planning Center' })).toBeEnabled();
  });

  it('keeps Disconnect guarded when a connected Planning Center is authoritative', async () => {
    // Catches a connected authoritative provider exposing a destructive confirmation action.
    renderPanel({ peopleSyncSettings: { ...settings, authorityProvider: 'planning_center' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));

    expect(await screen.findByText(/authoritative people source/i)).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Disconnect' })).toHaveLength(1);
  });
});
