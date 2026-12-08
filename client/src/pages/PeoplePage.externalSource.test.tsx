import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ToastContainer from '../components/ToastContainer';
import type { AuthorityProvider, ExternalLinks } from '../components/peopleSync/types';
import {
  familiesAPI,
  elvantoSyncAPI,
  gatheringsAPI,
  individualsAPI,
  integrationsAPI,
  peopleSyncAPI,
  settingsAPI,
  visitorConfigAPI,
} from '../services/api';
import PeoplePage from './PeoplePage';

const authState = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 1,
      role: authState.role,
      firstName: 'Admin',
      lastName: 'User',
      hasSampleData: false,
      gatheringAssignments: [],
      unreadNotifications: 0,
    },
    refreshUserData: vi.fn(),
  }),
}));

interface TestPerson {
  id: number;
  firstName: string;
  lastName: string;
  peopleType: 'regular' | 'local_visitor' | 'traveller_visitor';
  isChild: boolean;
  badgeText: string | null;
  badgeColor: string | null;
  badgeIcon: string | null;
  familyId?: number;
  familyName?: string;
  planningCenterId?: string;
  externalLinks?: ExternalLinks;
  pcoBackgroundCheckCleared: boolean | null;
  hasMedicalNotes?: boolean;
  lastAttendanceDate?: string;
  createdAt: string;
  gatheringAssignments: Array<{ id: number; name: string }>;
}

function person(id: number, overrides: Partial<TestPerson> = {}): TestPerson {
  return {
    id,
    firstName: 'Person',
    lastName: String(id),
    peopleType: 'regular',
    isChild: false,
    badgeText: null,
    badgeColor: null,
    badgeIcon: null,
    externalLinks: {},
    pcoBackgroundCheckCleared: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    gatheringAssignments: [],
    ...overrides,
  };
}

function renderPeoplePage({
  authorityProvider,
  people,
  initialEntry = '/app/people',
  medicalNotesIndicator = null,
  syncEnabled = true,
  batches = [],
  archivedPeople = [],
  peopleEditingLocked = true,
  role = 'admin',
  families = [],
}: {
  authorityProvider: AuthorityProvider;
  people: TestPerson[];
  initialEntry?: string;
  medicalNotesIndicator?: { icon: 'heart'; color: string } | null;
  syncEnabled?: boolean;
  batches?: Array<Record<string, unknown>>;
  archivedPeople?: TestPerson[];
  peopleEditingLocked?: boolean;
  role?: string;
  families?: Array<Record<string, unknown>>;
}) {
  authState.role = role;
  vi.spyOn(individualsAPI, 'getAll').mockResolvedValue({ data: { people, medicalNotesIndicator } } as never);
  vi.spyOn(individualsAPI, 'getArchived').mockResolvedValue({ data: { people: archivedPeople } } as never);
  vi.spyOn(familiesAPI, 'getAll').mockResolvedValue({
    data: {
      families, planningCenterTrackBackgroundChecks: false,
      peopleSyncPolicy: { authorityProvider, syncEnabled, peopleEditingLocked },
    },
  } as never);
  vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue({ data: { gatherings: [] } } as never);
  const settingsRequest = vi.spyOn(peopleSyncAPI, 'getSettings');
  if (role === 'admin') {
    settingsRequest.mockResolvedValue({ data: { settings: { authorityProvider, syncEnabled, peopleEditingLocked } } } as never);
  } else {
    settingsRequest.mockRejectedValue({ response: { status: 403, data: { error: 'Insufficient permissions.' } } });
  }
  vi.spyOn(integrationsAPI, 'getPlanningCenterSyncBatches').mockResolvedValue({ data: { batches } } as never);
  vi.spyOn(elvantoSyncAPI, 'listBatches').mockResolvedValue({ data: { batches } } as never);
  vi.spyOn(visitorConfigAPI, 'getConfig').mockResolvedValue({
    data: { localVisitorServiceLimit: 6, travellerVisitorServiceLimit: 2 },
  } as never);
  vi.spyOn(settingsAPI, 'getBadgeDefaults').mockResolvedValue({ data: { settings: {} } } as never);

  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ToastContainer>
        <PeoplePage />
      </ToastContainer>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PeoplePage external source filter', () => {
  it('confirms an off-list link, displays the named conflict, and lets the admin choose a different person', async () => {
    const user = userEvent.setup();
    const result = { externalPersonId: 'a', firstName: 'Pat', lastName: 'Same', status: 'active' as const, isChild: false,
      householdNames: [], linkedIndividualId: null, linkedIndividualName: null, onEnabledList: false };
    vi.spyOn(integrationsAPI, 'searchPlanningCenterDirectory').mockResolvedValue({ data: {
      results: [result, { ...result, lastName: 'Second', externalPersonId: 'b', onEnabledList: true }], fetchedAt: null,
    } } as never);
    const link = vi.spyOn(integrationsAPI, 'linkPlanningCenterPerson')
      .mockRejectedValueOnce({ response: { data: { error: 'That Planning Center person is already linked to Pat Other.' } } })
      .mockResolvedValueOnce({ data: { linked: true } } as never);
    renderPeoplePage({ authorityProvider: 'planning_center', people: [person(7)] });
    await user.click(await screen.findByText('Person 7'));
    await user.click(screen.getByRole('button', { name: /Link to Planning Center person/ }));
    const dialog = within(screen.getByRole('dialog', { name: 'Link Person 7 to Planning Center' }));
    expect(dialog.getByRole('button', { name: 'Link person' })).toBeDisabled();
    await user.type(dialog.getByRole('searchbox'), 'Pat');
    await user.click(await dialog.findByRole('button', { name: /Pat Same/ }));
    expect(dialog.getByText(/archived at the next sync/)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Link person' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('already linked to Pat Other');
    expect(link).toHaveBeenCalledWith(7, 'a');
    await user.click(dialog.getByRole('button', { name: /Pat Second/ }));
    expect(dialog.queryByText(/archived at the next sync/)).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Link person' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(link).toHaveBeenCalledWith(7, 'b');
    expect(individualsAPI.getAll).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['admin', 'planning_center', { planningCenterId: 'legacy' }],
    ['admin', 'planning_center', { externalLinks: { planning_center: 'linked' } }],
    ['coordinator', 'planning_center', {}],
    ['admin', 'none', {}],
    ['admin', 'elvanto', {}],
  ] as const)('hides manual linking for an ineligible selection (%s, %s, %o)', async (role, authorityProvider, overrides) => {
    const user = userEvent.setup();
    renderPeoplePage({ authorityProvider, role, people: [person(3, overrides)] });
    await user.click(await screen.findByText('Person 3'));
    expect(screen.getByTitle('Edit Selected')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Link to Planning Center person/ })).toBeNull();
  });

  it('explains that a linked off-list visitor stays a visitor', async () => {
    const user = userEvent.setup();
    vi.spyOn(integrationsAPI, 'searchPlanningCenterDirectory').mockResolvedValue({ data: { fetchedAt: null,
      results: [{ externalPersonId: 'e', firstName: 'Guest', lastName: 'Two', status: 'active', isChild: false,
        householdNames: [], linkedIndividualId: null, linkedIndividualName: null, onEnabledList: false }],
    } } as never);
    renderPeoplePage({ authorityProvider: 'planning_center', people: [person(2, {
      peopleType: 'traveller_visitor', lastAttendanceDate: new Date().toISOString(),
    })] });
    await user.click(await screen.findByText('Person 2'));
    await user.click(screen.getByRole('button', { name: /Link to Planning Center person/ }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByRole('searchbox'), 'Guest');
    await user.click(await dialog.findByRole('button', { name: /Guest Two/ }));
    expect(dialog.getByText(/stay a visitor/)).toBeVisible();
    expect(dialog.queryByText(/archived at the next sync/)).toBeNull();
  });

  it('offers admin duplicate correction for a linked selection while retaining ordinary edit locks', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [person(385), person(686, { externalLinks: { planning_center: 'pco-person' } })],
    });
    await user.click(await screen.findByText('Person 385'));
    await user.click(screen.getByText('Person 686'));
    await user.click(screen.getByTitle('Merge (deduplicate)'));
    expect(screen.getByRole('combobox', { name: 'Record to keep' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Merge duplicate people' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByText('Person 385'));
    await user.click(screen.getByTitle('Edit Selected'));
    expect(screen.getByPlaceholderText('Enter first name')).toBeDisabled();
  });

  it.each(['planning_center', 'elvanto'] as const)('loads coordinator families and %s editing locks without admin requests', async (authorityProvider) => {
    const user = userEvent.setup();
    renderPeoplePage({
      role: 'coordinator', authorityProvider,
      people: [person(1, { familyId: 7, familyName: 'Test Family', externalLinks: { [authorityProvider]: 'external-1' } })],
      families: [{ id: 7, familyName: 'Test Family', memberCount: 1, managedBy: authorityProvider }],
    });

    expect(await screen.findByLabelText(/Link Status/)).toBeInTheDocument();
    expect(screen.queryByText('Failed to load families')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Family Settings')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add people' })).not.toBeInTheDocument();
    await user.click(screen.getByText('Person 1'));
    await user.click(screen.getByTitle('Edit Selected'));
    expect(screen.getByPlaceholderText('Enter first name')).toBeDisabled();
    expect(screen.getByText(/Ask an administrator.*sync schedule/)).toBeInTheDocument();
    expect(peopleSyncAPI.getSettings).not.toHaveBeenCalled();
    expect(integrationsAPI.getPlanningCenterSyncBatches).not.toHaveBeenCalled();
    expect(elvantoSyncAPI.listBatches).not.toHaveBeenCalled();
  });

  it('lets a coordinator restore local archived people without offering permanent deletion', async () => {
    const user = userEvent.setup();
    const restore = vi.spyOn(individualsAPI, 'restore').mockResolvedValue({ data: {} } as never);
    renderPeoplePage({ role: 'coordinator', authorityProvider: 'none', people: [], archivedPeople: [person(1)] });
    await user.click(await screen.findByRole('button', { name: 'Show (1)' }));
    await user.click(screen.getByTitle('More actions'));
    expect(screen.queryByRole('button', { name: 'Delete Permanently' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith(1));
    expect(await screen.findByText('Person restored')).toBeInTheDocument();
  });

  it('restores an unlinked archived regular as a visitor while Planning Center owns people', async () => {
    const user = userEvent.setup();
    const restore = vi.spyOn(individualsAPI, 'restore').mockResolvedValue({ data: {} } as never);
    renderPeoplePage({ authorityProvider: 'planning_center', people: [], archivedPeople: [person(1)] });
    await user.click(await screen.findByRole('button', { name: 'Show (1)' }));
    await user.click(screen.getByTitle('More actions'));
    expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore as visitor' }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith(1, 'local_visitor'));
  });

  it('offers no restore for a linked archived person while Planning Center owns people, even when editing is unlocked', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center', people: [], peopleEditingLocked: false,
      archivedPeople: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
    });
    await user.click(await screen.findByRole('button', { name: 'Show (1)' }));
    await user.click(screen.getByTitle('More actions'));
    expect(screen.queryByRole('button', { name: /Restore/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Permanently' })).toBeInTheDocument();
  });

  it('does not offer coordinator lifecycle actions for locked archived people', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      role: 'coordinator', authorityProvider: 'planning_center', people: [],
      archivedPeople: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
    });
    await screen.findByLabelText(/Link Status/);
    await user.click(screen.getByRole('button', { name: 'Show (1)' }));
    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByTitle('More actions')).not.toBeInTheDocument();
  });

  it('explains provider ownership and the batch schedule when editing a managed person', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
      batches: [{ id: 1, name: 'Members', enabled: true, source: { kind: 'planning_center_list', externalId: 'list-1' }, needsSourceReview: false, sourceStatus: 'available', scheduleEnabled: true, scheduleFrequency: 'weekly', scheduleDay: 1 }],
    });
    await user.click(await screen.findByText('Person 1'));
    await user.click(screen.getByTitle('Edit Selected'));
    expect(await screen.findByText(/Make edits or remove people in Planning Center/)).toBeInTheDocument();
    expect(await screen.findByText(/Members: weekly on Monday/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Enter first name')).toBeDisabled();
  });

  it('explains paused syncing when attempting to archive a managed person', async () => {
    const user = userEvent.setup();
    const archive = vi.spyOn(individualsAPI, 'delete').mockResolvedValue({ data: {} } as never);
    renderPeoplePage({
      authorityProvider: 'planning_center',
      syncEnabled: false,
      people: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
    });
    await user.click(await screen.findByText('Person 1'));
    await user.click(screen.getByTitle('Archive Selected'));
    expect(await screen.findByRole('dialog', { name: 'People managed by Planning Center' })).toBeInTheDocument();
    expect(screen.getByText(/Automatic syncing is paused/)).toBeInTheDocument();
    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(archive).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('explains provider control when attempting to permanently delete an archived managed person', async () => {
    const user = userEvent.setup();
    const deletePerson = vi.spyOn(individualsAPI, 'permanentDelete').mockResolvedValue({ data: {} } as never);
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [],
      archivedPeople: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
    });
    await user.click(await screen.findByRole('button', { name: 'Show (1)' }));
    await user.click(screen.getByTitle('More actions'));
    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }));
    expect(await screen.findByRole('dialog', { name: 'People managed by Planning Center' })).toBeInTheDocument();
    expect(screen.queryByText(/This will permanently delete/)).not.toBeInTheDocument();
    expect(await screen.findByText(/No sync batches are configured/)).toBeInTheDocument();
    expect(deletePerson).not.toHaveBeenCalled();
  });

  it('keeps editing available without a provider notice for an unlinked person', async () => {
    const user = userEvent.setup();
    renderPeoplePage({ authorityProvider: 'planning_center', people: [person(1)] });
    await user.click(await screen.findByText('Person 1'));
    await user.click(screen.getByTitle('Edit Selected'));
    expect(screen.getByPlaceholderText('Enter first name')).toBeEnabled();
    expect(screen.queryByText(/Make edits or remove people/)).not.toBeInTheDocument();
  });

  it('shows the provider note before allowing local archive when editing is unlocked', async () => {
    const user = userEvent.setup();
    const archive = vi.spyOn(individualsAPI, 'delete').mockResolvedValue({ data: {} } as never);
    renderPeoplePage({
      authorityProvider: 'planning_center', peopleEditingLocked: false, syncEnabled: false,
      people: [person(1, { externalLinks: { planning_center: 'pco-1' } })],
    });
    await user.click(await screen.findByText('Person 1'));
    await user.click(screen.getByTitle('Archive Selected'));
    const dialog = await screen.findByRole('dialog', { name: 'People managed by Planning Center' });
    expect(within(dialog).getByText(/Local editing is enabled/)).toBeInTheDocument();
    expect(archive).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Archive in LMPG' }));
    await waitFor(() => expect(archive).toHaveBeenCalledWith(1));
  });

  it.each([
    ['planning_center', { planning_center: 'pco-1' }, 'PCO'],
    ['elvanto', { elvanto: 'elv-1' }, 'ELV'],
  ] as const)('does not show a %s badge on managed person tiles', async (authorityProvider, externalLinks, label) => {
    renderPeoplePage({
      authorityProvider,
      people: [person(1, { externalLinks })],
    });

    expect(await screen.findByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it('matches a link only for the active provider', async () => {
    const peoplePageModule = await import('./PeoplePage') as Record<string, unknown>;
    const matchesExternalSourceFilter = peoplePageModule.matchesExternalSourceFilter as
      | ((person: Pick<TestPerson, 'externalLinks'>, provider: AuthorityProvider, filter: 'all' | 'linked' | 'unlinked') => boolean)
      | undefined;

    expect(matchesExternalSourceFilter).toBeTypeOf('function');
    expect(matchesExternalSourceFilter?.(
      { externalLinks: { planning_center: 'pco-1' } },
      'planning_center',
      'linked',
    )).toBe(true);
    expect(matchesExternalSourceFilter?.(
      { externalLinks: { elvanto: 'elv-1' } },
      'planning_center',
      'linked',
    )).toBe(false);
    expect(matchesExternalSourceFilter?.(
      { externalLinks: { planning_center: 'pco-1' } },
      'none',
      'unlinked',
    )).toBe(true);
  });

  it('shows only people linked to the active provider when Linked is selected', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2, { externalLinks: { elvanto: 'elv-2' } }),
      ],
    });

    await user.selectOptions(await screen.findByLabelText('Planning Center Link Status'), 'linked');

    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByText('Person 2')).not.toBeInTheDocument();
  });

  it('shows only people not linked to the active provider when Not linked is selected', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2, { externalLinks: { elvanto: 'elv-2' } }),
      ],
    });

    await user.selectOptions(await screen.findByLabelText('Planning Center Link Status'), 'unlinked');

    expect(screen.queryByText('Person 1')).not.toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
  });

  it('opens the Not linked view from the lifecycle review query link', async () => {
    renderPeoplePage({
      authorityProvider: 'planning_center',
      initialEntry: '/app/people?externalSource=unlinked',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2),
      ],
    });

    expect(await screen.findByLabelText('Planning Center Link Status')).toHaveValue('unlinked');
    expect(screen.queryByText('Person 1')).not.toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
  });

  it('uses Elvanto links when Elvanto is the active authority', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'elvanto',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2, { externalLinks: { elvanto: 'elv-2' } }),
      ],
    });

    await user.selectOptions(await screen.findByLabelText('Elvanto Link Status'), 'linked');

    expect(screen.queryByText('Person 1')).not.toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
  });

  it('hides the control and leaves the roster unfiltered without an active authority', async () => {
    renderPeoplePage({
      authorityProvider: 'none',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2),
      ],
    });

    await screen.findByText('Person 1');

    expect(screen.queryByLabelText(/Link Status/)).not.toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
  });

  it('keeps a family only when at least one member matches and hides its non-matching members', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [
        person(1, {
          familyId: 10,
          familyName: 'Alpha Household',
          externalLinks: { planning_center: 'pco-1' },
        }),
        person(2, { familyId: 10, familyName: 'Alpha Household' }),
        person(3, { familyId: 20, familyName: 'Beta Household' }),
      ],
    });

    await user.selectOptions(await screen.findByLabelText('Planning Center Link Status'), 'linked');

    expect(screen.getByText('Alpha Household')).toBeInTheDocument();
    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByText('Person 2')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta Household')).not.toBeInTheDocument();
    expect(screen.queryByText('Person 3')).not.toBeInTheDocument();
  });

  it('applies the active-provider filter in individual view', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2),
      ],
    });

    await user.selectOptions(await screen.findByLabelText('Planning Center Link Status'), 'unlinked');
    await user.click(screen.getByRole('button', { name: 'Individuals' }));

    expect(screen.queryByText('Person 1')).not.toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
    expect(screen.getByText('People (1) (Individual View)')).toBeInTheDocument();
  });

  it('clears selected people that disappear after the filter changes', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'planning_center',
      people: [
        person(1, { externalLinks: { planning_center: 'pco-1' } }),
        person(2),
      ],
    });

    await user.click(await screen.findByText('Person 1'));
    expect(screen.getByText('1 selected')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Planning Center Link Status'), 'unlinked');

    await waitFor(() => expect(screen.queryByText('1 selected')).not.toBeInTheDocument());
    expect(screen.queryByText('Person 1')).not.toBeInTheDocument();
  });
});

describe('PeoplePage badge filter', () => {
  it('switches between family and individual views with a segmented control', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'none',
      people: [person(1)],
    });

    const familiesButton = await screen.findByRole('button', { name: 'Families' });
    const individualsButton = screen.getByRole('button', { name: 'Individuals' });

    expect(familiesButton).toHaveAttribute('aria-pressed', 'true');
    expect(individualsButton).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('checkbox', { name: /Group people by families/ })).not.toBeInTheDocument();

    await user.click(individualsButton);

    expect(familiesButton).toHaveAttribute('aria-pressed', 'false');
    expect(individualsButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('People (1) (Individual View)')).toBeInTheDocument();
  });

  it('places the badge filters between the view and age controls', async () => {
    renderPeoplePage({
      authorityProvider: 'none',
      people: [person(1, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' })],
    });

    const displayFilters = await screen.findByRole('group', { name: 'People display filters' });
    const controlOrder = within(displayFilters)
      .getAllByRole('group')
      .map((group) => group.getAttribute('aria-label'));

    expect(controlOrder).toEqual(['View people as', 'Filter by badge', 'Filter by age']);
  });

  it('offers each used badge as a visual filter with its text in a helper', async () => {
    renderPeoplePage({
      authorityProvider: 'none',
      people: [
        person(1, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(2, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(3, { badgeText: 'Guest', badgeColor: '#16a34a', badgeIcon: '' }),
      ],
    });

    expect(await screen.findByRole('button', { name: 'Filter by badge: Coach' })).toHaveAttribute('title', 'Coach');
    expect(screen.getByRole('button', { name: 'Filter by badge: Guest' })).toHaveAttribute('title', 'Guest');
    expect(screen.getAllByRole('button', { name: /Filter by badge:/ })).toHaveLength(2);
  });

  it('shows people matching any selected badge and updates the roster count', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'none',
      people: [
        person(1, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(2, { badgeText: 'Leader', badgeColor: '#2563eb', badgeIcon: 'heart' }),
        person(3),
      ],
    });

    await user.click(await screen.findByRole('button', { name: 'Filter by badge: Coach' }));

    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByText('Person 2')).not.toBeInTheDocument();
    expect(screen.queryByText('Person 3')).not.toBeInTheDocument();
    expect(screen.getByText('People (1) (Grouped by Family)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Filter by badge: Leader' }));

    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
    expect(screen.queryByText('Person 3')).not.toBeInTheDocument();
    expect(screen.getByText('People (2) (Grouped by Family)')).toBeInTheDocument();
  });

  it('filters medical-only and medical-plus-ordinary people using the configured medical badge', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'none',
      medicalNotesIndicator: { icon: 'heart', color: '#facc15' },
      people: [
        person(1, { hasMedicalNotes: true }),
        person(2, { hasMedicalNotes: true, badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(3, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(4),
      ],
    });

    await user.click(await screen.findByRole('button', { name: 'Filter by badge: Medical note recorded' }));

    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
    expect(screen.queryByText('Person 3')).not.toBeInTheDocument();
    expect(screen.queryByText('Person 4')).not.toBeInTheDocument();
    expect(screen.getByText('People (2) (Grouped by Family)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Filter by badge: Coach' }));
    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.getByText('Person 2')).toBeInTheDocument();
    expect(screen.getByText('Person 3')).toBeInTheDocument();
    expect(screen.queryByText('Person 4')).not.toBeInTheDocument();
  });

  it('does not leave a mouse-focus ring looking like selection after a badge is deselected', async () => {
    const user = userEvent.setup();
    renderPeoplePage({
      authorityProvider: 'none',
      people: [
        person(1, { badgeText: 'Coach', badgeColor: '#dc2626', badgeIcon: 'star' }),
        person(2),
      ],
    });

    const coachBadge = await screen.findByRole('button', { name: 'Filter by badge: Coach' });
    await user.click(coachBadge);
    await user.click(coachBadge);

    expect(coachBadge).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Person 2')).toBeInTheDocument();
    expect(coachBadge).not.toHaveClass('focus:ring-2');
    expect(coachBadge).toHaveClass('focus-visible:ring-2');
  });
});
