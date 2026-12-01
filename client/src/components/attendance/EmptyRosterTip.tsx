import { useEffect, useRef, useState } from 'react';
import { gatheringsAPI } from '../../services/api';

export default function EmptyRosterTip({ gatheringId, onAdd }: { gatheringId: number; onAdd: () => void }) {
  const [visible, setVisible] = useState(false);
  // Share the request when React re-runs the mount effect for the same gathering.
  const claim = useRef<ReturnType<typeof gatheringsAPI.claimEmptyRosterTip> | null>(null);
  useEffect(() => {
    let active = true;
    claim.current ??= gatheringsAPI.claimEmptyRosterTip(gatheringId);
    claim.current.then(({ data }) => {
      if (active) setVisible(data.showTip);
    }).catch(() => { /* Attendance stays usable if the tip is unavailable. */ });
    return () => { active = false; };
  }, [gatheringId]);

  if (!visible) return null;
  return <aside aria-label="Visitor attendance tip" className="rounded-lg border border-primary-200 bg-primary-50 p-4 text-sm text-primary-900 dark:border-primary-700 dark:bg-gray-800 dark:text-primary-200">
    <p>You can leave this list empty until someone visits. Use the <strong>+</strong> button to add a visitor and mark them present.</p>
    <div className="mt-3 flex items-center gap-4">
      <button type="button" className="font-semibold underline" onClick={() => { setVisible(false); onAdd(); }}>Add a visitor</button>
      <button type="button" className="underline" onClick={() => setVisible(false)}>Got it</button>
    </div>
  </aside>;
}
