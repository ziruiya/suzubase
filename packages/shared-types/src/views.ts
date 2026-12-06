import type { FieldType } from './fields';

export const listFilterOperators = {
  text: ['eq', 'ne', 'contains', 'notContains', 'nonempty', 'empty'],
  number: ['eq', 'gte', 'lte', 'range', 'nonempty', 'empty'],
  date: ['eq', 'lte', 'gte', 'range', 'nonempty', 'empty'],
  option: ['any', 'none', 'empty'],
  user: ['eq', 'empty'],
} as const;

export type ListFilterOperator = typeof listFilterOperators[keyof typeof listFilterOperators][number];
export interface ListFilter {
  fieldId: string;
  operator: ListFilterOperator;
  values: string[];
}

export function listFilterKind(type: FieldType): keyof typeof listFilterOperators | undefined {
  switch (type) {
    case 'text': case 'multiline': case 'phone': case 'email': case 'url': return 'text';
    case 'number': case 'calculation': return 'number';
    case 'date': case 'datetime': return 'date';
    case 'select': case 'radio': case 'checkbox': case 'multiselect': return 'option';
    case 'user': return 'user';
  }
}

export const listSummaryMethods = ['sum', 'average', 'max', 'min', 'count'] as const;
export type ListSummaryMethod = typeof listSummaryMethods[number];
export type ListSort = { fieldId: string; direction: 'asc' | 'desc' };

export type ViewCondition =
  | { fieldId: string; operator: 'eq' | 'ne'; value: string }
  | { fieldId: string; operator: 'empty' | 'nonempty' | 'current-user' | 'current-user-group' };

export interface SavedView {
  id: string;
  name: string;
  columns: { fieldId: string; width: number }[];
  conditions: ViewCondition[];
  workflowState?: string;
  assignedToMe?: boolean;
  pastDateFieldId?: string;
  aggregateFields?: string[];
  sort?: ListSort;
  /** Present for views authored with the list designer, including empty lists. */
  list?: {
    sorts: ListSort[];
    filters: ListFilter[];
    match: 'all' | 'any';
    summaries: { fieldId: string; method: ListSummaryMethod }[];
  };
  /** R1 G5: view kind. Absent means 'list' (legacy views). */
  type?: 'list' | 'calendar';
  /** R1 G5: calendar configuration; dateFieldId must reference a date/datetime field. */
  calendar?: { dateFieldId: string; titleFieldId: string };
  /** R1 G4: freeze the first column of the list grid. */
  freezeFirstColumn?: boolean;
}

export interface ViewConfiguration {
  views: SavedView[];
  defaultId: string | null;
}

/** R1-06 record action button: creates a prefilled draft in another app from a source record. */
export type RecordActionSource = { kind: 'field'; fieldId: string } | { kind: 'constant'; value: string };

export interface AppRecordAction {
  id: string;
  name: string;
  targetAppId: string;
  mappings: { targetFieldId: string; source: RecordActionSource }[];
}
