import React from 'react';
import { AxiosHeaders, type AxiosResponse } from 'axios';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attendanceAPI, authAPI, csvImportAPI, familiesAPI, gatheringsAPI, individualsAPI, settingsAPI } from '../services/api';
import ToastContainer from '../components/ToastContainer';
import AttendancePage, { recordAttendanceViaRest } from './AttendancePage';

function response<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: { headers: new AxiosHeaders() } };
}

const auth = vi.hoisted(() => ({
  user: { id: 1, role: 'admin', gatheringAssignments: [{ id: 7 }, { id: 22 }] },
  refreshUserData: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }));
const live = vi.hoisted(() => ({
  isConnected: false,
  isOfflineMode: false,
  onReconnect: () => () => {},
  onAttendanceUpdate: vi.fn((_callback: (event: any) => void) => () => {}),
  onVisitorUpdate: vi.fn((_callback: (event: any) => void) => () => {}),
  sendAttendanceUpdate: vi.fn().mockResolvedValue({}),
}));
vi.mock('../contexts/WebSocketContext', () => ({ useWebSocket: () => live }));

vi.mock('../services/userPreferences', () => ({
  userPreferences: {
    getAttendanceLastViewed: vi.fn().mockResolvedValue({ gatheringId: 7, date: '2027-03-01' }),
    getGatheringOrder: vi.fn().mockResolvedValue(null),
    setAttendanceLastViewed: vi.fn().mockResolvedValue(undefined),
    setAttendanceGatheringDate: vi.fn().mockResolvedValue(undefined),
  },
  PREFERENCE_KEYS: {},
}));

describe('REST attendance writes', () => {
  it('returns the saved attendance response', async () => {
    const heldState = {
      id: 42,
      gatheringTypeId: 7,
      sessionDate: '2026-08-17',
      status: 'held' as const,
      rosterProvenanceVersion: 1,
      cancelledAt: null,
      cancelledBy: null,
    };
    const record = vi.fn().mockResolvedValue({
      data: { message: 'Attendance recorded successfully', sessionState: heldState },
    });
    const result = await recordAttendanceViaRest(
      record,
      7,
      '2026-08-17',
      { attendanceRecords: [{ individualId: 5, present: true }], visitors: [] },
    );

    expect(result.sessionState).toEqual(heldState);
  });
});

describe('Attendance setup handoff', () => {
  afterEach(() => {
    live.isConnected = false;
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('keeps a newer visitor mark when a details refresh returns older attendance', async () => {
    const claimTip = vi.spyOn(gatheringsAPI, 'claimEmptyRosterTip');
    live.isConnected = true;
    const date = '2027-03-03';
    vi.spyOn(authAPI, 'getServerTime').mockResolvedValue(response({ serverTime: Date.now() }));
    vi.spyOn(settingsAPI, 'getBadgeDefaults').mockResolvedValue(response({ settings: {} }));
    vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue(response({ gatherings: [
      { id: 22, name: 'Holiday club', attendanceType: 'standard', isActive: true, customSchedule: { type: 'one_off', startDate: date } },
    ] }));
    vi.spyOn(attendanceAPI, 'getSessionDates').mockResolvedValue(response({ dates: [] }));
    vi.spyOn(attendanceAPI, 'record').mockResolvedValue(response({ message: 'Saved' }));
    const visitor = { id: 5, name: 'Judy', firstName: 'Judy', lastName: '', present: false, visitorType: 'potential_regular' };
    const roster = (...people: (typeof visitor)[]) => response({ attendanceList: [], visitors: people, recentVisitors: people });
    const getFull = vi.spyOn(attendanceAPI, 'getFull').mockResolvedValue(roster(visitor));
    render(<MemoryRouter initialEntries={['/app/attendance?gathering=22']}><ToastContainer><AttendancePage /></ToastContainer></MemoryRouter>);
    const checkbox = await screen.findByRole('checkbox', { name: /Judy/ });
    expect(claimTip).not.toHaveBeenCalled();
    expect(checkbox).not.toBeChecked();
    let finishRefresh!: () => void;
    const refreshed = new Promise<ReturnType<typeof roster>>(resolve => {
      finishRefresh = () => resolve(roster(
        { ...visitor, name: 'Judith Smith', firstName: 'Judith', lastName: 'Smith' },
        { ...visitor, id: 6, name: 'John', firstName: 'John', present: true },
      ));
    });
    getFull.mockReturnValue(refreshed);
    const calls = getFull.mock.calls.length;
    act(() => live.onVisitorUpdate.mock.calls.at(-1)![0]({ type: 'visitor_details_changed', gatheringId: 22, date }));
    await waitFor(() => expect(getFull.mock.calls.length).toBeGreaterThan(calls));
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    act(() => live.onAttendanceUpdate.mock.calls.at(-1)![0]({ gatheringId: 22, date, records: [{ individualId: 6, present: false }] }));
    await act(async () => { finishRefresh(); await refreshed; });
    expect(await screen.findByRole('checkbox', { name: /Judith/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /John/ })).not.toBeChecked();
    const cached = JSON.parse(localStorage.getItem('attendance_cached_data')!);
    expect(cached.visitors).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 5, lastName: 'Smith', present: true }),
      expect.objectContaining({ id: 6, present: false }),
    ]));
  });

  it.each(['Add a visitor', 'Got it'])('opens the requested empty gathering on its custom date and handles "%s"', async (action) => {
    const claimTip = vi.spyOn(gatheringsAPI, 'claimEmptyRosterTip').mockResolvedValue(response({ showTip: true }));
    vi.spyOn(authAPI, 'getServerTime').mockResolvedValue(response({ serverTime: Date.now() }));
    vi.spyOn(settingsAPI, 'getBadgeDefaults').mockResolvedValue(response({ settings: {} }));
    vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue(response({
      gatherings: [
        { id: 7, name: 'Sunday service', attendanceType: 'standard', dayOfWeek: 'Sunday', frequency: 'weekly', isActive: true },
        { id: 22, name: 'Holiday club', attendanceType: 'standard', isActive: true, customSchedule: { type: 'one_off', startDate: '2027-03-03' } },
      ],
    }));
    vi.spyOn(attendanceAPI, 'getSessionDates').mockResolvedValue(response({ dates: [] }));
    const getAttendance = vi.spyOn(attendanceAPI, 'getFull').mockResolvedValue(response({ attendanceList: [], visitors: [] }));
    render(
      <MemoryRouter initialEntries={['/app/attendance?gathering=22']}>
        <ToastContainer><AttendancePage /></ToastContainer>
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('22'));
    await waitFor(() => expect(getAttendance).toHaveBeenCalledWith(22, '2027-03-03'));
    expect(screen.getByRole('button', { name: 'Choose meeting date' })).toBeVisible();
    await screen.findByLabelText('Visitor attendance tip');
    fireEvent.click(screen.getByRole('button', { name: action }));
    if (action === 'Add a visitor') {
      expect(await screen.findByRole('dialog', { name: 'Add visitors' })).toBeVisible();
    } else {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add visitors' })).toBeEnabled();
    }
    if (action === 'Got it') {
      expect(screen.queryByLabelText('Visitor attendance tip')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Who usually attends this gathering?' })).toBeVisible();
    }
    expect(claimTip).toHaveBeenCalledWith(22);
  });

  function setupSunday() {
    vi.spyOn(authAPI, 'getServerTime').mockResolvedValue(response({ serverTime: Date.now() }));
    vi.spyOn(settingsAPI, 'getBadgeDefaults').mockResolvedValue(response({ settings: {} }));
    vi.spyOn(gatheringsAPI, 'claimEmptyRosterTip').mockResolvedValue(response({ showTip: false }));
    vi.spyOn(gatheringsAPI, 'getAll').mockResolvedValue(response({ gatherings: [
      { id: 7, name: 'Sunday Gathering', attendanceType: 'standard', dayOfWeek: 'Sunday', frequency: 'weekly', isActive: true },
      { id: 22, name: 'Midweek Gathering', attendanceType: 'standard', dayOfWeek: 'Wednesday', frequency: 'weekly', isActive: true },
    ] }));
    vi.spyOn(attendanceAPI, 'getSessionDates').mockResolvedValue(response({ dates: [] }));
    return () => render(<MemoryRouter initialEntries={['/app/attendance?gathering=7']}>
      <ToastContainer><AttendancePage /></ToastContainer>
    </MemoryRouter>);
  }

  it('checks in the Testwood family, reloads, changes Sunday, and builds a separate regular roster', async () => {
    const open = setupSunday();
    let visitedDate = '';
    let regularAssigned = false;
    const family = ['Alex', 'Jamie'].map((firstName, index) => ({
      id: index + 1, firstName, lastName: 'Testwood', name: firstName + ' Testwood',
      familyId: 4, familyName: 'Testwood, Alex and Jamie', visitorFamilyGroup: '4', visitorType: 'potential_regular',
    }));
    vi.spyOn(attendanceAPI, 'getFull').mockImplementation(async (id, date) => response({
      regularRosterDeferred: id === 7, hasRecordedAttendance: id === 7 && date === visitedDate,
      attendanceList: id === 22 && regularAssigned ? [{ id: 15, firstName: 'Morgan', lastName: 'West', present: false }] : [],
      visitors: id === 7 && date === visitedDate ? family.map(person => ({ ...person, present: true })) : [],
      recentVisitors: id === 7 && visitedDate ? family : [],
    }));
    const saveVisitors = vi.spyOn(attendanceAPI, 'createVisitorDetails').mockImplementation(async (_id, date, details) => {
      visitedDate = date;
      return response({ ...details, revision: '1', familyEditable: true, notesEditable: true,
        people: details.people.map((person, index) => ({ ...person, id: index + 1 })) });
    });
    vi.spyOn(individualsAPI, 'getAll').mockResolvedValue(response({ people: [] }));
    vi.spyOn(familiesAPI, 'create').mockResolvedValue(response({ id: 14 }));
    vi.spyOn(individualsAPI, 'create').mockResolvedValue(response({ id: 15 }));
    const assign = vi.spyOn(csvImportAPI, 'massAssign').mockImplementation(async () => {
      regularAssigned = true;
      return response({ assigned: 1 });
    });

    const page = open();
    await screen.findByRole('heading', { name: 'No attendance recorded yet' });
    fireEvent.click(screen.getByRole('button', { name: 'Add a visitor' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Who came?' }), { target: { value: 'Alex and Jamie Testwood' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 visitors' }));

    const expectFamilyPresent = async () => {
      await screen.findByRole('button', { name: '2 Total Present' });
      expect(screen.getByRole('button', { name: '2 Visitors' })).toBeVisible();
      expect(screen.getAllByRole('heading', { name: 'TESTWOOD, Alex and Jamie' })).toHaveLength(1);
      expect(screen.getByRole('checkbox', { name: /Alex/ })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: /Jamie/ })).toBeChecked();
      expect(screen.queryByText('No attendees')).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /Attendance List|No attendance recorded yet|Who usually attends/ })).not.toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Add regular attendees' })).toBeVisible();
    };
    await expectFamilyPresent();
    expect(saveVisitors).toHaveBeenCalledWith(7, visitedDate, expect.objectContaining({
      people: family.map(({ firstName, lastName }) => expect.objectContaining({ firstName, lastName })),
    }));
    page.unmount();
    open();
    await expectFamilyPresent();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'No attendance recorded yet' });
    expect(screen.getByRole('checkbox', { name: /Alex/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Jamie/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '0 Total Present' })).toBeVisible();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: '22' } });
    await screen.findByRole('heading', { name: 'Who usually attends this gathering?' });
    fireEvent.click(screen.getByRole('button', { name: 'Add regular attendees' }));
    const form = within(await screen.findByRole('dialog', { name: 'Add people' }));
    await waitFor(() => expect(form.getByRole('checkbox', { name: 'Midweek Gathering' })).toBeChecked());
    expect(form.getByRole('checkbox', { name: 'Sunday Gathering' })).not.toBeChecked();
    fireEvent.change(form.getByPlaceholderText('First name'), { target: { value: 'Morgan' } });
    fireEvent.change(form.getByPlaceholderText('Last name'), { target: { value: 'West' } });
    fireEvent.click(form.getByRole('button', { name: 'Add People' }));
    expect(await screen.findByRole('heading', { name: 'Attendance List - Midweek Gathering' })).toBeVisible();
    expect(await screen.findByRole('checkbox', { name: /Morgan/ })).not.toBeChecked();
    expect(assign).toHaveBeenCalledWith(22, [15]);
    expect(screen.queryByText('Who usually attends this gathering?')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter families and visitors' }), { target: { value: 'Morgan' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '7' } });
    expect(await screen.findByRole('checkbox', { name: /Alex/ })).toBeVisible();
    expect(await screen.findByRole('checkbox', { name: /Jamie/ })).toBeVisible();
  });

  it('waits for the meeting before prompting and sends Skip only for the selected gathering', async () => {
    const open = setupSunday();
    let deferred = false;
    let finish!: () => void;
    const loading = new Promise<void>(resolve => { finish = resolve; });
    const getFull = vi.spyOn(attendanceAPI, 'getFull').mockImplementation(async () => {
      await loading;
      return response({ attendanceList: [], visitors: [], regularRosterDeferred: deferred });
    });
    const skip = vi.spyOn(gatheringsAPI, 'deferRegularRoster').mockImplementation(async () => {
      deferred = true;
      return response({ regularRosterDeferred: true });
    });
    open();
    await waitFor(() => expect(getFull).toHaveBeenCalled());
    expect(screen.queryByText('Who usually attends this gathering?')).not.toBeInTheDocument();
    expect(screen.queryByText('No attendance recorded yet')).not.toBeInTheDocument();
    await act(async () => finish());
    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));
    await screen.findByRole('heading', { name: 'No attendance recorded yet' });
    expect(skip.mock.calls).toEqual([[7]]);
    expect(screen.getByRole('button', { name: 'Add regular attendees' })).toBeEnabled();
  });

  it.each([['attendance_taker', null], ['coordinator', 'elvanto'], ['admin', 'planning_center']])(
    'preserves visitor entry without manual roster editing for %s with provider %s', async (role, provider) => {
      const open = setupSunday();
      auth.user.role = role;
      try {
        vi.spyOn(attendanceAPI, 'getFull').mockResolvedValue(response({ attendanceList: [], visitors: [], rosterManagedBy: provider }));
        open();
        expect(await screen.findByRole('button', { name: 'Add a visitor' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Add regular attendees' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Skip for now' })).not.toBeInTheDocument();
      } finally {
        auth.user.role = 'admin';
      }
    });
});
