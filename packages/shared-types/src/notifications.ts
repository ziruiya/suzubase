import type { ViewCondition } from './views';

export const notificationPlaceholders = /\{\{([0-9a-f-]{36})\}\}/gi;

export const notificationTriggers = ['created', 'updated', 'workflow-action', 'workflow-state', 'comment-created', 'mention', 'import'] as const;
export type NotificationTrigger = (typeof notificationTriggers)[number];
export type NotificationRecipient =
  | { kind: 'user' | 'organization' | 'group' | 'user-field'; id: string }
  | { kind: 'creator' | 'assignees' | 'comment-author' };

export interface NotificationRule {
  id: string;
  enabled: boolean;
  trigger: NotificationTrigger;
  actionId?: string;
  stateCode?: string;
  conditions: ViewCondition[];
  recipients: NotificationRecipient[];
  title: string;
  body: string;
}

/** Source classes for the R6 L8 merge. Higher priority wins the primary
 * (displayed) content when several sources land on one logical event for
 * one recipient under one purpose: workflow > condition > automation. */
export const notificationSourceKinds = ['workflow', 'condition', 'mention', 'automation', 'import'] as const;
export type NotificationSourceKind = (typeof notificationSourceKinds)[number];

export interface NotificationDelivery {
  userId: string;
  ruleKey: string;
  title: string;
  body: string;
  /** R6 L8 merge fields. purpose groups deliveries of one logical event;
   * priority/sourceKind decide the primary content and the audit trail. */
  purpose?: string;
  priority?: number;
  sourceKind?: NotificationSourceKind;
  payload?: Record<string, unknown>;
}
