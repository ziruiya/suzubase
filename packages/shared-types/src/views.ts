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
  sort?: { fieldId: string; direction: 'asc' | 'desc' };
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
