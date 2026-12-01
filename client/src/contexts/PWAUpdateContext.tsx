import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { register } from '../serviceWorker';

interface PWAUpdateContextType {
  updateAvailable: boolean;
  showUpdateNotification: boolean;
  dismissUpdateNotification: () => void;
  performUpdate: () => void;
}

const PWAUpdateContext = createContext<PWAUpdateContextType | undefined>(undefined);

export const usePWAUpdate = () => {
  const context = useContext(PWAUpdateContext);
  if (context === undefined) {
    throw new Error('usePWAUpdate must be used within a PWAUpdateProvider');
  }
  return context;
};

interface PWAUpdateProviderProps {
  children: ReactNode;
}

export const PWAUpdateProvider: React.FC<PWAUpdateProviderProps> = ({ children }) => {
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [dismissedWorker, setDismissedWorker] = useState<ServiceWorker | null>(null);

  useEffect(() => {
    // Skip service worker registration in development to avoid caching issues
    const isDevelopment = process.env.NODE_ENV === 'development' || 
                         window.location.hostname === 'localhost' ||
                         window.location.hostname.includes('127.0.0.1');
    
    // Check if we should disable service worker due to caching issues
    const disableServiceWorker = localStorage.getItem('disable-service-worker') === 'true';
    
    if (isDevelopment || disableServiceWorker) {
      console.log('🚫 Service worker registration disabled:', isDevelopment ? 'development mode' : 'manually disabled');
      
      // Clear any existing service workers in development
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistrations().then((registrations) => {
          registrations.forEach((registration) => {
            console.log('Unregistering service worker in development:', registration.scope);
            registration.unregister();
          });
        });
      }
      
      return;
    }
    
    return register({ onUpdate: setWaitingWorker });
  }, []);

  const performUpdate = () => {
    if (waitingWorker?.state === 'installed') {
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    } else {
      // Another window may have already activated the update.
      window.location.reload();
    }
  };

  return (
    <PWAUpdateContext.Provider value={{
      updateAvailable: Boolean(waitingWorker),
      showUpdateNotification: Boolean(waitingWorker && waitingWorker !== dismissedWorker),
      dismissUpdateNotification: () => setDismissedWorker(waitingWorker),
      performUpdate,
    }}>
      {children}
    </PWAUpdateContext.Provider>
  );
};
