import React, { useEffect, useState } from 'react';
import { integrationsAPI, type PlanningCenterDirectoryPerson } from '../../services/api';
import { peopleSyncErrorMessage } from './apiError';

function relativeAge(value: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
  if (!Number.isFinite(minutes)) return 'at an unknown time';
  if (minutes < 1) return 'just now';
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  if (minutes < 1440) return format.format(-Math.floor(minutes / 60), 'hour');
  return format.format(-Math.floor(minutes / 1440), 'day');
}

export function PcoListMembershipNotice({ person }: { person: PlanningCenterDirectoryPerson }) {
  if (person.onEnabledList === true) return null;
  return <p className="text-sm text-amber-800 dark:text-amber-200">
    {person.onEnabledList === false
      ? "This person isn't on any of your lists, so they'll be archived at the next sync unless you add them to a list in Planning Center."
      : "List membership is unknown. Check your enabled lists in Planning Center before linking this person."}
  </p>;
}

export default function PcoPersonPicker({ onSelect, reservedIds }: {
  onSelect: (person: PlanningCenterDirectoryPerson) => void;
  reservedIds?: ReadonlySet<string>;
}) {
  const [query, setQuery] = useState('');
  const [response, setResponse] = useState<{ query: string; results: PlanningCenterDirectoryPerson[] } | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [searchError, setSearchError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const term = query.trim();
  useEffect(() => {
    let current = true;
    setResponse(null);
    setSearchError('');
    if (term.length < 2 || refreshing) return;
    const timeout = window.setTimeout(async () => {
      try {
        const { data } = await integrationsAPI.searchPlanningCenterDirectory(term);
        if (current) {
          setResponse({ query: term, results: data.results });
          setFetchedAt(data.fetchedAt);
        }
      } catch (error) {
        if (current) setSearchError(peopleSyncErrorMessage(error, 'Could not search the Planning Center directory.'));
      }
    }, 250);
    return () => { current = false; window.clearTimeout(timeout); };
  }, [term, revision, refreshing]);

  const refresh = async () => {
    setRefreshing(true);
    setRefreshError('');
    try {
      const { data } = await integrationsAPI.refreshPlanningCenterDirectory();
      setFetchedAt(data.fetchedAt);
      setRevision((version) => version + 1);
    } catch (error) {
      setRefreshError(peopleSyncErrorMessage(error, 'Could not refresh the Planning Center directory.'));
    } finally {
      setRefreshing(false);
    }
  };

  return <div className="space-y-2 rounded-md border border-gray-200 p-3 dark:border-gray-600">
    <label className="block text-sm font-medium">Search the Planning Center directory
      <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
        placeholder="Enter at least two letters" className="mt-1 block w-full rounded-md border border-gray-300 bg-white p-2 dark:border-gray-600 dark:bg-gray-900" />
    </label>
    <div className="flex items-center gap-3 text-sm">
      <button type="button" disabled={refreshing} onClick={() => void refresh()} className="font-semibold underline disabled:opacity-50">
        {refreshing ? 'Refreshing…' : 'Refresh now'}
      </button>
      {fetchedAt && <time dateTime={fetchedAt}>Updated {relativeAge(fetchedAt)}</time>}
    </div>
    {(refreshError || searchError) && <p role="alert">{refreshError || searchError}</p>}
    {term.length >= 2 && !searchError && !refreshing && (
      response?.query !== term ? <p role="status">Searching…</p>
        : !response.results.length ? <p role="status">No matching people found.</p>
        : <ul className="divide-y divide-gray-200 dark:divide-gray-600">{response.results.map((person) => {
          const reserved = !!reservedIds?.has(person.externalPersonId);
          return <li key={person.externalPersonId}><button type="button"
            disabled={person.linkedIndividualId !== null || reserved} onClick={() => onSelect(person)}
            className="w-full py-2 text-left text-sm hover:underline disabled:opacity-60">
            <span className="block font-semibold">{person.firstName} {person.lastName}</span>
            <span>{[...person.householdNames, person.status, person.isChild ? 'Child' : ''].filter(Boolean).join(' · ')}</span>
            {person.linkedIndividualId !== null && <span className="block">Linked to {person.linkedIndividualName || 'another LMPG person'}</span>}
            {reserved && person.linkedIndividualId === null && <span className="block">Selected elsewhere in this review</span>}
          </button></li>;
        })}</ul>
    )}
  </div>;
}
