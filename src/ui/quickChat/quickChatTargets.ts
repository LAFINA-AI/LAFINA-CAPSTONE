/**
 * Floating LAFINA (ADR-036): where "View in LAFINA" goes for a confirmed
 * change. Built only from the local operation receipt and the current owner
 * (never from model or provider text), and consumed by `App.tsx` through
 * `quickChatPresence` with an owner check.
 */
import type {OperationReceipt} from '../../storage/assistantOperationStore';
import type {CallNavigationTarget} from '../navigation/callNavigation';

export const quickChatTargetFor = (
  ownerId: string,
  receipt: Pick<OperationReceipt, 'entityType' | 'entityId'> | null | undefined,
  openEditor = false,
): CallNavigationTarget => {
  const entityId = receipt?.entityId ?? undefined;
  const editFlag = openEditor ? {openEditor: true} : {};
  switch (receipt?.entityType) {
    case 'event':
      return {
        ownerId,
        screen: 'calendar',
        entityKind: 'event',
        entityId,
        ...editFlag,
      };
    case 'time_block':
      return {
        ownerId,
        screen: 'calendar',
        entityKind: 'block',
        entityId,
        ...editFlag,
      };
    case 'reminder':
      return {
        ownerId,
        screen: 'calendar',
        entityKind: 'reminder',
        entityId,
        ...editFlag,
      };
    case 'task':
      return {
        ownerId,
        screen: 'notes',
        notesTab: 'todo',
        entityKind: 'task',
        entityId,
        ...editFlag,
      };
    case 'note':
      return {
        ownerId,
        screen: 'notes',
        notesTab: 'notes',
        entityKind: 'note',
        entityId,
        ...editFlag,
      };
    case 'alarm':
      return {
        ownerId,
        screen: 'notes',
        notesTab: 'alarms',
        entityId,
        ...editFlag,
      };
    default:
      return {ownerId, screen: 'calendar'};
  }
};
