import type { ViewCondition } from './views';

export const workflowInstructionsMaxLength = 2000;

export const workflowComparisonOperators = ['lt', 'lte', 'gt', 'gte'] as const;
export type WorkflowCondition = ViewCondition | {
  fieldId: string;
  operator: (typeof workflowComparisonOperators)[number];
  value: string;
};

export type AssigneeSource =
  | { kind: 'user' | 'organization' | 'group' | 'user-field'; id: string }
  | { kind: 'creator' | 'previous' };

// B2-F X-W9: approval-comment contract per action. The configuration unit
// is the (action name x pre-execution state) combination (U-13 frozen
// review), which is exactly one workflow_actions row inside a version.
export type WorkflowCommentMode = 'optional' | 'required' | 'disabled';

export interface WorkflowState {
  id: string;
  code: string;
  name: string;
  instructions?: string;
  terminal: boolean;
  initial: boolean;
  assignees: AssigneeSource[];
}

export interface WorkflowAction {
  id: string;
  name: string;
  instructions?: string;
  eventType?: 'transitioned' | 'rejected';
  automationAllowed?: boolean;
  // K6: 'all' routes transitioned actions through countersign voting.
  executorMode?: 'any' | 'all';
  // B2-F X-W9: approval comment mode for this (action, pre-state) pair and
  // whether the action button is hidden on the record screen for it.
  commentMode?: WorkflowCommentMode;
  buttonHidden?: boolean;
  fromStateId: string;
  toStateId: string;
  conditions: WorkflowCondition[];
  assignees: AssigneeSource[];
}

export interface WorkflowGraph {
  states: WorkflowState[];
  actions: WorkflowAction[];
}

export interface WorkflowDefinition extends WorkflowGraph {
  version: number;
  status: 'draft' | 'published';
}
