import { useState } from 'react';
import { integrationsAPI, type PlanningCenterRemovalReview } from '../../services/api';

export default function LastListRemovalReview({ review, reload }: { review: PlanningCenterRemovalReview; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function apply() {
    setSaving(true);
    try {
      await integrationsAPI.applyPlanningCenterRemoval(review.id, ids);
      setIds([]);
      setOpen(false);
      setError('');
      await reload();
    } catch {
      setError('Could not apply these archives. Review the current list and try again.');
      await reload();
    } finally {
      setSaving(false);
    }
  }
  return <section className="my-4 space-y-2 rounded border border-amber-300 p-3">
    <h4 className="font-medium">Review regulars after removing {review.listName}</h4>
    <p className="text-sm">{review.people.length} linked {review.people.length === 1 ? 'regular remains' : 'regulars remain'} active with no enabled list.</p>
    {open ? <>
      <fieldset disabled={saving} className="space-y-1">
        <legend>Select people to archive</legend>
        {review.people.map(person => <label key={person.individualId} className="block">
          <input type="checkbox" checked={ids.includes(person.individualId)} onChange={event => setIds(event.target.checked
            ? [...ids, person.individualId] : ids.filter(id => id !== person.individualId))} /> {person.name}
        </label>)}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="btn-primary" disabled={!ids.length || saving} onClick={() => void apply()}>Archive selected ({ids.length})</button>
      <button type="button" className="ml-3 underline" disabled={saving} onClick={() => { setOpen(false); setIds([]); }}>Leave for now</button>
    </> : <button type="button" className="underline" onClick={() => setOpen(true)}>Review people</button>}
  </section>;
}
