import React from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import { usePWAUpdate } from '../contexts/PWAUpdateContext';

const PWAUpdateNotification: React.FC = () => {
  const { showUpdateNotification, dismissUpdateNotification, performUpdate } = usePWAUpdate();
  if (!showUpdateNotification) return null;

  return (
    <div className="fixed top-0 left-0 right-0 z-[100] bg-blue-600 text-white shadow-lg">
      <div className="max-w-7xl mx-auto px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center">
            <ArrowPathIcon aria-hidden="true" className="h-5 w-5 shrink-0 mr-2" />
            <span role="status" className="text-sm font-medium">
              A new version is ready.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={dismissUpdateNotification} className="px-2 py-2 text-sm">
              Later
            </button>
            <button type="button" onClick={performUpdate}
              className="rounded-md bg-white px-4 py-2 text-sm font-semibold text-blue-700">
              Update now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PWAUpdateNotification;
