import React from 'react';
import { render, screen } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import AddPeopleModal from './AddPeopleModal';

vi.mock('../../services/api', () => ({
  individualsAPI: { create: vi.fn(), delete: vi.fn() },
  familiesAPI: { create: vi.fn(), delete: vi.fn(), createVisitorFamily: vi.fn() },
  csvImportAPI: { copyPaste: vi.fn(), updateExisting: vi.fn(), massAssign: vi.fn() },
}));

const props = { isOpen: true, embedded: true, onClose: vi.fn(), onSuccess: vi.fn(), people: [], gatheringTypes: [] as any[], showModeToggle: true, defaultMode: 'individual' as const };

it('hides regular, spreadsheet and individual options when regulars cannot be added', () => {
  render(<AddPeopleModal {...props} canAddRegulars={false} initialMethod="csv" />);
  expect(screen.getByText('Regulars come from your Planning Center lists.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Regular Member')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Local Visitor')).toBeChecked();
  expect(screen.getByLabelText('Traveller Visitor')).toBeInTheDocument();
  expect(screen.queryByRole('tab', { name: 'TSV Upload' })).not.toBeInTheDocument();
  expect(screen.queryByRole('tab', { name: 'Copy & Paste' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
});

it('keeps every option when regulars can be added', () => {
  render(<AddPeopleModal {...props} defaultMode="family" />);
  expect(screen.getByLabelText('Regular Member')).toBeChecked();
  expect(screen.getByRole('tab', { name: 'TSV Upload' })).toBeInTheDocument();
  expect(screen.queryByText('Regulars come from your Planning Center lists.')).not.toBeInTheDocument();
});
