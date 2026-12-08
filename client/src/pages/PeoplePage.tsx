import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { useSearchParams, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { individualsAPI, familiesAPI, gatheringsAPI, csvImportAPI, visitorConfigAPI, contactsAPI, usersAPI } from '../services/api';
import { useToast } from '../components/ToastContainer';
import ActionMenu from '../components/ActionMenu';
import MassEditModal from '../components/people/MassEditModal';
import ProviderManagedPeopleNote from '../components/people/ProviderManagedPeopleNote';
import FamilyEditorModal from '../components/people/FamilyEditorModal';
import AddPeopleModal from '../components/people/AddPeopleModal';
import PeopleImportDialog from '../components/peopleImport/PeopleImportDialog';
import MergeModal from '../components/people/MergeModal';
import NotesModal from '../components/people/NotesModal';
import AttendanceHistoryModal from '../components/people/AttendanceHistoryModal';
import PersonCard from '../components/people/PersonCard';
import PlanningCenterLinkDialog from '../components/people/PlanningCenterLinkDialog';
import { generateFamilyName } from '../utils/familyNameUtils';
import { authorityLabel, canAddRegulars, isAuthorityLocked } from '../utils/authorityLock';
import type { AuthorityProvider, ExternalLinks } from '../components/peopleSync/types';
import SampleDataBanner from '../components/SampleDataBanner';
import { validatePerson, validateMultiplePeople, sanitizeText } from '../utils/validationUtils';
import logger from '../utils/logger';
import { useBadgeSettings } from '../hooks/useBadgeSettings';
import BadgeIcon, { BadgeIconType } from '../components/icons/BadgeIcon';
import BackgroundCheckShield from '../components/icons/BackgroundCheckShield';
import { shouldShowBadgeFilters } from '../utils/badgeFilterVisibility';
import {
  createBadgeFilterKey,
  createMedicalBadgeFilterOption,
  getApplicableBadgeFilterKeys,
  matchesSelectedBadgeKeys,
  type BadgeFilterOption,
} from '../utils/badgeFilters';
import {
  UserGroupIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  TrashIcon,
  PencilIcon,
  LinkIcon,
  XMarkIcon,
  ArrowPathIcon,
  DocumentTextIcon,
  CalendarDaysIcon
} from '@heroicons/react/24/outline';
import { parseISO } from 'date-fns';

// Type definitions
interface Person {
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
  planningCenterId?: string;
  externalLinks?: ExternalLinks;
  pcoBackgroundCheckCleared?: boolean | null;
  hasMedicalNotes?: boolean;
  lastAttendanceDate?: string;
  createdAt?: string;
  gatheringAssignments?: Array<{
    id: number;
    name: string;
  }>;
}

interface Family {
  id: number;
  familyName: string;
  memberCount: number;
  familyType?: 'regular' | 'local_visitor' | 'traveller_visitor';
  lastAttended?: string;
  familyNotes?: string;
  planningCenterId?: string;
  externalLinks?: ExternalLinks;
  managedBy?: AuthorityProvider | null;
}

interface GatheringType {
  id: number;
  name: string;
  description?: string;
  dayOfWeek: string;
  startTime: string;
  frequency: string;
  attendanceType?: 'standard' | 'headcount';
  individualMode?: boolean;
}

interface FamilyCaregiver {
  id: number;
  caregiver_type: 'user' | 'contact';
  user_id?: number;
  contact_id?: number;
  first_name: string;
  last_name: string;
  email: string | null;
  mobile_number: string | null;
}

interface CaregiverSearchResult {
  type: 'user' | 'contact';
  id: number;
  first_name: string;
  last_name: string;
  email: string | null;
}

interface VisitorConfig {
  localVisitorServiceLimit: number;
  travellerVisitorServiceLimit: number;
}

export function matchesExternalSourceFilter(
  person: Pick<Person, 'externalLinks'>,
  authorityProvider: AuthorityProvider,
  filter: 'all' | 'linked' | 'unlinked',
): boolean {
  if (authorityProvider === 'none' || filter === 'all') {
    return true;
  }

  const isLinked = Boolean(person.externalLinks?.[authorityProvider]);
  return filter === 'linked' ? isLinked : !isLinked;
}

export function personAuthorityPermissions(
  externalLinks: ExternalLinks | undefined,
  authorityProvider: AuthorityProvider,
  peopleEditingLocked = true,
) {
  const locked = isAuthorityLocked(externalLinks, authorityProvider, peopleEditingLocked);
  return {
    locked,
    canOpenEditor: true,
    canEditManagedFields: !locked,
    canEditBadge: true,
    canEditGatherings: true,
    canArchive: !locked,
    canRestore: !locked,
    canDelete: !locked,
    canMerge: !locked,
  };
}

export function familyAuthorityPermissions(
  family: Pick<Family, 'externalLinks' | 'managedBy'>,
  authorityProvider: AuthorityProvider,
  peopleEditingLocked = true,
) {
  const locked = peopleEditingLocked && authorityProvider !== 'none'
    && (family.managedBy === authorityProvider || isAuthorityLocked(family.externalLinks, authorityProvider, peopleEditingLocked));
  return {
    locked,
    canManageFamily: !locked,
    canEditNotes: true,
  };
}

type AuthorityPersonCardProps = Omit<React.ComponentProps<typeof PersonCard>, 'planningCenterSyncIndicator' | 'needsWideLayout'> & {
  key?: React.Key;
};

function AuthorityPersonCard({ person, ...props }: AuthorityPersonCardProps) {
  return (
    <div className="relative">
      <PersonCard
        {...props}
        person={person}
        needsWideLayout={false}
        planningCenterSyncIndicator={false}
      />
    </div>
  );
}

const PeoplePage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();

  const { showSuccess } = useToast();
  const { user } = useAuth();
  const { badgeConfig, getBadgeInfo } = useBadgeSettings();
  const isAdmin = user?.role === 'admin';
  const canSeeBackgroundCheckStatus = isAdmin || user?.role === 'coordinator';
  const [people, setPeople] = useState<Person[]>([]);
  const [archivedPeople, setArchivedPeople] = useState<Person[]>([]);
  const [families, setFamilies] = useState<Family[]>([]);
  const [authorityProvider, setAuthorityProvider] = useState<AuthorityProvider>('none');
  const [peopleEditingLocked, setPeopleEditingLocked] = useState(true);
  const regularsAllowed = canAddRegulars(authorityProvider);
  const [peopleSyncEnabled, setPeopleSyncEnabled] = useState(true);
  const [providerNoticeAction, setProviderNoticeAction] = useState<'archive' | 'delete' | null>(null);
  const [linkTarget, setLinkTarget] = useState<Person | null>(null);
  const [planningCenterTrackBackgroundChecks, setPlanningCenterTrackBackgroundChecks] = useState(false);
  const [medicalNotesIndicator, setMedicalNotesIndicator] = useState<{ icon: BadgeIconType; color: string } | null>(null);
  const showBackgroundCheckStatus = canSeeBackgroundCheckStatus && planningCenterTrackBackgroundChecks;

  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedFamily, setSelectedFamily] = useState<number | null>(null);
  const [selectedGathering, setSelectedGathering] = useState<number | null>(null);
  const [ageFilter, setAgeFilter] = useState<'all' | 'adult' | 'child'>('all');
  const [selectedBadgeKeys, setSelectedBadgeKeys] = useState<string[]>([]);
  const [externalSourceFilter, setExternalSourceFilter] = useState<'all' | 'linked' | 'unlinked'>('all');
  // Removed selectedPerson state - no longer used
  // Removed showPersonDetails - not used anymore
  const [addMethod, setAddMethod] = useState<'person' | 'csv' | 'copy-paste'>('person');
  const [showAddModal, setShowAddModal] = useState(false);
  const [showPeopleImport, setShowPeopleImport] = useState(false);
  const [importInitialProvider, setImportInitialProvider] = useState<'planning_center' | null>(null);
  const [importInitialMode, setImportInitialMode] = useState<'import' | 'sync'>('import');

  useEffect(() => {
    if (isLoading || searchParams.get('import') !== 'planning_center' || searchParams.get('pco') !== 'connected') return;
    const requestedMode = searchParams.get('mode') === 'sync' ? 'sync' : 'import';
    if (isAdmin && (requestedMode === 'sync' || authorityProvider === 'none' || !peopleEditingLocked)) {
      setImportInitialProvider('planning_center');
      setImportInitialMode(requestedMode);
      setShowPeopleImport(true);
    }
    const remainingParams = new URLSearchParams(searchParams);
    remainingParams.delete('import');
    remainingParams.delete('pco');
    remainingParams.delete('mode');
    setSearchParams(remainingParams, { replace: true });
  }, [isLoading, searchParams, setSearchParams, isAdmin, authorityProvider, peopleEditingLocked]);
  // Removed old management modals
  const [selectedGatheringAssignments, setSelectedGatheringAssignments] = useState<{ [key: number]: boolean }>({});
  const [selectedPeopleType, setSelectedPeopleType] = useState<'regular' | 'local_visitor' | 'traveller_visitor'>('regular');
  
  // Mass family management state
  // removed: massEditData / setMassEditData
  
  // Merge functionality state
  const [showMergeModal, setShowMergeModal] = useState(false);
  const [mergeMode, setMergeMode] = useState<'individuals' | 'families' | 'deduplicate'>('individuals');

  // Removed AddPeopleForm state - moved to AddPeopleModal component

  const [uploadMode, setUploadMode] = useState<'new' | 'update'>('new');
  const [selectedPeople, setSelectedPeople] = useState<number[]>([]);
  const [gatheringTypes, setGatheringTypes] = useState<GatheringType[]>([]);

  // Caregiver chip state (Task 10)
  const [familyCaregivers, setFamilyCaregivers] = useState<Record<number, FamilyCaregiver[]>>({});
  const [caregiverPopoverFamilyId, setCaregiverPopoverFamilyId] = useState<number | null>(null);
  const [caregiverSearch, setCaregiverSearch] = useState('');

  // Bulk caregiver assign state (Task 11)
  const [showBulkCaregiverModal, setShowBulkCaregiverModal] = useState(false);
  const [bulkCaregiverSearch, setBulkCaregiverSearch] = useState('');
  const [bulkAssigning, setBulkAssigning] = useState(false);

  // Shared list of all users+contacts, loaded once when a caregiver modal opens
  const [allCaregiverOptions, setAllCaregiverOptions] = useState<CaregiverSearchResult[]>([]);
  const [caregiverOptionsLoading, setCaregiverOptionsLoading] = useState(false);

  const [selectedGatheringId, setSelectedGatheringId] = useState<number | null>(null);
  const savedScrollPositionRef = useRef<number | null>(null);
  // Removed individual person editor - using mass edit modal for all edits

  const [showMassEditModal, setShowMassEditModal] = useState(false);
  const [massEdit, setMassEdit] = useState<{
    familyInput: string;
    selectedFamilyId: number | null;
    newFamilyName: string;
    firstName: string;
    lastName: string;
    peopleType: '' | 'regular' | 'local_visitor' | 'traveller_visitor';
    isChild: '' | 'true' | 'false';
    badgeText: string;
    badgeColor: string;
    badgeIcon: string;
    assignments: { [key: number]: boolean };
    initialAssignments: { [key: number]: boolean };
    originalAssignments: { [key: number]: Set<number> };
    applyToWholeFamily: boolean;
  }>({ familyInput: '', selectedFamilyId: null, newFamilyName: '', firstName: '', lastName: '', peopleType: '', isChild: '', badgeText: '', badgeColor: '', badgeIcon: 'person', assignments: {}, initialAssignments: {}, originalAssignments: {}, applyToWholeFamily: false });
  
  // Add a separate state for the modal's selected count to avoid race conditions
  const [modalSelectedCount, setModalSelectedCount] = useState(0);

  const [showFamilyEditorModal, setShowFamilyEditorModal] = useState(false);
  const [familyEditor, setFamilyEditor] = useState<{
    familyId: number;
    familyName: string;
    familyType: 'regular' | 'local_visitor' | 'traveller_visitor';
    memberIds: number[];
    addMemberQuery: string;
  }>({ familyId: 0, familyName: '', familyType: 'regular', memberIds: [], addMemberQuery: '' });
  
  // Confirmation modal states
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showRemoveModal, setShowRemoveModal] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState<{
    personId: number | null;
    personName: string;
  }>({ personId: null, personName: '' });
  const [removeConfirmation, setRemoveConfirmation] = useState<{
    gatheringId: number | null;
    peopleCount: number;
  }>({ gatheringId: null, peopleCount: 0 });
  const [showPermanentDeleteModal, setShowPermanentDeleteModal] = useState(false);
  const [permanentDeleteTarget, setPermanentDeleteTarget] = useState<{
    personId: number | null;
    personName: string;
  }>({ personId: null, personName: '' });

  // Family modal state variables
  const [familyMembers, setFamilyMembers] = useState<Array<{firstName: string, lastName: string}>>([]);
  const [familyName, setFamilyName] = useState('');
  const [useSameSurname, setUseSameSurname] = useState(false);

  // UI state for visitor sections
  const [showArchivedVisitors, setShowArchivedVisitors] = useState(false);
  const [showArchivedPeople, setShowArchivedPeople] = useState(false);
  
  // Grouping and selection state
  const [groupByFamily, setGroupByFamily] = useState(true);
  
  // Notes modal state
  const [showNotesModal, setShowNotesModal] = useState(false);
  const [showAttendanceHistoryModal, setShowAttendanceHistoryModal] = useState(false);
  const [selectedFamilyForNotes, setSelectedFamilyForNotes] = useState<any>(null);

  // Visitor configuration state
  const [visitorConfig, setVisitorConfig] = useState({
    localVisitorServiceLimit: 6,
    travellerVisitorServiceLimit: 2
  });

  // Color palette for gatherings
  const gatheringColors = [
    'bg-blue-500',
    'bg-green-500', 
    'bg-purple-500',
    'bg-orange-500',
    'bg-pink-500',
    'bg-indigo-500',
    'bg-red-500',
    'bg-yellow-500',
    'bg-teal-500',
    'bg-cyan-500'
  ];

  // Helper function to analyze TSV data for potential duplicates

  // Helper function to analyze TSV data and determine what changes will be made

  // Helper function to get optimized display name
  const getPersonDisplayName = (person: Person, familyName?: string) => {
    // If person has a family and their last name matches the family surname, show only first name
    if (familyName && person.lastName) {
      // Extract surname from family name (format: "SURNAME, First and Second")
      const familySurname = familyName.split(',')[0]?.trim().toLowerCase();
      const personSurname = person.lastName.toLowerCase();
      
      if (familySurname === personSurname) {
        return person.firstName;
      }
    }
    
    // Default to full name
    return `${person.firstName} ${person.lastName}`;
  };

  // Helper function to get full display name (always shows surname)
  const getFullPersonDisplayName = (person: Person) => {
    return `${person.firstName} ${person.lastName}`;
  };

  // Get color for a gathering
  const getGatheringColor = (gatheringId: number) => {
    return gatheringColors[gatheringId % gatheringColors.length];
  };

  // Filter out headcount gatherings from gathering assignments (they don't need colored dots)
  const getStandardGatheringAssignments = (gatheringAssignments: Array<{id: number; name: string}> | undefined) => {
    if (!gatheringAssignments) return [];
    return gatheringAssignments.filter(gathering => {
      const gatheringType = gatheringTypes.find(gt => gt.id === gathering.id);
      return gatheringType?.attendanceType !== 'headcount';
    });
  };

  const getPersonBadgeKey = (person: Person): string | null => {
    const badge = getBadgeInfo(person);
    if (!badge) return null;

    return createBadgeFilterKey({
      text: badge.text,
      icon: badge.icon,
      backgroundColor: badge.styles.backgroundColor,
    });
  };

  const medicalBadgeOption = useMemo(
    () => createMedicalBadgeFilterOption(medicalNotesIndicator),
    [medicalNotesIndicator],
  );

  const getPersonBadgeKeys = (person: Person): string[] => getApplicableBadgeFilterKeys(
    getPersonBadgeKey(person),
    Boolean(person.hasMedicalNotes),
    medicalBadgeOption?.key || null,
  );

  const usedBadgeOptions = useMemo(() => {
    const options = new Map<string, BadgeFilterOption>();

    people.forEach((person) => {
      if (person.peopleType !== 'regular'
        || !matchesExternalSourceFilter(person, authorityProvider, externalSourceFilter)) {
        return;
      }

      const badge = getBadgeInfo(person);
      if (!badge) return;

      const option: BadgeFilterOption = {
        key: '',
        text: badge.text,
        icon: badge.icon,
        backgroundColor: badge.styles.backgroundColor,
        color: badge.styles.color,
        helperText: badge.text || (badge.icon ? `${badge.icon} badge` : 'Badge'),
      };
      option.key = createBadgeFilterKey(option);
      options.set(option.key, option);
    });

    if (medicalBadgeOption) options.set(medicalBadgeOption.key, medicalBadgeOption);

    return Array.from(options.values());
  }, [authorityProvider, badgeConfig, externalSourceFilter, medicalBadgeOption, people]);

  const usedBadgeKeysSignature = JSON.stringify(usedBadgeOptions.map((badge) => badge.key));
  const defaultChildBadgeKey = useMemo(() => {
    const badge = getBadgeInfo({ isChild: true });
    if (!badge) return null;

    return createBadgeFilterKey({
      text: badge.text,
      icon: badge.icon,
      backgroundColor: badge.styles.backgroundColor,
    });
  }, [badgeConfig]);
  const showBadgeFilters = shouldShowBadgeFilters(
    usedBadgeOptions.map((badge) => badge.key),
    defaultChildBadgeKey,
  );
  const selectedBadgeKeySet = useMemo(() => new Set(selectedBadgeKeys), [selectedBadgeKeys]);

  useEffect(() => {
    const availableKeys = new Set(usedBadgeOptions.map((badge) => badge.key));
    setSelectedBadgeKeys((current) => {
      const next = showBadgeFilters
        ? current.filter((key) => availableKeys.has(key))
        : [];
      return next.length === current.length ? current : next;
    });
  }, [showBadgeFilters, usedBadgeKeysSignature]);

  useEffect(() => {
    loadPeople();
    loadFamilies();
    loadGatheringTypes();
    loadArchivedPeople();
    loadVisitorConfig();
  }, []);

  useEffect(() => {
    const visibleIds = new Set(
      people
        .filter((person) => person.peopleType !== 'regular'
          || (matchesExternalSourceFilter(person, authorityProvider, externalSourceFilter)
            && matchesSelectedBadgeKeys(selectedBadgeKeySet, getPersonBadgeKeys(person))))
        .map((person) => person.id),
    );
    setSelectedPeople((current) => {
      const next = current.filter((id) => visibleIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [authorityProvider, badgeConfig, externalSourceFilter, medicalBadgeOption, people, selectedBadgeKeySet]);

  useEffect(() => {
    const requestedFilter = searchParams.get('externalSource');
    setExternalSourceFilter(
      requestedFilter === 'linked' || requestedFilter === 'unlinked' ? requestedFilter : 'all',
    );
  }, [searchParams]);

  // Handle URL parameters for navigation from AttendancePage
  useEffect(() => {
    const familyIdParam = searchParams.get('familyId');
    const searchParam = searchParams.get('search');
    
    if (familyIdParam) {
      const familyId = parseInt(familyIdParam, 10);
      if (!isNaN(familyId)) {
        setSelectedFamily(familyId);
        // Clear search when focusing on a specific family
        setSearchTerm('');
        // Scroll to the family after a brief delay to ensure rendering
        setTimeout(() => {
          const familyElement = document.querySelector(`[data-family-id="${familyId}"]`);
          if (familyElement) {
            familyElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
            // Add a highlight effect
            familyElement.classList.add('ring-2', 'ring-blue-500', 'ring-opacity-50');
            setTimeout(() => {
              familyElement.classList.remove('ring-2', 'ring-blue-500', 'ring-opacity-50');
            }, 3000);
          }
        }, 500);
      }
    } else if (searchParam) {
      // Set search term and clear family selection
      setSearchTerm(decodeURIComponent(searchParam));
      setSelectedFamily(null);
    }
  }, [searchParams, families, people]); // Include families and people to ensure data is loaded

  // Removed TSV analysis and modal tab slider effects - moved to AddPeopleModal component

  const loadPeople = async () => {
    try {
      setIsLoading(true);
      const response = await individualsAPI.getAll();
      setMedicalNotesIndicator(response.data.medicalNotesIndicator || null);
      const peopleData = response.data.people || [];
      // Deduplicate people by ID to ensure no duplicates are displayed
      const uniquePeople = Array.from(new Map(peopleData.map((person: Person) => [person.id, person])).values()) as Person[];
      // Check for potential duplicates by name (only log in development)
      if (process.env.NODE_ENV === 'development') {
        const nameMap = new Map<string, Person[]>();
        uniquePeople.forEach(person => {
          const key = `${person.firstName.toLowerCase()} ${person.lastName.toLowerCase()}`;
          if (!nameMap.has(key)) {
            nameMap.set(key, []);
          }
          nameMap.get(key)!.push(person);
        });
        const potentialDuplicates = Array.from(nameMap.entries()).filter(([name, persons]) => persons.length > 1);
        if (potentialDuplicates.length > 0) {
          logger.log('Potential duplicates found based on name:', potentialDuplicates);
        }
      }
      setPeople(uniquePeople);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to load people');
    } finally {
      setIsLoading(false);
    }
  };

  const loadFamilies = async () => {
    try {
      const response = await familiesAPI.getAll();
      const { peopleSyncPolicy } = response.data;
      setFamilies(response.data.families || []);
      setAuthorityProvider(peopleSyncPolicy.authorityProvider);
      setPeopleEditingLocked(peopleSyncPolicy.peopleEditingLocked !== false);
      setPeopleSyncEnabled(peopleSyncPolicy.syncEnabled !== false);
      setPlanningCenterTrackBackgroundChecks(!!response.data.planningCenterTrackBackgroundChecks);
    } catch (err: any) {
      setError('Failed to load families');
    }
  };

  const loadArchivedPeople = async () => {
    try {
      const response = await individualsAPI.getArchived();
      setArchivedPeople(response.data.people || []);
    } catch (err: any) {
      console.error('Failed to load archived people', err);
    }
  };

  const loadGatheringTypes = async () => {
    try {
      const response = await gatheringsAPI.getAll();
      setGatheringTypes(response.data.gatherings || []);
    } catch (err: any) {
      console.error('Failed to load gathering types:', err);
    }
  };



  const showDeleteConfirmation = (personId: number, personName: string) => {
    setDeleteConfirmation({ personId, personName });
    setShowDeleteModal(true);
  };

  const handleDeletePerson = async () => {
    if (!deleteConfirmation.personId) return;

    try {
      await individualsAPI.delete(deleteConfirmation.personId);
      
      // Reload people to get the updated list
      await loadPeople();
      showSuccess('Person deleted successfully');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to delete person');
    }
  };





  const handleMassRemove = async () => {
    if (!removeConfirmation.gatheringId) return;

    try {
      setIsLoading(true);
      setError('');
      
      const response = await csvImportAPI.massRemove(removeConfirmation.gatheringId, selectedPeople);
      
      showSuccess(`Mass removal completed! Removed: ${response.data.removed} people`);
      
      setSelectedPeople([]);
      await loadPeople();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to remove people from service');
    } finally {
      setIsLoading(false);
    }
  };

  const togglePersonSelection = (personId: number) => {
    setSelectedPeople(prev => 
      prev.includes(personId) 
        ? prev.filter(id => id !== personId)
        : [...prev, personId]
    );
  };

  const archivePerson = async (personId: number) => {
    try {
      setIsLoading(true);
      setError('');
      await individualsAPI.delete(personId); // soft delete (archive)
      await loadPeople();
      await loadArchivedPeople();
      showSuccess('Person archived');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to archive person');
    } finally {
      setIsLoading(false);
    }
  };

  const restorePerson = async (personId: number, restoreAs?: 'local_visitor' | 'traveller_visitor') => {
    try {
      setIsLoading(true);
      setError('');
      await (restoreAs ? individualsAPI.restore(personId, restoreAs) : individualsAPI.restore(personId));
      await loadPeople();
      await loadArchivedPeople();
      showSuccess('Person restored');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to restore person');
    } finally {
      setIsLoading(false);
    }
  };

  // Under Planning Center, restoring a linked person is blocked (they return via
  // their list at the next sync) and an unlinked archived regular can only come
  // back as a visitor.
  const restoreMenuItems = (person: Person) => {
    const icon = <ArrowPathIcon className="h-4 w-4" />;
    if (regularsAllowed) return [{ label: 'Restore', icon, onClick: () => restorePerson(person.id) }];
    if (person.externalLinks?.planning_center) return [];
    if (person.peopleType === 'regular') {
      return [{ label: 'Restore as visitor', icon, onClick: () => restorePerson(person.id, 'local_visitor') }];
    }
    return [{ label: 'Restore', icon, onClick: () => restorePerson(person.id) }];
  };

  const confirmPermanentDelete = (personId: number, personName: string) => {
    setPermanentDeleteTarget({ personId, personName });
    setShowPermanentDeleteModal(true);
  };

  const handlePermanentDelete = async () => {
    if (!permanentDeleteTarget.personId) return;
    try {
      setIsLoading(true);
      setError('');
      await individualsAPI.permanentDelete(permanentDeleteTarget.personId);
      await loadArchivedPeople();
      showSuccess('Person permanently deleted');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to permanently delete person');
    } finally {
      setIsLoading(false);
    }
  };

  // const selectAllPeople = () => {
  //   setSelectedPeople([...people.map(person => person.id)]);
  // };

  const clearSelection = () => {
    setSelectedPeople([]);
  };

  const selectAllPeople = () => {
    if (groupByFamily) {
      // Select all people in filtered groups
      const allPeopleInGroups = filteredGroupedPeople.reduce((acc: number[], group: any) => {
        return acc.concat(group.members.map((person: Person) => person.id));
      }, []);
      setSelectedPeople(allPeopleInGroups);
    } else {
      // Select all people in individual view
      const allPeopleIds = filteredIndividualPeople.map((person: Person) => person.id);
      setSelectedPeople(allPeopleIds);
    }
  };

  // Caregiver handlers
  const loadFamilyCaregivers = async (familyId: number) => {
    try {
      const caregivers = await familiesAPI.getCaregivers(familyId);
      setFamilyCaregivers(prev => ({ ...prev, [familyId]: caregivers }));
    } catch (err) {
      console.error('Failed to load family caregivers', err);
    }
  };

  const handleOpenCaregiverPopover = async (familyId: number) => {
    setCaregiverPopoverFamilyId(familyId);
    setCaregiverSearch('');
    loadCaregiverOptions();
    await loadFamilyCaregivers(familyId);
  };

  const handleRemoveCaregiver = async (familyId: number, caregiverId: number) => {
    try {
      await familiesAPI.removeCaregiver(familyId, caregiverId);
      await loadFamilyCaregivers(familyId);
    } catch (err) {
      console.error('Failed to remove caregiver', err);
    }
  };

  const loadCaregiverOptions = async () => {
    if (allCaregiverOptions.length > 0) return; // already loaded
    setCaregiverOptionsLoading(true);
    try {
      const [usersResp, allContacts] = await Promise.all([
        usersAPI.getAll(),
        contactsAPI.getAll(),
      ]);
      const allUsers = (usersResp as any).data?.users || [];
      const options: CaregiverSearchResult[] = [
        ...allUsers.map((u: any) => ({ type: 'user' as const, id: u.id, first_name: u.firstName, last_name: u.lastName, email: u.email })),
        ...allContacts.map((c: any) => ({ type: 'contact' as const, id: c.id, first_name: c.first_name, last_name: c.last_name, email: c.email })),
      ];
      setAllCaregiverOptions(options);
    } catch (err) {
      console.error('Failed to load caregiver options', err);
    } finally {
      setCaregiverOptionsLoading(false);
    }
  };

  const handleAddCaregiver = async (familyId: number, result: CaregiverSearchResult) => {
    try {
      await familiesAPI.assignCaregiver(familyId, {
        caregiver_type: result.type,
        user_id: result.type === 'user' ? result.id : undefined,
        contact_id: result.type === 'contact' ? result.id : undefined,
      });
      await loadFamilyCaregivers(familyId);
    } catch (err) {
      console.error('Failed to add caregiver', err);
    }
  };

  const handleBulkAssignCaregiver = async (caregiver: CaregiverSearchResult) => {
    setBulkAssigning(true);
    try {
      const familyIds = new Set<number>();
      for (const individualId of selectedPeople) {
        const individual = people.find(p => p.id === individualId);
        if (individual?.familyId) familyIds.add(individual.familyId);
      }
      await Promise.all(
        Array.from(familyIds).map(familyId =>
          familiesAPI.assignCaregiver(familyId, {
            caregiver_type: caregiver.type,
            user_id: caregiver.type === 'user' ? caregiver.id : undefined,
            contact_id: caregiver.type === 'contact' ? caregiver.id : undefined,
          }).catch(() => {}) // Ignore duplicate assignments
        )
      );
      setShowBulkCaregiverModal(false);
      setBulkCaregiverSearch('');
    } catch (err) {
      console.error('Bulk assign failed', err);
    } finally {
      setBulkAssigning(false);
    }
  };

  const handleOpenNotes = (group: any) => {
    // Merge familyNotes from families state since group objects don't carry it
    const fam = families.find(f => f.id === group.familyId);
    setSelectedFamilyForNotes({
      ...group,
      id: group.familyId,
      familyNotes: fam?.familyNotes || '',
    });
    setShowNotesModal(true);
  };

  // Notes handler moved to NotesModal component

  // Load visitor configuration
  const loadVisitorConfig = async () => {
    try {
      const response = await visitorConfigAPI.getConfig();
      setVisitorConfig(response.data);
    } catch (err) {
      console.error('Failed to load visitor config:', err);
      setError('Failed to load visitor configuration');
    }
  };


  // Group people by family
  const externalSourceFilteredPeople = people.filter((person) =>
    person.peopleType === 'regular'
      && matchesExternalSourceFilter(person, authorityProvider, externalSourceFilter)
  );
  const matchesBadgeFilter = (person: Person) => selectedBadgeKeySet.size === 0
    || matchesSelectedBadgeKeys(selectedBadgeKeySet, getPersonBadgeKeys(person));

  const groupedPeople = externalSourceFilteredPeople.reduce((groups, person) => {
    if (person.familyId && person.familyName) {
      // Group by family if person has a family
      const familyKey = `family_${person.familyId}`;
      if (!groups[familyKey]) {
        groups[familyKey] = {
          familyId: person.familyId,
          familyName: person.familyName,
          members: []
        };
      }
      groups[familyKey].members.push(person);
    } else {
      // List individuals without family in a single group
      const individualGroupKey = 'individuals';
      if (!groups[individualGroupKey]) {
        groups[individualGroupKey] = {
          familyId: null,
          familyName: null,
          members: []
        };
      }
      groups[individualGroupKey].members.push(person);
    }
    return groups;
  }, {} as any);

  // Group visitors by family (separate from regular list)
  const groupedVisitors = useMemo(() => {
    return people.reduce((groups, person) => {
      if (person.peopleType !== 'local_visitor' && person.peopleType !== 'traveller_visitor') {
        return groups;
      }
      if (person.familyId && person.familyName) {
        const familyKey = `family_${person.familyId}`;
        if (!groups[familyKey]) {
          groups[familyKey] = {
            familyId: person.familyId,
            familyName: person.familyName,
            members: [] as Person[]
          };
        }
        groups[familyKey].members.push(person);
      } else {
        const individualGroupKey = 'individuals';
        if (!groups[individualGroupKey]) {
          groups[individualGroupKey] = {
            familyId: null,
            familyName: null,
            members: [] as Person[]
          };
        }
        groups[individualGroupKey].members.push(person);
      }
      return groups;
    }, {} as any);
  }, [people]);

  // Filter groups based on search term, family selection, and age filter
  const filteredGroupedPeople = Object.values(groupedPeople).filter((group: any) => {
    // Filter by gathering selection
    if (selectedGathering !== null) {
      const hasMemberInGathering = group.members.some((member: Person) => 
        member.gatheringAssignments?.some(gathering => gathering.id === selectedGathering)
      );
      if (!hasMemberInGathering) return false;
      
      group.members = group.members.filter((member: Person) => 
        member.gatheringAssignments?.some(gathering => gathering.id === selectedGathering)
      );
      
      if (group.members.length === 0) return false;
    }

    // Filter by age (adult/child)
    if (ageFilter !== 'all') {
      group.members = group.members.filter((member: Person) =>
        ageFilter === 'child' ? member.isChild : !member.isChild
      );
      if (group.members.length === 0) return false;
    }

    group.members = group.members.filter(matchesBadgeFilter);
    if (group.members.length === 0) return false;
    
    // Filter by family selection
    if (selectedFamily !== null) {
      return group.familyId === selectedFamily;
    }
    
    // Filter by search term
    if (!searchTerm.trim()) return true;
    
    const searchLower = searchTerm.toLowerCase();
    
    return group.members.some((member: Person) => {
      const fullName = `${member.firstName} ${member.lastName}`.toLowerCase();
      const familyName = member.familyName?.toLowerCase() || '';
      return fullName.includes(searchLower) || familyName.includes(searchLower);
    });
  });

  // Sort members within each group: adults first, then by last name, then first name
  filteredGroupedPeople.forEach((group: any) => {
    group.members.sort((a: Person, b: Person) => {
      const aChild = a.isChild ? 1 : 0;
      const bChild = b.isChild ? 1 : 0;
      if (aChild !== bChild) return aChild - bChild;
      const lastNameComparison = a.lastName.localeCompare(b.lastName, undefined, { sensitivity: 'base' });
      if (lastNameComparison !== 0) return lastNameComparison;
      return a.firstName.localeCompare(b.firstName, undefined, { sensitivity: 'base' });
    });
  });

  // Sort groups by family name, case-insensitive (so "de Puit" sorts before "Zimmerman")
  filteredGroupedPeople.sort((a: any, b: any) => {
    const nameA = (a.familyName || '').toLowerCase();
    const nameB = (b.familyName || '').toLowerCase();
    return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
  });

  // Build visitor groups filtered by selected gathering and search term
  const filteredVisitorGroups = useMemo(() => {
    const groupsArray: any[] = Object.values(groupedVisitors);
    // Apply gathering filter if selected
    const result = groupsArray.filter((group: any) => {
      if (selectedGathering !== null) {
        const hasInGathering = group.members.some((member: Person) =>
          member.gatheringAssignments?.some(g => g.id === selectedGathering)
        );
        if (!hasInGathering) return false;
        group.members = group.members.filter((member: Person) =>
          member.gatheringAssignments?.some(g => g.id === selectedGathering)
        );
        if (group.members.length === 0) return false;
      }
      
      // Apply search filter to visitors
      if (searchTerm.trim()) {
        const searchLower = searchTerm.toLowerCase();
        const hasMatchingMember = group.members.some((member: Person) => {
          const fullName = `${member.firstName} ${member.lastName}`.toLowerCase();
          const familyName = member.familyName?.toLowerCase() || '';
          return fullName.includes(searchLower) || familyName.includes(searchLower);
        });
        if (!hasMatchingMember) return false;
        
        // Filter members within the group to only show those matching the search
        group.members = group.members.filter((member: Person) => {
          const fullName = `${member.firstName} ${member.lastName}`.toLowerCase();
          const familyName = member.familyName?.toLowerCase() || '';
          return fullName.includes(searchLower) || familyName.includes(searchLower);
        });
        
        if (group.members.length === 0) return false;
      }
      
      return true;
    });
    // Sort members in each group: adults first
    result.forEach((group: any) => {
      group.members.sort((a: Person, b: Person) => {
        const aChild = a.isChild ? 1 : 0;
        const bChild = b.isChild ? 1 : 0;
        if (aChild !== bChild) return aChild - bChild;
        const ln = a.lastName.localeCompare(b.lastName, undefined, { sensitivity: 'base' });
        if (ln !== 0) return ln;
        return a.firstName.localeCompare(b.firstName, undefined, { sensitivity: 'base' });
      });
    });

    // Sort visitor groups by family name, case-insensitive
    result.sort((a: any, b: any) => {
      const nameA = (a.familyName || '').toLowerCase();
      const nameB = (b.familyName || '').toLowerCase();
      return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
    });

    return result;
  }, [groupedVisitors, selectedGathering, searchTerm]);

  // Helper function to get the last weekend date (Saturday or Sunday, whichever is most recent)
  const getLastWeekendDate = () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dayOfWeek = today.getDay(); // 0 = Sunday, 6 = Saturday
    
    // If today is Sunday (0), use today
    if (dayOfWeek === 0) {
      return today;
    }
    
    // If today is Saturday (6), use today
    if (dayOfWeek === 6) {
      return today;
    }
    
    // Otherwise, find the most recent Saturday or Sunday
    // If we're Mon-Wed (1-3), last Sunday is closer
    // If we're Thu-Fri (4-5), next Saturday is closer, but we want LAST weekend, so use last Sunday
    // Actually, we always want the LAST weekend, so:
    // - If today is Mon (1), last Sunday was yesterday (1 day ago)
    // - If today is Tue (2), last Sunday was 2 days ago
    // - etc.
    
    // Calculate days since last Sunday
    const daysSinceLastSunday = dayOfWeek; // Mon=1, Tue=2, ..., Sat=6
    const lastSunday = new Date(today);
    lastSunday.setDate(today.getDate() - daysSinceLastSunday);
    
    return lastSunday;
  };

  // Split visitors into recent and older based on weeks from last weekend
  const parseISO = (s?: string) => {
    if (!s) return undefined;
    const d = new Date(s);
    return isNaN(d.getTime()) ? undefined : d;
  };
  
  const daysSinceDate = (fromDate: Date, compareDate?: Date) => {
    if (!compareDate) return Infinity;
    const ms = fromDate.getTime() - compareDate.getTime();
    return ms / (1000 * 60 * 60 * 24);
  };
  
  const getGroupLastAttended = (group: any): number => {
    // Prefer family's lastAttended if available
    if (group.familyId) {
      const fam = families.find(f => f.id === group.familyId);
      const famDate = parseISO(fam?.lastAttended as any);
      if (famDate) return daysSinceDate(getLastWeekendDate(), famDate);
    }
    // Fallback to latest member lastAttendanceDate if present
    let latest: Date | undefined = undefined;
    group.members.forEach((m: Person) => {
      const d = parseISO((m as any).lastAttendanceDate as any);
      if (d && (!latest || d > latest)) latest = d;
    });
    
    // If no attendance date found, check creation dates to avoid showing newly created visitors as "infrequent"
    if (!latest) {
      group.members.forEach((m: Person) => {
        const createdDate = parseISO(m.createdAt);
        if (createdDate && (!latest || createdDate > latest)) latest = createdDate;
      });
    }
    
    return daysSinceDate(getLastWeekendDate(), latest);
  };

  // Helper to determine if a group is primarily local or traveller visitors
  const getGroupVisitorType = (group: any): 'local' | 'traveller' => {
    // Check if family has a type
    if (group.familyId) {
      const fam = families.find(f => f.id === group.familyId);
      if (fam?.familyType === 'traveller_visitor') return 'traveller';
      if (fam?.familyType === 'local_visitor') return 'local';
    }
    
    // Check member types
    const hasLocalVisitor = group.members.some((m: Person) => m.peopleType === 'local_visitor');
    const hasTravellerVisitor = group.members.some((m: Person) => m.peopleType === 'traveller_visitor');
    
    // If mixed or unknown, default to local (more conservative - longer threshold)
    if (hasTravellerVisitor) return 'traveller';
    return 'local';
  };

  const recentVisitorGroups = useMemo(() => {
    return filteredVisitorGroups.filter(group => {
      const daysSinceLastAttendance = getGroupLastAttended(group);
      const visitorType = getGroupVisitorType(group);
      
      // Use visitor config to determine threshold
      // Convert service limits to approximate weeks (assuming 1 service per week)
      const thresholdWeeks = visitorType === 'local' 
        ? visitorConfig.localVisitorServiceLimit 
        : visitorConfig.travellerVisitorServiceLimit;
      const thresholdDays = thresholdWeeks * 7; // weeks to days
      
      return daysSinceLastAttendance <= thresholdDays;
    });
  }, [filteredVisitorGroups, families, visitorConfig]);

  const olderVisitorGroups = useMemo(() => {
    return filteredVisitorGroups.filter(group => {
      const daysSinceLastAttendance = getGroupLastAttended(group);
      const visitorType = getGroupVisitorType(group);
      
      // Use visitor config to determine threshold
      const thresholdWeeks = visitorType === 'local' 
        ? visitorConfig.localVisitorServiceLimit 
        : visitorConfig.travellerVisitorServiceLimit;
      const thresholdDays = thresholdWeeks * 7;
      
      return daysSinceLastAttendance > thresholdDays;
    });
  }, [filteredVisitorGroups, families, visitorConfig]);

  // Create individual people list (not grouped by family)
  const filteredIndividualPeople = externalSourceFilteredPeople.filter((person: Person) => {
    // Filter by age (adult/child)
    if (ageFilter === 'child' && !person.isChild) return false;
    if (ageFilter === 'adult' && person.isChild) return false;
    if (!matchesBadgeFilter(person)) return false;
    
    // Filter by gathering selection
    if (selectedGathering !== null) {
      const hasGatheringAssignment = person.gatheringAssignments?.some(gathering => gathering.id === selectedGathering);
      if (!hasGatheringAssignment) return false;
    }
    
    // Filter by family selection
    if (selectedFamily !== null) {
      return person.familyId === selectedFamily;
    }
    
    // Filter by search term
    if (!searchTerm.trim()) return true;
    
    const searchLower = searchTerm.toLowerCase();
    const fullName = `${person.firstName} ${person.lastName}`.toLowerCase();
    const familyName = person.familyName?.toLowerCase() || '';
    return fullName.includes(searchLower) || familyName.includes(searchLower);
  }).sort((a: Person, b: Person) => {
    const aChild = a.isChild ? 1 : 0;
    const bChild = b.isChild ? 1 : 0;
    if (aChild !== bChild) return aChild - bChild;
    const lastNameComparison = a.lastName.localeCompare(b.lastName, undefined, { sensitivity: 'base' });
    if (lastNameComparison !== 0) return lastNameComparison;
    return a.firstName.localeCompare(b.firstName, undefined, { sensitivity: 'base' });
  });

  // Calculate people count for display
  const peopleCount: number = groupByFamily 
    ? filteredGroupedPeople.reduce((total: number, group: any) => total + group.members.length, 0)
    : filteredIndividualPeople.length;

  const openAddModal = (method: 'person' | 'csv' | 'copy-paste' = 'person') => {
    setAddMethod(method);
    setShowAddModal(true);
    setError('');
  };




  // Modal tab slider handlers








  // Memoized family name computation to avoid recomputes on frequent handler invocations



  /*
  const handleManageGatherings = () => {
    // Initialize gathering assignments based on selected people
    const assignments: { [key: number]: boolean } = {};
    
    // Check what gatherings the selected people are currently assigned to
    const selectedPeopleData = people.filter(p => selectedPeople.includes(p.id));
    const allGatheringIds = new Set<number>();
    
    selectedPeopleData.forEach(person => {
      person.gatheringAssignments?.forEach(gathering => {
        allGatheringIds.add(gathering.id);
      });
    });
    
    // Initialize all standard gatherings as unchecked
    gatheringTypes
      .filter(gathering => gathering.attendanceType !== 'headcount')
      .forEach(gathering => {
        assignments[gathering.id] = false;
      });
    
    // Check gatherings that ALL selected people are assigned to
    const commonGatherings = Array.from(allGatheringIds).filter(gatheringId => {
      return selectedPeopleData.every(person => 
        person.gatheringAssignments?.some(gathering => gathering.id === gatheringId)
      );
    });
    
    commonGatherings.forEach(gatheringId => {
      assignments[gatheringId] = true;
    });
    
    setSelectedGatheringAssignments(assignments);
    setShowManageGatheringsModal(true);
  };
  */

  /*
  const handleManagePeopleType = () => {
    // Determine the most common type among selected people
    const selectedPeopleData = people.filter(p => selectedPeople.includes(p.id));
    const regularCount = selectedPeopleData.filter(p => p.peopleType === 'regular').length;
    const localVisitorCount = selectedPeopleData.filter(p => p.peopleType === 'local_visitor').length;
    const travellerVisitorCount = selectedPeopleData.filter(p => p.peopleType === 'traveller_visitor').length;
    
    // Set initial type to the most common one
    if (regularCount >= localVisitorCount && regularCount >= travellerVisitorCount) {
      setSelectedPeopleType('regular');
    } else if (localVisitorCount >= travellerVisitorCount) {
      setSelectedPeopleType('local_visitor');
    } else {
      setSelectedPeopleType('traveller_visitor');
    }
    
    // removed: setShowManagePeopleTypeModal(true)
  };
  */

  /*
  const saveGatheringAssignments = async () => {
    try {
      setIsLoading(true);
      setError('');
      
      // Get all gathering IDs that should be assigned
      const gatheringsToAssign = Object.keys(selectedGatheringAssignments)
        .filter(gatheringId => selectedGatheringAssignments[parseInt(gatheringId)])
        .map(gatheringId => parseInt(gatheringId));
      
      // Get all gathering IDs that should be removed
      const gatheringsToRemove = Object.keys(selectedGatheringAssignments)
        .filter(gatheringId => !selectedGatheringAssignments[parseInt(gatheringId)])
        .map(gatheringId => parseInt(gatheringId));
      
      // Process assignments and removals
      for (const gatheringId of gatheringsToAssign) {
        await csvImportAPI.massAssign(gatheringId, selectedPeople);
      }
      
      for (const gatheringId of gatheringsToRemove) {
        await csvImportAPI.massRemove(gatheringId, selectedPeople);
      }
      
      showSuccess(`Updated gathering assignments for ${selectedPeople.length} people`);
      setSelectedPeople([]);
      setShowManageGatheringsModal(false);
      await loadPeople();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to update gathering assignments');
    } finally {
      setIsLoading(false);
    }
  };
  */

  /*
  const savePeopleTypeChanges = async () => {
    try {
      setIsLoading(true);
      setError('');
      
      // Now use the specific people type instead of boolean isVisitor
      const response = await csvImportAPI.massUpdatePeopleType(selectedPeople, selectedPeopleType);
      
      showSuccess(`Updated people type for ${response.data.updated} people`);
      setSelectedPeople([]);
      // removed: setShowManagePeopleTypeModal(false)
      await loadPeople();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to update people type');
    } finally {
      setIsLoading(false);
    }
  };
  */

  const handleEditPerson = (person: Person) => {
    // Save scroll position to restore after save
    savedScrollPositionRef.current = window.scrollY;
    // Use mass edit modal for single person editing
    logger.log('handleEditPerson called with:', person);
    
    const gatheringAssignments: { [key: number]: boolean } = {};
    
    gatheringTypes
      .filter(g => g.attendanceType !== 'headcount')
      .forEach(g => {
        const hasAssignment = person.gatheringAssignments?.some(ga => ga.id === g.id) || false;
        gatheringAssignments[g.id] = hasAssignment;
      });
    
    const originalAssignments: { [key: number]: Set<number> } = {};
    originalAssignments[person.id] = new Set(
      (person.gatheringAssignments || []).map(ga => ga.id)
    );

    const massEditData = {
      familyInput: person.familyName || '',
      selectedFamilyId: person.familyId || null,
      newFamilyName: '',
      firstName: person.firstName,
      lastName: person.lastName,
      peopleType: person.peopleType,
      isChild: person.isChild ? 'true' as const : 'false' as const,
      // Pre-fill with effective badge text: use custom if set, otherwise default
      // This matches getBadgeInfo display logic (falsy badgeText = use default)
      badgeText: person.badgeText || (person.isChild ? badgeConfig.child.defaultText : (badgeConfig.adult.defaultText || '')),
      badgeColor: person.badgeColor || (person.isChild ? badgeConfig.child.defaultColor : (badgeConfig.adult.defaultColor || '')),
      badgeIcon: person.badgeIcon || (person.isChild ? badgeConfig.child.defaultIcon : (badgeConfig.adult.defaultIcon || '')),
      assignments: gatheringAssignments,
      initialAssignments: { ...gatheringAssignments },
      originalAssignments,
      applyToWholeFamily: false
    };
    
    logger.log('Person data:', person);
    logger.log('Setting massEdit data:', massEditData);
    logger.log('Setting selectedPeople to:', [person.id]);
    
    // Pre-populate mass edit modal with person's data
    setMassEdit(massEditData);
    
    // Select only this person and open modal
    setSelectedPeople([person.id]);
    setModalSelectedCount(1); // Set the count directly for the modal
    
    // Open modal immediately - no need for setTimeout now
    setShowMassEditModal(true);
  };

  // removed: handleUpdatePerson

  // removed: handleManageFamilies

  // removed: updateMassEditData


  // removed: handleUpdatePeopleFamilies

  // Merge handlers moved to MergeModal component

  const openMergeModal = (mode: 'individuals' | 'families' | 'deduplicate') => {
    if (selectedPeople.length === 0) {
      setError('Please select at least one person to merge');
      return;
    }

    setMergeMode(mode);
    setShowMergeModal(true);
  };

  const downloadPeopleTSV = () => {
    try {
      // Create TSV content
      const headers = ['First Name', 'Last Name', 'Family Name', 'Gatherings', 'Adult/Child'];
      const rows = people.map(person => {
        const gatherings = person.gatheringAssignments?.map(g => g.name).join(', ') || '';
        return [
          person.firstName,
          person.lastName,
          person.familyName || '',
          gatherings,
          person.isChild ? 'Child' : 'Adult'
        ];
      });

      // Convert to TSV format
      const tsvContent = [
        headers.join('\t'),
        ...rows.map(row => row.join('\t'))
      ].join('\n');

      // Create and download file
      const blob = new Blob([tsvContent], { type: 'text/tab-separated-values' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `people-export-${new Date().toISOString().split('T')[0]}.tsv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      showSuccess('People data exported successfully');
    } catch (error) {
      console.error('Error exporting people data:', error);
      setError('Failed to export people data');
    }
  };

  const selectedPeopleForHistory = useMemo(() => {
    return selectedPeople
      .map(id => people.find(person => person.id === id))
      .filter((p): p is Person => !!p)
      .map(p => ({ id: p.id, name: `${p.firstName} ${p.lastName}` }));
  }, [selectedPeople, people]);
  const selectedHasAuthorityLock = selectedPeople.some((id) => {
    const person = people.find((candidate) => candidate.id === id);
    return personAuthorityPermissions(person?.externalLinks, authorityProvider, peopleEditingLocked).locked;
  });
  const selectedHasProviderLink = authorityProvider !== 'none' && selectedPeople.some(id =>
    Boolean(people.find(person => person.id === id)?.externalLinks?.[authorityProvider])
  );
  const singleSelection = selectedPeople.length === 1 ? people.find(person => person.id === selectedPeople[0]) : null;
  const familyIsAuthorityLocked = (familyId: number | null | undefined) => {
    const family = families.find((candidate) => candidate.id === familyId);
    return family ? familyAuthorityPermissions(family, authorityProvider, peopleEditingLocked).locked : false;
  };

  // Keep the import dialog mounted while its successful apply refreshes the roster.
  if (isLoading && !showPeopleImport && !showAddModal) {
    return (
      <div className="flex justify-center items-center h-64">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-32">
      <SampleDataBanner />
      {/* Header */}
      <div className="px-1">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
              Manage People
            </h1>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              Add, edit, and organize people and families
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {people.length > 0 && (
              <button
                onClick={downloadPeopleTSV}
                className="inline-flex h-10 items-center px-4 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-900/50 text-sm font-medium text-gray-700 dark:text-gray-200 shadow-sm hover:bg-gray-50 dark:hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800 transition-colors"
              >
                <DocumentTextIcon className="mr-2 h-4 w-4" />
                Export People
              </button>
            )}
          </div>
        </div>
      </div>

      {authorityProvider !== 'none' && (
        <p role="note" className="rounded-md bg-blue-50 p-3 text-sm text-blue-900 dark:bg-blue-950 dark:text-blue-100">
          Linked people are managed by {authorityLabel(authorityProvider)}.
        </p>
      )}

      {/* Removed individual person editor modal - now using mass edit modal for all edits */}

      {/* Mass Edit Modal */}
      <MassEditModal
        isOpen={showMassEditModal}
        onClose={() => setShowMassEditModal(false)}
        selectedCount={modalSelectedCount}
        massEdit={massEdit}
        setMassEdit={setMassEdit}
        families={families}
        gatheringTypes={gatheringTypes}
        allSameAgeGroup={massEdit.isChild === 'true' || massEdit.isChild === 'false'}
        lockedCount={selectedPeople.reduce((n, id) => {
          const p = people.find(pp => pp.id === id);
          return n + (personAuthorityPermissions(p?.externalLinks, authorityProvider, peopleEditingLocked).locked ? 1 : 0);
        }, 0)}
        lockManagedFields={selectedHasAuthorityLock}
        canAddRegulars={regularsAllowed}
        managedByLabel={authorityLabel(authorityProvider)}
        providerNote={authorityProvider !== 'none' && selectedHasProviderLink
          ? <ProviderManagedPeopleNote provider={authorityProvider} syncEnabled={peopleSyncEnabled} editingLocked={peopleEditingLocked} canViewSyncSchedule={isAdmin} /> : undefined}
        onSave={async () => {
          try {
            setIsLoading(true);
            setError('');

            // Resolve family target if provided
            let familyIdToUse: number | undefined = undefined;
            const famInput = selectedHasAuthorityLock ? '' : massEdit.familyInput.trim();
            if (famInput) {
              const match = families.find(f => f.familyName.toLowerCase() === famInput.toLowerCase());
              if (match) {
                familyIdToUse = match.id;
              } else {
                const created = await familiesAPI.create({ familyName: famInput });
                familyIdToUse = created.data.id;
              }
            }
            // If famInput is empty, familyIdToUse remains undefined, 
            // which means we won't include familyId in the payload, preserving existing families

            const peopleMap = new Map(people.map(p => [p.id, p]));
            for (const personId of selectedPeople) {
              const p = peopleMap.get(personId);
              if (!p) continue;

              // Check if we need to update individual data (firstName, family, lastName, peopleType, isChild, badge)
              const allSameAgeGroup = massEdit.isChild === 'true' || massEdit.isChild === 'false';
              const canEditBadge = selectedPeople.length === 1 || (selectedPeople.length > 1 && allSameAgeGroup);
              const hasBadgeChanges = canEditBadge && (massEdit.badgeText !== (p.badgeText || '') || massEdit.badgeColor !== (p.badgeColor || '') || massEdit.badgeIcon !== (p.badgeIcon || ''));
              const hasIndividualChanges = (!selectedHasAuthorityLock && (
                massEdit.firstName.trim()
                || massEdit.lastName.trim()
                || familyIdToUse !== undefined
                || massEdit.peopleType
                || massEdit.isChild
              )) || hasBadgeChanges;

              if (hasIndividualChanges) {
                const payload: any = selectedHasAuthorityLock ? {} : {
                  firstName: p.firstName,
                  lastName: p.lastName,
                };

                if (!selectedHasAuthorityLock && massEdit.firstName.trim()) {
                  payload.firstName = massEdit.firstName.trim();
                }
                if (!selectedHasAuthorityLock && massEdit.lastName.trim()) {
                  payload.lastName = massEdit.lastName.trim();
                }
                if (!selectedHasAuthorityLock && familyIdToUse !== undefined) {
                  payload.familyId = familyIdToUse;
                }
                if (!selectedHasAuthorityLock && massEdit.peopleType) {
                  payload.peopleType = massEdit.peopleType;
                }
                if (!selectedHasAuthorityLock && massEdit.isChild) {
                  payload.isChild = massEdit.isChild === 'true';
                }
                // Badge fields (single person or multi-person when all same age group)
                if (canEditBadge) {
                  const trimmedText = massEdit.badgeText.trim();
                  const trimmedColor = massEdit.badgeColor.trim();
                  const defaultText = massEdit.isChild === 'true' ? badgeConfig.child.defaultText : (badgeConfig.adult.defaultText || '');
                  const defaultColor = massEdit.isChild === 'true' ? badgeConfig.child.defaultColor : (badgeConfig.adult.defaultColor || '');
                  const defaultIcon = massEdit.isChild === 'true' ? badgeConfig.child.defaultIcon : (badgeConfig.adult.defaultIcon || '');

                  // If text matches default or is empty, save as null (use default)
                  // Only save custom text that differs from the default
                  payload.badgeText = (!trimmedText || trimmedText === defaultText)
                    ? null
                    : trimmedText;

                  // If color matches default or is empty, save as null (use default)
                  payload.badgeColor = (trimmedColor === defaultColor || !trimmedColor) ? null : trimmedColor;

                  // If icon matches default or is empty, save as null (use default)
                  payload.badgeIcon = (massEdit.badgeIcon === defaultIcon || !massEdit.badgeIcon) ? null : massEdit.badgeIcon;
                }

                await individualsAPI.update(personId, payload);
              }

              // Handle gathering assignments - only process checkboxes the user actually toggled
              for (const g of gatheringTypes) {
                const want = !!massEdit.assignments[g.id];
                const initial = !!massEdit.initialAssignments[g.id];
                if (want === initial) continue;
                const had = massEdit.originalAssignments[personId]?.has(g.id) || false;
                if (want && !had) {
                  await individualsAPI.assignToGathering(personId, g.id);
                } else if (!want && had) {
                  await individualsAPI.unassignFromGathering(personId, g.id);
                }
              }
            }

            showSuccess('Updated selected people');
            setSelectedPeople([]);
            setShowMassEditModal(false);
            await loadPeople();
            await loadFamilies();
            // Restore scroll position after data reloads
            if (savedScrollPositionRef.current !== null) {
              requestAnimationFrame(() => {
                window.scrollTo(0, savedScrollPositionRef.current!);
                savedScrollPositionRef.current = null;
              });
            }
          } catch (err: any) {
            setError(err.response?.data?.error || 'Failed to update selected people');
          } finally {
            setIsLoading(false);
          }
        }}
        error={error}
        isLoading={isLoading}
      />

      {/* Family Editor Modal */}
      {showFamilyEditorModal ? createPortal(
        <FamilyEditorModal
          isOpen={showFamilyEditorModal}
          onClose={() => setShowFamilyEditorModal(false)}
          familyEditor={familyEditor}
          setFamilyEditor={setFamilyEditor}
          people={people}
          canAddRegulars={regularsAllowed}
          onSave={async () => {
            try {
              setIsLoading(true);
              setError('');

              // Update family name/type
              await familiesAPI.update(familyEditor.familyId, {
                familyName: familyEditor.familyName.trim() || undefined,
                familyType: familyEditor.familyType,
              });

              // Determine current members of this family from people
              const currentMembersArr = people.filter(p => p.familyId === familyEditor.familyId).map(p => p.id);
              const desiredMembersArr = [...familyEditor.memberIds];

              const peopleMap = new Map(people.map(p => [p.id, p]));

              // Add new members
              for (const id of desiredMembersArr) {
                if (currentMembersArr.indexOf(id) === -1) {
                  const p = peopleMap.get(id);
                  if (!p) continue;
                  await individualsAPI.update(id, { firstName: p.firstName, lastName: p.lastName, familyId: familyEditor.familyId, peopleType: familyEditor.familyType });
                }
              }

              // Remove members not desired
              for (const id of currentMembersArr) {
                if (desiredMembersArr.indexOf(id) === -1) {
                  const p = peopleMap.get(id);
                  if (!p) continue;
                  await individualsAPI.update(id, { firstName: p.firstName, lastName: p.lastName, familyId: undefined });
                }
              }

              // Propagate family type to all desired members (enforce rule)
              for (const id of desiredMembersArr) {
                const p = peopleMap.get(id);
                if (!p) continue;
                await individualsAPI.update(id, { firstName: p.firstName, lastName: p.lastName, familyId: familyEditor.familyId, peopleType: familyEditor.familyType });
              }

              // If family became empty, delete it
              if (desiredMembersArr.length === 0) {
                await familiesAPI.delete(familyEditor.familyId);
              }

              showSuccess('Family updated');
              setShowFamilyEditorModal(false);
              await loadPeople();
              await loadFamilies();
            } catch (err: any) {
              setError(err.response?.data?.error || 'Failed to update family');
            } finally {
              setIsLoading(false);
            }
          }}
          error={error}
          isLoading={isLoading}
        />,
        document.body
      ) : null}
      {error && (
        <div className="bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-md p-4">
          <div className="flex">
            <div className="text-sm text-red-700 dark:text-red-400">{error}</div>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="border-b border-gray-200 px-1 pb-4 dark:border-gray-700">
          <div className="flex flex-wrap items-end gap-4 xl:flex-nowrap">
              {gatheringTypes.length > 0 && (
                <div className="min-w-[18rem] flex-1 xl:w-[25rem] xl:min-w-[25rem] xl:flex-none">
                  <span className="block text-xs font-medium text-gray-600 dark:text-gray-300">Gathering Assignments</span>
            <div className="mt-1.5 flex min-h-10 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-gray-600 dark:text-gray-400 xl:h-10 xl:flex-nowrap xl:overflow-hidden xl:text-xs">
                    {gatheringTypes
                      .filter(gathering => gathering.attendanceType !== 'headcount')
                      .map((gathering) => (
                        <div key={gathering.id} className="flex shrink-0 items-center space-x-2">
                          <div className={`h-3 w-3 rounded-full ${getGatheringColor(gathering.id)}`}></div>
                          <span>{gathering.name}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {/* Family Filter */}
              <div className="min-w-[12rem] flex-1 xl:flex-none">
                <label htmlFor="gatheringFilter" className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                  Gathering
                </label>
                <select
                  id="gatheringFilter"
                  value={selectedGathering || ''}
                  onChange={(e) => setSelectedGathering(e.target.value ? parseInt(e.target.value) : null)}
                  className="mt-1.5 block h-10 w-full rounded-md border border-gray-300 bg-white px-3 text-center text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-50 focus:border-primary-500 focus:outline-none focus:ring-primary-500 dark:border-gray-500 dark:bg-gray-900/50 dark:text-gray-100 dark:hover:bg-gray-700"
                >
                  <option value="">All Gatherings</option>
                  {gatheringTypes
                    .filter(gathering => gathering.attendanceType !== 'headcount')
                    .map((gathering) => (
                      <option key={gathering.id} value={gathering.id}>
                        {gathering.name}
                      </option>
                    ))}
                </select>
              </div>

              {authorityProvider !== 'none' && (
                <div className="min-w-[10rem] flex-1 xl:flex-none">
                  <label htmlFor="externalSourceFilter" className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                    {authorityLabel(authorityProvider)} Link Status
                  </label>
                  <select
                    id="externalSourceFilter"
                    value={externalSourceFilter}
                    onChange={(event) => setExternalSourceFilter(event.target.value as 'all' | 'linked' | 'unlinked')}
                    className="mt-1.5 block h-10 w-full rounded-md border border-gray-300 bg-white px-3 text-center text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-50 focus:border-primary-500 focus:outline-none focus:ring-primary-500 dark:border-gray-500 dark:bg-gray-900/50 dark:text-gray-100 dark:hover:bg-gray-700"
                  >
                    <option value="all">All</option>
                    <option value="linked">Linked</option>
                    <option value="unlinked">Not linked</option>
                  </select>
                </div>
              )}
          </div>
          
          {/* Search and display filters */}
          <div
            className="mt-4 flex flex-wrap items-end gap-4 border-t border-gray-200 pt-4 dark:border-gray-700 xl:flex-nowrap"
            role="group"
            aria-label="People display filters"
          >
            {people.length > 0 && (
              <div className="min-w-[14rem] flex-1">
                <label htmlFor="search" className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                  Search People
                </label>
                <div className="relative mt-1.5">
                  <input
                    type="text"
                    id="search"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="block h-10 w-full rounded-md border border-gray-300 bg-white py-2 pl-10 pr-10 text-base text-gray-900 placeholder-gray-500 shadow-sm focus:border-primary-500 focus:outline-none focus:ring-primary-500 sm:text-sm dark:border-gray-500 dark:bg-gray-900/50 dark:text-gray-100 dark:placeholder-gray-300"
                    placeholder="Search by name, email, or family..."
                  />
                  <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none">
                    <MagnifyingGlassIcon className="h-5 w-5 text-gray-400 dark:text-gray-300" />
                  </div>
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm('')}
                      className="absolute inset-y-0 right-0 flex items-center pr-3 text-gray-400 hover:text-gray-600 dark:text-gray-300 dark:hover:text-white"
                      aria-label="Clear search"
                    >
                      <XMarkIcon className="h-5 w-5" />
                    </button>
                  )}
                </div>
              </div>
            )}
            <div
              className="flex flex-col items-start gap-1.5"
            >
              <span className="text-xs font-medium text-gray-600 dark:text-gray-300">View</span>
              <div className="inline-flex items-center space-x-1 rounded-lg border border-gray-300 bg-transparent p-0.5 shadow-none dark:border-gray-600 dark:bg-gray-900/50 dark:shadow-sm" role="group" aria-label="View people as">
                {(['families', 'individuals'] as const).map((value) => {
                  const selected = value === 'families' ? groupByFamily : !groupByFamily;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setGroupByFamily(value === 'families');
                        setSelectedPeople([]);
                      }}
                      className={`rounded-md border px-3 py-1 text-sm font-medium transition-colors ${
                        selected
                          ? 'border-primary-600 bg-primary-600 text-white shadow-sm'
                          : 'border-gray-200 bg-gray-50 text-gray-700 shadow-sm hover:bg-gray-100 hover:text-gray-900 dark:border-gray-600 dark:bg-gray-700/80 dark:text-gray-200 dark:hover:bg-gray-700 dark:hover:text-white'
                      }`}
                    >
                      {value === 'families' ? 'Families' : 'Individuals'}
                    </button>
                  );
                })}
              </div>
            </div>
            {showBadgeFilters && (
              <div className="flex flex-col items-start gap-1.5">
                <span className="text-xs font-medium text-gray-600 dark:text-gray-300">Badges</span>
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by badge">
                  {usedBadgeOptions.map((badge) => {
                    const selected = selectedBadgeKeySet.has(badge.key);
                    return (
                      <button
                        key={badge.key}
                        type="button"
                        aria-label={`Filter by badge: ${badge.helperText}`}
                        aria-pressed={selected}
                        title={badge.helperText}
                        onClick={() => setSelectedBadgeKeys((current) => current.includes(badge.key)
                          ? current.filter((key) => key !== badge.key)
                          : [...current, badge.key])}
                        className={`${badge.icon ? 'h-7 w-7' : 'h-5 w-9'} inline-flex shrink-0 items-center justify-center rounded-full shadow-sm transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-800 ${
                          selected
                            ? 'ring-2 ring-primary-500 ring-offset-2 dark:ring-offset-gray-800'
                            : 'ring-1 ring-gray-300 dark:ring-gray-500 hover:scale-105 hover:ring-gray-400 dark:hover:ring-gray-300'
                        }`}
                        style={{ backgroundColor: badge.backgroundColor, color: badge.color }}
                      >
                        {badge.icon && (
                          <BadgeIcon type={badge.icon as BadgeIconType} className="h-4 w-4" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div
              className="flex flex-col items-start gap-1.5"
            >
              <span className="text-xs font-medium text-gray-600 dark:text-gray-300">Age</span>
              <div className="inline-flex items-center space-x-1 rounded-lg border border-gray-300 bg-transparent p-0.5 shadow-none dark:border-gray-600 dark:bg-gray-900/50 dark:shadow-sm" role="group" aria-label="Filter by age">
                {(['all', 'adult', 'child'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={ageFilter === value}
                    onClick={() => setAgeFilter(value)}
                    className={`flex items-center space-x-1.5 rounded-md border px-3 py-1 text-sm font-medium transition-colors ${
                      ageFilter === value
                        ? 'border-primary-600 bg-primary-600 text-white shadow-sm'
                        : 'border-gray-200 bg-gray-50 text-gray-700 shadow-sm hover:bg-gray-100 hover:text-gray-900 dark:border-gray-600 dark:bg-gray-700/80 dark:text-gray-200 dark:hover:bg-gray-700 dark:hover:text-white'
                    }`}
                  >
                    {value === 'child' && badgeConfig.child.defaultIcon && (
                      <BadgeIcon type={badgeConfig.child.defaultIcon as BadgeIconType} className="h-4 w-4" />
                    )}
                    <span>{value === 'all' ? 'All' : value === 'adult' ? 'Adults' : 'Children'}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
      </div>

      {/* People List - Grouped by Family */}
      <div className="bg-white dark:bg-gray-800 shadow rounded-lg">
        <div className="px-4 py-5 sm:p-6">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg leading-6 font-medium text-gray-900 dark:text-gray-100">
              People ({peopleCount}) {groupByFamily ? '(Grouped by Family)' : '(Individual View)'}
            </h3>
            <div className="flex space-x-3">
              {selectedPeople.length > 0 ? (
                <div className="flex items-center space-x-2 text-sm text-gray-600 dark:text-gray-400">
                  <span>{selectedPeople.length} selected</span>
                  <button
                    onClick={clearSelection}
                    className="text-primary-600 dark:text-gray-300 hover:text-primary-700 dark:hover:text-white"
                  >
                    Clear
                  </button>
                </div>
              ) : peopleCount > 0 && (
                <button
                  onClick={selectAllPeople}
                  className="text-sm text-primary-600 hover:text-primary-700 font-medium"
                >
                  Select All ({peopleCount})
                </button>
              )}
            </div>
          </div>

          {(groupByFamily ? filteredGroupedPeople.length === 0 : filteredIndividualPeople.length === 0) ? (
            <div className="text-center py-8">
              <UserGroupIcon className="mx-auto h-12 w-12 text-gray-400" />
              <h3 className="mt-2 text-sm font-medium text-gray-900 dark:text-gray-100">No people found</h3>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {searchTerm || selectedGathering ? 'Try adjusting your search or filters.' : 'Get started by adding your first person.'}
              </p>
            </div>
          ) : groupByFamily ? (
            <div className="space-y-4">
              {filteredGroupedPeople.map((group: any) => (
                <div key={group.familyId || 'individuals'} data-family-id={group.familyId} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
                  {group.familyName && (
                    <div className="flex justify-between items-center mb-3">
                      <div className="flex items-center space-x-2">
                        <h4 className="text-md font-medium text-gray-900 dark:text-gray-100">
                          {(() => {
                            // Convert surname to uppercase: "SURNAME, firstname and firstname"
                            const parts = group.familyName.split(', ');
                            if (parts.length >= 2) {
                              return `${parts[0].toUpperCase()}, ${parts.slice(1).join(', ')}`;
                            }
                            return group.familyName;
                          })()}
                        </h4>
                       {(() => {
                         const hasLocalVisitor = group.members.some((m: Person) => m.peopleType === 'local_visitor');
                         const hasTravellerVisitor = group.members.some((m: Person) => m.peopleType === 'traveller_visitor');
                         const hasRegular = group.members.some((m: Person) => m.peopleType === 'regular');
                         return (
                           <>
                             {hasRegular && (
                               <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800">
                                 Regular
                               </span>
                             )}
                             {hasLocalVisitor && (
                               <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800">
                                 Local Visitor
                               </span>
                             )}
                             {hasTravellerVisitor && (
                               <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-purple-100 text-purple-800">
                                 Traveller Visitor
                               </span>
                             )}
                           </>
                         );
                       })()}
                        <button
                          onClick={() => handleOpenNotes(group)}
                          className="p-1 text-gray-400 hover:text-gray-600 transition-colors"
                          title="Family Notes"
                        >
                          <DocumentTextIcon className="h-4 w-4" />
                        </button>
                        {!familyIsAuthorityLocked(group.familyId) && <button
                          onClick={() => {
                            const fam = families.find(f => f.id === group.familyId);
                            setFamilyEditor({
                              familyId: group.familyId,
                              familyName: group.familyName,
                              familyType: fam?.familyType || 'regular',
                              memberIds: group.members.map((m: Person) => m.id),
                              addMemberQuery: ''
                            });
                            setShowFamilyEditorModal(true);
                          }}
                          className="hidden sm:inline-flex p-1 text-gray-400 hover:text-gray-600 transition-colors"
                          title="Family Settings"
                        >
                          <PencilIcon className="h-4 w-4" />
                        </button>}
                        {/* Caregiver chip */}
                        {(() => {
                          const caregivers = familyCaregivers[group.familyId];
                          const count = caregivers?.length ?? 0;
                          return (
                            <button
                              onClick={(e) => { e.stopPropagation(); handleOpenCaregiverPopover(group.familyId); }}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs ${
                                count > 0
                                  ? 'bg-indigo-100 text-indigo-700 hover:bg-indigo-200 dark:bg-indigo-900/40 dark:text-indigo-300'
                                  : 'text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300'
                              }`}
                              title="Manage caregivers"
                            >
                              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                                  d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                              </svg>
                              {count > 0 && count}
                            </button>
                          );
                        })()}
                      </div>
                      <div className="flex items-center space-x-2">
                        <span className="hidden sm:inline text-sm text-gray-500 dark:text-gray-400">
                          {group.members.length} member{group.members.length !== 1 ? 's' : ''}
                        </span>
                        <input
                          type="checkbox"
                          checked={group.members.every((person: Person) => selectedPeople.includes(person.id))}
                          onChange={() => {
                            const allSelected = group.members.every((person: Person) => selectedPeople.includes(person.id));
                            if (allSelected) {
                              setSelectedPeople(prev => prev.filter(id => !group.members.map((p: Person) => p.id).includes(id)));
                            } else {
                              setSelectedPeople(prev => [...prev, ...group.members.map((p: Person) => p.id)]);
                            }
                          }}
                          className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                        />
                      </div>
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                                                 {group.members.map((person: Person) => {

                                                   const displayName = getPersonDisplayName(person, group.familyName);


                                                   return (

                                                     <AuthorityPersonCard

                                                       key={person.id}

                                                       person={person}
                                                       medicalNotesIndicator={medicalNotesIndicator}

                                                       isSelected={selectedPeople.includes(person.id)}

                                                       onToggleSelection={togglePersonSelection}

                                                       displayName={displayName}


                                                       getGatheringColor={getGatheringColor}

                                                       getStandardGatheringAssignments={getStandardGatheringAssignments}

                                                       getBadgeInfo={getBadgeInfo}

                                                       variant="grouped"

                                                       showBackgroundCheckStatus={showBackgroundCheckStatus}

                                                     />

                                                   );

                                                 })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            // Individual view (not grouped by family)
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                                     {filteredIndividualPeople.map((person: Person) => {

                                       const displayName = getPersonDisplayName(person);


                                       return (

                                         <AuthorityPersonCard

                                           key={person.id}

                                           person={person}
                                           medicalNotesIndicator={medicalNotesIndicator}

                                           isSelected={selectedPeople.includes(person.id)}

                                           onToggleSelection={togglePersonSelection}

                                           displayName={displayName}


                                           getGatheringColor={getGatheringColor}

                                           getStandardGatheringAssignments={getStandardGatheringAssignments}

                                           getBadgeInfo={getBadgeInfo}

                                           variant="grouped"

                                           showBackgroundCheckStatus={showBackgroundCheckStatus}

                                         />

                                       );

                                     })}
            </div>
          )}
        </div>
      </div>

      {/* Visitors Section */}
      {people.filter(p => p.peopleType === 'local_visitor' || p.peopleType === 'traveller_visitor').length > 0 && (
        <div className="bg-white dark:bg-gray-800 shadow rounded-lg">
          <div className="px-4 py-5 sm:p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg leading-6 font-medium text-gray-900 dark:text-gray-100">
                Visitors ({recentVisitorGroups.flatMap(g => g.members).length + olderVisitorGroups.flatMap(g => g.members).length})
              </h3>
            </div>

            <div className="space-y-4">
              {/* Recent Visitors (configurable week-based filtering from last weekend) */}
              {recentVisitorGroups.length > 0 && (
                <>
                  <h4 className="text-md font-medium text-gray-800 dark:text-gray-200">Recent (attended within configured weeks from last weekend)</h4>
                  {groupByFamily ? (
                    // Grouped by family view
                    <div className="space-y-4">
                      {recentVisitorGroups.map((group: any) => (
                        <div key={`recent-visitor-${group.familyId || 'individuals'}`} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
                          {group.familyName && (
                            <div className="flex justify-between items-center mb-3">
                              <div className="flex items-center space-x-2">
                                <h4 className="text-md font-medium text-gray-900 dark:text-gray-100">
                                  {(() => {
                                    const parts = group.familyName.split(', ');
                                    if (parts.length >= 2) {
                                      return `${parts[0].toUpperCase()}, ${parts.slice(1).join(', ')}`;
                                    }
                                    return group.familyName;
                                  })()}
                                </h4>
                                {(() => {
                                  const hasLocalVisitor = group.members.some((m: Person) => m.peopleType === 'local_visitor');
                                  const hasTravellerVisitor = group.members.some((m: Person) => m.peopleType === 'traveller_visitor');
                                  return (
                                    <>
                                      {hasLocalVisitor && (
                                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800">
                                          Local Visitor
                                        </span>
                                      )}
                                      {hasTravellerVisitor && (
                                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-purple-100 text-purple-800">
                                          Traveller Visitor
                                        </span>
                                      )}
                                    </>
                                  );
                                })()}
                                <button
                                  onClick={() => handleOpenNotes(group)}
                                  className="p-1 text-gray-400 hover:text-gray-600 transition-colors"
                                  title="Family Notes"
                                >
                                  <DocumentTextIcon className="h-4 w-4" />
                                </button>
                                {!familyIsAuthorityLocked(group.familyId) && <button
                                  onClick={() => {
                                    const familyId = group.familyId;
                                    if (familyId) {
                                      setFamilyEditor({
                                        familyId,
                                        familyName: group.familyName || '',
                                        familyType: group.members.some((m: Person) => m.peopleType === 'local_visitor') ? 'local_visitor' : 
                                                   group.members.some((m: Person) => m.peopleType === 'traveller_visitor') ? 'traveller_visitor' : 'regular',
                                        memberIds: group.members.map((m: Person) => m.id),
                                        addMemberQuery: ''
                                      });
                                      setShowFamilyEditorModal(true);
                                    }
                                  }}
                                  className="hidden sm:inline-flex p-1 text-gray-400 hover:text-gray-600 transition-colors"
                                  title="Family Settings"
                                >
                                  <PencilIcon className="h-4 w-4" />
                                </button>}
                              </div>
                              <div className="flex items-center space-x-2">
                                <span className="hidden sm:inline text-sm text-gray-500 dark:text-gray-400">
                                  {group.members.length} visitor{group.members.length !== 1 ? 's' : ''}
                                </span>
                                <input
                                  type="checkbox"
                                  checked={group.members.every((person: Person) => selectedPeople.includes(person.id))}
                                  onChange={() => {
                                    const allSelected = group.members.every((person: Person) => selectedPeople.includes(person.id));
                                    if (allSelected) {
                                      setSelectedPeople(prev => prev.filter(id => !group.members.map((p: Person) => p.id).includes(id)));
                                    } else {
                                      setSelectedPeople(prev => [...prev, ...group.members.map((p: Person) => p.id)]);
                                    }
                                  }}
                                  className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                />
                              </div>
                            </div>
                          )}
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                            {group.members.map((person: Person) => {

                              const displayName = getPersonDisplayName(person, group.familyName);


                              return (

                                <AuthorityPersonCard

                                  key={person.id}

                                  person={person}
                                  medicalNotesIndicator={medicalNotesIndicator}

                                  isSelected={selectedPeople.includes(person.id)}

                                  onToggleSelection={togglePersonSelection}

                                  displayName={displayName}


                                  getGatheringColor={getGatheringColor}

                                  getStandardGatheringAssignments={getStandardGatheringAssignments}

                                  getBadgeInfo={getBadgeInfo}

                                  variant="grouped"

                                  showBackgroundCheckStatus={showBackgroundCheckStatus}

                                />

                              );

                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    // Individual view
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                      {recentVisitorGroups.flatMap((group: any) => 
                        group.members.map((person: Person) => {
                          const displayName = getFullPersonDisplayName(person);
                          
                          return (
                            <div
                              key={person.id}
                              className={`p-3 rounded-md border-2 border-gray-200 dark:border-gray-600 cursor-pointer transition-colors ${
                                selectedPeople.includes(person.id)
                                  ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/30'
                                  : 'hover:bg-gray-50 dark:hover:bg-gray-700'
                              }`}
                              onClick={() => togglePersonSelection(person.id)}
                            >
                              <div className="flex items-center space-x-3 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={selectedPeople.includes(person.id)}
                                  onChange={() => togglePersonSelection(person.id)}
                                  className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 shrink-0"
                                  onClick={(e) => e.stopPropagation()}
                                />
                                <div className="flex items-center space-x-2 min-w-0">
                                  <span className="truncate text-sm font-medium text-gray-900 dark:text-gray-100" title={displayName}>{displayName}</span>
                                  {showBackgroundCheckStatus && !person.isChild && (
                                    <BackgroundCheckShield cleared={person.pcoBackgroundCheckCleared} className="w-4 h-4" />
                                  )}
                                  {(() => {
                                    const standardGatherings = getStandardGatheringAssignments(person.gatheringAssignments);
                                    return standardGatherings.length > 0 && (
                                      <div className="flex items-center space-x-1">
                                        {standardGatherings.map(gathering => (
                                          <div
                                            key={gathering.id}
                                            className={`w-2 h-2 rounded-full ${getGatheringColor(gathering.id)}`}
                                            title={gathering.name}
                                          ></div>
                                        ))}
                                      </div>
                                    );
                                  })()}
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Less recently attended visitors (suggested word: Infrequent) */}
              {olderVisitorGroups.length > 0 && (
                <div className="mt-6">
                  <div className="flex items-center justify-between">
                    <h4 className="text-md font-medium text-gray-800 dark:text-gray-200">Infrequent</h4>
                    <button
                      type="button"
                      onClick={() => setShowArchivedVisitors(v => !v)}
                      className="text-sm font-medium text-primary-600 dark:text-gray-300 hover:text-primary-700 dark:hover:text-white"
                    >
                      {showArchivedVisitors ? 'Hide' : `Show (${olderVisitorGroups.reduce((acc, g) => acc + g.members.length, 0)})`}
                    </button>
                  </div>
                  {showArchivedVisitors && (
                    groupByFamily ? (
                      // Grouped by family view
                      <div className="space-y-4 mt-3">
                        {olderVisitorGroups.map((group: any) => (
                          <div key={`older-visitor-${group.familyId || 'individuals'}`} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
                            {group.familyName && (
                              <div className="flex justify-between items-center mb-3">
                                <div className="flex items-center space-x-2">
                                  <h4 className="text-md font-medium text-gray-900 dark:text-gray-100">
                                    {(() => {
                                      const parts = group.familyName.split(', ');
                                      if (parts.length >= 2) {
                                        return `${parts[0].toUpperCase()}, ${parts.slice(1).join(', ')}`;
                                      }
                                      return group.familyName;
                                    })()}
                                  </h4>
                                  <button
                                    onClick={() => handleOpenNotes(group)}
                                    className="p-1 text-gray-400 hover:text-gray-600 transition-colors"
                                    title="Family Notes"
                                  >
                                    <DocumentTextIcon className="h-4 w-4" />
                                  </button>
                                  {!familyIsAuthorityLocked(group.familyId) && <button
                                    onClick={() => {
                                      const familyId = group.familyId;
                                      if (familyId) {
                                        setFamilyEditor({
                                          familyId,
                                          familyName: group.familyName || '',
                                          familyType: group.members.some((m: Person) => m.peopleType === 'local_visitor') ? 'local_visitor' : 
                                                     group.members.some((m: Person) => m.peopleType === 'traveller_visitor') ? 'traveller_visitor' : 'regular',
                                          memberIds: group.members.map((m: Person) => m.id),
                                          addMemberQuery: ''
                                        });
                                        setShowFamilyEditorModal(true);
                                      }
                                    }}
                                    className="hidden sm:inline-flex p-1 text-gray-400 hover:text-gray-600 transition-colors"
                                    title="Family Settings"
                                  >
                                    <PencilIcon className="h-4 w-4" />
                                  </button>}
                                </div>
                                <div className="flex items-center space-x-2">
                                  <span className="hidden sm:inline text-sm text-gray-500 dark:text-gray-400">
                                    {group.members.length} visitor{group.members.length !== 1 ? 's' : ''}
                                  </span>
                                  <input
                                    type="checkbox"
                                    checked={group.members.every((person: Person) => selectedPeople.includes(person.id))}
                                    onChange={() => {
                                      const allSelected = group.members.every((person: Person) => selectedPeople.includes(person.id));
                                      if (allSelected) {
                                        setSelectedPeople(prev => prev.filter(id => !group.members.map((p: Person) => p.id).includes(id)));
                                      } else {
                                        setSelectedPeople(prev => [...prev, ...group.members.map((p: Person) => p.id)]);
                                      }
                                    }}
                                    className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                  />
                                </div>
                              </div>
                            )}
                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                              {group.members.map((person: Person) => {

                                const displayName = getPersonDisplayName(person, group.familyName);


                                return (

                                  <AuthorityPersonCard

                                    key={person.id}

                                    person={person}
                                    medicalNotesIndicator={medicalNotesIndicator}

                                    isSelected={selectedPeople.includes(person.id)}

                                    onToggleSelection={togglePersonSelection}

                                    displayName={displayName}


                                    getGatheringColor={getGatheringColor}

                                    getStandardGatheringAssignments={getStandardGatheringAssignments}

                                    getBadgeInfo={getBadgeInfo}

                                    variant="grouped"

                                    showBackgroundCheckStatus={showBackgroundCheckStatus}

                                  />

                                );

                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      // Individual view
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6 mt-3">
                        {olderVisitorGroups.flatMap((group: any) => 
                          group.members.map((person: Person) => {
                            const displayName = getFullPersonDisplayName(person);
                            
                            return (
                              <div
                                key={person.id}
                                className={`p-3 rounded-md border-2 border-gray-200 dark:border-gray-600 cursor-pointer transition-colors ${
                                  selectedPeople.includes(person.id)
                                    ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/30'
                                    : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                                }`}
                                onClick={() => togglePersonSelection(person.id)}
                              >
                                <div className="flex items-center space-x-3 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={selectedPeople.includes(person.id)}
                                    onChange={() => togglePersonSelection(person.id)}
                                    className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 shrink-0"
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                  <div className="flex items-center space-x-2 min-w-0">
                                    <span className="truncate text-sm font-medium text-gray-900 dark:text-gray-100" title={displayName}>{displayName}</span>
                                    {showBackgroundCheckStatus && !person.isChild && (
                                      <BackgroundCheckShield cleared={person.pcoBackgroundCheckCleared} className="w-4 h-4" />
                                    )}
                                    {(() => {
                                      const standardGatherings = getStandardGatheringAssignments(person.gatheringAssignments);
                                      return standardGatherings.length > 0 && (
                                        <div className="flex items-center space-x-1">
                                          {standardGatherings.map(gathering => (
                                            <div
                                              key={gathering.id}
                                              className={`w-2 h-2 rounded-full ${getGatheringColor(gathering.id)}`}
                                              title={gathering.name}
                                            ></div>
                                          ))}
                                        </div>
                                      );
                                    })()}
                                  </div>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Archived People Section */}
      {archivedPeople && archivedPeople.length > 0 && (
        <div className="bg-white dark:bg-gray-800 shadow rounded-lg">
          <div className="px-4 py-5 sm:p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg leading-6 font-medium text-gray-900 dark:text-gray-100">Archived People ({archivedPeople.length})</h3>
              <button
                type="button"
                onClick={() => setShowArchivedPeople(v => !v)}
                className="text-sm font-medium text-primary-600 dark:text-gray-300 hover:text-primary-700 dark:hover:text-white"
              >
                {showArchivedPeople ? 'Hide' : `Show (${archivedPeople.length})`}
              </button>
            </div>
            {showArchivedPeople && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-x-3 gap-y-6">
                {archivedPeople.map((person: Person) => {
                  const displayName = getPersonDisplayName(person); // No family context for archived
                  const locked = isAuthorityLocked(person.externalLinks, authorityProvider, peopleEditingLocked);
                  
                  return (
                    <div 
                      key={`arch-${person.id}`} 
                      className={`flex items-center justify-between p-3 rounded-md border-2 border-gray-200 dark:border-gray-600 hover:border-gray-300 dark:hover:border-gray-500`}
                    >
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                        {displayName}
                      </div>
                      <div className="text-xs text-gray-500">
                        {person.peopleType === 'local_visitor' ? 'Local Visitor' : person.peopleType === 'traveller_visitor' ? 'Traveller Visitor' : ''}
                      </div>
                    </div>
                    <ActionMenu
                      items={locked ? [{
                        label: 'Delete Permanently',
                        icon: <TrashIcon className="h-4 w-4" />,
                        onClick: () => setProviderNoticeAction('delete'),
                        hidden: !isAdmin,
                      }] : [
                        ...restoreMenuItems(person),
                        {
                          label: 'Delete Permanently',
                          icon: <TrashIcon className="h-4 w-4" />,
                          onClick: () => confirmPermanentDelete(person.id, `${person.firstName} ${person.lastName}`),
                          className: 'text-red-600 hover:bg-red-50',
                          hidden: !isAdmin,
                        }
                      ]}
                    />
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add People Modal */}
      <AddPeopleModal
        allowManual={authorityProvider === 'none' || !peopleEditingLocked}
        canAddRegulars={regularsAllowed}
        providerContent={isAdmin ? <PeopleImportDialog embedded isOpen={showAddModal}
          allowImport={authorityProvider === 'none' || !peopleEditingLocked}
          onClose={() => setShowAddModal(false)}
          onApplied={async () => { await loadPeople(); await loadFamilies(); showSuccess('People imported successfully.'); }}
        /> : undefined}
        initialMethod={addMethod}
        isOpen={showAddModal}
        onClose={() => setShowAddModal(false)}
        onSuccess={async () => {
          await loadPeople();
          await loadFamilies();
          showSuccess('People added successfully');
        }}
        gatheringTypes={gatheringTypes}
        people={people}
        defaultMode={gatheringTypes.some(g => g.individualMode) ? 'individual' : 'family'}
        showModeToggle={true}
      />

      <PeopleImportDialog
        isOpen={showPeopleImport}
        initialProvider={importInitialProvider}
        initialMode={importInitialMode}
        allowImport={authorityProvider === 'none' || !peopleEditingLocked}
        onClose={() => {
          setShowPeopleImport(false);
          setImportInitialProvider(null);
          setImportInitialMode('import');
        }}
        onApplied={async () => {
          await loadPeople();
          await loadFamilies();
          showSuccess('People imported successfully.');
        }}
      />

      {/* Removed duplicate Person Details Modal */}

      {providerNoticeAction && authorityProvider !== 'none' && (
        <Dialog open onClose={() => setProviderNoticeAction(null)} className="relative z-[9999]">
          <div className="fixed inset-0 bg-gray-600/50" aria-hidden="true" />
          <div className="fixed inset-0 flex items-center justify-center p-4">
            <DialogPanel className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-md bg-white p-5 shadow-lg dark:bg-gray-800">
              <DialogTitle className="mb-4 text-lg font-medium text-gray-900 dark:text-gray-100">People managed by {authorityLabel(authorityProvider)}</DialogTitle>
              <ProviderManagedPeopleNote provider={authorityProvider} syncEnabled={peopleSyncEnabled} editingLocked={peopleEditingLocked} canViewSyncSchedule={isAdmin} />
              <div className="flex justify-end gap-3">
                <button type="button" onClick={() => setProviderNoticeAction(null)} autoFocus className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700">Close</button>
                {providerNoticeAction === 'archive' && !selectedHasAuthorityLock && (
                  <button type="button" onClick={() => {
                    setProviderNoticeAction(null);
                    selectedPeople.forEach(personId => { archivePerson(personId); });
                  }} className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700">Archive in LMPG</button>
                )}
              </div>
            </DialogPanel>
          </div>
        </Dialog>
      )}

      {/* Delete Person Confirmation Modal */}
      {showDeleteModal ? createPortal(
        <div className="fixed inset-0 bg-gray-600/50 overflow-y-auto h-full w-full z-50">
          <div className="relative top-20 mx-auto p-5 border w-11/12 md:w-1/2 lg:w-1/3 shadow-lg rounded-md bg-white dark:bg-gray-800">
            <div className="mt-3">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
                  Confirm Deletion
                </h3>
                <button
                  onClick={() => setShowDeleteModal(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <XMarkIcon className="h-6 w-6" />
                </button>
              </div>
              
              <div className="flex items-center justify-center w-12 h-12 mx-auto mb-4 bg-red-100 dark:bg-red-900/30 rounded-full">
                <TrashIcon className="h-6 w-6 text-red-600" />
              </div>
              
              <div className="text-center mb-6">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Are you sure you want to delete <strong>{deleteConfirmation.personName}</strong>? This action cannot be undone.
                </p>
              </div>
              
              <div className="flex space-x-3">
                <button
                  onClick={() => setShowDeleteModal(false)}
                  className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    await handleDeletePerson();
                    setShowDeleteModal(false);
                    setDeleteConfirmation({ personId: null, personName: '' });
                  }}
                  className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      ) : null}

      {/* Remove People Confirmation Modal */}
      {showRemoveModal ? createPortal(
        <div className="fixed inset-0 bg-gray-600/50 overflow-y-auto h-full w-full z-50">
          <div className="relative top-20 mx-auto p-5 border w-11/12 md:w-1/2 lg:w-1/3 shadow-lg rounded-md bg-white dark:bg-gray-800">
            <div className="mt-3">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
                  Confirm Removal
                </h3>
                <button
                  onClick={() => setShowRemoveModal(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <XMarkIcon className="h-6 w-6" />
                </button>
              </div>
              
              <div className="flex items-center justify-center w-12 h-12 mx-auto mb-4 bg-red-100 dark:bg-red-900/30 rounded-full">
                <TrashIcon className="h-6 w-6 text-red-600" />
              </div>
              
              <div className="text-center mb-6">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Are you sure you want to remove <strong>{removeConfirmation.peopleCount} people</strong> from this service? This action cannot be undone.
                </p>
              </div>
              
              <div className="flex space-x-3">
                <button
                  onClick={() => setShowRemoveModal(false)}
                  className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    await handleMassRemove();
                    setShowRemoveModal(false);
                    setRemoveConfirmation({ gatheringId: null, peopleCount: 0 });
                  }}
                  className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700"
                >
                  Remove
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      ) : null}

      {showPermanentDeleteModal ? createPortal(
        <div className="fixed inset-0 bg-gray-600/50 overflow-y-auto h-full w-full z-50">
          <div className="relative top-20 mx-auto p-5 border w-11/12 md:w-1/2 lg:w-1/3 shadow-lg rounded-md bg-white dark:bg-gray-800">
            <div className="mt-3">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">Permanently Delete</h3>
                <button
                  onClick={() => setShowPermanentDeleteModal(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <XMarkIcon className="h-6 w-6" />
                </button>
              </div>

              <div className="flex items-center justify-center w-12 h-12 mx-auto mb-4 bg-red-100 dark:bg-red-900/30 rounded-full">
                <TrashIcon className="h-6 w-6 text-red-600" />
              </div>

              {authorityProvider !== 'none' && Boolean(archivedPeople.find(person =>
                person.id === permanentDeleteTarget.personId
              )?.externalLinks?.[authorityProvider]) && (
                <ProviderManagedPeopleNote provider={authorityProvider} syncEnabled={peopleSyncEnabled} editingLocked={peopleEditingLocked} canViewSyncSchedule={isAdmin} />
              )}

              <div className="text-center mb-6">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  This will permanently delete <strong>{permanentDeleteTarget.personName}</strong> and related attendance records. This action cannot be undone.
                </p>
              </div>

              <div className="flex space-x-3">
                <button
                  onClick={() => setShowPermanentDeleteModal(false)}
                  className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    await handlePermanentDelete();
                    setShowPermanentDeleteModal(false);
                    setPermanentDeleteTarget({ personId: null, personName: '' });
                  }}
                  className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700"
                >
                  Delete Permanently
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      ) : null}



             {/* removed: Manage Gatherings Modal */}
       

             {/* Manage People Type Modal */}
      {/* removed: showManagePeopleTypeModal UI */}

             {/* Removed duplicate Person Details Modal */}

       {/* Delete Person Confirmation Modal */}
       {showDeleteModal && (
         <div className="fixed inset-0 bg-gray-600/50 overflow-y-auto h-full w-full z-50">
           <div className="relative top-20 mx-auto p-5 border w-11/12 md:w-1/2 lg:w-1/3 shadow-lg rounded-md bg-white dark:bg-gray-800">
             <div className="mt-3">
               <div className="flex items-center justify-between mb-4">
                 <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
                   Confirm Deletion
                 </h3>
                 <button
                   onClick={() => setShowDeleteModal(false)}
                   className="text-gray-400 hover:text-gray-600"
                 >
                   <XMarkIcon className="h-6 w-6" />
                 </button>
               </div>
               
               <div className="flex items-center justify-center w-12 h-12 mx-auto mb-4 bg-red-100 dark:bg-red-900/30 rounded-full">
                 <TrashIcon className="h-6 w-6 text-red-600" />
               </div>
               
               <div className="text-center mb-6">
                 <p className="text-sm text-gray-500 dark:text-gray-400">
                   Are you sure you want to delete <strong>{deleteConfirmation.personName}</strong>? This action cannot be undone.
                 </p>
               </div>
               
               <div className="flex space-x-3">
                 <button
                   onClick={() => setShowDeleteModal(false)}
                   className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
                 >
                   Cancel
                 </button>
                 <button
                   onClick={async () => {
                     await handleDeletePerson();
                     setShowDeleteModal(false);
                     setDeleteConfirmation({ personId: null, personName: '' });
                   }}
                   className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700"
                 >
                   Delete
                 </button>
               </div>
             </div>
           </div>
         </div>
       )}

       {/* Remove People Confirmation Modal */}
       {showRemoveModal && (
         <div className="fixed inset-0 bg-gray-600/50 overflow-y-auto h-full w-full z-50">
           <div className="relative top-20 mx-auto p-5 border w-11/12 md:w-1/2 lg:w-1/3 shadow-lg rounded-md bg-white dark:bg-gray-800">
             <div className="mt-3">
               <div className="flex items-center justify-between mb-4">
                 <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">
                   Confirm Removal
                 </h3>
                 <button
                   onClick={() => setShowRemoveModal(false)}
                   className="text-gray-400 hover:text-gray-600"
                 >
                   <XMarkIcon className="h-6 w-6" />
                 </button>
               </div>
               
               <div className="flex items-center justify-center w-12 h-12 mx-auto mb-4 bg-red-100 dark:bg-red-900/30 rounded-full">
                 <TrashIcon className="h-6 w-6 text-red-600" />
               </div>
               
               <div className="text-center mb-6">
                 <p className="text-sm text-gray-500 dark:text-gray-400">
                   Are you sure you want to remove <strong>{removeConfirmation.peopleCount} people</strong> from this service? This action cannot be undone.
                 </p>
               </div>
               
               <div className="flex space-x-3">
                 <button
                   onClick={() => setShowRemoveModal(false)}
                   className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
                 >
                   Cancel
                 </button>
                 <button
                   onClick={async () => {
                     await handleMassRemove();
                     setShowRemoveModal(false);
                     setRemoveConfirmation({ gatheringId: null, peopleCount: 0 });
                   }}
                   className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700"
                 >
                   Remove
                 </button>
               </div>
             </div>
           </div>
         </div>
       )}

       {/* removed: showEditPersonModal UI */}

       {/* removed: showManageFamiliesModal UI */}
       

       {linkTarget && (
         <PlanningCenterLinkDialog person={linkTarget} onClose={() => setLinkTarget(null)} onLinked={() => {
           setLinkTarget(null);
           setSelectedPeople([]);
           showSuccess('Person linked to Planning Center.');
           void loadPeople();
         }} />
       )}
       {/* Floating Action Buttons */}
       {selectedPeople.length > 0 ? (
         <div className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 flex flex-col space-y-2 z-[9999]">
           {isAdmin && authorityProvider === 'planning_center' && singleSelection &&
              !singleSelection.planningCenterId && !singleSelection.externalLinks?.planning_center && (
             <button type="button" onClick={() => setLinkTarget(singleSelection)}
               className="ml-auto flex items-center gap-3 rounded-lg bg-white px-3 py-2 text-sm font-medium text-primary-700 shadow-lg hover:bg-gray-50 dark:bg-gray-800 dark:text-primary-300">
               Link to Planning Center person… <LinkIcon aria-hidden="true" className="h-5 w-5" />
             </button>
           )}
           <div className="flex items-center justify-end space-x-3">
             <div className="bg-white dark:bg-gray-800 px-3 py-2 rounded-lg shadow-lg text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                Edit Selected
             </div>
             <button
                onClick={() => {
                  // Initialize mass edit with meaningful data from selected people
                  const selectedPeopleData = people.filter(p => selectedPeople.includes(p.id));
                  
                  // Initialize assignments based on current gathering assignments
                  const assignments: { [key: number]: boolean } = {};
                  const originalAssignments: { [key: number]: Set<number> } = {};
                  
                  // Check if all selected people have the same gathering assignments
                  const allGatheringIds = new Set<number>();
                  selectedPeopleData.forEach(person => {
                    person.gatheringAssignments?.forEach(gathering => {
                      allGatheringIds.add(gathering.id);
                    });
                  });
                  
                  // Initialize assignments based on common standard gatherings
                  gatheringTypes
                    .filter(g => g.attendanceType !== 'headcount')
                    .forEach(g => {
                      const hasGathering = selectedPeopleData.every(person => 
                        person.gatheringAssignments?.some(ga => ga.id === g.id)
                      );
                      assignments[g.id] = hasGathering;
                    });
                  
                  // Store original assignments for each person
                  selectedPeopleData.forEach(person => {
                    originalAssignments[person.id] = new Set(
                      person.gatheringAssignments?.map(g => g.id) || []
                    );
                  });
                  
                  // Determine common family info
                  const familyIds = new Set(selectedPeopleData.map(p => p.familyId).filter(Boolean));
                  let familyInput = '';
                  let selectedFamilyId: number | null = null;
                  
                  if (familyIds.size === 1) {
                    // All people are in the same family
                    const familyId = Array.from(familyIds)[0];
                    const family = families.find(f => f.id === familyId);
                    if (family) {
                      familyInput = family.familyName;
                      selectedFamilyId = familyId;
                    }
                  }
                  
                  // Determine common people type
                  const peopleTypes = new Set(selectedPeopleData.map(p => p.peopleType));
                  let peopleType: '' | 'regular' | 'local_visitor' | 'traveller_visitor' = '';
                  if (peopleTypes.size === 1) {
                    peopleType = Array.from(peopleTypes)[0];
                  }
                  
                  // Determine common isChild status
                  const childStatuses = new Set(selectedPeopleData.map(p => !!p.isChild));
                  let isChild: '' | 'true' | 'false' = '';
                  if (childStatuses.size === 1) {
                    isChild = Array.from(childStatuses)[0] ? 'true' : 'false';
                  }
                  
                  // Determine common last name (only if all have same last name)
                  const lastNames = new Set(selectedPeopleData.map(p => p.lastName));
                  let lastName = '';
                  if (lastNames.size === 1) {
                    lastName = Array.from(lastNames)[0];
                  }
                  
                  // Pre-fill badge fields
                  let badgeText = '';
                  let badgeColor = '';
                  let badgeIcon = '';
                  if (selectedPeople.length === 1) {
                    const p = selectedPeopleData[0];
                    const isChildBool = !!p.isChild;
                    badgeText = p.badgeText || (isChildBool ? badgeConfig.child.defaultText : (badgeConfig.adult.defaultText || ''));
                    badgeColor = p.badgeColor || (isChildBool ? badgeConfig.child.defaultColor : (badgeConfig.adult.defaultColor || ''));
                    badgeIcon = p.badgeIcon || (isChildBool ? badgeConfig.child.defaultIcon : (badgeConfig.adult.defaultIcon || ''));
                  } else if (selectedPeople.length > 1 && childStatuses.size === 1) {
                    // All same age group - pre-fill with defaults so user can customize
                    const allChildren = Array.from(childStatuses)[0];
                    badgeText = allChildren ? badgeConfig.child.defaultText : (badgeConfig.adult.defaultText || '');
                    badgeColor = allChildren ? badgeConfig.child.defaultColor : (badgeConfig.adult.defaultColor || '');
                    badgeIcon = allChildren ? badgeConfig.child.defaultIcon : (badgeConfig.adult.defaultIcon || '');
                  }

                  setMassEdit({
                    familyInput,
                    selectedFamilyId,
                    newFamilyName: '',
                    firstName: selectedPeople.length === 1 ? selectedPeopleData[0].firstName : '',
                    lastName,
                    peopleType,
                    isChild,
                    badgeText,
                    badgeColor,
                    badgeIcon,
                    assignments,
                    initialAssignments: { ...assignments },
                    originalAssignments,
                    applyToWholeFamily: false
                  });
                  setModalSelectedCount(selectedPeople.length); // Set the count directly
                  setShowMassEditModal(true);
                }}
               className="w-14 h-14 bg-blue-600 hover:bg-blue-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200"
                title="Edit Selected"
             >
               <PencilIcon className="h-6 w-6" />
             </button>
           </div>
           {selectedPeople.length >= 1 && selectedPeople.length <= 15 && (
             <div className="flex items-center justify-end space-x-3">
               <div className="bg-white dark:bg-gray-800 px-3 py-2 rounded-lg shadow-lg text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                  View Attendance
               </div>
               <button
                  onClick={() => setShowAttendanceHistoryModal(true)}
                 className="w-14 h-14 bg-green-600 hover:bg-green-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200"
                  title="View Attendance"
               >
                 <CalendarDaysIcon className="h-6 w-6" />
               </button>
             </div>
           )}
           {/* Explain provider control instead of archiving a managed selection. */}
           <div className="flex items-center justify-end space-x-3">
             <div className="bg-white dark:bg-gray-800 px-3 py-2 rounded-lg shadow-lg text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                Archive Selected
             </div>
             <button
                onClick={() => {
                  if (selectedHasProviderLink) {
                    setProviderNoticeAction('archive');
                    return;
                  }
                  // Archive all selected people
                  selectedPeople.forEach(personId => {
                    archivePerson(personId);
                  });
                }}
               className="w-14 h-14 bg-red-600 hover:bg-red-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200"
                title="Archive Selected"
             >
               <TrashIcon className="h-6 w-6" />
             </button>
           </div>

           {/* Admin duplicate correction can retain one compatible provider identity. */}
           {isAdmin && selectedPeople.length >= 2 && (
               <div className="flex items-center justify-end space-x-3">
                 <div className="bg-white dark:bg-gray-800 px-3 py-2 rounded-lg shadow-lg text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
                  Merge
                 </div>
                 <button
                  onClick={() => openMergeModal('deduplicate')}
                   className="w-14 h-14 bg-orange-600 hover:bg-orange-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200"
                  title="Merge (deduplicate)"
                 >
                   <ArrowPathIcon className="h-6 w-6" />
                 </button>
               </div>
           )}
           {/* Assign caregiver button */}
           <div className="flex items-center justify-end space-x-3">
             <div className="bg-white dark:bg-gray-800 px-3 py-2 rounded-lg shadow-lg text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">
               Assign Caregiver
             </div>
             <button
               onClick={() => { setShowBulkCaregiverModal(true); setBulkCaregiverSearch(''); loadCaregiverOptions(); }}
               className="w-14 h-14 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200"
               title="Assign caregiver to selected families"
             >
               <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                 <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                   d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
               </svg>
             </button>
           </div>
         </div>
        ) : (isAdmin || authorityProvider === 'none' || !peopleEditingLocked) ? (
         <div className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 z-[9999] flex items-center gap-2">
           {people.length === 0 && (
             <div className="bg-white/90 dark:bg-gray-800/95 backdrop-blur rounded-lg shadow-lg dark:shadow-none border border-primary-200 dark:border-primary-700 px-4 h-14 flex items-center justify-center text-primary-800 dark:text-primary-200 animate-slide-right">
               <p className="text-base font-semibold whitespace-nowrap">Add People Here</p>
             </div>
           )}
           <button type="button" aria-label="Add people" onClick={() => openAddModal()}
             className="w-14 h-14 shrink-0 bg-primary-600 hover:bg-primary-700 text-white rounded-lg shadow-lg flex items-center justify-center transition-colors duration-200">
             <PlusIcon className="h-6 w-6" />
           </button>

         </div>
       ) : null}

       {/* Merge Modal */}
      <MergeModal
        isOpen={showMergeModal}
        onClose={() => setShowMergeModal(false)}
        onSuccess={async (message) => {
          setSelectedPeople([]);
          await loadPeople();
          await loadFamilies();
          showSuccess(message);
        }}
        mergeMode={mergeMode}
        selectedPeople={selectedPeople}
        people={people}
        families={families}
      />

      {/* Caregiver Popover Modal */}
      {caregiverPopoverFamilyId !== null && (() => {
        const familyId = caregiverPopoverFamilyId;
        const caregivers = familyCaregivers[familyId] || [];
        return (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4"
               onClick={() => setCaregiverPopoverFamilyId(null)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-sm w-full p-5"
                 onClick={e => e.stopPropagation()}>
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Caregivers</h3>
                <button onClick={() => setCaregiverPopoverFamilyId(null)} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">✕</button>
              </div>

              {caregivers.length === 0 ? (
                <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">No caregivers assigned.</p>
              ) : (
                <ul className="mb-3 space-y-2">
                  {caregivers.map(cg => (
                    <li key={cg.id} className="flex justify-between items-center text-sm">
                      <span className="text-gray-800 dark:text-gray-200">
                        {cg.first_name} {cg.last_name}
                        <span className="ml-1 text-xs text-gray-400">({cg.caregiver_type})</span>
                      </span>
                      <button
                        onClick={() => handleRemoveCaregiver(familyId, cg.id)}
                        className="text-red-400 hover:text-red-600 text-xs"
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div>
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase mb-1">Add caregiver</p>
                <input
                  type="text"
                  placeholder="Filter..."
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-md px-3 py-2 text-base bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 mb-2 sm:text-sm"
                  value={caregiverSearch}
                  onChange={e => setCaregiverSearch(e.target.value)}
                  autoFocus
                />
                {caregiverOptionsLoading ? (
                  <p className="text-sm text-gray-400 py-2 text-center">Loading...</p>
                ) : (
                  <ul className="border border-gray-200 dark:border-gray-600 rounded-md max-h-48 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
                    {allCaregiverOptions
                      .filter(o => {
                        const q = caregiverSearch.toLowerCase();
                        return !q || `${o.first_name} ${o.last_name}`.toLowerCase().includes(q);
                      })
                      .map(result => {
                        const alreadyAssigned = caregivers.some(cg =>
                          (result.type === 'user' && cg.user_id === result.id) ||
                          (result.type === 'contact' && cg.contact_id === result.id)
                        );
                        return (
                          <li key={`${result.type}-${result.id}`}>
                            <button
                              onClick={() => !alreadyAssigned && handleAddCaregiver(familyId, result)}
                              disabled={alreadyAssigned}
                              className={`w-full text-left px-3 py-2 text-sm flex justify-between items-center ${
                                alreadyAssigned
                                  ? 'text-gray-400 dark:text-gray-500 cursor-default'
                                  : 'hover:bg-gray-50 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100'
                              }`}
                            >
                              <span>{result.first_name} {result.last_name}</span>
                              <span className="text-xs text-gray-400 dark:text-gray-500">{alreadyAssigned ? 'assigned' : result.type}</span>
                            </button>
                          </li>
                        );
                      })}
                    {allCaregiverOptions.filter(o => {
                      const q = caregiverSearch.toLowerCase();
                      return !q || `${o.first_name} ${o.last_name}`.toLowerCase().includes(q);
                    }).length === 0 && (
                      <li className="px-3 py-2 text-sm text-gray-400 dark:text-gray-500">No matches</li>
                    )}
                  </ul>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Bulk Assign Caregiver Modal */}
      {showBulkCaregiverModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4"
             onClick={() => setShowBulkCaregiverModal(false)}>
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-sm w-full p-5"
               onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-3">
              <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Assign caregiver</h3>
              <button onClick={() => setShowBulkCaregiverModal(false)} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">✕</button>
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
              Select a user or contact to assign as caregiver for the selected families.
            </p>
            <input
              type="text"
              placeholder="Filter..."
              className="w-full border border-gray-300 dark:border-gray-600 rounded-md px-3 py-2 text-base bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 mb-2 sm:text-sm"
              value={bulkCaregiverSearch}
              onChange={e => setBulkCaregiverSearch(e.target.value)}
              autoFocus
            />
            {caregiverOptionsLoading ? (
              <p className="text-sm text-gray-400 py-2 text-center">Loading...</p>
            ) : (
              <ul className="border border-gray-200 dark:border-gray-600 rounded-md max-h-56 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
                {allCaregiverOptions
                  .filter(o => {
                    const q = bulkCaregiverSearch.toLowerCase();
                    return !q || `${o.first_name} ${o.last_name}`.toLowerCase().includes(q);
                  })
                  .map(result => (
                    <li key={`${result.type}-${result.id}`}>
                      <button
                        onClick={() => handleBulkAssignCaregiver(result)}
                        disabled={bulkAssigning}
                        className="w-full text-left px-3 py-2 text-sm flex justify-between items-center hover:bg-gray-50 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 disabled:opacity-50"
                      >
                        <span>{result.first_name} {result.last_name}</span>
                        <span className="text-xs text-gray-400 dark:text-gray-500">{result.type}</span>
                      </button>
                    </li>
                  ))}
                {allCaregiverOptions.filter(o => {
                  const q = bulkCaregiverSearch.toLowerCase();
                  return !q || `${o.first_name} ${o.last_name}`.toLowerCase().includes(q);
                }).length === 0 && (
                  <li className="px-3 py-2 text-sm text-gray-400 dark:text-gray-500">No matches</li>
                )}
              </ul>
            )}
            {bulkAssigning && <p className="text-sm text-gray-500 dark:text-gray-400 mt-3">Assigning...</p>}
          </div>
        </div>
      )}

      {/* Family Notes Modal */}
      <NotesModal
        isOpen={showNotesModal}
        onClose={() => setShowNotesModal(false)}
        onSuccess={async (message, updatedFamily) => {
          // Update the local family data
          setFamilies(families.map(family =>
            family.id === updatedFamily.id
              ? { ...family, familyNotes: updatedFamily.familyNotes }
              : family
          ));
          showSuccess(message);
        }}
        family={selectedFamilyForNotes}
      />

      <AttendanceHistoryModal
        isOpen={showAttendanceHistoryModal}
        onClose={() => setShowAttendanceHistoryModal(false)}
        people={selectedPeopleForHistory}
      />
   </div>
 );
};

export default PeoplePage; 
