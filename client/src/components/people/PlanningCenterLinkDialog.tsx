import { useState } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { integrationsAPI, type PlanningCenterDirectoryPerson } from '../../services/api';
import PcoPersonPicker, { PcoListMembershipNotice } from '../peopleSync/PcoPersonPicker';
import { peopleSyncErrorMessage } from '../peopleSync/apiError';

interface Props {
  person: { id: number; firstName: string; lastName: string; peopleType: string };
  onClose: () => void;
  onLinked: () => void;
}

export default function PlanningCenterLinkDialog({ person, onClose, onLinked }: Props) {
  const [selected, setSelected] = useState<PlanningCenterDirectoryPerson | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function link() {
    if (!selected || saving) return;
    setSaving(true);
    setError('');
    try {
      await integrationsAPI.linkPlanningCenterPerson(person.id, selected.externalPersonId);
      onLinked();
    } catch (err) {
      setError(peopleSyncErrorMessage(err, 'Could not link this person. Please try again.'));
      setSaving(false);
    }
  }

  return (
    <Dialog open onClose={() => { if (!saving) onClose(); }} className="relative z-[10000]">
      <div className="fixed inset-0 bg-gray-900/50" aria-hidden="true" />
      <div className="fixed inset-0 flex items-center justify-center overflow-y-auto p-4">
        <DialogPanel className="max-h-full w-full max-w-lg space-y-4 overflow-y-auto rounded-lg bg-white p-5 shadow-xl dark:bg-gray-800">
          <DialogTitle className="text-lg font-semibold">Link {person.firstName} {person.lastName} to Planning Center</DialogTitle>
          <fieldset disabled={saving}>
            <PcoPersonPicker onSelect={target => { setSelected(target); setError(''); }} />
          </fieldset>
          {selected && (
            <div className="space-y-2">
              <p>Link to <strong>{[selected.firstName, selected.lastName].filter(Boolean).join(' ') || selected.externalPersonId}</strong> in Planning Center?</p>
              {person.peopleType !== 'regular' && selected.onEnabledList === false
                ? <p className="text-sm text-amber-800 dark:text-amber-200">This person is on none of your enabled lists. They will stay a visitor until you add them to a list in Planning Center and sync.</p>
                : <PcoListMembershipNotice person={selected} />}
            </div>
          )}
          {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="rounded-md border px-4 py-2 text-sm font-medium disabled:opacity-50" disabled={saving} onClick={onClose}>Cancel</button>
            <button type="button" className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50" disabled={!selected || saving} onClick={link}>
              {saving ? 'Linking…' : 'Link person'}
            </button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
