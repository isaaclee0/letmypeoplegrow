import axios, { type AxiosResponse } from 'axios';
import type {
  SyncProvider,
  PeopleSyncBatch,
  PeopleSyncSourceState,
  ProviderSource,
  SourceSelection,
  PeopleType,
  ElvantoSyncBatchInput,
  ElvantoSyncBatchPatch,
  PeopleSyncSettings,
  PeopleSyncSettingsPatch,
  PeopleSyncAuthorityState,
  PeopleSyncReview,
  PeopleSyncCorrectionPreview,
  PeopleReviewToken,
  PeopleSyncApplyResult,
  PeopleSyncRun,
  PeopleSyncSelections,
  EstablishedLinkCorrection,
  HouseholdChoiceEdits,
  ExternalLinks,
  ElvantoStatus,
  ElvantoConnection,
  PlanningCenterStatus,
} from '../components/peopleSync/types';
import type {
  ImportSelection,
  PeopleImportApplyRequest,
  PeopleImportReview,
  PeopleImportSourcesResponse,
} from '../components/peopleImport/types';
import type { BadgeIconType } from '../components/icons/BadgeIcon';

export type MedicalNotesMinimumRole = 'admin' | 'coordinator' | 'attendance_taker';
export interface PlanningCenterMedicalNotesSettingsDto {
  enabled: boolean;
  minimumRole: MedicalNotesMinimumRole;
  gatheringTypeIds: number[];
  badgeIcon: BadgeIconType | null;
  badgeColor: string | null;
  lastRefreshedAt: string | null;
  lastRefreshResult: { updated: number; present: number; absent: number; clearedStale: number } | null;
}
export interface MedicalBadgeAppearance { icon: BadgeIconType; color: string; count: number }

export interface EngagementTierStyle {
  label: string;
  colour: string;
}

export interface ContextualEngagementSettingsDto {
  coreMinimum: number;
  casualMinimum: number;
  tiers: {
    core: EngagementTierStyle;
    casual: EngagementTierStyle;
    irregular: EngagementTierStyle;
  };
  calculationRulesVersion: number;
}

export type ContextualEngagementSettingsInput = Pick<
  ContextualEngagementSettingsDto,
  'coreMinimum' | 'casualMinimum' | 'tiers'
>;

export type ContextualDirectionStatus = 'up' | 'down' | 'steady' | 'unavailable';
export interface ContextualLongTermOverviewDto {
  schemaVersion: 4;
  churchId: string;
  gatheringTypeIds: number[];
  window: {
    completedWeekEnd: string;
    startDate: string;
    endDate: string;
    maximumWeeks: 52;
  };
  settings: ContextualEngagementSettingsDto;
  dataAvailability: {
    availableWeeks: number;
    firstSessionDate: string | null;
    lastSessionDate: string | null;
    validOpportunityWeeks: number;
    excludedWeeks: number;
    unclassifiedBecauseNoEvidence: number;
    standardGatherings: number;
    headcountGatherings: number;
  };
  direction: {
    comparisonWeeks: 12;
    previousAverage: number | null;
    recentAverage: number | null;
    percentChange: number | null;
    status: ContextualDirectionStatus;
    series: Array<{
      comparison?: Pick<ContextualLongTermOverviewDto['direction'], 'comparisonWeeks' | 'previousAverage' | 'recentAverage' | 'percentChange' | 'status'>;
      gatheringTypeId: number;
      name: string;
      attendanceType: 'standard' | 'headcount';
      buckets: Array<{
        index: number;
        startDate: string;
        endDate: string;
        heldSessions: number;
        averageAttendance: number | null;
        sessionsToken: string;
      }>;
    }>;
  };
  regularity: {
    population: number;
    tiers: Array<EngagementTierStyle & {
      tier: EngagementTierKey;
      count: number;
      rate: number;
      peopleToken: string;
    }>;
  } | null;
  increases?: ContextualLongTermOverviewDto['declines'];
  declines: {
    total: number;
    rows: Array<{
      individualId: number;
      firstName: string;
      lastName: string;
      baseline: { attendedWeeks: number; opportunityWeeks: number; rate: number };
      recent: { attendedWeeks: number; opportunityWeeks: number; rate: number };
      summary: string;
    }>;
    peopleToken: string;
  } | null;
}

export type EngagementTierKey = 'core' | 'casual' | 'irregular';
export interface ContextualRegularityDrilldownRow {
  rowType: 'contextual_regularity';
  individualId: number;
  firstName: string;
  lastName: string;
  familyId: number | null;
  tier: EngagementTierKey;
  rate: number;
  evidence: { attendedWeeks: number; opportunityWeeks: number };
}
export interface ContextualDeclineDrilldownRow {
  rowType: 'contextual_decline' | 'contextual_increase';
  individualId: number;
  firstName: string;
  lastName: string;
  familyId: number | null;
  baseline: { attendedWeeks: number; opportunityWeeks: number; rate: number };
  recent: { attendedWeeks: number; opportunityWeeks: number; rate: number };
  summary: string;
}
export type ContextualPeopleDrilldownRow =
  | ContextualRegularityDrilldownRow
  | ContextualDeclineDrilldownRow;
export interface EngagementSessionDrilldownRow {
  rowType: 'attendance_session';
  sessionId: number;
  sessionDate: string;
  gatheringTypeId: number;
  gatheringName: string;
  attendance: number;
  uniquePeople: number | null;
}
export interface EngagementDrilldownPage<Row> {
  rows: Row[];
  nextCursor: string | null;
}

// Shared by Planning Center and Elvanto reviewed applies. Keeping this
// provider-neutral prevents either endpoint from adapting identity IDs or
// quietly falling back to a provider-specific selection shape.
export interface PeopleSyncApplyRequest<Operation extends 'people_sync' | 'authority_switch' = 'people_sync'> {
  reviewToken: PeopleReviewToken<Operation>;
  selections?: PeopleSyncSelections;
  // Integration-wide Planning Center endpoints only: a setup review's
  // previews and apply must send it, or the apply fails as SYNC_PLAN_STALE.
  reviewTrigger?: 'setup_review';
}

// GET /integrations/planning-center/directory/search result row.
export interface PlanningCenterRemovalReview {
  id: string;
  listName: string;
  people: { individualId: number; name: string }[];
}

export interface PlanningCenterDirectoryPerson {
  externalPersonId: string;
  firstName: string | null;
  lastName: string | null;
  status: 'active' | 'inactive' | null;
  isChild: boolean | null;
  householdNames: string[];
  linkedIndividualId: number | null;
  linkedIndividualName: string | null;
  onEnabledList: boolean | null;
}

// Mirrors the server's SYNC_BATCH_PREPARED guidance so stale bookmarked
// review URLs fail before the client attempts any review or apply request.
export const PEOPLE_SYNC_BATCH_PREPARED_MESSAGE =
  'This batch is prepared for a different people source. Switch people management before reviewing or running it.';

// Use relative URL for API requests - this will work with any domain
const API_BASE_URL = process.env.REACT_APP_API_URL || '/api';

// Create axios instance
const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000, // Increased timeout for iOS Safari
  withCredentials: true, // Enable cookies to be sent with requests
  headers: {
    'Content-Type': 'application/json',
  },
});

// Track refresh state to prevent concurrent refreshes
let isRefreshingToken = false;
let failedQueue: Array<{
  resolve: (value?: any) => void;
  reject: (reason?: any) => void;
}> = [];

const processQueue = (error: any, token: string | null = null) => {
  failedQueue.forEach(({ resolve, reject }) => {
    if (error) {
      reject(error);
    } else {
      resolve(token);
    }
  });

  failedQueue = [];
};

// Request interceptor - cookies are automatically sent with withCredentials: true
api.interceptors.request.use(
  (config) => {
    // Cookies are automatically handled by the browser when withCredentials is true
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Response interceptor to handle token expiry and auto-refresh
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    
    // Handle network errors (server unavailable, no internet, etc.)
    if (!error.response && (error.code === 'NETWORK_ERROR' || error.message?.includes('fetch'))) {
      console.log('🌐 Network error detected - server may be unavailable');
      // Don't redirect to login for network errors - let components handle offline mode
      return Promise.reject({
        ...error,
        code: 'NETWORK_ERROR',
        isNetworkError: true
      });
    }
    
    // Handle 401 errors with token refresh
    if (error.response?.status === 401) {
      // A provider credential rejection is not an expired LMPG session.
      // Preserve the original typed error so the integration UI can direct
      // the admin to reconnect; refreshing/replaying would repeat a provider
      // fetch or apply and could replace this guidance with a login redirect.
      if (error.response?.data?.code === 'SYNC_SOURCE_AUTH') {
        return Promise.reject(error);
      }
      const originalRequest = error.config;
      const requestUrl = originalRequest.url;
      
      // Skip refresh for auth endpoints to prevent infinite loops. verify-code/
      // request-code are unauthenticated by design — a 401 there is "wrong
      // code", not "your session expired", so attempting a refresh just
      // replaces that error with a useless refresh-failure message.
      if (
        requestUrl.includes('/auth/refresh') ||
        requestUrl.includes('/auth/logout') ||
        requestUrl.includes('/auth/verify-code') ||
        requestUrl.includes('/auth/request-code')
      ) {
        console.log('🔒 Auth endpoint 401 - not attempting refresh:', requestUrl);
        return Promise.reject(error);
      }
      
      // Only log 401s for non-auth endpoints to reduce noise
      if (!requestUrl.includes('/auth/me')) {
        console.log('🔒 Authentication required for:', requestUrl);
      }
      
      // Prevent infinite loops by checking if this request is already a retry
      if (originalRequest._retry) {
        console.log('⚠️ Request already retried, not attempting refresh again');
        return Promise.reject(error);
      }
      
      // Attempt token refresh if not already refreshing
      if (!isRefreshingToken) {
        isRefreshingToken = true;
        console.log('🔄 Attempting token refresh...');
        
        try {
          const refreshResponse = await api.post('/auth/refresh');
          
          if (refreshResponse.status === 200) {
            console.log('✅ Token refresh successful');
            isRefreshingToken = false;
            processQueue(null, 'refreshed');
            
            // Mark request as retried and retry the original request
            originalRequest._retry = true;
            return api(originalRequest);
          }
        } catch (refreshError: any) {
          console.log('💥 Token refresh failed:', refreshError.response?.status || refreshError.message);
          isRefreshingToken = false;
          processQueue(refreshError, null);
          
          // Only redirect to login if it's an authentication error, not a network error
          if (refreshError.response?.status === 401 || refreshError.response?.status === 403) {
            localStorage.removeItem('user');
            if (window.location.pathname !== '/login') {
              console.log('➡️ Redirecting to login due to auth failure');
              window.location.href = '/login';
            }
          } else if (refreshError.isNetworkError) {
            console.log('🌐 Token refresh failed due to network error - staying offline');
            // Don't redirect to login for network errors
          } else {
            localStorage.removeItem('user');
            if (window.location.pathname !== '/login') {
              console.log('➡️ Redirecting to login due to unexpected error');
              window.location.href = '/login';
            }
          }
          return Promise.reject(refreshError);
        }
      } else {
        // If already refreshing, queue this request
        console.log('⏳ Token refresh in progress, queuing request');
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        }).then(() => {
          // Mark request as retried and retry the original request
          originalRequest._retry = true;
          return api(originalRequest);
        }).catch((err) => {
          return Promise.reject(err);
        });
      }
    }
    return Promise.reject(error);
  }
);

// Types
export interface User {
  id: number;
  email?: string;
  mobileNumber?: string;
  primaryContactMethod: 'email' | 'sms';
  role: 'admin' | 'coordinator' | 'attendance_taker';
  firstName: string;
  lastName: string;
  isChurchApproved?: boolean;
  isFirstLogin?: boolean;
  defaultGatheringId?: number;
  church_id?: string;
  churchName?: string;
  timezone: string;
  gatheringAssignments: GatheringType[];
  unreadNotifications?: number;
  hasSampleData?: boolean;
}

export interface ChurchLocationResult {
  name: string;
  admin1: string | null;
  country: string | null;
  countryCode: string | null;
  lat: number;
  lng: number;
  timezone: string | null;
  displayName: string;
  population?: number | null;
  source?: 'open-meteo' | 'geoapify';
}

export interface GuidedOnboardingState {
  step: 'gathering' | 'gathering-created' | 'people' | 'invite';
  provider?: 'elvanto' | 'planning_center' | null;
  mode?: 'sync' | 'import';
  peopleMethod?: 'person' | 'csv' | 'copy-paste';
  lastGatheringId?: number;
  inviteDeferred?: boolean;
}

export interface GuidedOnboardingStatus {
  version: number;
  required: boolean;
  state: GuidedOnboardingState;
  gatheringCount: number;
  standardGatheringCount: number;
  populatedFamilyCount: number;
  canFinish: boolean;
}

export interface GatheringType {
  syncSources?: import('../components/peopleSync/GatheringSourceBadge').GatheringSyncSource[];
  id: number;
  name: string;
  description?: string;
  dayOfWeek?: string;
  startTime?: string;
  frequency?: string;
  attendanceType: 'standard' | 'headcount';
  customSchedule?: {
    type: 'one_off' | 'recurring';
    startDate: string;
    endDate?: string;
    pattern?: {
      frequency: 'daily' | 'weekly' | 'biweekly' | 'monthly';
      interval: number;
      daysOfWeek?: string[];
      dayOfMonth?: number;
      customDates?: string[];
    };
  };
  endTime?: string;
  kioskEnabled?: boolean;
  leaderCheckinEnabled?: boolean;
  individualMode?: boolean;
  requiresBackgroundCheck?: boolean;
  kioskMessage?: string;
  isActive: boolean;
  memberCount?: number;
  createdAt?: string;
}

export interface Individual {
  id: number;
  firstName: string;
  lastName: string;
  peopleType: 'regular' | 'local_visitor' | 'traveller_visitor';
  isChild?: boolean;
  badgeText?: string | null;
  badgeColor?: string | null;
  badgeIcon?: string | null;
  familyId?: number;
  familyName?: string;
  familyNotes?: string | null;
  present?: boolean;
  isSaving?: boolean;
  // Same underlying value, from two different backend routes/response shapes:
  // People-page endpoint (Task 9) vs. attendance `/full` endpoint (Task 10).
  pcoBackgroundCheckCleared?: boolean | null;
  backgroundCheckCleared?: boolean | null;
  hasMedicalNotes?: boolean;
  // Provider-neutral people-sync fields (Task 17) -- already attached by
  // server/routes/individuals.js and server/routes/families.js to every
  // individual/family DTO. Optional/additive so existing callers that don't
  // know about these fields keep compiling unchanged.
  externalLinks?: ExternalLinks;
  managedBy?: SyncProvider | null;
}

export interface Visitor {
  firstName?: string;
  lastName?: string;
  currentPeopleType?: 'regular' | 'local_visitor' | 'traveller_visitor';
  id?: number;
  individualId?: number;
  name: string;
  visitorType: 'potential_regular' | 'temporary_other';
  visitorFamilyGroup?: string;
  notes?: string;
  lastAttended?: string;
  familyId?: number;
  familyName?: string;
  isChild?: boolean;
  badgeText?: string | null;
  badgeColor?: string | null;
  badgeIcon?: string | null;
  backgroundCheckCleared?: boolean | null;
  hasMedicalNotes?: boolean;
}

export interface AttendanceData {
  attendanceList: Individual[];
  visitors: Visitor[];
}

export interface VisitorDetailsInput {
  revision?: string;
  familyName: string;
  notes: string;
  peopleType: 'local_visitor' | 'traveller_visitor';
  people: Array<{ id?: number; firstName: string; lastName: string; isChild: boolean }>;
}

export interface VisitorDetails extends VisitorDetailsInput {
  revision: string;
  familyEditable: boolean;
  notesEditable: boolean;
  people: Array<VisitorDetailsInput['people'][number] & { id: number; locked?: boolean }>;
}

export interface AddVisitorData {
  name?: string;
  visitorType?: string;
  visitorFamilyGroup?: string;
  familyName?: string;
  notes?: string;
  people?: Array<{
    firstName: string;
    lastName: string;
    firstUnknown: boolean;
    lastUnknown: boolean;
    isChild: boolean;
  }>;
}

export interface OrganisationReferral {
  id: number;
  email: string;
  referrer_name: string;
  status: 'pre_approved' | 'registered' | 'expired' | 'failed' | 'sending';
  expires_at: string | null;
  delivery_failed: number;
}

export const referralsAPI = {
  list: () => api.get<{ referrals: OrganisationReferral[] }>('/auth/referrals'),
  send: (email: string) => api.post<{ message: string }>('/auth/referrals', { email }),
};

// Auth API
export const authAPI = {
  // Service status, including whether the server's dev-login bypass
  // (AUTH_DEV_BYPASS) is actually enabled — the login page uses this to
  // decide whether to advertise the dev@church.local / 000000 shortcut.
  getStatus: () =>
    api.get('/auth'),

  requestCode: (contact: string, churchId?: string) =>
    api.post('/auth/request-code', { contact, ...(churchId && { churchId }) }),

  verifyCode: (contact: string, code: string, churchId?: string) =>
    api.post('/auth/verify-code', { contact, code, ...(churchId && { churchId }) }),
    

  register: (data: {
    churchName?: string;
    email: string;
    firstName: string;
    lastName: string;
    role?: 'admin' | 'attendance_taker' | 'coordinator';
    locationName?: string;
    locationLat?: number;
    locationLng?: number;
    countryCode?: string;
  }) => 
    api.post('/auth/register', data),

  searchLocations: (q: string) =>
    api.get<{ results: ChurchLocationResult[] }>('/auth/location-search', { params: { q } }),
    
  getCurrentUser: () => 
    api.get('/auth/me'),
    
  refreshToken: () => {
    console.log('🔄 API: authAPI.refreshToken() called');
    console.log('🔧 RefreshToken call stack:', new Error().stack);
    console.log('🕒 Current time:', new Date().toISOString());
    
    const result = api.post('/auth/refresh');
    console.log('📤 API: Refresh token request sent');
    
    result.then(() => {
      console.log('✅ API: Refresh token request completed successfully');
    }).catch((error) => {
      console.log('💥 API: Refresh token request failed:', error);
    });
    
    return result;
  },
    
  logout: () => 
    api.post('/auth/logout'),
    
  clearExpiredToken: () =>
    api.post('/auth/clear-expired-token'),

  getMyChurches: () =>
    api.get('/auth/my-churches'),

  switchChurch: (targetChurchId: string) =>
    api.post('/auth/switch-church', { targetChurchId }),

  checkUsers: () =>
    api.get('/auth/check-users'),

  getServerTime: () =>
    api.get('/auth/server-time'),
};

// Gatherings API
export const gatheringsAPI = {
  getAll: () => 
    api.get('/gatherings'),

  claimEmptyRosterTip: (gatheringId: number) =>
    api.post<{ showTip: boolean }>(`/gatherings/${gatheringId}/empty-roster-tip`),

  deferRegularRoster: (gatheringId: number) =>
    api.put(`/gatherings/${gatheringId}/roster-deferral`),
    
  create: (data: {
    name: string;
    description?: string;
    dayOfWeek?: string;
    startTime?: string;
    endTime?: string;
    frequency?: string;
    attendanceType: 'standard' | 'headcount';
    customSchedule?: {
      type: 'one_off' | 'recurring';
      startDate: string;
      endDate?: string;
      pattern?: {
        frequency: 'daily' | 'weekly' | 'biweekly' | 'monthly';
        interval: number;
        daysOfWeek?: string[];
        dayOfMonth?: number;
        customDates?: string[];
      };
    };
    kioskEnabled?: boolean;
    leaderCheckinEnabled?: boolean;
    individualMode?: boolean;
    requiresBackgroundCheck?: boolean;
    setAsDefault?: boolean;
  }) =>
    api.post('/gatherings', data),

  update: (gatheringId: number, data: {
    name: string;
    description?: string;
    dayOfWeek?: string;
    startTime?: string;
    endTime?: string;
    frequency?: string;
    attendanceType: 'standard' | 'headcount';
    customSchedule?: {
      type: 'one_off' | 'recurring';
      startDate: string;
      endDate?: string;
      pattern?: {
        frequency: 'daily' | 'weekly' | 'biweekly' | 'monthly';
        interval: number;
        daysOfWeek?: string[];
        dayOfMonth?: number;
        customDates?: string[];
      };
    };
    kioskEnabled?: boolean;
    leaderCheckinEnabled?: boolean;
    individualMode?: boolean;
    requiresBackgroundCheck?: boolean;
  }) =>
    api.put(`/gatherings/${gatheringId}`, data),
    
  getMembers: (gatheringId: number) => 
    api.get(`/gatherings/${gatheringId}/members`),
    
  duplicate: (gatheringId: number, name: string) => 
    api.post(`/gatherings/${gatheringId}/duplicate`, { name }),
    
  delete: (gatheringId: number) => 
    api.delete(`/gatherings/${gatheringId}`),

  updateKioskSettings: (gatheringId: number, data: { endTime?: string; kioskMessage?: string }) =>
    api.patch(`/gatherings/${gatheringId}/kiosk-settings`, data),
};

export type AttendanceSessionStatus = 'open' | 'held' | 'cancelled';

export interface AttendanceSessionState {
  id: number;
  gatheringTypeId: number;
  sessionDate: string;
  status: AttendanceSessionStatus;
  rosterProvenanceVersion: number;
  cancelledAt: string | null;
  cancelledBy: number | null;
}

// Attendance API
export const attendanceAPI = {
  get: (gatheringTypeId: number, date: string) =>
    api.get(`/attendance/${gatheringTypeId}/${date}`),

  // Dates that already have a session for this gathering (e.g. imported history),
  // so the date picker can reach beyond its rolling schedule window.
  getSessionDates: (gatheringTypeId: number) =>
    api.get(`/attendance/${gatheringTypeId}/sessions/dates`),

  // OPTIMIZED: Get all attendance data in one call (replaces 5 separate calls)
  getFull: (gatheringTypeId: number, date: string) =>
    api.get(`/attendance/${gatheringTypeId}/${date}/full`),

  record: (gatheringTypeId: number, date: string, data: {
    attendanceRecords: Array<{ individualId: number; present: boolean }>;
    visitors: Visitor[];
  }) =>
    api.post(`/attendance/${gatheringTypeId}/${date}`, data),

  getRecentVisitors: (gatheringTypeId: number) =>
    api.get(`/attendance/${gatheringTypeId}/visitors/recent`),

  // Church-wide visitors (all gatherings, all time)
  getAllVisitors: () =>
    api.get('/attendance/visitors/all'),

  // Church-wide people (all gatherings, all time - including regular members).
  // Pass the currently selected gathering so the server can decide whether to
  // include backgroundCheckCleared (gated on that gathering's own flag).
  getAllPeople: (gatheringTypeId?: number) =>
    api.get('/attendance/people/all', { params: gatheringTypeId ? { gatheringTypeId } : {} }),
    
  addVisitor: (gatheringTypeId: number, date: string, visitor: AddVisitorData) => 
    api.post(`/attendance/${gatheringTypeId}/${date}/visitors`, visitor),
    
  getVisitorDetails: (gatheringId: number, date: string, visitorId: number) =>
    api.get<VisitorDetails>(`/attendance/${gatheringId}/${date}/visitors/${visitorId}`),

  updateVisitorDetails: (gatheringId: number, date: string, visitorId: number, details: VisitorDetailsInput) =>
    api.put<VisitorDetails>(`/attendance/${gatheringId}/${date}/visitors/${visitorId}`, details),

  createVisitorDetails: (gatheringId: number, date: string, details: VisitorDetailsInput) =>
    api.post<VisitorDetails>(`/attendance/${gatheringId}/${date}/visitor-details`, details),

  deleteVisitor: (gatheringTypeId: number, date: string, visitorId: number, deleteFamily: boolean = false) => 
    api.delete(`/attendance/${gatheringTypeId}/${date}/visitors/${visitorId}${deleteFamily ? '?deleteFamily=true' : ''}`),
    
  addRegularAttendee: (gatheringTypeId: number, date: string, people: Array<{
    firstName: string;
    lastName: string;
    firstUnknown: boolean;
    lastUnknown: boolean;
    isChild: boolean;
  }>) => 
    api.post(`/attendance/${gatheringTypeId}/${date}/regulars`, { people }),
    
  addVisitorFamilyToService: (gatheringTypeId: number, date: string, familyId: number) => 
    api.post(`/attendance/${gatheringTypeId}/${date}/visitor-family/${familyId}`),
    
  addIndividualToService: (gatheringTypeId: number, date: string, individualId: number) => 
    api.post(`/attendance/${gatheringTypeId}/${date}/individual/${individualId}`),

  // Headcount endpoints
  getHeadcount: (gatheringTypeId: number, date: string, mode: 'separate' | 'combined' | 'averaged' = 'separate') => 
    api.get(`/attendance/headcount/${gatheringTypeId}/${date}?mode=${mode}`),
    
  updateHeadcount: (gatheringTypeId: number, date: string, headcount: number, mode: 'separate' | 'combined' | 'averaged' = 'separate') => 
    api.post(`/attendance/headcount/update/${gatheringTypeId}/${date}`, { headcount, mode }),
    
  updateHeadcountMode: (gatheringTypeId: number, date: string, mode: 'separate' | 'combined' | 'averaged') => 
    api.put(`/attendance/headcount/mode/${gatheringTypeId}/${date}`, { mode }),
    
  updateUserHeadcount: (gatheringTypeId: number, date: string, targetUserId: number, headcount: number) =>
    api.post(`/attendance/headcount/update-user/${gatheringTypeId}/${date}/${targetUserId}`, { headcount }),

  toggleExcludeFromStats: (sessionId: number) =>
    api.patch(`/attendance/sessions/${sessionId}/exclude`),

  setSessionExclusion: (data: {
    gatheringTypeId: number;
    sessionDate: string;
    excluded: boolean;
  }) => api.put<{ excludedFromStats: boolean; sessionId: number }>('/attendance/sessions/exclusion', data),

  setSessionState: (data: {
    gatheringTypeId: number;
    sessionDate: string;
    status: AttendanceSessionStatus;
  }) => api.put<{ sessionState: AttendanceSessionState }>('/attendance/sessions/state', data),
};

// Kiosk API
export const kioskAPI = {
  getStatus: () =>
    api.get('/kiosk/status'),

  record: (gatheringTypeId: number, date: string, data: {
    individualIds: number[];
    action: 'checkin' | 'checkout';
    signerName?: string;
  }) =>
    api.post(`/kiosk/${gatheringTypeId}/${date}`, data),

  getHistory: (gatheringTypeId: number, limit?: number) =>
    api.get(`/kiosk/history/${gatheringTypeId}`, { params: { limit: limit || 20 } }),

  getHistoryDetail: (gatheringTypeId: number, date: string) =>
    api.get(`/kiosk/history/${gatheringTypeId}/${date}`),

  deleteSession: (gatheringTypeId: number, date: string) =>
    api.delete(`/kiosk/history/${gatheringTypeId}/${date}`),

  addPersonToGathering: (gatheringTypeId: number, individualId: number) =>
    api.post(`/kiosk/${gatheringTypeId}/roster/${individualId}`),
};

// Users API
export const usersAPI = {
  getAll: () => 
    api.get('/users'),
    
  getById: (id: number) => 
    api.get(`/users/${id}`),
    
  create: (data: {
    email?: string;
    mobileNumber?: string;
    primaryContactMethod: 'email' | 'sms';
    role: 'coordinator' | 'attendance_taker';
    firstName: string;
    lastName: string;
  }) => 
    api.post('/users', data),
    
  update: (id: number, data: any) => 
    api.put(`/users/${id}`, data),
    
  delete: (id: number) =>
    api.delete(`/users/${id}`),

  getGatheringAssignments: (userId: number) =>
    api.get(`/users/${userId}/gatherings`),
    
  assignGatherings: (userId: number, gatheringIds: number[]) => 
    api.post(`/users/${userId}/gatherings`, { gatheringIds }),
  
  updateMe: (data: {
    firstName?: string;
    lastName?: string;
    email?: string | null;
    mobileNumber?: string | null;
    primaryContactMethod?: 'email' | 'sms';
  }) => api.put('/users/me', data),
  
  // User preferences
  getPreferences: () => 
    api.get('/users/me/preferences'),
    
  savePreference: (key: string, value: any) => 
    api.post('/users/me/preferences', { key, value }),
    
  savePreferences: (preferences: Record<string, any>) => 
    api.post('/users/me/preferences/batch', { preferences }),
};

// Invitations API
export const invitationsAPI = {
  send: (data: {
    email?: string;
    mobileNumber?: string;
    primaryContactMethod: 'email' | 'sms';
    role: 'coordinator' | 'attendance_taker';
    firstName: string;
    lastName: string;
    gatheringIds?: number[];
  }) => 
    api.post('/invitations/send', data),
    
  getPending: () => 
    api.get('/invitations/pending'),
    
  resend: (id: number) => 
    api.post(`/invitations/resend/${id}`),
    
  cancel: (id: number) => 
    api.delete(`/invitations/${id}`),
    
  accept: (token: string) => 
    api.get(`/invitations/accept/${token}`),
    
  complete: (token: string, data: { gatheringAssignments?: number[] }) => 
    api.post(`/invitations/complete/${token}`, data),
};

// Families API
export const familiesAPI = {
  getAll: () => 
    api.get('/families'),
  getAllIncludingInactive: () => 
    api.get('/families/all'),
    
  create: (data: { familyName: string }) => 
    api.post('/families', data),
    
  update: (id: number, data: { familyName?: string; familyType?: 'regular' | 'local_visitor' | 'traveller_visitor' }) =>
    api.put(`/families/${id}`, data),
    
  delete: (id: number) =>
    api.delete(`/families/${id}`),
    
  createVisitorFamily: (data: {
    familyName: string;
    peopleType: 'regular' | 'local_visitor' | 'traveller_visitor';
    notes?: string;
    people: Array<{
      firstName: string;
      lastName: string;
      firstUnknown: boolean;
      lastUnknown: boolean;
      isChild: boolean;
    }>;
  }) => 
    api.post('/families/visitor', data),
    
  merge: (data: {
    keepFamilyId: number;
    mergeFamilyIds: number[];
    newFamilyName?: string;
    newFamilyType?: 'regular' | 'local_visitor' | 'traveller_visitor';
  }) => 
    api.post('/families/merge', data),
    
  mergeIndividuals: (data: {
    individualIds: number[];
    familyName: string;
    familyType?: 'regular' | 'local_visitor' | 'traveller_visitor';
    mergeAssignments?: boolean;
  }) =>
    api.post('/families/merge-individuals', data),

  getCaregivers: (familyId: number) =>
    api.get(`/families/${familyId}/caregivers`).then(r => r.data.caregivers),

  assignCaregiver: (familyId: number, payload: {
    caregiver_type: 'user' | 'contact';
    user_id?: number;
    contact_id?: number;
  }) => api.post(`/families/${familyId}/caregivers`, payload).then(r => r.data),

  removeCaregiver: (familyId: number, caregiverId: number) =>
    api.delete(`/families/${familyId}/caregivers/${caregiverId}`).then(r => r.data),
};

// Individuals API
export const individualsAPI = {
  getAll: () => 
    api.get('/individuals'),
    
  get: (id: number) => 
    api.get(`/individuals/${id}`),
    
  create: (data: {
    firstName: string;
    lastName: string;
    familyId?: number;
    isChild?: boolean;
    peopleType?: 'regular' | 'local_visitor' | 'traveller_visitor';
  }) => 
    api.post('/individuals', data),
    
  update: (id: number, data: {
    firstName: string;
    lastName: string;
    familyId?: number;
    peopleType?: 'regular' | 'local_visitor' | 'traveller_visitor';
    isChild?: boolean;
  }) => 
    api.put(`/individuals/${id}`, data),
    
  delete: (id: number) => 
    api.delete(`/individuals/${id}`),
  restore: (id: number, restoreAs?: 'local_visitor' | 'traveller_visitor') =>
    restoreAs ? api.post(`/individuals/${id}/restore`, { restoreAs }) : api.post(`/individuals/${id}/restore`),
  permanentDelete: (id: number) =>
    api.delete(`/individuals/${id}/permanent`),
    
  assignToGathering: (individualId: number, gatheringId: number) => 
    api.post(`/individuals/${individualId}/gatherings/${gatheringId}`),
    
  unassignFromGathering: (individualId: number, gatheringId: number) => 
    api.delete(`/individuals/${individualId}/gatherings/${gatheringId}`),
    
  deduplicate: (data: {
    keepId: number;
    deleteIds: number[];
    mergeAssignments?: boolean;
  }) => 
    api.post('/individuals/deduplicate', data),
    
  getAttendanceHistory: (id: number) => 
    api.get(`/individuals/${id}/attendance-history`),
    
  getArchived: () => 
    api.get('/individuals/archived'),
};

// Reports API
export const reportsAPI = {
  getDashboard: (params?: { gatheringTypeId?: number; startDate?: string; endDate?: string }) => 
    api.get('/reports/dashboard', { params }),
  
  exportData: (params?: { gatheringTypeIds?: number[]; startDate?: string; endDate?: string; format?: 'csv' | 'tsv' | 'xlsx' }) =>
    api.get('/reports/export', { params, responseType: 'blob' }),

  dismissAbsence: (data: { key: string; gatheringTypeIds: number[] }) =>
    api.post('/reports/dismiss-absence', data),

  getDismissals: (params: { gatheringTypeIds: number[] }) =>
    api.get('/reports/dismissals', { params }),

  getLongTermTrends: (gatheringTypeIds: number[]) =>
    api.get<ContextualLongTermOverviewDto>('/reports/engagement/overview', {
      params: {
        gatheringTypeIds: [...new Set(gatheringTypeIds)].sort((a, b) => a - b).join(','),
      },
    }),

  getEngagementPeople: (params: { segment: string; cursor?: string; limit?: number }) =>
    api.get<EngagementDrilldownPage<ContextualPeopleDrilldownRow>>(
      '/reports/engagement/people',
      { params },
    ),

  getEngagementSessions: (params: { series: string; cursor?: string; limit?: number }) =>
    api.get<EngagementDrilldownPage<EngagementSessionDrilldownRow>>(
      '/reports/engagement/sessions',
      { params },
    ),
};

// Notifications API
export const notificationsAPI = {
  getAll: (params?: { limit?: number; offset?: number }) => 
    api.get('/notifications', { params }),
    
  markAsRead: (id: number) => 
    api.put(`/notifications/${id}/read`),
};

// Onboarding API
export const onboardingAPI = {
  getStatus: () => 
    api.get('/onboarding/status'),

  startGuided: () => api.post<{ guided: GuidedOnboardingStatus }>('/onboarding/guided-start'),

  saveGuidedProgress: (state: GuidedOnboardingState, deferRosterGatheringIds?: number[]) =>
    api.put<{ guided: GuidedOnboardingStatus }>('/onboarding/guided-progress', { state, deferRosterGatheringIds }),
    
  getCountries: () =>
    api.get('/onboarding/countries'),
    
  saveChurchInfo: (data: {
    churchName: string;
    countryCode: string;
    timezone?: string;
    emailFromName?: string;
    emailFromAddress?: string;
    locationName?: string;
    locationLat?: number;
    locationLng?: number;
  }) => 
    api.post('/onboarding/church-info', data),
    
  createGathering: (data: {
    name: string;
    description?: string;
    dayOfWeek: string;
    startTime: string;
    frequency: string;
    groupByFamily?: boolean;
  }) => 
    api.post('/onboarding/gathering', data),
    
  deleteGathering: (gatheringId: number) => 
    api.delete(`/onboarding/gathering/${gatheringId}`),
    
  uploadCSV: (gatheringId: number, file: File) => {
    const formData = new FormData();
    formData.append('csvFile', file);
    return api.post(`/onboarding/upload-csv/${gatheringId}`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
  },
    
  importPasteData: (gatheringId: number, data: string) => 
    api.post(`/onboarding/import-paste/${gatheringId}`, { data }),
    
  complete: () => 
    api.post('/onboarding/complete'),
    
  downloadTemplate: () => 
    api.get('/onboarding/csv-template', { responseType: 'blob' }),
    
  saveProgress: (currentStep: number, data?: any) =>
    api.post('/onboarding/save-progress', { currentStep, data }),

  loadSampleData: () =>
    api.post('/onboarding/sample-data'),

  clearSampleData: () =>
    api.post('/onboarding/clear-sample-data'),
};

// CSV Import API
export const csvImportAPI = {
  upload: (gatheringId: number, file: File) => {
    const formData = new FormData();
    formData.append('csvFile', file);
    return api.post(`/csv-import/upload/${gatheringId}`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
  },
    
  copyPaste: (data: string, gatheringId?: number) => 
    api.post(`/csv-import/copy-paste${gatheringId ? `/${gatheringId}` : ''}`, { data }),
    
  downloadTemplate: () => 
    api.get('/csv-import/template', { responseType: 'blob' }),
    
  massAssign: (gatheringId: number, individualIds: number[]) => 
    api.post(`/csv-import/mass-assign/${gatheringId}`, { individualIds }),
    
  massRemove: (gatheringId: number, individualIds: number[]) => 
    api.delete(`/csv-import/mass-remove/${gatheringId}`, { data: { individualIds } }),
    
  massUpdateType: (individualIds: number[], isVisitor: boolean) => 
    api.put('/csv-import/mass-update-type', { individualIds, isVisitor }),
    
  massUpdatePeopleType: (individualIds: number[], peopleType: 'regular' | 'local_visitor' | 'traveller_visitor') => 
    api.put('/csv-import/mass-update-people-type', { individualIds, peopleType }),
    
  updateExisting: (data: string) => 
    api.post('/csv-import/update-existing', { data }),
};

export const notificationRulesAPI = {
  getAll: () => api.get('/notification-rules'),
  create: (data: any) => api.post('/notification-rules', data),
  update: (id: number, data: any) => api.put(`/notification-rules/${id}`, data),
  remove: (id: number) => api.delete(`/notification-rules/${id}`),
};

// Settings API
export const settingsAPI = {
  getAll: () => api.get('/settings'),
  getBadgeDefaults: () => api.get('/settings/badge-defaults'),
  updateEngagementSettings: (data: ContextualEngagementSettingsInput) =>
    api.put<{ settings: ContextualEngagementSettingsDto }>('/settings/engagement', data),
  // DISABLED: External data access feature is currently disabled
  // getDataAccess: () => api.get('/settings/data-access'),
  // updateDataAccess: (enabled: boolean) => api.put('/settings/data-access', { enabled }),
  // Elvanto configuration
  getElvantoConfig: () => api.get('/settings/elvanto-config'),
  updateElvantoConfig: (data: {
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
  }) => api.put('/settings/elvanto-config', data),
  // Location
  searchLocation: (q: string) => api.get<{ results: ChurchLocationResult[] }>('/settings/location-search', { params: { q } }),
  updateLocation: (data: { name: string; lat: number; lng: number }) => api.put<{
    message: string;
    location: { name: string; lat: number; lng: number; timezone: string };
  }>('/settings/location', data),
  updateChildFlairColor: (color: string) => api.put('/settings/child-flair-color', { color }),
  updateDefaultBadge: (data: { text?: string; color?: string }) => api.put('/settings/default-badge', data),
  // Weekly review
  getWeeklyReview: () => api.get('/settings/weekly-review'),
  updateWeeklyReview: (data: { enabled?: boolean; day?: string | null; includeInsight?: boolean; caregiverAbsenceThreshold?: number }) =>
    api.put('/settings/weekly-review', data),
  sendTestWeeklyReview: () => api.post('/settings/weekly-review/test'),
  sendTestCaregiverDigest: () => api.post('/settings/caregiver-digest/test'),
  getIntegrationSettings: () => api.get<{
    planningCenterMedicalNotes?: PlanningCenterMedicalNotesSettingsDto;
    [key: string]: unknown;
  }>('/settings/integrations'),
  updateIntegrationSettings: (data: {
    planningCenterSyncEnabled?: boolean;
    planningCenterTrackBackgroundChecks?: boolean;
    planningCenterMedicalNotes?: {
      enabled: boolean;
      minimumRole: MedicalNotesMinimumRole;
      gatheringTypeIds: number[];
      badgeIcon: BadgeIconType | null;
      badgeColor: string | null;
      adoptExistingAppearance: boolean;
    };
  }) => api.put('/settings/integrations', data),
  getMedicalBadgeAppearances: () => api.get<{ appearances: MedicalBadgeAppearance[] }>(
    '/settings/integrations/planning-center/medical-notes/badge-appearances'
  ),
  refreshMedicalNoteStatuses: () => api.post<PlanningCenterMedicalNotesSettingsDto['lastRefreshResult']>(
    '/settings/integrations/planning-center/medical-notes/refresh'
  ),
};

export interface PlanningCenterSyncBatchInput {
  sourceKind: 'planning_center_list';
  sourceExternalId: string;
  defaultPeopleType: 'regular' | 'local_visitor' | 'traveller_visitor';
  gatheringTypeId: number | null;
  gatheringAutoRemoveEnabled: boolean;
  scheduleEnabled: boolean;
  scheduleFrequency: 'daily' | 'weekly' | 'monthly';
  scheduleDay: number;
}

export type PlanningCenterSyncBatchPatch = Partial<PlanningCenterSyncBatchInput>;

// Integrations API
type PlanningCenterJob = { jobId: string };

async function planningCenterReviewRequest<T>(path: string, body?: unknown, force = false) {
  const config = { params: { background: 1, ...(force ? { refresh: 1 } : {}) }, timeout: 120000 };
  type ResponseBody = PlanningCenterJob | ({ success: true } & T);
  let response = body === undefined
    ? await api.get<ResponseBody>(path, config)
    : await api.post<ResponseBody>(path, body, config);

  if (response.status === 202) {
    const jobId = (response.data as PlanningCenterJob).jobId;
    if (!jobId) throw new Error('Planning Center did not return a sync job ID.');
    const statusPath = '/integrations/planning-center/sync/jobs/' + encodeURIComponent(jobId);
    let transientFailures = 0;
    do {
      const seconds = Number(response.headers?.['retry-after']);
      const delayMs = seconds > 0 && Number.isFinite(seconds) ? Math.min(seconds, 30) * 1000 : 4000;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      try {
        response = await api.get<ResponseBody>(statusPath);
        transientFailures = 0;
      } catch (error) {
        // Retry only the status read. In particular, never replay a signed apply.
        if (!axios.isAxiosError(error) || (error.response && ![502, 504].includes(error.response.status)) ||
            ++transientFailures > 2) throw error;
      }
    } while (response.status === 202);
  }
  return response as AxiosResponse<{ success: true } & T>;
}

export const integrationsAPI = {
  // Elvanto connection status/connect/disconnect use the encrypted,
  // church-scoped connection managed by the provider-neutral sync backend.
  getElvantoStatus: () => api.get<ElvantoStatus>('/integrations/elvanto/status'),
  connectElvanto: (apiKey: string) =>
    api.post<{ success: true; status: ElvantoConnection }>('/integrations/elvanto/connect', { apiKey }),
  disconnectElvanto: () => api.post<{ success: true; disconnected: boolean }>('/integrations/elvanto/disconnect'),
  // Gathering-only discovery/import. People and families always use reviewed
  // people-sync batches; there is no selected-ID blind import API.
  getElvantoGroups: (params?: { page?: number; per_page?: number; search?: string }) =>
    api.get('/integrations/elvanto/groups', { params }),
  getElvantoServices: (params?: { page?: number; per_page?: number }) =>
    api.get('/integrations/elvanto/services', { params }),
  checkGatheringDuplicates: (data: { groupIds?: string[]; serviceTypeIds?: string[] }) =>
    api.post('/integrations/elvanto/check-gathering-duplicates', data),
  importGatheringsFromElvanto: (data: { groupIds?: string[]; serviceTypeIds?: string[]; gatheringInfo?: Record<string, { name?: string; description?: string; dayOfWeek: string; startTime: string; frequency: string }>; nameOverrides?: Record<string, string> }) =>
    api.post('/integrations/elvanto/import-gatherings', data),

  // Planning Center integration - OAuth based
  getPlanningCenterStatus: () => api.get<PlanningCenterStatus>('/integrations/planning-center/status'),
  getPlanningCenterSyncStats: () => api.get('/integrations/planning-center/sync-stats'),
  authorizePlanningCenter: (returnTo?: string) =>
    api.get('/integrations/planning-center/authorize', { params: returnTo ? { returnTo } : {} }),
  disconnectPlanningCenter: () => api.post('/integrations/planning-center/disconnect'),
  // People sync (replaces the old browse/import flow)
  getPlanningCenterSyncBatches: () =>
    api.get<{ success: true; batches: PeopleSyncBatch[]; pendingRemoval?: PlanningCenterRemovalReview }>('/integrations/planning-center/sync-batches'),
  applyPlanningCenterRemoval: (reviewId: string, individualIds: number[]) =>
    api.post<{ archived: number }>('/integrations/planning-center/list-removal-review/apply', { reviewId, individualIds }),
  createPlanningCenterSyncBatch: (data: PlanningCenterSyncBatchInput) =>
    api.post<{ success: true; batch: PeopleSyncBatch }>('/integrations/planning-center/sync-batches', data, { timeout: 120000 }),
  updatePlanningCenterSyncBatch: (id: number, data: PlanningCenterSyncBatchPatch) =>
    api.put(`/integrations/planning-center/sync-batches/${id}`, data, { timeout: 120000 }),
  getPlanningCenterBatchRemovalImpact: (id: number) =>
    api.get<{ onlyOnThisList: number | null }>(`/integrations/planning-center/sync-batches/${id}/removal-impact`),
  deletePlanningCenterSyncBatch: (id: number) =>
    api.delete(`/integrations/planning-center/sync-batches/${id}`),
  getPlanningCenterSyncPlan: () =>
    planningCenterReviewRequest<PeopleSyncReview>('/integrations/planning-center/sync/plan'),
  previewPlanningCenterSyncLinkCorrections: (
    data: {
      baseReviewToken: PeopleReviewToken<'people_sync'>;
      linkCorrections: Record<string, EstablishedLinkCorrection>;
      reviewTrigger?: 'setup_review';
    },
  ) => planningCenterReviewRequest<PeopleSyncCorrectionPreview>('/integrations/planning-center/sync/preview-link-corrections', data),
  previewPlanningCenterSyncHouseholdChoices: (
    data: {
      baseReviewToken: PeopleReviewToken<'people_sync'>;
      householdChoices: HouseholdChoiceEdits;
      reviewTrigger?: 'setup_review';
    },
  ) => planningCenterReviewRequest<PeopleSyncCorrectionPreview>('/integrations/planning-center/sync/preview-household-choices', data),
  // Standalone "finish setting up" review: the integration-wide plan plus a
  // decision step for every regular not found in Planning Center. Polled
  // like the ordinary background review (202 + jobId).
  startPlanningCenterSetupReview: () =>
    planningCenterReviewRequest<PeopleSyncReview>('/integrations/planning-center/setup-review', {}),
  searchPlanningCenterDirectory: (q: string) =>
    api.get<{ results: PlanningCenterDirectoryPerson[]; fetchedAt: string | null }>(
      '/integrations/planning-center/directory/search', { params: { q } }),
  refreshPlanningCenterDirectory: () =>
    api.post<{ count: number; fetchedAt: string }>('/integrations/planning-center/directory/refresh', undefined, { timeout: 120000 }),
  linkPlanningCenterPerson: (individualId: number, externalPersonId: string) =>
    api.post<{ linked: true }>('/integrations/planning-center/links', { individualId, externalPersonId }),
  applyPlanningCenterSync: (data: PeopleSyncApplyRequest<'people_sync'>) =>
    planningCenterReviewRequest<PeopleSyncApplyResult>('/integrations/planning-center/sync/apply', data),
  getPlanningCenterBatchPlan: (id: number, opts?: { force?: boolean }) =>
    planningCenterReviewRequest<PeopleSyncReview>(`/integrations/planning-center/sync-batches/${id}/plan`, undefined, opts?.force),
  previewPlanningCenterLinkCorrections: (
    id: number,
    data: { baseReviewToken: PeopleReviewToken<'people_sync'>; linkCorrections: Record<string, EstablishedLinkCorrection> },
  ) => planningCenterReviewRequest<PeopleSyncCorrectionPreview>(`/integrations/planning-center/sync-batches/${id}/preview-link-corrections`, data),
  previewPlanningCenterHouseholdChoices: (
    id: number,
    data: { baseReviewToken: PeopleReviewToken<'people_sync'>; householdChoices: HouseholdChoiceEdits },
  ) => planningCenterReviewRequest<PeopleSyncCorrectionPreview>(`/integrations/planning-center/sync-batches/${id}/preview-household-choices`, data),
  applyPlanningCenterBatch: (id: number, data: PeopleSyncApplyRequest<'people_sync'>) =>
    planningCenterReviewRequest<PeopleSyncApplyResult>(`/integrations/planning-center/sync-batches/${id}/apply`, data),
  // Check-in attendance import (events discovery + preview + execute)
  getCheckinEvents: (params: { startDate?: string; endDate?: string; jobId?: string }) =>
    api.get('/integrations/planning-center/checkins/events', { params, timeout: 120000 }),
  getCheckinImportState: () =>
    api.get('/integrations/planning-center/checkin-import-state'),
  getCheckinAvailability: () =>
    api.get('/integrations/planning-center/checkins/availability'),
  previewCheckinImport: (body: {
    startDate?: string;
    endDate?: string;
    mappings: Array<{
      pcoEventId: string;
      target: 'existing' | 'new';
      gatheringTypeId?: number;
      newGatheringName?: string;
    }>;
  }) => api.post('/integrations/planning-center/import-checkins/preview', body, { timeout: 120000 }),
  executeCheckinImport: (body: {
    startDate?: string;
    endDate?: string;
    jobId?: string;
    mappings: Array<{
      pcoEventId: string;
      target: 'existing' | 'new';
      gatheringTypeId?: number;
      newGatheringName?: string;
      schedule?: { dayOfWeek: string | null; startTime: string | null; frequency: string | null; irregular: boolean };
      userAssignment?: { mode: 'none' | 'me' | 'copy'; sourceGatheringTypeId?: number };
    }>;
    assignToGatherings?: boolean;
    recencyWeeks?: number;
  }) => api.post('/integrations/planning-center/import-checkins/execute', body, { timeout: 120000 }),
};

// ─── Provider-neutral people-sync API (Task 17) ─────────────────────────────
//
// Church-wide settings, the authority-switch preview/apply/disable flow, and
// the merged recent-runs feed -- identical for planning_center and elvanto.
// Backed by server/routes/integrations/peopleSync.js, mounted at
// /api/integrations/people-sync. NOTE: the preview/apply/disable routes are
// named `/people-authority/*`, not the more obvious `/authority/*` -- a
// Task-16 review fix worked around a churchIsolation.js `/auth` prefix-skip
// collision; see that route file's own header comment for the full story.
export const peopleSyncAPI = {
  getSettings: () =>
    api.get<{ success: true; settings: PeopleSyncSettings }>('/integrations/people-sync/settings'),

  updateSettings: (patch: PeopleSyncSettingsPatch) =>
    api.put<{ success: true; settings: PeopleSyncSettings }>('/integrations/people-sync/settings', patch),

  // Stages an authority switch to `provider` and returns a full
  // reconciliation review as if it were already authoritative. Forces a full
  // paginated roster fetch server-side, hence the long timeout (matches the
  // server's own route-level timeout budget -- see routeTimeout.js).
  previewAuthority: (provider: SyncProvider) =>
    api.post<{ success: true } & PeopleSyncReview>(
      '/integrations/people-sync/people-authority/preview',
      { provider },
      { timeout: 120000 },
    ),

  cancelAuthorityPreview: (provider: SyncProvider, authorityPreviewId: string) =>
    api.post<{ success: true; authority: PeopleSyncAuthorityState }>(
      '/integrations/people-sync/people-authority/cancel',
      { provider, authorityPreviewId },
      { timeout: 5000 },
    ),

  // `selections` defaults to {} to match applyReviewed's own server-side
  // default (every field is read defensively via asArray/asRecord there), so
  // an authority-switch apply with nothing left to review doesn't force
  // callers to pass an empty object explicitly.
  applyAuthority: (provider: SyncProvider, reviewToken: PeopleReviewToken<'authority_switch'>, selections: PeopleSyncSelections = {}) =>
    api.post<{ success: true } & PeopleSyncApplyResult>(
      '/integrations/people-sync/people-authority/apply',
      { provider, reviewToken, selections },
      { timeout: 120000 },
    ),

  disableAuthority: () =>
    api.post<{ success: true; authority: PeopleSyncAuthorityState }>(
      '/integrations/people-sync/people-authority/disable',
    ),

  getRuns: (limit?: number, provider?: SyncProvider) =>
    api.get<{ success: true; runs: PeopleSyncRun[] }>('/integrations/people-sync/runs', {
      params: { ...(limit ? { limit } : {}), ...(provider ? { provider } : {}) },
    }),

  // "Ask again" for a household or attendance-list difference an admin chose
  // to keep as LMPG has it. It returns as a normal decision on the next review.
  forgetReconciliationKeep: (provider: SyncProvider, keepId: number) =>
    api.delete<{ success: true }>(`/integrations/people-sync/reconciliation-keeps/${provider}/${keepId}`),

  listSources: (provider: SyncProvider) =>
    api.get<{ success: true; sources: ProviderSource[] }>(
      `/integrations/people-sync/providers/${provider}/sources`,
    ),

  saveSourceDraft: (provider: SyncProvider, batchId: number, selection: SourceSelection) =>
    api.put<{ success: true; batch: PeopleSyncSourceState }>(
      `/integrations/people-sync/providers/${provider}/sync-batches/${batchId}/source-draft`,
      selection,
    ),

  discardSourceDraft: (provider: SyncProvider, batchId: number) =>
    api.delete<{ success: true; batch: PeopleSyncSourceState }>(
      `/integrations/people-sync/providers/${provider}/sync-batches/${batchId}/source-draft`,
    ),
};

export const peopleImportAPI = {
  listSources: (provider: SyncProvider) =>
    api.get<PeopleImportSourcesResponse>(`/people-imports/${provider}/sources`),
  preview: (provider: SyncProvider, selection: ImportSelection) =>
    api.post<PeopleImportReview>(
      `/people-imports/${provider}/preview`,
      { selection },
      { timeout: 120000 },
    ),
  apply: (provider: SyncProvider, request: PeopleImportApplyRequest) =>
    api.post<PeopleSyncApplyResult>(
      `/people-imports/${provider}/apply`,
      request,
      { timeout: 120000 },
    ),
};

// ─── Elvanto-specific people-sync API (Task 17) ─────────────────────────────
//
// Metadata discovery for the batch filter picker (Task 19) and sync-batch
// CRUD/plan/apply/run-now -- provider-specific concerns that don't fit
// peopleSyncAPI above. Backed by server/routes/integrations/elvanto.js,
// mounted at /api/integrations/elvanto. ElvantoIntegrationPanel and onboarding
// both use these reviewed methods.
export const elvantoSyncAPI = {
  listBatches: () =>
    api.get<{ success: true; batches: PeopleSyncBatch[] }>('/integrations/elvanto/sync-batches'),

  createBatch: (data: ElvantoSyncBatchInput) =>
    api.post<{ success: true; batch: PeopleSyncBatch }>('/integrations/elvanto/sync-batches', data),

  updateBatch: (id: number, data: ElvantoSyncBatchPatch) =>
    api.put<{ success: true; batch: PeopleSyncBatch }>(`/integrations/elvanto/sync-batches/${id}`, data),

  deleteBatch: (id: number) =>
    api.delete<{ success: true }>(`/integrations/elvanto/sync-batches/${id}`),

  // Builds a full review (fetch -> match -> plan) for this one batch. Forces
  // a full paginated roster fetch server-side, hence the long timeout.
  getBatchPlan: (id: number) =>
    api.get<{ success: true } & PeopleSyncReview>(`/integrations/elvanto/sync-batches/${id}/plan`, {
      timeout: 120000,
    }),

  previewLinkCorrections: (
    id: number,
    data: { baseReviewToken: PeopleReviewToken<'people_sync'>; linkCorrections: Record<string, EstablishedLinkCorrection> },
  ) =>
    api.post<{ success: true } & PeopleSyncCorrectionPreview>(
      `/integrations/elvanto/sync-batches/${id}/preview-link-corrections`,
      data,
      { timeout: 120000 },
    ),

  // `selections` is optional here (mirroring applyAuthority's own default
  // above) since the server treats a missing/non-object `selections` the
  // same as `{}` (see elvanto.js's POST /sync-batches/:id/apply handler).
  applyBatch: (id: number, data: PeopleSyncApplyRequest<'people_sync'>) =>
    api.post<{ success: true } & PeopleSyncApplyResult>(
      `/integrations/elvanto/sync-batches/${id}/apply`,
      data,
      { timeout: 120000 },
    ),

  // Interactive "Run now" is an alias for building a review. Only the
  // scheduler may invoke the unattended apply path.
  runBatchNow: (id: number) =>
    api.post<{ success: true } & PeopleSyncReview>(
      `/integrations/elvanto/sync-batches/${id}/run-now`,
      undefined,
      { timeout: 120000 },
    ),
};

// AI Insights API
export const aiAPI = {
  getStatus: () => api.get('/ai/status'),
  configure: (data: { apiKey: string; provider: 'openai' | 'anthropic' | 'grok'; model?: string }) =>
    api.post('/ai/configure', data),
  disconnect: () => api.post('/ai/disconnect'),
  ask: (question: string, conversationId?: number | null) =>
    api.post('/ai/ask', { question, conversationId }, { timeout: 60000 }),

  // Weekly guidance
  getWeeklyGuidance: () => api.get('/ai/weekly-guidance'),
  distillWeeklyGuidance: (payload: { focus: string; gatheringNotes: { name: string; note: string }[]; avoid: string }) =>
    api.post('/ai/weekly-guidance/distill', payload),
  saveWeeklyGuidance: (payload: { guidance: string; inputs: { focus: string; gatheringNotes: { name: string; note: string }[]; avoid: string } }) =>
    api.post('/ai/weekly-guidance', payload),

  // Chat history
  getConversations: () => api.get('/ai/conversations'),
  createConversation: (title?: string) => api.post('/ai/conversations', { title }),
  getMessages: (conversationId: number) => api.get(`/ai/conversations/${conversationId}/messages`),
  saveMessage: (conversationId: number, role: string, content: string) =>
    api.post(`/ai/conversations/${conversationId}/messages`, { role, content }),
  updateConversationTitle: (conversationId: number, title: string) =>
    api.put(`/ai/conversations/${conversationId}/title`, { title }),
  deleteConversation: (conversationId: number) => api.delete(`/ai/conversations/${conversationId}`),
};

// Visitor Configuration API
export const visitorConfigAPI = {
  getConfig: () => api.get('/visitor-config'),
  updateConfig: (config: { localVisitorServiceLimit: number; travellerVisitorServiceLimit: number }) => 
    api.put('/visitor-config', config)
};

// Takeout API (data export + account deletion)
export const takeoutAPI = {
  exportData: () => api.get('/takeout/export', { responseType: 'blob', timeout: 120000 }),
  deleteChurch: (confirmChurchName: string) => api.post('/takeout/delete', { confirmChurchName }, { timeout: 120000 }),
};

export const contactsAPI = {
  getAll: () =>
    api.get('/contacts').then(r => r.data.contacts),

  create: (data: {
    first_name: string;
    last_name: string;
    email?: string;
    mobile_number?: string;
    primary_contact_method?: 'email' | 'sms';
    notes?: string;
  }) => api.post('/contacts', data).then(r => r.data.contact),

  update: (id: number, data: {
    first_name: string;
    last_name: string;
    email?: string;
    mobile_number?: string;
    primary_contact_method?: 'email' | 'sms';
    notes?: string;
  }) => api.put(`/contacts/${id}`, data).then(r => r.data.contact),

  delete: (id: number) =>
    api.delete(`/contacts/${id}`).then(r => r.data),

  getFamilies: (contactId: number) =>
    api.get(`/contacts/${contactId}/families`).then(r => r.data.families),

  assignFamily: (contactId: number, familyId: number) =>
    api.post(`/contacts/${contactId}/families/${familyId}`).then(r => r.data),

  unassignFamily: (contactId: number, familyId: number) =>
    api.delete(`/contacts/${contactId}/families/${familyId}`).then(r => r.data),

  convertToUser: (contactId: number, role: 'coordinator' | 'attendance_taker') =>
    api.post(`/contacts/${contactId}/convert-to-user`, { role }).then(r => r.data.user),
};

export default api;
