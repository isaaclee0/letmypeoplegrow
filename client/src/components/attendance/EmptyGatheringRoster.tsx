import { useState } from 'react';
import { gatheringsAPI, individualsAPI, type GatheringType, type Individual } from '../../services/api';
import AddPeopleModal from '../people/AddPeopleModal';
import EmptyRosterTip from './EmptyRosterTip';

interface Props {
  gathering: GatheringType;
  gatherings: GatheringType[];
  role?: string;
  deferred: boolean;
  recorded: boolean;
  managedBy: 'elvanto' | 'planning_center' | null;
  visitorLocked: boolean;
  offerTip: boolean;
  onAddVisitor: () => void;
  onDeferred: () => void;
  onRefresh: () => void;
}

const primary = 'rounded-md bg-primary-600 px-4 py-2 font-medium text-white hover:bg-primary-700 disabled:opacity-50';
const secondary = 'font-medium text-primary-700 underline dark:text-primary-300 disabled:opacity-50';

export default function EmptyGatheringRoster({ gathering, gatherings, role, deferred, recorded, managedBy,
  visitorLocked, offerTip, onAddVisitor, onDeferred, onRefresh }: Props) {
  const [people, setPeople] = useState<Individual[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const managesGathering = role === 'admin' || role === 'coordinator';
  const canAddRegulars = managesGathering && !managedBy;
  const promptForRoster = canAddRegulars && !deferred;

  async function addRegulars() {
    setBusy(true);
    setError('');
    try {
      const { data } = await individualsAPI.getAll();
      setPeople(data.people);
    } catch {
      setError('Could not load people. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function skipRoster() {
    setBusy(true);
    setError('');
    try {
      await gatheringsAPI.deferRegularRoster(gathering.id);
      onDeferred();
    } catch {
      setError('Could not save the roster choice. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const addRegularButton = canAddRegulars && <button type="button" disabled={busy} onClick={addRegulars}
    className={promptForRoster && !recorded ? primary : secondary}>Add regular attendees</button>;
  const visitorButton = <button type="button" disabled={visitorLocked} onClick={onAddVisitor}
    className={promptForRoster ? secondary : primary}>Add a visitor</button>;

  return <>
    {recorded ? (canAddRegulars && <div className="text-right text-sm">{addRegularButton}</div>) : (
      <div className="space-y-4 rounded-lg bg-white p-5 shadow dark:bg-gray-800">
        <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
          {promptForRoster ? 'Who usually attends this gathering?' : 'No attendance recorded yet'}
        </h3>
        {managedBy && <p className="text-sm text-gray-600 dark:text-gray-300">Manage regular attendees in {managedBy === 'elvanto' ? 'Elvanto' : 'Planning Center'}.</p>}
        <div className="flex flex-wrap items-center gap-4 text-sm">
          {promptForRoster ? <>{addRegularButton}{visitorButton}
            <button type="button" className={secondary} disabled={busy} onClick={skipRoster}>Skip for now</button>
          </> : <>{visitorButton}{addRegularButton}</>}
        </div>
        {offerTip && role === 'admin' && <EmptyRosterTip gatheringId={gathering.id} />}
      </div>
    )}
    {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
    {people && canAddRegulars && <AddPeopleModal isOpen people={people} gatheringTypes={gatherings.filter(group => group.attendanceType === 'standard')}
      initialGatheringId={gathering.id} defaultMode={gathering.individualMode ? 'individual' : 'family'} showModeToggle
      onClose={() => setPeople(null)} onSuccess={async () => onRefresh()} />}
  </>;
}
