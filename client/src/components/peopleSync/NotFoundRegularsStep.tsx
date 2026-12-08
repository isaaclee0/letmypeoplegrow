import React, { useState } from 'react';
import type { PlanningCenterDirectoryPerson } from '../../services/api';
import PcoPersonPicker, { PcoListMembershipNotice } from './PcoPersonPicker';
import type { LinkedOffListPreviewRow, NotFoundDecision, PeopleSyncPeopleDirectory, UnmatchedLocalRegularAction } from './types';

type Decisions = Record<string, NotFoundDecision | null>;
type Change = (individualId: number, decision: NotFoundDecision | null) => void;

const decisionOptions = [
  { action: 'link', label: 'Link to a Planning Center person' },
  { action: 'archive', label: 'Archive' },
  { action: 'keep_visitor', label: 'Keep as visitor' },
] as const;

function DecisionRow({ row, name, decision, onChange, reservedIds, picked, onPick }: {
  row: UnmatchedLocalRegularAction; name: string; decision?: NotFoundDecision | null; onChange: Change;
  reservedIds: ReadonlySet<string>; picked?: PlanningCenterDirectoryPerson; onPick: (person: PlanningCenterDirectoryPerson) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const choice = choosing ? 'link' : decision?.action;
  const choose = (action: NotFoundDecision['action']) => {
    setChoosing(action === 'link');
    onChange(row.individualId, action === 'link' ? null : { action });
  };
  return <fieldset className="space-y-2 border-t border-gray-200 py-3 dark:border-gray-700">
    <legend className="pr-2 font-semibold">{name}</legend>
    <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
      {decisionOptions.filter(({ action }) => action !== 'link' || row.group === 'not_in_pco').map(({ action, label }) =>
        <label key={action} className="flex items-center gap-2">
          <input type="radio" name={`not-found-${row.individualId}`} checked={choice === action}
            onChange={() => choose(action)} />{label}
        </label>)}
    </div>
    {choosing && <PcoPersonPicker reservedIds={reservedIds} onSelect={(person) => {
      onPick(person);
      onChange(row.individualId, { action: 'link', externalPersonId: person.externalPersonId });
      setChoosing(false);
    }} />}
    {!choosing && decision?.action === 'link' && <div className="space-y-1 text-sm">
      <p>Link to {picked?.externalPersonId === decision.externalPersonId ? [picked.firstName, picked.lastName].filter(Boolean).join(' ') || `Planning Center person ${decision.externalPersonId}` : `Planning Center person ${decision.externalPersonId}`}</p>
      {picked?.externalPersonId === decision.externalPersonId && <PcoListMembershipNotice person={picked} />}
      <button type="button" onClick={() => choose('link')} className="font-semibold underline">Choose another person</button>
    </div>}
  </fieldset>;
}

// Read-only: linked regulars on none of the lists. The first sync after this
// review archives them; adding them to a list in Planning Center is the only
// way to keep them, so there is nothing to choose here.
export function LinkedOffListPreview({ rows, people }: { rows: LinkedOffListPreviewRow[]; people: PeopleSyncPeopleDirectory }) {
  if (!rows.length) return null;
  return <section aria-labelledby="linked-off-list-heading" className="space-y-2 rounded-lg border border-amber-200 bg-white p-4 dark:border-amber-800 dark:bg-gray-800">
    <h3 id="linked-off-list-heading" className="font-semibold">Linked people on none of your lists</h3>
    <p className="text-sm">These people are linked to Planning Center but aren't on any of your lists, so they'll be archived at the first sync unless you add them to a list in Planning Center.</p>
    <ul className="list-disc space-y-1 pl-5 text-sm">{rows.map((row) => {
      const person = people.local[String(row.individualId)] || people.external[row.externalPersonId];
      const name = [person?.firstName, person?.lastName].filter(Boolean).join(' ') || `LMPG person ${row.individualId}`;
      return <li key={row.individualId}>{name}</li>;
    })}</ul>
  </section>;
}

export default function NotFoundRegularsStep({ rows, people, decisions, onChange, pending, reservedIds }: {
  rows: UnmatchedLocalRegularAction[]; people: PeopleSyncPeopleDirectory; decisions: Decisions;
  onChange: Change; pending: boolean; reservedIds: ReadonlySet<string>;
}) {
  const [pickedPeople, setPickedPeople] = useState<Record<string, PlanningCenterDirectoryPerson>>({});
  return <section aria-label="Unmatched regulars" className="space-y-4 rounded-lg border border-amber-200 bg-white p-4 dark:border-amber-800 dark:bg-gray-800">
    <h3 className="font-semibold">Unmatched regulars</h3>
    <p className="text-sm">Planning Center now decides who's a regular. People on none of your lists will be archived automatically.</p>
    <p className="text-sm">{rows.length} unmatched {rows.length === 1 ? 'regular' : 'regulars'} in this review.</p>
    {pending && <p className="text-sm text-amber-800 dark:text-amber-200">Decide the remaining suggested matches above to see which regulars still need a decision.</p>}
    {(['in_pco_off_list', 'not_in_pco'] as const).map((group) => {
      const members = rows.filter((row) => row.group === group);
      if (!members.length) return null;
      return <div key={group} className="space-y-2">
        <h4 className="font-semibold">{group === 'in_pco_off_list' ? 'In Planning Center, but on none of your lists' : 'Not found in Planning Center'}</h4>
        {group === 'in_pco_off_list' && <p className="text-sm">To keep them as a regular, add them to a list in Planning Center and refresh.</p>}
        <ul className="space-y-2">{members.map((row) => {
          const person = people.local[String(row.individualId)];
          const decision = decisions[row.individualId];
          return <li key={row.individualId}><DecisionRow row={row} name={person ? `${person.firstName} ${person.lastName}` : `LMPG person ${row.individualId}`}
            decision={decision} onChange={onChange} reservedIds={reservedIds}
            picked={decision?.action === 'link' ? pickedPeople[decision.externalPersonId] : undefined}
            onPick={(person) => setPickedPeople((previous) => ({ ...previous, [person.externalPersonId]: person }))} /></li>;
        })}</ul>
      </div>;
    })}
  </section>;
}
