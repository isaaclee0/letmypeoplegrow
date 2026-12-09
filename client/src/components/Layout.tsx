import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { parseInstant } from '../utils/churchTime';
import { useCheckIns } from '../contexts/CheckInsContext';
import { useWebSocket } from '../contexts/WebSocketContext';
import { usePWAUpdate } from '../contexts/PWAUpdateContext';
import { getFormattedVersion } from '../utils/version';
import { aiAPI, gatheringsAPI, notificationsAPI } from '../services/api';
import ChurchSwitcher from './ChurchSwitcher';
import logger from '../utils/logger';
import { formatDistanceToNow } from 'date-fns';
import {
  Bars3Icon,
  BellIcon,
  ChartBarIcon,
  ClipboardDocumentListIcon,
  HomeIcon,
  UserCircleIcon,
  UserGroupIcon,
  UsersIcon,
  XMarkIcon,
  PencilIcon,
  ArrowRightOnRectangleIcon,
  ArrowPathIcon,
  SparklesIcon,
  ClipboardDocumentCheckIcon,
} from '@heroicons/react/24/outline';

interface NotificationItem {
  id: number;
  title: string;
  message: string;
  notification_type: string;
  is_read: number;
  reference_type: string | null;
  reference_id: number | null;
  created_at: string;
}

const Layout: React.FC = () => {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [checkInsAvailable, setCheckInsAvailable] = useState(false);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const { user, logout, updateUser } = useAuth();
  const checkInsCtx = useCheckIns();
  const { isOfflineMode, connectionStatus } = useWebSocket();
  const { updateAvailable, performUpdate } = usePWAUpdate();
  const isOffline = isOfflineMode || connectionStatus === 'offline';
  const location = useLocation();
  const navigate = useNavigate();
  const inviteHintKey = `invite_hint:${user?.church_id}:${user?.id}`;
  const [inviteHint, setInviteHint] = useState(false);
  useEffect(() => {
    setInviteHint(user?.role === 'admin' && localStorage.getItem(inviteHintKey) === 'show');
  }, [inviteHintKey, user?.role, location.state]);
  const dismissInviteHint = () => {
    localStorage.removeItem(inviteHintKey);
    setInviteHint(false);
  };
  const notificationsRef = useRef<HTMLDivElement>(null);

  // Load AI configuration status
  useEffect(() => {
    // Load from cache immediately
    const cached = localStorage.getItem('ai_configured');
    if (cached !== null) {
      setAiConfigured(cached === 'true');
    }

    const fetchAiStatus = async () => {
      try {
        const response = await aiAPI.getStatus();
        const configured = response.data.configured === true;
        setAiConfigured(configured);
        localStorage.setItem('ai_configured', configured.toString());
      } catch (error) {
        logger.error('Failed to fetch AI status:', error);
        setAiConfigured(false);
        localStorage.setItem('ai_configured', 'false');
      }
    };

    fetchAiStatus();
  }, []);

  // Load check-ins availability (any gathering has kiosk_enabled)
  useEffect(() => {
    const cached = localStorage.getItem('checkins_available');
    if (cached !== null) {
      setCheckInsAvailable(cached === 'true');
    }

    const fetchCheckInsStatus = async () => {
      try {
        const response = await gatheringsAPI.getAll();
        const gatherings = response.data.gatherings || [];
        const hasCheckIns = gatherings.some((g: any) => g.kioskEnabled || g.leaderCheckinEnabled);
        setCheckInsAvailable(hasCheckIns);
        localStorage.setItem('checkins_available', hasCheckIns.toString());
      } catch (error) {
        // Non-critical
      }
    };

    fetchCheckInsStatus();
  }, []);

  // Close notifications when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (notificationsRef.current && !notificationsRef.current.contains(event.target as Node)) {
        setShowNotifications(false);
      }
    };

    if (showNotifications) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [showNotifications]);

  // Fetch actual notifications when the dropdown is opened
  useEffect(() => {
    if (!showNotifications) return;

    let cancelled = false;
    const fetchNotifications = async () => {
      setNotificationsLoading(true);
      try {
        const response = await notificationsAPI.getAll({ limit: 10 });
        if (!cancelled) {
          setNotifications(response.data.notifications || []);
        }
      } catch (error) {
        logger.error('Failed to fetch notifications:', error);
      } finally {
        if (!cancelled) setNotificationsLoading(false);
      }
    };

    fetchNotifications();
    return () => { cancelled = true; };
  }, [showNotifications]);

  const handleNotificationClick = async (notification: NotificationItem) => {
    if (notification.is_read) return;

    setNotifications(prev => prev.map(n => n.id === notification.id ? { ...n, is_read: 1 } : n));
    updateUser({ unreadNotifications: Math.max(0, (user?.unreadNotifications || 1) - 1) });

    try {
      await notificationsAPI.markAsRead(notification.id);
    } catch (error) {
      logger.error('Failed to mark notification as read:', error);
    }
  };

  const navigation = user?.role === 'attendance_taker' ? [
    { name: 'Attendance', href: '/app/attendance', icon: ClipboardDocumentListIcon },
    ...(checkInsAvailable ? [
      { name: 'Check-ins', href: '/app/checkins', icon: ClipboardDocumentCheckIcon }
    ] : []),
    { name: 'My Info', href: '/app/profile', icon: UserCircleIcon },
  ] : [
    { name: 'Attendance', href: '/app/attendance', icon: ClipboardDocumentListIcon },
    { name: 'People', href: '/app/people', icon: UsersIcon },
    { name: 'Gatherings', href: '/app/gatherings', icon: UserGroupIcon },
    ...(user?.role === 'admin' || user?.role === 'coordinator' ? [
      { name: 'Users', href: '/app/users', icon: UserCircleIcon }
    ] : []),
    { name: 'Reports', href: '/app/reports', icon: ChartBarIcon },
    ...(aiConfigured && user?.role === 'admin' ? [
      { name: 'AI Insights', href: '/app/ai-insights', icon: SparklesIcon }
    ] : []),
    ...(checkInsAvailable ? [
      { name: 'Check-ins', href: '/app/checkins', icon: ClipboardDocumentCheckIcon }
    ] : []),
    { name: 'Settings', href: '/app/settings', icon: PencilIcon },
  ];
  const onMyInfoTab = location.pathname === '/app/settings' && new URLSearchParams(location.search).get('tab') === 'myinfo';
  const isCurrentNavLink = (href: string) => location.pathname === href || (href === '/app/profile' && onMyInfoTab);

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };


  // Check-in locked mode: hide sidebar and top bar entirely
  // Uses fixed positioning to prevent iOS Safari from scrolling the body when inputs are focused
  if (location.pathname === '/app/onboarding') {
    return <div className="min-h-screen bg-gradient-to-br from-primary-50 to-secondary-50 dark:from-gray-900 dark:to-gray-900">
      <header className="mx-auto flex max-w-3xl items-center justify-between px-4 pt-6 sm:px-6"><img src="/logo.svg" alt="Let My People Grow" className="h-10 w-auto" /><button type="button" onClick={handleLogout} className="text-sm text-gray-600 underline dark:text-gray-300">Sign out</button></header>
      <Outlet />
    </div>;
  }

  if (checkInsCtx.isLocked) {
    return (
      <div className="fixed inset-0 bg-gradient-to-br from-primary-50 to-secondary-50 dark:from-gray-900 dark:to-gray-900 overflow-hidden">
        <main className="h-full overflow-y-auto overscroll-none focus:outline-none">
          <div className="py-6">
            <div className="max-w-7xl mx-auto px-2 sm:px-6 md:px-8">
              <Outlet />
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="h-screen bg-gradient-to-br from-primary-50 to-secondary-50 dark:from-gray-900 dark:to-gray-900">
      {/* Update notification bar removed with migrations */}

      <div className="flex overflow-hidden h-full">
        {/* Mobile sidebar */}
      <div className={`fixed inset-0 flex z-40 lg:hidden ${sidebarOpen ? '' : 'hidden'}`}>
        <div className="fixed inset-0 bg-primary-900/75" onClick={() => setSidebarOpen(false)} />
        <div className="relative flex-1 flex flex-col max-w-xs w-full bg-primary-500 dark:bg-gray-800">
          <div className="absolute top-0 right-0 -mr-12 pt-2">
            <button
              className="ml-1 flex items-center justify-center h-10 w-10 rounded-full focus:outline-none focus:ring-2 focus:ring-inset focus:ring-secondary-300"
              onClick={() => setSidebarOpen(false)}
            >
              <XMarkIcon className="h-6 w-6 text-white" />
            </button>
          </div>
          <div className="flex-1 h-0 pt-5 pb-4 overflow-y-auto scrollbar-hide flex flex-col">
            {/* User Profile Section */}
            <div className="px-4 py-3 border-b border-primary-400 dark:border-gray-700">
              <div className="flex items-center">
                <UserCircleIcon className="h-10 w-10 text-white" />
                <div className="ml-3">
                  <p className="text-sm font-medium text-white">{user?.firstName} {user?.lastName}</p>
                  <p className="text-xs text-primary-200 capitalize">{user?.role?.replace('_', ' ')}</p>
                  <ChurchSwitcher textClassName="text-xs text-primary-200 mt-0.5" />
                </div>
              </div>
            </div>

            {/* Navigation */}
            <nav className="flex-1 px-2 space-y-1 mt-4">
              {navigation.map((item) => (
                <Link
                  key={item.name}
                  to={item.href}
                  aria-current={isCurrentNavLink(item.href) ? 'page' : undefined}
                  className={`${
                    isCurrentNavLink(item.href)
                      ? 'bg-secondary-500 text-white shadow-md'
                      : 'text-white hover:bg-primary-600 dark:hover:bg-gray-700 hover:text-white'
                  } ${inviteHint && item.name === 'Users' ? 'ring-2 ring-yellow-300 bg-primary-700' : ''} group flex items-center px-2 py-2 text-base font-medium rounded-md transition-colors duration-200`}
                  onClick={() => { setSidebarOpen(false); if (item.name === 'Users') dismissInviteHint(); }}
                >
                  <item.icon className="mr-4 h-6 w-6" />
                  {item.name}
                </Link>
              ))}
            </nav>

            {/* Actions */}
            <div className="px-2 space-y-1 mt-4">
              <button
                onClick={handleLogout}
                className="w-full text-white hover:bg-primary-600 dark:hover:bg-gray-700 hover:text-white group flex items-center px-2 py-2 text-base font-medium rounded-md transition-colors duration-200"
              >
                <ArrowRightOnRectangleIcon className="mr-4 h-6 w-6" />
                Logout
              </button>
            </div>

            {/* Logo at bottom */}
            <div className="shrink-0 flex flex-col items-center px-4 py-6">
              <img
                className="w-3/4 aspect-square object-contain mb-3"
                src="/logo-white-transparent.svg"
                alt="Let My People Grow"
              />
              <div className="text-center">
                <div className="text-white font-title font-bold text-[1.35rem] leading-tight tracking-tight">
                  LET MY PEOPLE
                </div>
                <div className="text-white font-title font-extrabold text-[2.88rem] leading-none tracking-[0.15em] pl-[0.15em] -mt-1.5">
                  GROW
                </div>
              </div>
              {/* Version and offline status */}
              <div className="mt-4 text-center">
                <span className="text-white text-xs opacity-60">{getFormattedVersion()}</span>
                {isOffline && (
                  <div className="mt-1.5 flex items-center justify-center space-x-1.5">
                    <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
                    <span className="text-amber-200 text-xs">Offline</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Desktop sidebar */}
      <div className="hidden lg:flex lg:shrink-0">
        <div className="flex flex-col w-64">
          <div className="flex flex-col h-0 flex-1 border-r border-primary-700 dark:border-gray-700 bg-primary-500 dark:bg-gray-800">
                        <div className="flex-1 flex flex-col pt-5 pb-4 overflow-y-auto scrollbar-hide">
              <nav className="flex-1 px-2 bg-primary-500 dark:bg-gray-800 space-y-1">
                {navigation.map((item) => (
                  <Link
                    key={item.name}
                    to={item.href}
                    aria-current={isCurrentNavLink(item.href) ? 'page' : undefined}
                    className={`${
                      isCurrentNavLink(item.href)
                        ? 'bg-secondary-500 text-white shadow-md'
                        : 'text-white hover:bg-primary-600 dark:hover:bg-gray-700 hover:text-white'
                    } ${inviteHint && item.name === 'Users' ? 'ring-2 ring-yellow-300 bg-primary-700' : ''} group flex items-center px-2 py-2 text-sm font-medium rounded-md transition-colors duration-200`}
                    onClick={() => { if (item.name === 'Users') dismissInviteHint(); }}
                  >
                    <item.icon className="mr-3 h-6 w-6" />
                    {item.name}
                  </Link>
                ))}
              </nav>
              {/* Actions - Desktop */}
              <div className="px-2 space-y-1 mt-2 hidden lg:block">
                <div className="px-2 pb-2">
                  <ChurchSwitcher textClassName="text-xs text-primary-100" />
                </div>
                <button
                  onClick={handleLogout}
                  className="w-full text-white hover:bg-primary-600 dark:hover:bg-gray-700 hover:text-white group flex items-center px-2 py-2 text-sm font-medium rounded-md transition-colors duration-200"
                >
                  <ArrowRightOnRectangleIcon className="mr-3 h-6 w-6" />
                  Logout
                </button>
              </div>
              {/* Logo at bottom */}
              <div className="shrink-0 flex flex-col items-center px-4 py-6">
                <img
                  className="w-3/4 aspect-square object-contain mb-3"
                  src="/logo-white-transparent.svg"
                  alt="Let My People Grow"
                />
                <div className="text-center">
                  <div className="text-white font-title font-bold text-lg leading-tight tracking-normal">
                    LET MY PEOPLE
                  </div>
                  <div className="text-white font-title font-extrabold text-[2.28rem] leading-tight tracking-[0.18em] pl-[0.18em] -mt-1">
                    GROW
                  </div>
                </div>
                {/* Version and offline status */}
                <div className="mt-4 text-center">
                  <span className="text-white text-xs opacity-60">{getFormattedVersion()}</span>
                  {isOffline && (
                    <div className="mt-1.5 flex items-center justify-center space-x-1.5">
                      <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
                      <span className="text-amber-200 text-xs">Offline</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Main content */}
      <div className="flex flex-col w-0 flex-1 overflow-hidden">
        {/* Top bar */}
        <div className="relative z-10 shrink-0 flex h-16 bg-white dark:bg-gray-800 shadow-lg">
          <button
            className="px-4 border-r border-primary-200 text-primary-600 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary-500 lg:hidden"
            onClick={() => setSidebarOpen(true)}
          >
            <Bars3Icon className="h-6 w-6" />
          </button>
          <div className="flex-1 px-4 flex justify-between">
            <div className="flex-1 flex">
              <div className="w-full flex lg:ml-0">
                <div className="relative w-full text-gray-400 focus-within:text-gray-600">
                  <div className="absolute inset-y-0 left-0 flex items-center">
                    <h2 className="text-lg font-bold text-primary-700 dark:text-primary-300 ml-2 font-title">
                      {navigation.find(item => item.href === location.pathname)?.name || 'Attendance'}
                    </h2>
                  </div>
                </div>
              </div>
            </div>
            <div className="ml-4 flex items-center lg:ml-6">

              {/* Notifications - show for all users, includes app updates */}
              <div className="relative" ref={notificationsRef}>
                <button 
                  onClick={() => setShowNotifications(!showNotifications)}
                  className="ml-2 bg-white dark:bg-gray-700 p-1 rounded-full text-primary-400 dark:text-primary-300 hover:text-primary-600 dark:hover:text-primary-200 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500 transition-colors duration-200"
                  title="Notifications"
                >
                  <BellIcon className="h-6 w-6" />
                  {/* Show notification badge if there are updates or user notifications */}
                  {(updateAvailable || (user?.unreadNotifications && user.unreadNotifications > 0)) && (
                    <span className="absolute -top-1 -right-1 h-3 w-3 bg-red-500 rounded-full animate-pulse"></span>
                  )}
                </button>

                {/* Notifications Dropdown */}
                {showNotifications && (
                  <div className="absolute right-0 mt-2 w-80 bg-white dark:bg-gray-800 rounded-lg shadow-lg border border-gray-200 dark:border-gray-700 z-50">
                    <div className="p-4">
                      <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-3">Notifications</h3>
                      
                      {/* App Update Notification */}
                      {updateAvailable && (
                        <div className="mb-4 p-3 bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800 rounded-lg">
                          <div className="flex items-start">
                            <ArrowPathIcon className="h-5 w-5 text-blue-600 mt-0.5 mr-3 shrink-0" />
                            <div className="flex-1">
                              <h4 className="text-sm font-medium text-blue-900 dark:text-blue-200">App Update Available</h4>
                              <p className="text-sm text-blue-700 dark:text-blue-300 mt-1">
                                A new version of the app is ready. Click to update now.
                              </p>
                              <button
                                onClick={() => {
                                  setShowNotifications(false);
                                  performUpdate();
                                }}
                                className="mt-2 inline-flex items-center px-3 py-1.5 border border-transparent text-xs font-medium rounded text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
                              >
                                <ArrowPathIcon className="h-3 w-3 mr-1" />
                                Update Now
                              </button>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Notifications list */}
                      <div className="max-h-80 overflow-y-auto scrollbar-thin -mx-1">
                        {notificationsLoading ? (
                          <div className="text-sm text-gray-500 dark:text-gray-400 px-1">Loading...</div>
                        ) : notifications.length > 0 ? (
                          <ul className="space-y-1">
                            {notifications.map(notification => (
                              <li key={notification.id}>
                                <button
                                  onClick={() => handleNotificationClick(notification)}
                                  className={`w-full text-left px-2 py-2 rounded-md transition-colors duration-150 ${
                                    notification.is_read
                                      ? 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                                      : 'bg-primary-50 dark:bg-primary-900/20 hover:bg-primary-100 dark:hover:bg-primary-900/30'
                                  }`}
                                >
                                  <div className="flex items-start">
                                    {!notification.is_read && (
                                      <span className="mt-1.5 mr-2 h-2 w-2 rounded-full bg-primary-500 shrink-0" />
                                    )}
                                    <div className={notification.is_read ? 'ml-4' : ''}>
                                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                        {notification.title}
                                      </p>
                                      <p className="text-sm text-gray-600 dark:text-gray-400 mt-0.5">
                                        {notification.message}
                                      </p>
                                      <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">
                                        {(() => {
                                          const createdAt = parseInstant(notification.created_at);
                                          return createdAt ? formatDistanceToNow(createdAt, { addSuffix: true }) : 'Time unavailable';
                                        })()}
                                      </p>
                                    </div>
                                  </div>
                                </button>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          !updateAvailable && (
                            <div className="text-sm text-gray-500 dark:text-gray-400 px-1">
                              No notifications.
                            </div>
                          )
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Profile dropdown removed on desktop (moved to sidebar) */}
            </div>
          </div>
        </div>

        {/* Page content */}
        <main className="flex-1 relative overflow-y-auto scrollbar-thin focus:outline-none">
          {inviteHint && <aside aria-label="Invite your team later" className="mx-4 mt-4 flex items-start justify-between gap-4 rounded-lg border border-primary-200 bg-primary-50 p-4 text-sm text-primary-900 dark:border-primary-700 dark:bg-gray-800 dark:text-primary-200">
            <p><span aria-hidden="true" className="mr-2 hidden lg:inline">←</span>You can invite your team in <Link to="/app/users" onClick={dismissInviteHint} className="font-semibold underline">Users</Link> whenever you're ready.</p>
            <button type="button" onClick={dismissInviteHint} aria-label="Dismiss invitation tip" className="shrink-0 underline">Got it</button>
          </aside>}
          <div className="py-6">
            <div className="max-w-7xl mx-auto px-2 sm:px-6 md:px-8">
              <Outlet />
            </div>
          </div>
        </main>
      </div>
      </div>

    </div>
  );
};

export default Layout; 
