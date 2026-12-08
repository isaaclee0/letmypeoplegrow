import { useEffect, useState } from 'react';
import { peopleSyncAPI } from '../../services/api';
import { useChurchTime } from '../../hooks/useChurchTime';
import type { PeopleSyncRun } from '../peopleSync/types';
import { formatSyncResultCount } from './syncResultLabels';

function lifecycleSummary({ status, counts }: PeopleSyncRun) {
  if (!counts || !['applied', 'review_required'].includes(status)) return null;
  const legacyReview = status === 'review_required' && counts.pendingArchives === undefined &&
    counts.pendingReactivations === undefined && ((counts.archive ?? 0) > 0 || (counts.reactivate ?? 0) > 0);
  if (legacyReview) {
    // Older previews and partially applied runs used the same status and keys.
    const recorded = [
      counts.archive ? `${counts.archive} archive${counts.archive === 1 ? '' : 's'}` : null,
      counts.reactivate ? `${counts.reactivate} reactivation${counts.reactivate === 1 ? '' : 's'}` : null,
    ].filter(Boolean).join(' · ');
    return `${recorded} recorded. This older run did not distinguish proposals from applied changes.`;
  }
  const totals = (['archive', 'reactivate', 'pendingArchives', 'pendingReactivations'] as const).flatMap(key => {
    const count = counts[key];
    if (typeof count !== 'number' || (key.startsWith('pending') && count === 0)) return [];
    return [formatSyncResultCount(key, count)];
  });
  return totals.length ? totals.join(' · ') : null;
}

export default function PlanningCenterRunHistory({ revision }: { revision: number }) {
  const { formatInstant } = useChurchTime();
  const [runs, setRuns] = useState<PeopleSyncRun[] | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setError(false);
    peopleSyncAPI.getRuns(10, 'planning_center').then(({ data }) => {
      if (current) setRuns(data.runs.filter(run => run.provider === 'planning_center'));
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [revision, retry]);

  return (
    <section aria-label="Recent Planning Center runs" className="space-y-2 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
      <h4 className="font-medium">Recent Planning Center runs</h4>
      {error ? <p className="text-sm">Could not load recent runs. <button type="button" className="underline" onClick={() => setRetry(value => value + 1)}>Try again</button></p>
        : runs === null ? <p className="text-sm text-gray-500">Loading runs…</p>
        : runs.length === 0 ? <p className="text-sm text-gray-500">No Planning Center sync runs yet.</p>
        : <ul className="divide-y divide-gray-200 dark:divide-gray-700">{runs.map(run => {
            const summary = lifecycleSummary(run);
            return <li key={run.id} className="py-2 text-sm">
              <p><time dateTime={run.startedAt}>{formatInstant(run.startedAt, { dateStyle: 'medium', timeStyle: 'short' })}</time>
                {' · '}<span className="capitalize">{run.status.replaceAll('_', ' ')}</span></p>
              {summary && <p className="text-gray-600 dark:text-gray-300">{summary}</p>}
              {run.errorMessage && <p className="text-red-700 dark:text-red-300">{run.errorMessage}</p>}
            </li>;
          })}</ul>}
    </section>
  );
}
