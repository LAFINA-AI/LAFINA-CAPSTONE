/**
 * Reviewed assistant commands (AGY-PORT 04, ADR-018).
 *
 * The assistant never writes a task, block, note or reminder by itself. It
 * prepares a private, in-memory proposal that names exactly what will change,
 * including every default it applied. Nothing is saved until the student
 * presses Confirm. Confirm re-checks the owner, the app session, the expiry and
 * the local revision of every row the proposal read, then writes the item, its
 * linked reminder (the delivery job follows through triggers), the sync outbox
 * and an operation receipt in one transaction. Cancel writes nothing. A repeated
 * Confirm returns the first receipt.
 *
 * Proposals are built only from typed, re-validated fields. Raw model output
 * never becomes a command.
 */
import {checkScheduleConflict} from '../voiceActions/conflictChecker';
import {db} from '../../storage/database';
import type {DatabaseTransaction} from '../../storage/database';
import {tasksStore} from '../../storage/tasksStore';
import type {Task, Event} from '../../storage/tasksStore';
import {timeBlocksStore} from '../../storage/timeBlocksStore';
import type {TimeBlock} from '../../storage/timeBlocksStore';
import {personalMemoryStore} from '../../storage/personalMemoryStore';
import {preferencesStore} from '../../storage/preferencesStore';
import type {StudyPeakHour} from '../../storage/preferencesStore';
import {chatMemoryStore} from '../../storage/chatMemoryStore';
import {inferStudyPeaksFromText} from '../studyPreference';
import {plannerQueries} from '../../storage/plannerQueries';
import {notesStore} from '../../storage/notesStore';
import {extractChecklistItems, toggleChecklistItem} from '../../utils/richText';
import type {Note} from '../../storage/notesStore';
import {remindersStore} from '../../storage/remindersStore';
import {reminderDeliveryStyleStore} from '../../storage/reminderDeliveryStyleStore';
import type {ReminderDeliveryStyle} from '../../storage/reminderDeliveryStyleStore';
import type {Reminder} from '../../storage/remindersStore';
import {deliveryStore, DeliveryFenceError} from '../../storage/deliveryStore';
import {remindersForSource} from '../../storage/sourceReminders';
import {
  addDaysToDate,
  endsNextDay,
  isRealDate,
  isWallTime,
} from '../../storage/eventTime';
import type {
  ReminderSourceKind,
  SourceReminderRow,
} from '../../storage/sourceReminders';
import {assistantOperationStore} from '../../storage/assistantOperationStore';
import type {OperationReceipt} from '../../storage/assistantOperationStore';
import type {RevisionEntityType} from '../../storage/assistantOperationSchema';
import {
  cancelReminderAlarm,
  finishNativeIncomingCall,
  scheduleReminderAlarm,
} from '../../scheduler/reminderAlarm';
import {getReminderPreferences} from '../../scheduler/userPreferences';
import {deletePreCachedReminderAudio} from '../tts/ttsService';
import {generateId} from '../../utils';
import {getAdaptiveScheduleRecommendation} from '../ml/timingAdvisor';
import {recordReminderInteraction} from '../ml/featureExtractor';
import {parseRrule} from '../../storage/rruleHelper';
import {createNextRecurringReminder} from '../../scheduler/reminderActions';
import {formatLocalDate, parseDateAndTime} from './fastPathParser';
import {
  addMinutesToTime,
  computeDurationMinutes,
  format12HourTime,
  isRecentReference,
  scoreEntityMatch,
} from './actionExecutor';
import {INTENT_ROUTES} from './intentRoutes';
import {applyAlarmOperation, buildAlarmDraft} from './alarmReview';
import type {AlarmOperation} from './alarmReview';
import type {RingingCallContext} from './intentRoutes';
import type {
  BulkScope,
  CrudTargetEntityType,
  ParsedIntentType,
  ValidatedIntent,
} from './types';

/** `'quick'` is Floating LAFINA's Quick Chat panel (ADR-036): its own card slot. */
export type ReviewSurface = 'chat' | 'voice' | 'quick';

/**
 * How long a proposal can be confirmed. It never confirms itself. Long enough
 * for a card made during a long call or a slow decision (audit finding 14).
 */
export const REVIEW_TTL_MS = 30 * 60 * 1000;

/** How long an immediate action can be undone from its snackbar. */
export const UNDO_TTL_MS = 2 * 60 * 1000;

const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_LENGTH = 4000;
const MAX_CATEGORY_LENGTH = 40;
const MATCH_THRESHOLD = 30;
const AMBIGUITY_MARGIN = 10;
const PRIMARY_TYPE_BONUS = 5;
const MAX_CANDIDATES_SHOWN = 5;
const DEFAULT_SNOOZE_MINUTES = 10;

type TargetType = RevisionEntityType;

interface TargetRef {
  readonly type: TargetType;
  readonly id: string;
  readonly title: string;
  readonly revision: number;
}

interface PlannedReminder {
  readonly id: string;
  readonly scheduledAt: string;
  readonly triggerAt: string;
}

type PlannedOperation =
  | {
      op: 'create_task';
      taskId: string;
      title: string;
      dueDate: string | null;
      dueTime: string | null;
      priority: 'High' | 'Medium' | 'Low';
      category: string;
      notes: string | null;
      reminder: PlannedReminder | null;
    }
  | {
      op: 'create_time_block';
      blockId: string;
      title: string;
      date: string;
      startTime: string;
      endTime: string;
      category: string;
      notes: string | null;
      recurrenceRule?: string | null;
    }
  | {
      op: 'create_event';
      eventId: string;
      title: string;
      date: string;
      startTime: string;
      endTime: string;
      category: string;
      location: string | null;
      recurrenceRule?: string | null;
      /** Rings the student's usual lead time before the event starts. */
      reminder?: PlannedReminder | null;
    }
  | {
      /** A reminder for an existing item ("30 minutes before my math exam"). */
      op: 'create_linked_reminder';
      source: TargetRef;
      title: string;
      reminder: PlannedReminder;
    }
  | {
      /** Several removals shown together on one card ("clear completed tasks", "remove all overdue items"). */
      op: 'delete_many';
      label: string;
      items: ReadonlyArray<{
        target: TargetRef;
        cascadeReminderIds: readonly string[];
      }>;
    }
  | {
      /** Bulk task completion ("mark all overdue tasks done"). */
      op: 'complete_many';
      label: string;
      items: ReadonlyArray<{target: TargetRef}>;
    }
  | {
      /** Bulk task reschedule ("move all overdue tasks to tomorrow"). */
      op: 'reschedule_many';
      label: string;
      date: string | null;
      time: string | null;
      items: ReadonlyArray<{target: TargetRef}>;
    }
  | {
      op: 'create_reminder';
      taskId: string;
      title: string;
      date: string;
      time: string;
      category: string;
      details: string | null;
      recurrenceRule: string | null;
      reminder: PlannedReminder;
    }
  | {
      op: 'create_note';
      noteId: string;
      title: string;
      body: string;
      category: string;
    }
  | {
      op: 'complete_task';
      target: TargetRef;
      isCompleted?: boolean;
      restoreReminders?: Array<{
        id: string;
        task: string;
        status: 'pending' | 'snoozed' | 'triggered';
        triggerAt: string;
      }>;
    }
  | {
      op: 'update_task';
      target: TargetRef;
      title: string;
      dueDate: string | null;
      dueTime: string | null;
      priority?: 'High' | 'Medium' | 'Low';
      category?: string;
      notes?: string | null;
      reminderChanges: ReadonlyArray<ReminderChange>;
    }
  | {
      op: 'update_schedule_item';
      target: TargetRef;
      title: string;
      date: string;
      startTime: string;
      endTime: string;
      reminderChanges: ReadonlyArray<ReminderChange>;
    }
  | {
      op: 'update_note';
      target: TargetRef;
      title: string;
      body: string;
      isPinned?: boolean;
      category?: string;
      isLowRiskMetaOnly?: boolean;
    }
  | {
      op: 'delete_item';
      target: TargetRef;
      /** The reminders the store cascade will remove, as shown on the card. */
      cascadeReminderIds: readonly string[];
    }
  | {op: 'acknowledge_reminder'; target: TargetRef; generation: number}
  | {
      op: 'snooze_reminder';
      target: TargetRef;
      generation: number;
      minutes: number;
      maxSnoozes: number;
    }
  | {
      op: 'reschedule_reminder';
      target: TargetRef;
      generation: number;
      triggerAt: string;
    }
  // Alarm plan A3: device-local alarms (alarmReview.ts).
  | AlarmOperation;

/**
 * One reminder that follows its task, event or time block when that item is
 * renamed or moved. `title` is the reminder text after the change; `triggerAt`
 * is the new alarm time, or null when only the text changes.
 */
interface ReminderChange {
  ref: TargetRef;
  title: string;
  triggerAt: string | null;
  linked: boolean;
}

/** Structured draft fields exposed for inline card editing before Confirm. */
export interface EditableProposalFields {
  readonly title: string;
  readonly date: string | null;
  readonly time: string | null;
  readonly endTime: string | null;
  readonly durationMinutes: number | null;
  readonly snoozeMinutes?: number | null;
  readonly category: string | null;
  readonly details: string | null;
  readonly supportsTitle?: boolean;
  readonly supportsDate: boolean;
  readonly supportsTime: boolean;
  readonly supportsEndTime: boolean;
  readonly supportsSnoozeMinutes?: boolean;
  readonly supportsCategory: boolean;
  readonly supportsDetails: boolean;
}

/** Patch submitted from the inline review editor. */
export interface ReviewEditPatch {
  /** "Call me" or "Notify only" for the reminder this card creates. */
  reminderDelivery?: ReminderDeliveryStyle;
  title?: string;
  date?: string | null;
  time?: string | null;
  endTime?: string | null;
  snoozeMinutes?: number | null;
  category?: string | null;
  details?: string | null;
}

/** What the student sees on the review card. Immutable. */
export interface CommandProposal {
  readonly conflictAlternatives?: readonly string[];
  readonly operationId: string;
  readonly ownerId: string;
  readonly surface: ReviewSurface;
  readonly intent: ParsedIntentType;
  /** For example "Create task" or "Delete event". */
  readonly heading: string;
  readonly title: string;
  readonly details: readonly string[];
  /** Every default the assistant filled in, stated plainly. */
  readonly assumptions: readonly string[];
  readonly warnings: readonly string[];
  readonly destructive: boolean;
  readonly expiresAt: number;
  readonly draftFields?: EditableProposalFields | null;
  /**
   * How the reminder this card creates will reach the student, or null when
   * the card creates no reminder (audit finding 16). Changeable before Confirm.
   */
  readonly reminderDelivery?: ReminderDeliveryStyle | null;
  /** One-paragraph summary for the chat transcript and speech. */
  readonly reply: string;
}

export interface ClarificationCandidate {
  readonly type: TargetType;
  readonly title: string;
  readonly when: string | null;
}

export type PrepareResult =
  | {status: 'proposal'; proposal: CommandProposal; reply: string}
  | {
      status: 'clarify';
      reply: string;
      candidates: readonly ClarificationCandidate[];
    }
  | {status: 'invalid'; reply: string};

export type ReviewRefusal =
  | 'not_found'
  | 'expired'
  | 'cancelled'
  | 'owner_mismatch'
  | 'session_ended'
  | 'stale'
  | 'failed';

export type ConfirmResult =
  | {
      status: 'applied';
      receipt: OperationReceipt;
      reply: string;
      /** True when this operation had already been applied; nothing was written again. */
      repeated: boolean;
    }
  | {status: 'refused'; reason: ReviewRefusal; reply: string};

export interface PrepareOptions {
  referenceDate?: Date;
  surface?: ReviewSurface;
  /** Identity of a ringing reminder call; makes `reschedule`/`snooze`/`acknowledge` target exactly that reminder. */
  ringingCall?: RingingCallContext | null;
  /** Explicit inline-editor clearing of an existing task's due date, time, or notes. */
  clearDueDate?: boolean;
  clearDueTime?: boolean;
  clearNotes?: boolean;
  /** Explicit inline-editor clearing of an existing alarm's label. */
  clearAlarmLabel?: boolean;
  /** Exact target ID for inline edits of an already-resolved update proposal. */
  targetId?: string;
}

interface PendingReview {
  readonly proposal: CommandProposal;
  readonly operation: PlannedOperation;
  readonly ownerId: string;
  readonly ownerEpoch: string;
  readonly sessionId: string;
  readonly expiresAt: number;
  state: 'pending' | 'cancelled' | 'refused';
  /** Null when the operation creates no reminder. */
  reminderDelivery: ReminderDeliveryStyle | null;
}

class ReviewRefusedError extends Error {
  constructor(readonly reason: ReviewRefusal, readonly userMessage?: string) {
    super(reason);
    this.name = 'ReviewRefusedError';
  }
}

let sessionId = generateId('review_session');
const reviews = new Map<string, PendingReview>();

const REFUSAL_MESSAGES: Record<ReviewRefusal, string> = {
  not_found:
    'That review is no longer available. Nothing was changed. Please ask again.',
  expired:
    'That review expired before it was confirmed. Nothing was changed. Please ask again.',
  cancelled: 'That review was cancelled. Nothing was changed.',
  owner_mismatch:
    'That review belongs to a different account. Nothing was changed.',
  session_ended:
    'That review is from an earlier session. Nothing was changed. Please ask again.',
  stale:
    'Something changed since this review was prepared, so nothing was saved. Please ask again to see the current details.',
  failed: 'I could not save that. Nothing was changed. Please try again.',
};

const refused = (reason: ReviewRefusal, message?: string): ConfirmResult => ({
  status: 'refused',
  reason,
  reply: message || REFUSAL_MESSAGES[reason],
});

// ---------------------------------------------------------------------------
// Typed re-validation of the intent fields
// ---------------------------------------------------------------------------

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TARGET_TYPES: readonly CrudTargetEntityType[] = [
  'task',
  'time_block',
  'event',
  'note',
  'reminder',
  'any',
];

class InvalidFieldError extends Error {}

const cleanText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  // Control characters from a transcript or model output never reach storage.
  // eslint-disable-next-line no-control-regex
  const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
  const trimmed = value.replace(controlChars, '').trim();
  if (!trimmed) return null;
  return trimmed.length > max
    ? `${trimmed.slice(0, max - 1).trimEnd()}…`
    : trimmed;
};

const cleanDate = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  const match =
    typeof value === 'string' ? DATE_PATTERN.exec(value.trim()) : null;
  if (!match) throw new InvalidFieldError('date');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(year, month - 1, day);
  if (
    year < 2000 ||
    year > 2100 ||
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    throw new InvalidFieldError('date');
  }
  return match[0];
};

const cleanTime = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !TIME_PATTERN.test(value.trim())) {
    throw new InvalidFieldError('time');
  }
  return value.trim();
};

const cleanMinutes = (value: unknown, max: number): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= 1 && rounded <= max ? rounded : null;
};

interface CleanIntent {
  intent: ParsedIntentType;
  title: string | null;
  targetTitle: string | null;
  newTitle: string | null;
  date: string | null;
  time: string | null;
  endTime: string | null;
  targetTime: string | null;
  durationMinutes: number | null;
  rawSnoozeMinutes: unknown;
  details: string | null;
  category: string;
  appendToNote: boolean;
  isCompleted: boolean;
  rawIsCompleted: boolean | null;
  targetEntityType: CrudTargetEntityType | null;
  priority: 'High' | 'Medium' | 'Low' | null;
  recurrenceRule: string | null;
  location: string | null;
  isPinned: boolean | null;
  newCategory: string | null;
  checklistItems: string[] | null;
  bulkScope: BulkScope | null;
  leadMinutes: number | null;
  deliveryStyle: ReminderDeliveryStyle;
  hasExplicitDeliveryStyle: boolean;
  alarmEnabled: boolean | null;
}

const cleanIntent = (intent: ValidatedIntent): CleanIntent => {
  const rawCategory = cleanText(intent.category, MAX_CATEGORY_LENGTH);
  const targetEntityType = TARGET_TYPES.includes(
    intent.targetEntityType as CrudTargetEntityType,
  )
    ? (intent.targetEntityType as CrudTargetEntityType)
    : null;
  const recurrenceRule = cleanText(intent.recurrenceRule, 256);
  if (
    recurrenceRule &&
    (!parseRrule(recurrenceRule) ||
      recurrenceRule.includes('[') ||
      recurrenceRule.includes(']'))
  ) {
    throw new InvalidFieldError('recurrence');
  }
  return {
    intent: intent.intent,
    title: cleanText(intent.title, MAX_TITLE_LENGTH),
    targetTitle: cleanText(intent.targetTitle, MAX_TITLE_LENGTH),
    newTitle: cleanText(intent.newTitle, MAX_TITLE_LENGTH),
    date: cleanDate(intent.date),
    time: cleanTime(intent.time),
    endTime: cleanTime(intent.endTime),
    targetTime: cleanTime(intent.targetTime),
    durationMinutes: cleanMinutes(intent.durationMinutes, 24 * 60),
    rawSnoozeMinutes: intent.snoozeMinutes,
    details:
      typeof intent.details === 'string' &&
      intent.details.trim().startsWith('[BATCH_CLASSES:') &&
      intent.details.trim().endsWith(']')
        ? cleanText(intent.details, 24000)
        : cleanText(intent.details, MAX_TEXT_LENGTH),
    category:
      rawCategory && rawCategory !== 'APPEND' ? rawCategory : 'Academic',
    appendToNote: rawCategory === 'APPEND',
    isCompleted: intent.isCompleted === true,
    rawIsCompleted:
      typeof intent.isCompleted === 'boolean' ? intent.isCompleted : null,
    targetEntityType,
    priority: ['High', 'Medium', 'Low'].includes(intent.priority ?? '')
      ? intent.priority!
      : null,
    recurrenceRule: recurrenceRule?.replace(/^RRULE:/i, '') ?? null,
    location: cleanText(intent.location, 120),
    isPinned: typeof intent.isPinned === 'boolean' ? intent.isPinned : null,
    newCategory: cleanText(intent.newCategory, MAX_CATEGORY_LENGTH),
    checklistItems: Array.isArray(intent.checklistItems)
      ? intent.checklistItems
          .map(item => cleanText(item, 200))
          .filter((item): item is string => Boolean(item))
      : null,
    bulkScope:
      intent.bulkScope === 'completed_tasks' ||
      intent.bulkScope === 'overdue_items' ||
      intent.bulkScope === 'date_items' ||
      intent.bulkScope === 'all_tasks' ||
      intent.bulkScope === 'all_reminders' ||
      intent.bulkScope === 'all_alarms' ||
      intent.bulkScope === 'all_notes'
        ? intent.bulkScope
        : null,
    leadMinutes: cleanMinutes(intent.leadMinutes, 7 * 24 * 60),
    deliveryStyle: intent.deliveryStyle === 'notify' ? 'notify' : 'call',
    hasExplicitDeliveryStyle:
      intent.deliveryStyle === 'notify' || intent.deliveryStyle === 'call',
    alarmEnabled:
      typeof intent.alarmEnabled === 'boolean' ? intent.alarmEnabled : null,
  };
};

/** The reminders a confirmed operation will create (each gets the card's delivery style). */
const createdReminderIds = (op: PlannedOperation): string[] => {
  switch (op.op) {
    case 'create_task':
    case 'create_event':
      return op.reminder ? [op.reminder.id] : [];
    case 'create_reminder':
    case 'create_linked_reminder':
      return [op.reminder.id];
    default:
      return [];
  }
};

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const friendlyDate = (date: string): string => {
  const match = DATE_PATTERN.exec(date);
  if (!match) return date;
  const value = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return `${WEEKDAYS[value.getDay()]}, ${
    MONTHS[value.getMonth()]
  } ${value.getDate()}, ${value.getFullYear()}`;
};

const quote = (title: string): string => `“${title}”`;

/**
 * AGY-PORT 08: an end before the start ends on the next day (the floating
 * overnight rule Calendar draws), and the review says so with that date.
 */
const overnightNote = (
  date: string,
  startTime: string,
  endTime: string,
): string | null =>
  startTime !== endTime &&
  isRealDate(date) &&
  isWallTime(startTime) &&
  isWallTime(endTime) &&
  endsNextDay(startTime, endTime)
    ? `Ends the next day, ${friendlyDate(addDaysToDate(date, 1))}.`
    : null;

const localInstant = (date: string, time: string): number =>
  new Date(`${date}T${time}:00`).getTime();

const localParts = (
  iso: string,
): {date: string | null; time: string | null} => {
  const value = new Date(iso);
  if (!Number.isFinite(value.getTime())) return {date: null, time: null};
  return {
    date: formatLocalDate(value),
    time: `${String(value.getHours()).padStart(2, '0')}:${String(
      value.getMinutes(),
    ).padStart(2, '0')}`,
  };
};

const TYPE_LABELS: Record<TargetType, string> = {
  task: 'task',
  event: 'event',
  time_block: 'time block',
  note: 'note',
  reminder: 'reminder',
};

// ---------------------------------------------------------------------------
// Target resolution with ambiguity detection
// ---------------------------------------------------------------------------

interface Candidate {
  type: TargetType;
  id: string;
  title: string;
  date: string | null;
  time: string | null;
  endTime: string | null;
  createdAt: string;
  score: number;
  task?: Task;
  event?: Event;
  block?: TimeBlock;
  note?: Note;
  reminder?: Reminder;
}

interface TargetQuery {
  title: string | null;
  date: string | null;
  time: string | null;
  endTime: string | null;
}

type Resolution =
  | {kind: 'single'; candidate: Candidate; viaRecent: boolean}
  | {kind: 'ambiguous'; candidates: Candidate[]}
  | {kind: 'none'};

const loadCandidates = (
  userId: string,
  types: readonly TargetType[],
): Candidate[] => {
  const list: Candidate[] = [];
  for (const type of types) {
    if (type === 'task') {
      for (const task of tasksStore.getAllTasks(userId)) {
        list.push({
          type,
          id: task.id,
          title: task.title,
          date: task.dueDate ?? null,
          time: task.dueTime ?? null,
          endTime: null,
          createdAt: task.createdAt || '',
          score: 0,
          task,
        });
      }
    } else if (type === 'event') {
      for (const event of tasksStore.getAllEvents(userId)) {
        list.push({
          type,
          id: event.id,
          title: event.title,
          date: event.date,
          time: event.startTime,
          endTime: event.endTime,
          createdAt: event.createdAt || '',
          score: 0,
          event,
        });
      }
    } else if (type === 'time_block') {
      for (const block of timeBlocksStore.getAll(userId)) {
        list.push({
          type,
          id: block.id,
          title: block.title,
          date: block.date,
          time: block.startTime,
          endTime: block.endTime,
          createdAt: block.createdAt || '',
          score: 0,
          block,
        });
      }
    } else if (type === 'note') {
      for (const note of notesStore.getAll(userId)) {
        list.push({
          type,
          id: note.id,
          title: note.title,
          date: null,
          time: null,
          endTime: null,
          createdAt: note.updatedAt || note.createdAt || '',
          score: 0,
          note,
        });
      }
    } else {
      for (const reminder of remindersStore.getPendingReminders(userId)) {
        const parts = localParts(reminder.scheduledAt || reminder.triggerAt);
        list.push({
          type,
          id: reminder.id,
          title: reminder.task,
          date: parts.date,
          time: parts.time,
          endTime: null,
          createdAt: reminder.createdAt || '',
          score: 0,
          reminder,
        });
      }
    }
  }
  return list;
};

const scoreCandidate = (candidate: Candidate, query: TargetQuery): number => {
  if (candidate.type === 'note' && candidate.note) {
    const titleScore = scoreEntityMatch(
      candidate.note.title,
      null,
      null,
      query.title,
      null,
      null,
    );
    const bodyScore =
      scoreEntityMatch(
        candidate.note.body,
        null,
        null,
        query.title,
        null,
        null,
      ) * 0.7;
    return Math.max(titleScore, bodyScore);
  }
  return scoreEntityMatch(
    candidate.title,
    candidate.date,
    candidate.time,
    query.title,
    query.date,
    query.time,
    candidate.endTime,
    query.endTime,
  );
};

const resolveTarget = (
  userId: string,
  types: readonly TargetType[],
  primary: readonly TargetType[],
  query: TargetQuery,
): Resolution => {
  const pool = loadCandidates(userId, types);
  if (pool.length === 0) return {kind: 'none'};

  if (isRecentReference(query.title)) {
    const preferred = pool.filter(c => primary.includes(c.type));
    const source = preferred.length > 0 ? preferred : pool;
    const newest = [...source].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )[0];
    return {kind: 'single', candidate: newest, viaRecent: true};
  }

  const scored = pool
    .map(candidate => {
      const base = scoreCandidate(candidate, query);
      return {
        ...candidate,
        score:
          base >= MATCH_THRESHOLD && primary.includes(candidate.type)
            ? base + PRIMARY_TYPE_BONUS
            : base,
      };
    })
    .filter(candidate => candidate.score >= MATCH_THRESHOLD)
    .sort(
      (a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt),
    );

  if (scored.length === 0) return {kind: 'none'};
  const best = scored[0];
  const close = scored.filter(
    candidate => candidate.score >= best.score - AMBIGUITY_MARGIN,
  );
  if (close.length > 1)
    return {
      kind: 'ambiguous',
      candidates: close.slice(0, MAX_CANDIDATES_SHOWN),
    };
  return {kind: 'single', candidate: best, viaRecent: false};
};

const describeWhen = (candidate: Candidate): string | null => {
  if (candidate.type === 'note') return null;
  if (!candidate.date && !candidate.time) return null;
  const date = candidate.date ? friendlyDate(candidate.date) : null;
  const time = candidate.time ? format12HourTime(candidate.time) : null;
  return [date, time].filter(Boolean).join(' at ');
};

const clarifyAmbiguous = (
  queryLabel: string,
  candidates: Candidate[],
): PrepareResult => {
  const listed = candidates.map(c => {
    const when = describeWhen(c);
    return `${TYPE_LABELS[c.type]} ${quote(c.title)}${
      when ? ` (${when})` : ''
    }`;
  });
  return {
    status: 'clarify',
    reply: `I found more than one match for ${quote(queryLabel)}: ${listed.join(
      '; ',
    )}. Please say the full name, date or time of the one you mean. Nothing was changed.`,
    candidates: candidates.map(c => ({
      type: c.type,
      title: c.title,
      when: describeWhen(c),
    })),
  };
};

const notFound = (
  label: string,
  query: string | null,
  time: string | null,
): PrepareResult => ({
  status: 'clarify',
  reply: `I could not find a ${label} matching ${quote(
    query || (time ? format12HourTime(time) : 'that request'),
  )}. Nothing was changed.`,
  candidates: [],
});

const refOf = (
  candidate: Candidate,
  executor: DatabaseTransaction = db,
): TargetRef => ({
  type: candidate.type,
  id: candidate.id,
  title: candidate.title,
  revision: assistantOperationStore.revisionOf(
    candidate.type,
    candidate.id,
    executor,
  ),
});

const recentAssumption = (candidate: Candidate): string =>
  `You did not name the item, so this uses your most recent ${
    TYPE_LABELS[candidate.type]
  }.`;

// ---------------------------------------------------------------------------
// Proposal builders
// ---------------------------------------------------------------------------

interface Draft {
  heading: string;
  title: string;
  details: string[];
  assumptions: string[];
  warnings: string[];
  destructive: boolean;
  operation: PlannedOperation;
  recommendedDelivery?: ReminderDeliveryStyle;
}

type BuildResult = {draft: Draft} | {result: PrepareResult};

const PEAK_WINDOW_HOURS: Record<StudyPeakHour, [number, number, string]> = {
  morning: [7, 10, 'morning study window'],
  late_morning: [10, 12, 'late morning study window'],
  afternoon: [13, 17, 'afternoon study window'],
  evening: [18, 21, 'evening study window'],
  night: [21, 24, 'night study window'],
};

const toMins = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
};

const fromMins = (mins: number): string => {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, mins));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

const findFreeSlotInWindow = (
  userId: string,
  date: string,
  startHour: number,
  endHour: number,
  durationMinutes: number,
  minMinute: number,
): string | null => {
  try {
    const yesterday = addDaysToDate(date, -1);
    const day = plannerQueries.window(userId, yesterday, date);
    const occupied: Array<[number, number]> = [];
    const pushItem = (
      itemDate: string,
      startTime?: string,
      endTime?: string,
    ) => {
      if (!startTime || !endTime) return;
      const s = toMins(startTime);
      const e = toMins(endTime);
      if (itemDate === date) {
        occupied.push([s, e > s ? e : e + 1440]);
      } else if (itemDate === yesterday && e <= s && e > 0) {
        // Overnight item from yesterday spills into [0, e] today.
        occupied.push([0, e]);
      }
    };
    for (const ev of day.events) {
      pushItem(ev.date, ev.startTime, ev.endTime);
    }
    for (const b of day.blocks) {
      pushItem(b.date, b.startTime, b.endTime);
    }
    const windowStart = Math.max(startHour * 60, minMinute);
    const windowEnd = endHour * 60;
    for (
      let cursor = windowStart;
      cursor + durationMinutes <= windowEnd;
      cursor += 30
    ) {
      const candidateEnd = cursor + durationMinutes;
      const overlaps = occupied.some(
        ([s, e]) => Math.max(cursor, s) < Math.min(candidateEnd, e),
      );
      if (!overlaps) return fromMins(cursor);
    }
  } catch {
    return null;
  }
  return null;
};

const isExplicitStudyPreferenceMemory = (memory: {
  slotKey: string | null;
  category: string;
  text: string;
}): boolean =>
  memory.slotKey === 'onboarding:study' ||
  /^prefers\s+(?:studying|focusing)\b/i.test(memory.text) ||
  /\b(?:night\s*owl|early\s*bird|morning\s+person)\b/i.test(memory.text) ||
  /\b(?:prefer|prefers|like|likes|love|usually|most\s+productive|best)\b[^.?!]{0,40}\b(?:study|studying|focus|focusing)\b/i.test(
    memory.text,
  ) ||
  /\b(?:study|studying|focus|focusing)\b[^.?!]{0,25}\b(?:best|better|prefer|prefers)\b/i.test(
    memory.text,
  );

const extractPeakHintsFromMemory = (
  userId: string,
): {peaks: StudyPeakHour[]; newestChatStudyAt: string | null} => {
  try {
    if (!chatMemoryStore.isEnabled(userId)) {
      return {peaks: [], newestChatStudyAt: null};
    }
    const memories = chatMemoryStore
      .list(userId)
      .filter(isExplicitStudyPreferenceMemory);
    const hints: StudyPeakHour[] = [];
    let newestChatStudyAt: string | null = null;
    for (const memory of memories) {
      const parsed = inferStudyPeaksFromText(memory.text);
      if (parsed.length === 0) continue;
      const stampedAt = memory.updatedAt || memory.createdAt;
      if (!newestChatStudyAt || stampedAt > newestChatStudyAt) {
        newestChatStudyAt = stampedAt;
      }
      for (const peak of parsed) {
        if (!hints.includes(peak)) hints.push(peak);
      }
    }
    return {peaks: hints, newestChatStudyAt};
  } catch {
    return {peaks: [], newestChatStudyAt: null};
  }
};

const preferredStudyStart = (
  userId: string | undefined,
  date: string,
  durationMinutes: number,
  nowMs: number,
  title: string,
  category: string,
  today: string,
): {startTime: string; label: string} | null => {
  if (!userId) return null;
  const isStudyIntent =
    /\b(?:study|studying|review|revise|revision|read|reading|prep|prepare|flashcard|practice|homework|assignment|capstone|notes?|quiz)\b/i.test(
      title,
    ) || category.toLowerCase() === 'study';
  if (!isStudyIntent) return null;

  let storedPrefs: ReturnType<typeof preferencesStore.getStored> = null;
  try {
    storedPrefs = preferencesStore.getStored(userId);
  } catch {
    storedPrefs = null;
  }
  const storedPeaks = storedPrefs?.studyPeakHours ?? [];
  const memoryHints = extractPeakHintsFromMemory(userId);
  const memoryIsNewer =
    Boolean(memoryHints.newestChatStudyAt) &&
    (!storedPrefs?.updatedAt ||
      memoryHints.newestChatStudyAt! > storedPrefs.updatedAt);
  const memoryOverridesStored = memoryHints.peaks.length > 0 && memoryIsNewer;
  const allowMemoryFallback =
    storedPeaks.length === 0 &&
    memoryHints.peaks.length > 0 &&
    (!storedPrefs?.updatedAt || memoryIsNewer);
  const peaks =
    memoryOverridesStored || allowMemoryFallback
      ? memoryHints.peaks
      : storedPeaks;
  if (peaks.length === 0) return null;

  const nowDate = new Date(nowMs);
  const rawMinMinute =
    date === today
      ? Math.ceil((nowDate.getHours() * 60 + nowDate.getMinutes() + 15) / 30) *
        30
      : 0;

  for (const peak of peaks) {
    const [startH, endH, label] = PEAK_WINDOW_HOURS[peak];
    const free = findFreeSlotInWindow(
      userId,
      date,
      startH,
      endH,
      durationMinutes,
      rawMinMinute,
    );
    if (free) return {startTime: free, label};
  }
  return null;
};

interface PlannedReminderWithAdvice {
  reminder: PlannedReminder | null;
  recommendedDelivery?: ReminderDeliveryStyle;
}

const reminderPlanWithAdvice = (
  userId: string,
  date: string,
  time: string,
  priority: 'High' | 'Medium' | 'Low',
  nowMs: number = Date.now(),
): PlannedReminderWithAdvice => {
  const at = localInstant(date, time);
  if (!Number.isFinite(at) || at <= nowMs) return {reminder: null};
  const iso = new Date(at).toISOString();
  let triggerAt = iso;
  let recommendedDelivery: ReminderDeliveryStyle | undefined;
  try {
    const rec = getAdaptiveScheduleRecommendation(userId, {
      scheduledAtIso: iso,
      priority,
    });
    if (
      Number.isFinite(Date.parse(rec.recommendedTriggerAt)) &&
      Date.parse(rec.recommendedTriggerAt) > nowMs
    ) {
      triggerAt = rec.recommendedTriggerAt;
    }
    if (rec.source === 'ml_ensemble' && rec.confidence >= 0.65) {
      recommendedDelivery =
        rec.channelRecommendation === 'notification' ? 'notify' : 'call';
    }
  } catch (error) {
    console.warn(
      '[CommandReview] Adaptive timing unavailable; keeping the requested time:',
      error,
    );
  }
  return {
    reminder: {id: generateId('rem'), scheduledAt: iso, triggerAt},
    recommendedDelivery,
  };
};

// The proposed trigger is frozen in the review; Confirm never silently recomputes it.
const adaptiveReminderLine = (reminder: PlannedReminder): string => {
  const parts = localParts(reminder.triggerAt)!;
  return `Adaptive reminder: rings ${friendlyDate(
    parts.date!,
  )} at ${format12HourTime(parts.time!)} instead of the original time.`;
};

/** "add it", "remind me about that": the item has no real name yet. */
const VAGUE_TITLE =
  /^(?:it|that|this|them|those|these|one|something|anything|stuff|things?|items?|the\s+thing)$/i;

const vagueTitleRefusal = (kind: string): BuildResult => ({
  result: {
    status: 'clarify',
    reply: `Which ${kind} do you mean? Say its name, for example "add review chapter 4 to my to-do". Nothing was changed.`,
    candidates: [],
  },
});

/**
 * A time with no date means the next time it comes around: today if it is
 * still ahead, otherwise tomorrow, said plainly on the card.
 */
const resolveUndatedTime = (
  time: string,
  today: string,
  nowMs: number,
  assumptions: string[],
  noun: string,
): string => {
  if (localInstant(today, time) > nowMs) {
    assumptions.push(
      `No date was given, so ${noun} today (${friendlyDate(today)}).`,
    );
    return today;
  }
  const tomorrow = addDaysToDate(today, 1);
  assumptions.push(
    `No date was given and ${format12HourTime(
      time,
    )} has already passed today, so ${noun} tomorrow (${friendlyDate(
      tomorrow,
    )}).`,
  );
  return tomorrow;
};

const buildCreateTask = (
  userId: string,
  c: CleanIntent,
  today: string,
  nowMs: number = Date.now(),
): BuildResult => {
  const title = c.title;
  if (!title)
    return {
      result: {
        status: 'invalid',
        reply: 'What should the task be called? Nothing was changed.',
      },
    };
  if (VAGUE_TITLE.test(title)) return vagueTitleRefusal('task');
  const assumptions: string[] = [];
  const warnings: string[] = [];
  const details: string[] = [];
  let dueDate = c.date;
  const dueTime = c.time;
  if (dueTime && !dueDate) {
    dueDate = resolveUndatedTime(
      dueTime,
      today,
      nowMs,
      assumptions,
      'it is due',
    );
  }
  let reminder: PlannedReminder | null = null;
  let recommendedDelivery: ReminderDeliveryStyle | undefined;
  if (!dueDate) {
    details.push(
      'No due date. It will be saved in Notes → To-Do (and Undated tasks in Calendar).',
    );
    details.push('No reminder (no time was given).');
  } else if (!dueTime) {
    details.push(`Due: ${friendlyDate(dueDate)} (date only, no time).`);
    details.push('No reminder (no time was given).');
  } else {
    details.push(
      `Due: ${friendlyDate(dueDate)} at ${format12HourTime(dueTime)}.`,
    );
    const plannedReminder = reminderPlanWithAdvice(
      userId,
      dueDate,
      dueTime,
      c.priority ?? 'Medium',
    );
    reminder = plannedReminder.reminder;
    recommendedDelivery = plannedReminder.recommendedDelivery;
    if (reminder)
      details.push(
        reminder.triggerAt === reminder.scheduledAt
          ? `Reminder: rings at ${format12HourTime(dueTime)}, when it is due.`
          : 'The task due time stays unchanged; the adaptive reminder time is shown below.',
      );
    else
      warnings.push(
        'That time has already passed, so no reminder will be set.',
      );
  }
  if (reminder && reminder.triggerAt !== reminder.scheduledAt)
    details.push(adaptiveReminderLine(reminder));
  const taskPriority: 'High' | 'Medium' | 'Low' = c.priority ?? 'Medium';
  if (c.priority && c.priority !== 'Medium') {
    details.push(`Priority: ${taskPriority}.`);
  }
  details.push(`Category: ${c.category}.`);
  if (c.details) details.push(`Notes: ${c.details}`);
  return {
    draft: {
      heading: 'Create task',
      title,
      details,
      assumptions,
      warnings,
      destructive: false,
      recommendedDelivery,
      operation: {
        op: 'create_task',
        taskId: generateId('task'),
        title,
        dueDate,
        dueTime: dueDate ? dueTime : null,
        priority: taskPriority,
        category: c.category,
        notes: c.details,
        reminder,
      },
    },
  };
};

const buildCreateTimeBlock = (
  c: CleanIntent,
  today: string,
  userId?: string,
  nowMs: number = Date.now(),
): BuildResult => {
  const title = c.title;
  if (!title)
    return {
      result: {
        status: 'invalid',
        reply: 'What should the time block be called? Nothing was changed.',
      },
    };
  if (VAGUE_TITLE.test(title))
    return vagueTitleRefusal(
      c.targetEntityType === 'event' ? 'event' : 'block',
    );
  const assumptions: string[] = [];
  let date = c.date ?? today;
  const isEventDraft =
    c.targetEntityType === 'event' &&
    !(c.details && c.details.startsWith('[BATCH_CLASSES:'));
  const eventDuration =
    isEventDraft && userId
      ? personalMemoryStore.getDefaultDuration(userId)
      : 60;

  let requestedDuration = c.durationMinutes ?? null;
  let durationAssumption: string | null = null;
  if (!c.endTime && !requestedDuration) {
    if (isEventDraft) {
      requestedDuration = eventDuration;
      durationAssumption = `No length was given, so it uses your default event duration (${requestedDuration} minutes).`;
    } else {
      requestedDuration = 60;
      durationAssumption = 'No length was given, so it lasts 1 hour.';
    }
  }

  if (isEventDraft && !c.time) {
    return {
      result: {
        status: 'clarify',
        reply: `What time should ${quote(title)} start?${
          !c.endTime && !c.durationMinutes
            ? ` I can use your default length of ${eventDuration} minutes.`
            : ''
        } Nothing was saved.`,
        candidates: [],
      },
    };
  }

  if (!c.date) {
    if (c.time) {
      date = resolveUndatedTime(
        c.time,
        today,
        nowMs,
        assumptions,
        'it is scheduled',
      );
    } else {
      assumptions.push(
        `No date was given, so it is scheduled today (${friendlyDate(today)}).`,
      );
    }
  }

  let startTime = c.time ?? null;
  if (!startTime) {
    const smartStudy = preferredStudyStart(
      userId,
      date,
      requestedDuration ?? 60,
      nowMs,
      title,
      c.category,
      today,
    );
    if (smartStudy) {
      startTime = smartStudy.startTime;
      assumptions.push(
        `No start time was given, so it uses your free ${
          smartStudy.label
        } (${format12HourTime(startTime)}).`,
      );
    } else {
      const nowDate = new Date(nowMs);
      const nowMins = nowDate.getHours() * 60 + nowDate.getMinutes();
      if (!c.date && date === today && nowMins >= 9 * 60) {
        const tomorrow = addDaysToDate(today, 1);
        date = tomorrow;
        // Replace the earlier "today" default assumption with tomorrow.
        const todayIdx = assumptions.findIndex(a =>
          a.startsWith('No date was given, so it is scheduled today'),
        );
        const tomorrowAssumption = `No date was given and today's open study window has passed, so it is scheduled tomorrow (${friendlyDate(
          tomorrow,
        )}).`;
        if (todayIdx >= 0) assumptions[todayIdx] = tomorrowAssumption;
        else assumptions.push(tomorrowAssumption);
        const nextDayStudy = preferredStudyStart(
          userId,
          tomorrow,
          requestedDuration ?? 60,
          nowMs,
          title,
          c.category,
          today,
        );
        if (nextDayStudy) {
          startTime = nextDayStudy.startTime;
          assumptions.push(
            `No start time was given, so it uses your free ${
              nextDayStudy.label
            } (${format12HourTime(startTime)}).`,
          );
        } else {
          startTime = '09:00';
          assumptions.push('No start time was given, so it starts at 9:00 AM.');
        }
      } else if (date === today && nowMins >= 9 * 60) {
        const nextMin = Math.ceil((nowMins + 15) / 30) * 30;
        const nextFreeToday =
          userId && nextMin + (requestedDuration ?? 60) <= 24 * 60
            ? findFreeSlotInWindow(
                userId,
                today,
                0,
                24,
                requestedDuration ?? 60,
                nextMin,
              )
            : null;
        if (nextFreeToday) {
          startTime = nextFreeToday;
          assumptions.push(
            `No start time was given, so it uses your next free slot today (${format12HourTime(
              startTime,
            )}).`,
          );
        } else {
          startTime = '09:00';
          assumptions.push('No start time was given, so it starts at 9:00 AM.');
        }
      } else {
        startTime = '09:00';
        assumptions.push('No start time was given, so it starts at 9:00 AM.');
      }
    }
  }
  let endTime = c.endTime;
  if (!endTime) {
    const duration = requestedDuration ?? 60;
    if (durationAssumption) assumptions.push(durationAssumption);
    endTime = addMinutesToTime(startTime, duration);
  }
  if (endTime === startTime) {
    return {
      result: {
        status: 'invalid',
        reply:
          'The block needs an end time after its start. Nothing was changed.',
      },
    };
  }
  interface ValidatedBatchClassItem {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    category?: string;
    notes?: string;
    recurrenceRule?: string;
  }

  const parseBatchClasses = (
    raw: string | null | undefined,
  ):
    | {
        valid: true;
        classes: ValidatedBatchClassItem[];
        firstClassLocation: string | null;
      }
    | {valid: false; error: string} => {
    if (!raw || !raw.startsWith('[BATCH_CLASSES:') || !raw.endsWith(']')) {
      return {
        valid: false,
        error:
          'The class schedule batch was incomplete or truncated. Please try scanning again. Nothing was changed.',
      };
    }
    try {
      const jsonStr = raw.slice('[BATCH_CLASSES:'.length, -1);
      const parsed = JSON.parse(jsonStr);
      const items = Array.isArray(parsed) ? parsed : parsed?.classes;
      const firstClassLocation =
        !Array.isArray(parsed) && typeof parsed?.firstClassLocation === 'string'
          ? parsed.firstClassLocation
          : null;
      if (!Array.isArray(items)) {
        return {
          valid: false,
          error: 'The class schedule batch was invalid. Nothing was changed.',
        };
      }
      const classes: ValidatedBatchClassItem[] = [];
      for (const item of items) {
        const itemTitle =
          typeof item?.title === 'string'
            ? item.title.trim().slice(0, 120)
            : '';
        const itemDate = typeof item?.date === 'string' ? item.date.trim() : '';
        const itemStartTime =
          typeof item?.startTime === 'string' ? item.startTime.trim() : '';
        const itemEndTime =
          typeof item?.endTime === 'string' ? item.endTime.trim() : '';
        if (
          !itemTitle ||
          !isRealDate(itemDate) ||
          !isWallTime(itemStartTime) ||
          !isWallTime(itemEndTime) ||
          itemEndTime === itemStartTime
        ) {
          return {
            valid: false,
            error: `Class "${
              itemTitle || 'entry'
            }" has an invalid date or time range. Nothing was changed.`,
          };
        }
        classes.push({
          title: itemTitle,
          date: itemDate,
          startTime: itemStartTime,
          endTime: itemEndTime,
          category:
            typeof item?.category === 'string' && item.category.trim()
              ? item.category.trim().slice(0, MAX_CATEGORY_LENGTH)
              : 'Class',
          notes:
            typeof item?.notes === 'string' && item.notes.trim()
              ? item.notes.trim().slice(0, 400)
              : undefined,
          recurrenceRule:
            typeof item?.recurrenceRule === 'string' &&
            item.recurrenceRule.trim()
              ? item.recurrenceRule.trim().replace(/^RRULE:/i, '')
              : 'FREQ=WEEKLY',
        });
      }
      return {valid: true, classes, firstClassLocation};
    } catch {
      return {
        valid: false,
        error:
          'The class schedule batch could not be read cleanly. Please try again. Nothing was changed.',
      };
    }
  };

  let displayHeading = 'Create time block';
  let displayTitle = title;
  let batchCount = 0;
  let cleanFirstNotes: string | null = c.details;
  let extraBatchClasses: ValidatedBatchClassItem[] = [];

  if (c.details && c.details.startsWith('[BATCH_CLASSES:')) {
    const batch = parseBatchClasses(c.details);
    if (!batch.valid) {
      return {
        result: {
          status: 'invalid',
          reply: batch.error,
        },
      };
    }
    extraBatchClasses = batch.classes;
    batchCount = batch.classes.length;
    displayHeading = 'Create class schedule';
    displayTitle = `${title} (+${batchCount} more classes)`;
    cleanFirstNotes = batch.firstClassLocation;
  }

  const isWeeklyClass =
    (c.recurrenceRule && c.recurrenceRule.includes('WEEKLY')) ||
    c.category === 'Class';
  const repeatNote = isWeeklyClass ? ' (Repeats weekly)' : '';

  const warnings: string[] = [];
  if (userId) {
    const checkList = [
      {title, date, startTime, endTime},
      ...extraBatchClasses.map(item => ({
        title: item.title,
        date: item.date,
        startTime: item.startTime,
        endTime: item.endTime,
      })),
    ];
    for (const candidate of checkList) {
      try {
        const conflict = checkScheduleConflict(
          userId,
          candidate.date,
          candidate.startTime,
          candidate.endTime,
        );
        if (conflict.hasConflict) {
          const personalConflicts = conflict.conflictingItems.filter(
            item =>
              item.title.toLowerCase().trim() !==
              candidate.title.toLowerCase().trim(),
          );
          if (personalConflicts.length > 0) {
            const conflictTitles = personalConflicts
              .map(ci => `"${ci.title}" (${ci.startTime}–${ci.endTime})`)
              .join(', ');
            const prefix =
              extraBatchClasses.length > 0
                ? `"${candidate.title}" overlaps`
                : 'Overlaps';
            warnings.push(`Notice: ${prefix} with ${conflictTitles}.`);
          }
        }
      } catch {
        // ignore conflict check failure
      }
    }
  }

  const reminderDetail = isWeeklyClass
    ? 'Reminder: 15-min notification before each class.'
    : 'No reminder is added for time blocks.';

  if (
    c.targetEntityType === 'event' &&
    !(c.details && c.details.startsWith('[BATCH_CLASSES:'))
  ) {
    const eventLocation = c.location || null;
    // An exam or appointment saved as an event keeps a reminder, at the
    // student's usual lead time before it starts.
    let eventReminder: PlannedReminder | null = null;
    let leadMinutes = 15;
    if (userId && !c.recurrenceRule) {
      try {
        leadMinutes = getReminderPreferences(userId).leadTimeMinutes || 15;
      } catch {
        leadMinutes = 15;
      }
      const startMs = localInstant(date, startTime);
      const triggerMs = startMs - leadMinutes * 60 * 1000;
      if (Number.isFinite(triggerMs) && triggerMs > nowMs) {
        eventReminder = {
          id: generateId('rem'),
          scheduledAt: new Date(startMs).toISOString(),
          triggerAt: new Date(triggerMs).toISOString(),
        };
      }
    }
    return {
      draft: {
        heading: 'Create event',
        title,
        details: [
          `When: ${friendlyDate(date)}, ${format12HourTime(
            startTime,
          )} to ${format12HourTime(endTime)}${
            c.recurrenceRule ? ' (Repeats)' : ''
          }.`,
          ...(eventLocation ? [`Location: ${eventLocation}.`] : []),
          ...[overnightNote(date, startTime, endTime)].filter(
            (note): note is string => note !== null,
          ),
          `Category: ${c.category}.`,
          'Will be added to Calendar after confirmation.',
          ...(eventReminder
            ? [`Reminder: rings ${leadMinutes} minutes before it starts.`]
            : []),
        ],
        assumptions,
        warnings,
        destructive: false,
        operation: {
          op: 'create_event',
          eventId: generateId('evt'),
          title,
          date,
          startTime,
          endTime,
          category: c.category,
          location: eventLocation,
          recurrenceRule: c.recurrenceRule || null,
          reminder: eventReminder,
        },
      },
    };
  }

  return {
    draft: {
      heading: displayHeading,
      title: displayTitle,
      details: [
        `When: ${friendlyDate(date)}, ${format12HourTime(
          startTime,
        )} to ${format12HourTime(endTime)}${repeatNote}.`,
        ...(batchCount > 0
          ? [`Schedule: ${batchCount + 1} recurring class time blocks.`]
          : []),
        ...[overnightNote(date, startTime, endTime)].filter(
          (note): note is string => note !== null,
        ),
        `Category: ${c.category}.`,
        reminderDetail,
        cleanFirstNotes && !cleanFirstNotes.startsWith('[BATCH_CLASSES:')
          ? cleanFirstNotes
          : null,
      ].filter((d): d is string => d !== null),
      assumptions,
      warnings,
      destructive: false,
      operation: {
        op: 'create_time_block',
        blockId: generateId('block'),
        title,
        date,
        startTime,
        endTime,
        category: c.category,
        notes: c.details,
        recurrenceRule:
          c.recurrenceRule || (isWeeklyClass ? 'FREQ=WEEKLY' : null),
      },
    },
  };
};

const buildCreateReminder = (
  userId: string,
  c: CleanIntent,
  today: string,
  nowMs: number = Date.now(),
): BuildResult => {
  const title = c.title;
  if (!title)
    return {
      result: {
        status: 'invalid',
        reply: 'What should I remind you about? Nothing was changed.',
      },
    };
  if (c.leadMinutes) return buildLinkedReminder(userId, c, nowMs);
  if (VAGUE_TITLE.test(title)) return vagueTitleRefusal('reminder');
  if (!c.time) {
    return {
      result: {
        status: 'clarify',
        reply: `What time should I remind you about ${quote(
          title,
        )}? I will not guess a time. Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const assumptions: string[] = [];
  const date =
    c.date ?? resolveUndatedTime(c.time, today, nowMs, assumptions, 'it rings');
  const {reminder, recommendedDelivery} = reminderPlanWithAdvice(
    userId,
    date,
    c.time,
    c.priority ?? 'High',
    nowMs,
  );
  if (!reminder) {
    return {
      result: {
        status: 'clarify',
        reply: `${friendlyDate(date)} at ${format12HourTime(
          c.time,
        )} has already passed. Please say a future time. Nothing was changed.`,
        candidates: [],
      },
    };
  }
  return {
    draft: {
      heading: 'Set reminder',
      title,
      details: [
        `${
          reminder.triggerAt === reminder.scheduledAt
            ? 'Rings'
            : 'Requested time'
        }: ${friendlyDate(date)} at ${format12HourTime(c.time)}.`,
        ...(reminder.triggerAt !== reminder.scheduledAt
          ? [adaptiveReminderLine(reminder)]
          : []),
        ...(c.recurrenceRule
          ? [`Repeats ${parseRrule(c.recurrenceRule)!.freq.toLowerCase()}.`]
          : []),
        'A matching task is added too, so it shows in your lists.',
      ],
      assumptions,
      warnings: [],
      destructive: false,
      recommendedDelivery,
      operation: {
        op: 'create_reminder',
        taskId: generateId('task'),
        title,
        date,
        time: c.time,
        category: c.category,
        details: c.details,
        recurrenceRule: c.recurrenceRule,
        reminder,
      },
    },
  };
};

const describeLead = (minutes: number): string => {
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

/** "remind me 30 minutes before my math exam": rings ahead of an existing item. */
const buildLinkedReminder = (
  userId: string,
  c: CleanIntent,
  nowMs: number,
): BuildResult => {
  const lead = c.leadMinutes as number;
  const queryTitle = c.targetTitle || c.title;
  const resolution = resolveTarget(
    userId,
    ['event', 'time_block', 'task'],
    ['event', 'task'],
    {title: queryTitle, date: c.date, time: null, endTime: null},
  );
  if (resolution.kind === 'ambiguous')
    return {
      result: clarifyAmbiguous(queryTitle || 'that', resolution.candidates),
    };
  if (resolution.kind === 'none')
    return {result: notFound('task or event', queryTitle, null)};
  const candidate = resolution.candidate;
  if (!candidate.date || !candidate.time) {
    return {
      result: {
        status: 'clarify',
        reply: `${quote(
          candidate.title,
        )} has no start time, so I cannot count back from it. Say a time instead, for example "remind me at 8am tomorrow". Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const startMs = localInstant(candidate.date, candidate.time);
  const triggerMs = startMs - lead * 60 * 1000;
  if (!Number.isFinite(triggerMs) || triggerMs <= nowMs) {
    return {
      result: {
        status: 'clarify',
        reply: `${describeLead(lead)} before ${quote(
          candidate.title,
        )} has already passed. Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const trigger = new Date(triggerMs);
  const parts = localParts(trigger.toISOString());
  const reminderTitle = `${candidate.title} starts in ${describeLead(lead)}`;
  return {
    draft: {
      heading: 'Set reminder',
      title: reminderTitle,
      details: [
        `Rings: ${friendlyDate(parts.date!)} at ${format12HourTime(
          parts.time!,
        )}, ${describeLead(lead)} before the ${
          TYPE_LABELS[candidate.type]
        } ${quote(candidate.title)} (${describeWhen(candidate)}).`,
        'It is linked to that item, so deleting the item removes it too.',
      ],
      assumptions: [],
      warnings: [],
      destructive: false,
      operation: {
        op: 'create_linked_reminder',
        source: refOf(candidate),
        title: reminderTitle,
        reminder: {
          id: generateId('rem'),
          scheduledAt: new Date(startMs).toISOString(),
          triggerAt: trigger.toISOString(),
        },
      },
    },
  };
};

const buildCreateNote = (c: CleanIntent): BuildResult => {
  const title = c.title || 'Voice Note';
  const checklistMarkdown =
    c.checklistItems && c.checklistItems.length > 0
      ? c.checklistItems.map(item => `- [ ] ${item}`).join('\n')
      : null;
  const body = checklistMarkdown || c.details || c.title || '';
  const assumptions = c.title
    ? []
    : ['No title was given, so it is called “Voice Note”.'];
  const preview = body.length > 160 ? `${body.slice(0, 159)}…` : body;
  return {
    draft: {
      heading: 'Save note',
      title,
      details: [
        preview ? `Text: ${preview}` : 'Text: (empty)',
        `Category: ${c.category}.`,
      ],
      assumptions,
      warnings: [],
      destructive: false,
      operation: {
        op: 'create_note',
        noteId: generateId('note'),
        title,
        body,
        category: c.category,
      },
    },
  };
};

const primaryFor = (
  requested: CrudTargetEntityType | null,
  fallback: TargetType,
): TargetType[] => {
  if (requested === 'any') return [];
  if (requested) return [requested];
  return [fallback];
};

const describeReminderRow = (row: SourceReminderRow): string => {
  const parts = localParts(row.trigger_at);
  const when =
    parts.date && parts.time
      ? ` at ${format12HourTime(parts.time)} on ${friendlyDate(parts.date)}`
      : '';
  return `${quote(row.task)}${when}`;
};

const MAX_REMINDERS_LISTED = 5;

/** Card lines naming exactly the reminders a delete will also remove. */
const describeCascade = (rows: readonly SourceReminderRow[]): string[] => {
  if (rows.length === 0)
    return ['No reminders are attached, so only this item is removed.'];
  const lines = rows
    .slice(0, MAX_REMINDERS_LISTED)
    .map(
      row =>
        `Also removes the reminder ${describeReminderRow(row)}${
          row.linked
            ? '.'
            : ' (an older reminder with no link, matched by its title and this item’s time).'
        }`,
    );
  if (rows.length > MAX_REMINDERS_LISTED) {
    lines.push(
      `And ${
        rows.length - MAX_REMINDERS_LISTED
      } more reminder(s) of this item.`,
    );
  }
  return lines;
};

const sortedIds = (rows: readonly {id: string}[]): string[] =>
  rows.map(row => row.id).sort();

/**
 * Plan how the reminders of one item follow a rename or a move. Linked
 * reminders and unlinked reminders with the same title (AGY's legacy rule)
 * get the new text, and when `retime` returns an instant they move too. A
 * retime into the past leaves that reminder's time alone, with a warning.
 */
const planReminderChanges = (
  userId: string,
  source: {type: ReminderSourceKind; id: string; title: string},
  newTitle: string,
  retime: ((row: SourceReminderRow) => number) | null,
  moveLabel: string,
  details: string[],
  warnings: string[],
): ReminderChange[] => {
  const renamed = newTitle !== source.title;
  if (!renamed && !retime) return [];
  const rows = remindersForSource(
    db,
    userId,
    source.type,
    source.id,
    source.title,
    ['pending', 'snoozed'],
  );
  const changes: ReminderChange[] = [];
  let moved = 0;
  let pastCount = 0;
  for (const row of rows) {
    let triggerAt: string | null = null;
    if (retime) {
      const at = retime(row);
      if (Number.isFinite(at) && at > Date.now()) {
        triggerAt = new Date(at).toISOString();
        moved += 1;
      } else {
        pastCount += 1;
      }
    }
    const title = renamed ? newTitle : row.task;
    if (!triggerAt && title === row.task) continue;
    changes.push({
      ref: {
        type: 'reminder',
        id: row.id,
        title: row.task,
        revision: assistantOperationStore.revisionOf('reminder', row.id),
      },
      title,
      triggerAt,
      linked: row.linked,
    });
  }
  if (moved > 0) {
    details.push(
      moved === 1
        ? `Its reminder ${moveLabel}.`
        : `Its ${moved} reminders ${moveLabel}.`,
    );
  }
  const renamedCount = renamed ? changes.length : 0;
  if (renamedCount > 0) {
    details.push(
      renamedCount === 1
        ? `Its reminder will say ${quote(newTitle)}.`
        : `Its ${renamedCount} reminders will say ${quote(newTitle)}.`,
    );
  }
  const unlinked = changes.filter(change => !change.linked).length;
  if (unlinked > 0) {
    details.push(
      unlinked === 1
        ? 'This includes 1 older reminder with no link, matched by its title and this item’s time. Confirming links it to this item.'
        : `This includes ${unlinked} older reminders with no link, matched by their title and this item’s time. Confirming links them to this item.`,
    );
  }
  if (pastCount > 0) {
    warnings.push(
      'The new time has already passed, so its reminder keeps its current time.',
    );
  }
  return changes;
};

const MAX_BULK_ITEMS = 50;

/** "clear completed tasks", "remove all overdue items", "delete tomorrow's events": one card lists every item. */
const buildBulkDelete = (
  userId: string,
  c: CleanIntent,
  today: string,
  referenceDate: Date,
): BuildResult => {
  let candidates: Candidate[];
  let label: string;
  if (c.bulkScope === 'completed_tasks') {
    candidates = loadCandidates(userId, ['task']).filter(
      candidate => candidate.task?.isCompleted === true,
    );
    label = 'completed tasks';
  } else if (c.bulkScope === 'overdue_items') {
    const taskCandidates =
      c.targetEntityType === 'reminder'
        ? []
        : loadCandidates(userId, ['task']).filter(
            candidate =>
              candidate.task?.isCompleted !== true &&
              Boolean(candidate.date && candidate.date < today),
          );
    // Avoid double-deleting a reminder already cascaded by its overdue task.
    const cascadedReminderIds = new Set<string>();
    for (const candidate of taskCandidates) {
      const linked = remindersForSource(
        db,
        userId,
        'task',
        candidate.id,
        candidate.title,
        ['pending', 'snoozed', 'triggered'],
      );
      for (const row of linked) cascadedReminderIds.add(row.id);
    }
    const nowMs = referenceDate.getTime();
    const reminderCandidates =
      c.targetEntityType === 'task'
        ? []
        : loadCandidates(userId, ['reminder']).filter(candidate => {
            if (cascadedReminderIds.has(candidate.id)) return false;
            const triggerMs = candidate.reminder?.triggerAt
              ? Date.parse(candidate.reminder.triggerAt)
              : NaN;
            if (Number.isFinite(triggerMs) && triggerMs < nowMs) return true;
            return Boolean(candidate.date && candidate.date < today);
          });
    candidates = [...taskCandidates, ...reminderCandidates];
    label =
      c.targetEntityType === 'reminder'
        ? 'overdue reminders'
        : c.targetEntityType === 'task'
        ? 'overdue tasks'
        : 'overdue items';
  } else if (c.bulkScope === 'all_tasks') {
    candidates = loadCandidates(userId, ['task']);
    label = 'tasks';
  } else if (c.bulkScope === 'all_reminders') {
    candidates = loadCandidates(userId, ['reminder']);
    label = 'reminders';
  } else if (c.bulkScope === 'all_notes') {
    candidates = loadCandidates(userId, ['note']);
    label = 'notes';
  } else {
    if (!c.date) {
      return {
        result: {
          status: 'clarify',
          reply: 'Which day should I clear? Nothing was changed.',
          candidates: [],
        },
      };
    }
    const types: TargetType[] =
      c.targetEntityType === 'event'
        ? ['event']
        : c.targetEntityType === 'time_block'
        ? ['time_block']
        : c.targetEntityType === 'reminder'
        ? ['reminder']
        : c.targetEntityType === 'task'
        ? ['task']
        : ['event', 'time_block', 'task'];
    // Only one-time items on that day: a repeating class is never removed
    // for every week by a "clear tomorrow" request.
    candidates = loadCandidates(userId, types).filter(
      candidate =>
        candidate.date === c.date &&
        !(candidate.event?.recurrenceRule || candidate.block?.recurrenceRule),
    );
    const noun =
      c.targetEntityType === 'event'
        ? 'events'
        : c.targetEntityType === 'time_block'
        ? 'time blocks'
        : c.targetEntityType === 'reminder'
        ? 'reminders'
        : c.targetEntityType === 'task'
        ? 'tasks'
        : 'items';
    label = `${noun} on ${friendlyDate(c.date)}`;
  }
  if (candidates.length === 0) {
    return {
      result: {
        status: 'clarify',
        reply: `You have no ${label}, so there is nothing to remove. Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const shown = candidates.slice(0, MAX_BULK_ITEMS);
  const items = shown.map(candidate => {
    const cascade =
      candidate.type === 'task' ||
      candidate.type === 'event' ||
      candidate.type === 'time_block'
        ? remindersForSource(
            db,
            userId,
            candidate.type,
            candidate.id,
            candidate.title,
            ['pending', 'snoozed'],
          )
        : [];
    return {target: refOf(candidate), cascadeReminderIds: sortedIds(cascade)};
  });
  const reminderCount = items.reduce(
    (sum, item) => sum + item.cascadeReminderIds.length,
    0,
  );
  const details = shown.map(candidate => {
    const when = describeWhen(candidate);
    return `• ${TYPE_LABELS[candidate.type]} ${quote(candidate.title)}${
      when ? ` (${when})` : ''
    }`;
  });
  if (reminderCount > 0)
    details.push(
      `Also removes ${reminderCount} reminder${
        reminderCount === 1 ? '' : 's'
      } linked to these.`,
    );
  const warnings =
    candidates.length > MAX_BULK_ITEMS
      ? [
          `Only the first ${MAX_BULK_ITEMS} of ${candidates.length} are included. Ask again to remove the rest.`,
        ]
      : [];
  return {
    draft: {
      heading: `Delete ${shown.length}`,
      title: label,
      details,
      assumptions:
        c.bulkScope === 'date_items'
          ? ['Repeating classes and events are kept.']
          : [],
      warnings,
      destructive: true,
      operation: {op: 'delete_many', label, items},
    },
  };
};

const buildDelete = (
  userId: string,
  c: CleanIntent,
  today: string,
  referenceDate: Date,
  ringingCall?: RingingCallContext | null,
): BuildResult => {
  if (c.bulkScope) return buildBulkDelete(userId, c, today, referenceDate);
  const query: TargetQuery = {
    title: c.targetTitle || c.title,
    date: c.date,
    time: c.targetTime || c.time,
    endTime: c.endTime,
  };
  // During an active reminder call, "delete this reminder" / "cancel it"
  // targets the ringing reminder rather than the most recently created item.
  if (
    ringingCall &&
    (!query.title || isRecentReference(query.title)) &&
    (c.targetEntityType === 'reminder' || c.targetEntityType === 'any')
  ) {
    const candidate = loadCandidates(userId, ['reminder']).find(
      cand => cand.id === ringingCall.reminderId,
    );
    if (candidate) {
      const when = describeWhen(candidate);
      const details: string[] = [];
      if (when) details.push(`When: ${when}.`);
      details.push('Only this reminder is removed; nothing else changes.');
      return {
        draft: {
          heading: `Delete ${TYPE_LABELS.reminder}`,
          title: candidate.title,
          details,
          assumptions: [],
          warnings: [],
          destructive: true,
          operation: {
            op: 'delete_item',
            target: refOf(candidate),
            cascadeReminderIds: [],
          },
        },
      };
    }
  }
  let stages: TargetType[][];
  let primary: TargetType[];
  let label: string;
  if (c.intent === 'delete_note') {
    stages = [['note']];
    primary = ['note'];
    label = 'note';
  } else if (c.intent === 'delete_time_block') {
    stages = [['time_block', 'event', 'task']];
    primary = c.targetEntityType === 'event' ? ['event'] : ['time_block'];
    label = c.targetEntityType === 'event' ? 'event' : 'time block';
  } else if (c.targetEntityType === 'reminder') {
    stages = [['reminder']];
    primary = ['reminder'];
    label = 'reminder';
  } else if (c.targetEntityType === 'note') {
    stages = [['note']];
    primary = ['note'];
    label = 'note';
  } else {
    stages = [
      ['task', 'event', 'time_block'],
      c.targetEntityType === 'any' ? ['reminder', 'note'] : ['reminder'],
    ];
    primary = primaryFor(c.targetEntityType, 'task');
    label = 'scheduled item';
  }

  for (const types of stages) {
    const resolution = resolveTarget(userId, types, primary, query);
    if (resolution.kind === 'ambiguous') {
      return {
        result: clarifyAmbiguous(
          query.title || format12HourTime(query.time) || 'that',
          resolution.candidates,
        ),
      };
    }
    if (resolution.kind === 'single') {
      const candidate = resolution.candidate;
      const typeLabel = TYPE_LABELS[candidate.type];
      const when = describeWhen(candidate);
      const details: string[] = [];
      if (when) details.push(`When: ${when}.`);
      let cascade: SourceReminderRow[] = [];
      if (
        candidate.type === 'task' ||
        candidate.type === 'event' ||
        candidate.type === 'time_block'
      ) {
        cascade = remindersForSource(
          db,
          userId,
          candidate.type,
          candidate.id,
          candidate.title,
          ['pending', 'snoozed'],
        );
        details.push(...describeCascade(cascade));
      } else if (candidate.type === 'reminder') {
        details.push('Only this reminder is removed; nothing else changes.');
      }
      return {
        draft: {
          heading: `Delete ${typeLabel}`,
          title: candidate.title,
          details,
          assumptions: resolution.viaRecent
            ? [recentAssumption(candidate)]
            : [],
          warnings: [],
          destructive: true,
          operation: {
            op: 'delete_item',
            target: refOf(candidate),
            cascadeReminderIds: sortedIds(cascade),
          },
        },
      };
    }
  }
  return {result: notFound(label, query.title, query.time)};
};

const computeEnd = (
  c: CleanIntent,
  start: string,
  currentStart: string,
  currentEnd: string,
): string => {
  if (c.endTime) return c.endTime;
  if (c.durationMinutes) return addMinutesToTime(start, c.durationMinutes);
  if (c.time)
    return addMinutesToTime(
      start,
      computeDurationMinutes(currentStart, currentEnd),
    );
  return currentEnd;
};

const buildScheduleItemUpdate = (
  userId: string,
  candidate: Candidate,
  c: CleanIntent,
  viaRecent: boolean,
): BuildResult => {
  const current = candidate.event ?? candidate.block;
  if (!current)
    return {result: {status: 'invalid', reply: REFUSAL_MESSAGES.failed}};
  const title = c.newTitle || current.title;
  const date = c.date || current.date;
  const startTime = c.time || current.startTime;
  const endTime = computeEnd(c, startTime, current.startTime, current.endTime);
  const typeLabel = TYPE_LABELS[candidate.type];
  if (
    title === current.title &&
    date === current.date &&
    startTime === current.startTime &&
    endTime === current.endTime
  ) {
    return {
      result: {
        status: 'clarify',
        reply: `What should change about the ${typeLabel} ${quote(
          current.title,
        )}? Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const details: string[] = [];
  if (title !== current.title)
    details.push(`Rename: ${quote(current.title)} to ${quote(title)}.`);
  details.push(
    `When: ${friendlyDate(date)}, ${format12HourTime(
      startTime,
    )} to ${format12HourTime(endTime)} (was ${friendlyDate(
      current.date,
    )}, ${format12HourTime(current.startTime)} to ${format12HourTime(
      current.endTime,
    )}).`,
  );
  const overnight = overnightNote(date, startTime, endTime);
  if (overnight) details.push(overnight);
  const warnings: string[] = [];
  const shift =
    localInstant(date, startTime) -
    localInstant(current.date, current.startTime);
  const reminderChanges = planReminderChanges(
    userId,
    {
      type: candidate.type === 'event' ? 'event' : 'time_block',
      id: candidate.id,
      title: current.title,
    },
    title,
    Number.isFinite(shift) && shift !== 0
      ? row => new Date(row.trigger_at).getTime() + shift
      : null,
    'moves with it, keeping the same lead time',
    details,
    warnings,
  );
  return {
    draft: {
      heading: `Change ${typeLabel}`,
      title: current.title,
      details,
      assumptions: viaRecent ? [recentAssumption(candidate)] : [],
      warnings,
      destructive: false,
      operation: {
        op: 'update_schedule_item',
        target: refOf(candidate),
        title,
        date,
        startTime,
        endTime,
        reminderChanges,
      },
    },
  };
};

const buildBulkUpdate = (
  userId: string,
  c: CleanIntent,
  today: string,
): BuildResult => {
  const candidates = loadCandidates(userId, ['task']).filter(
    candidate =>
      candidate.task?.isCompleted !== true &&
      Boolean(candidate.date && candidate.date < today),
  );
  if (candidates.length === 0) {
    return {
      result: {
        status: 'clarify',
        reply: 'You have no overdue tasks. Nothing was changed.',
        candidates: [],
      },
    };
  }
  const shown = candidates.slice(0, MAX_BULK_ITEMS);
  const items = shown.map(candidate => ({target: refOf(candidate)}));
  const warnings =
    candidates.length > MAX_BULK_ITEMS
      ? [
          `Only the first ${MAX_BULK_ITEMS} of ${candidates.length} are included. Ask again for the rest.`,
        ]
      : [];
  const taskLines = shown.map(candidate => {
    const when = describeWhen(candidate);
    return `• Task ${quote(candidate.title)}${when ? ` (${when})` : ''}`;
  });
  if (c.rawIsCompleted === true) {
    return {
      draft: {
        heading: `Complete ${shown.length}`,
        title: 'overdue tasks',
        details: taskLines,
        assumptions: [],
        warnings,
        destructive: false,
        operation: {op: 'complete_many', label: 'overdue tasks', items},
      },
    };
  }
  const whenParts = [
    c.date ? friendlyDate(c.date) : null,
    c.time ? format12HourTime(c.time) : null,
  ].filter(Boolean);
  return {
    draft: {
      heading: `Move ${shown.length}`,
      title: 'overdue tasks',
      details: [
        ...(whenParts.length ? [`New due: ${whenParts.join(' at ')}.`] : []),
        ...taskLines,
      ],
      assumptions: [],
      warnings,
      destructive: false,
      operation: {
        op: 'reschedule_many',
        label: 'overdue tasks',
        date: c.date,
        time: c.time,
        items,
      },
    },
  };
};

const buildUpdate = (
  userId: string,
  c: CleanIntent,
  today: string,
  clearFlags?: {
    clearDueDate?: boolean;
    clearDueTime?: boolean;
    clearNotes?: boolean;
    targetId?: string;
  },
): BuildResult => {
  if (c.intent === 'update_task' && c.bulkScope === 'overdue_items') {
    return buildBulkUpdate(userId, c, today);
  }
  const queryTitle = c.targetTitle || c.title;
  const query: TargetQuery = {
    title: queryTitle,
    date: null,
    time: c.targetTime,
    endTime: null,
  };

  const resolveForUpdate = (
    types: readonly TargetType[],
    primary: readonly TargetType[],
  ) => {
    if (clearFlags?.targetId) {
      const exact = loadCandidates(userId, types).find(
        cand => cand.id === clearFlags.targetId,
      );
      if (exact) {
        return {kind: 'one' as const, candidate: exact, viaRecent: false};
      }
      return {kind: 'none' as const};
    }
    return resolveTarget(userId, types, primary, query);
  };

  if (c.intent === 'update_note') {
    const resolution = resolveForUpdate(['note'], ['note']);
    if (resolution.kind === 'ambiguous')
      return {
        result: clarifyAmbiguous(queryTitle || 'that', resolution.candidates),
      };
    if (resolution.kind === 'none' || !resolution.candidate.note)
      return {result: notFound('note', queryTitle, null)};
    const note = resolution.candidate.note;
    const title = c.newTitle || note.title;
    const checklistAddition =
      c.checklistItems && c.checklistItems.length > 0
        ? c.checklistItems.map(item => `- [ ] ${item}`).join('\n')
        : null;
    const incomingText = checklistAddition || c.details;
    const body = clearFlags?.clearNotes
      ? ''
      : incomingText
      ? c.appendToNote && note.body
        ? `${note.body}\n${incomingText}`
        : incomingText
      : note.body;
    const nextPinned =
      typeof c.isPinned === 'boolean' ? c.isPinned : note.isPinned;
    const nextCategory = c.newCategory || note.category;
    if (
      title === note.title &&
      body === note.body &&
      nextPinned === note.isPinned &&
      nextCategory === note.category
    ) {
      return {
        result: {
          status: 'clarify',
          reply: `What should change in the note ${quote(
            note.title,
          )}? Nothing was changed.`,
          candidates: [],
        },
      };
    }
    const details: string[] = [];
    if (title !== note.title)
      details.push(`Rename: ${quote(note.title)} to ${quote(title)}.`);
    if (nextPinned !== note.isPinned)
      details.push(nextPinned ? 'Pin note to top.' : 'Unpin note.');
    if (nextCategory !== note.category)
      details.push(`Category: ${nextCategory}.`);
    if (body !== note.body) {
      details.push(
        body === ''
          ? 'Clear the note text.'
          : c.appendToNote
          ? `Add text: ${incomingText}`
          : `Replace the text with: ${incomingText}`,
      );
    }
    const isLowRiskMetaOnly =
      title === note.title &&
      body === note.body &&
      (nextPinned !== note.isPinned || nextCategory !== note.category);
    return {
      draft: {
        heading:
          nextPinned !== note.isPinned &&
          title === note.title &&
          body === note.body
            ? nextPinned
              ? 'Pin note'
              : 'Unpin note'
            : 'Change note',
        title: note.title,
        details,
        assumptions: resolution.viaRecent
          ? [recentAssumption(resolution.candidate)]
          : [],
        warnings: [],
        destructive: false,
        operation: {
          op: 'update_note',
          target: refOf(resolution.candidate),
          title,
          body,
          ...(nextPinned !== note.isPinned ? {isPinned: nextPinned} : {}),
          ...(nextCategory !== note.category ? {category: nextCategory} : {}),
          isLowRiskMetaOnly,
        },
      },
    };
  }

  if (c.intent === 'update_time_block') {
    const primary: TargetType[] =
      c.targetEntityType === 'event' ? ['event'] : ['time_block'];
    const resolution = resolveForUpdate(['time_block', 'event'], primary);
    if (resolution.kind === 'ambiguous') {
      return {
        result: clarifyAmbiguous(
          queryTitle || format12HourTime(c.targetTime) || 'that',
          resolution.candidates,
        ),
      };
    }
    if (resolution.kind === 'none') {
      return {
        result: notFound(
          c.targetEntityType === 'event' ? 'event' : 'time block',
          queryTitle,
          c.targetTime,
        ),
      };
    }
    return buildScheduleItemUpdate(
      userId,
      resolution.candidate,
      c,
      resolution.viaRecent,
    );
  }

  // update_task
  const types: TargetType[] =
    c.targetEntityType === 'any' && !c.isCompleted
      ? ['task', 'event', 'time_block']
      : ['task'];
  const resolution = resolveForUpdate(types, ['task']);
  if (resolution.kind === 'ambiguous') {
    return {
      result: clarifyAmbiguous(
        queryTitle || format12HourTime(c.targetTime) || 'that',
        resolution.candidates,
      ),
    };
  }
  if (resolution.kind === 'none') {
    if (c.rawIsCompleted !== null && queryTitle) {
      const wantDone = c.rawIsCompleted;
      const normalizedQuery = queryTitle.trim().toLowerCase();
      const noteMatches: Array<{
        note: Note;
        checklistIndex: number;
        text: string;
      }> = [];
      for (const note of notesStore.getAll(userId)) {
        const items = extractChecklistItems(note.body);
        items.forEach((item, checklistIndex) => {
          if (item.done === wantDone) return;
          const lowerText = item.text.toLowerCase();
          if (
            lowerText === normalizedQuery ||
            lowerText.includes(normalizedQuery) ||
            (normalizedQuery.length >= 4 && normalizedQuery.includes(lowerText))
          ) {
            noteMatches.push({note, checklistIndex, text: item.text});
          }
        });
      }
      if (noteMatches.length === 1) {
        const match = noteMatches[0];
        const nextBody = toggleChecklistItem(
          match.note.body,
          match.checklistIndex,
        );
        return {
          draft: {
            heading: wantDone
              ? 'Check off checklist item'
              : 'Uncheck checklist item',
            title: match.text,
            details: [
              `${wantDone ? 'Checks off' : 'Unchecks'} ${quote(
                match.text,
              )} inside the note ${quote(match.note.title)}.`,
            ],
            assumptions: [],
            warnings: [],
            destructive: false,
            operation: {
              op: 'update_note',
              target: {
                type: 'note',
                id: match.note.id,
                title: match.note.title,
                revision: assistantOperationStore.revisionOf(
                  'note',
                  match.note.id,
                ),
              },
              title: match.note.title,
              body: nextBody,
              isLowRiskMetaOnly: true,
            },
          },
        };
      }
    }
    return {result: notFound('task', queryTitle, c.targetTime)};
  }
  const candidate = resolution.candidate;
  if (candidate.type !== 'task')
    return buildScheduleItemUpdate(userId, candidate, c, resolution.viaRecent);
  const task = candidate.task as Task;
  const assumptions = resolution.viaRecent ? [recentAssumption(candidate)] : [];

  if (c.rawIsCompleted !== null) {
    const targetDone = c.rawIsCompleted;
    if (task.isCompleted === targetDone) {
      return {
        result: {
          status: 'clarify',
          reply: `The task ${quote(task.title)} is already ${
            targetDone ? 'done' : 'open'
          }. Nothing was changed.`,
          candidates: [],
        },
      };
    }
    return {
      draft: {
        heading: targetDone ? 'Mark task done' : 'Reopen task',
        title: task.title,
        details: [
          targetDone
            ? 'Marks the task as completed and turns off its pending reminders.'
            : 'Marks the task as open again.',
        ],
        assumptions,
        warnings: [],
        destructive: false,
        operation: {
          op: 'complete_task',
          target: refOf(candidate),
          isCompleted: targetDone,
        },
      },
    };
  }

  const title = c.newTitle || task.title;
  let dueDate = clearFlags?.clearDueDate ? null : c.date || task.dueDate || null;
  const dueTime = clearFlags?.clearDueTime
    ? null
    : c.time ?? (clearFlags?.clearDueDate ? null : task.dueTime ?? null);
  if (!dueDate && c.time) {
    dueDate = today;
    assumptions.push(
      `The task had no date, so the new time is for today (${friendlyDate(
        today,
      )}).`,
    );
  }
  const nextPriority = c.priority || task.priority;
  const nextCategory = c.newCategory || task.category;
  const nextNotes = clearFlags?.clearNotes
    ? null
    : c.details !== null && c.details !== undefined
    ? c.details
    : task.notes ?? null;
  if (
    title === task.title &&
    dueDate === (task.dueDate || null) &&
    dueTime === (task.dueTime || null) &&
    nextPriority === task.priority &&
    nextCategory === task.category &&
    nextNotes === (task.notes ?? null)
  ) {
    if (c.priority) {
      return {
        result: {
          status: 'clarify',
          reply: `The task ${quote(task.title)} is already ${
            task.priority
          } priority. Nothing was changed.`,
          candidates: [],
        },
      };
    }
    return {
      result: {
        status: 'clarify',
        reply: `What should change about the task ${quote(
          task.title,
        )}? Nothing was changed.`,
        candidates: [],
      },
    };
  }
  const details: string[] = [];
  const warnings: string[] = [];
  if (title !== task.title)
    details.push(`Rename: ${quote(task.title)} to ${quote(title)}.`);
  if (nextPriority !== task.priority)
    details.push(`Priority: ${nextPriority}.`);
  if (nextCategory !== task.category)
    details.push(`Category: ${nextCategory}.`);
  if (nextNotes !== (task.notes ?? null)) {
    details.push(nextNotes ? `Notes: ${nextNotes}` : 'Clear notes.');
  }
  details.push(
    dueDate
      ? `Due: ${friendlyDate(dueDate)}${
          dueTime ? ` at ${format12HourTime(dueTime)}` : ' (date only)'
        }.`
      : 'No due date.',
  );
  const timeChanged =
    dueDate !== (task.dueDate || null) || dueTime !== (task.dueTime || null);
  const newAt =
    timeChanged && dueDate && dueTime ? localInstant(dueDate, dueTime) : null;
  const reminderChanges = planReminderChanges(
    userId,
    {type: 'task', id: task.id, title: task.title},
    title,
    newAt === null ? null : () => newAt,
    dueTime ? `moves to ${format12HourTime(dueTime)}` : 'moves',
    details,
    warnings,
  );
  return {
    draft: {
      heading: 'Change task',
      title: task.title,
      details,
      assumptions,
      warnings,
      destructive: false,
      operation: {
        op: 'update_task',
        target: refOf(candidate),
        title,
        dueDate,
        dueTime: dueDate ? dueTime : null,
        ...(nextPriority !== task.priority ? {priority: nextPriority} : {}),
        ...(nextCategory !== task.category ? {category: nextCategory} : {}),
        ...(nextNotes !== (task.notes ?? null) ? {notes: nextNotes} : {}),
        reminderChanges,
      },
    },
  };
};

const resolveReminder = (
  userId: string,
  c: CleanIntent,
  ringingCall: RingingCallContext | null | undefined,
  action: string,
): {candidate: Candidate; viaRecent: boolean} | {result: PrepareResult} => {
  if (ringingCall) {
    const reminder = remindersStore.getReminderById(ringingCall.reminderId);
    if (!reminder || reminder.userId !== userId) {
      return {
        result: {
          status: 'invalid',
          reply: 'That reminder is no longer available. Nothing was changed.',
        },
      };
    }
    const parts = localParts(reminder.scheduledAt || reminder.triggerAt);
    return {
      candidate: {
        type: 'reminder',
        id: reminder.id,
        title: reminder.task,
        date: parts.date,
        time: parts.time,
        endTime: null,
        createdAt: reminder.createdAt,
        score: 100,
        reminder,
      },
      viaRecent: false,
    };
  }
  const queryTitle = c.targetTitle || c.title;
  const all = loadCandidates(userId, ['reminder']);
  if (all.length === 0) {
    return {
      result: {
        status: 'invalid',
        reply: `You have no active reminders to ${action}. Nothing was changed.${
          action === 'acknowledge'
            ? ' To finish a task, say “mark it as done” instead.'
            : ''
        }`,
      },
    };
  }
  if (!queryTitle && !c.targetTime) {
    const ringing = all.filter(
      candidate => candidate.reminder?.status === 'triggered',
    );
    if (ringing.length === 1) return {candidate: ringing[0], viaRecent: false};
    if (all.length === 1) return {candidate: all[0], viaRecent: false};
    return {
      result: clarifyAmbiguous(
        'your reminders',
        all.slice(0, MAX_CANDIDATES_SHOWN),
      ),
    };
  }
  const resolution = resolveTarget(userId, ['reminder'], ['reminder'], {
    title: queryTitle,
    date: null,
    time: c.targetTime,
    endTime: null,
  });
  if (resolution.kind === 'ambiguous') {
    return {
      result: clarifyAmbiguous(
        queryTitle || format12HourTime(c.targetTime) || 'that',
        resolution.candidates,
      ),
    };
  }
  if (resolution.kind === 'none') {
    return {
      result: {
        status: 'clarify',
        reply: `There is no active reminder matching ${quote(
          queryTitle || format12HourTime(c.targetTime),
        )}. Nothing was changed.${
          action === 'acknowledge'
            ? ' To finish a task, say “mark it as done” instead.'
            : ''
        }`,
        candidates: [],
      },
    };
  }
  return resolution;
};

const generationOf = (reminderId: string): number =>
  deliveryStore.get(reminderId)?.generation ?? 1;

const buildReminderAction = (
  userId: string,
  c: CleanIntent,
  ringingCall: RingingCallContext | null | undefined,
  today: string,
): BuildResult => {
  const action =
    c.intent === 'acknowledge'
      ? 'acknowledge'
      : c.intent === 'snooze'
      ? 'snooze'
      : 'reschedule';
  const found = resolveReminder(
    userId,
    c,
    ringingCall ?? null,
    action,
  );
  if ('result' in found) return {result: found.result};
  const candidate = found.candidate;
  const reminder = candidate.reminder as Reminder;
  const assumptions = found.viaRecent ? [recentAssumption(candidate)] : [];
  const ref = refOf(candidate);
  const generation =
    ringingCall && ringingCall.reminderId === reminder.id
      ? ringingCall.generation
      : generationOf(reminder.id);

  if (c.intent === 'acknowledge') {
    return {
      draft: {
        heading: 'Acknowledge reminder',
        title: reminder.task,
        details: [
          'Stops this reminder. The task itself is not marked done.',
          ...(/\[RRULE:/.test(reminder.description ?? '')
            ? ['Its recurring schedule continues with the next occurrence.']
            : []),
        ],
        assumptions,
        warnings: [],
        destructive: false,
        operation: {op: 'acknowledge_reminder', target: ref, generation},
      },
    };
  }

  if (c.intent === 'snooze') {
    let minutes = DEFAULT_SNOOZE_MINUTES;
    if (c.rawSnoozeMinutes !== null && c.rawSnoozeMinutes !== undefined) {
      const parsed = cleanMinutes(c.rawSnoozeMinutes, 120);
      if (parsed === null) {
        return {
          result: {
            status: 'clarify',
            reply:
              'Please choose a snooze between 1 and 120 minutes. Nothing was changed.',
            candidates: [],
          },
        };
      }
      minutes = parsed;
    } else {
      assumptions.push(
        `No length was given, so it snoozes for ${DEFAULT_SNOOZE_MINUTES} minutes.`,
      );
    }
    const maxSnoozes = getReminderPreferences(userId).maxSnoozeCount;
    if (reminder.snoozeCount >= maxSnoozes) {
      return {
        result: {
          status: 'invalid',
          reply: `You have reached the limit of ${maxSnoozes} snoozes for this reminder. Nothing was changed.`,
        },
      };
    }
    return {
      draft: {
        heading: 'Snooze reminder',
        title: reminder.task,
        details: [`Rings again ${minutes} minutes after you confirm.`],
        assumptions,
        warnings: [],
        destructive: false,
        operation: {
          op: 'snooze_reminder',
          target: ref,
          generation,
          minutes,
          maxSnoozes,
        },
      },
    };
  }

  // reschedule
  const current = localParts(reminder.triggerAt);
  let at: number;
  let date: string;
  let time: string;
  if (c.time) {
    date = c.date ?? today;
    if (!c.date)
      assumptions.push(
        `No date was given, so it moves to today (${friendlyDate(today)}).`,
      );
    time = c.time;
    at = localInstant(date, time);
  } else if (c.date && current.time) {
    date = c.date;
    time = current.time;
    assumptions.push(
      `No time was given, so it keeps its time of ${format12HourTime(
        current.time,
      )}.`,
    );
    at = localInstant(date, time);
  } else if (c.durationMinutes) {
    at = new Date(reminder.triggerAt).getTime() + c.durationMinutes * 60 * 1000;
    const parts = localParts(new Date(at).toISOString());
    date = parts.date ?? today;
    time = parts.time ?? '00:00';
    assumptions.push(
      `It moves ${c.durationMinutes} minutes later than its current time.`,
    );
  } else {
    return {
      result: {
        status: 'clarify',
        reply: 'When should the reminder ring instead? Nothing was changed.',
        candidates: [],
      },
    };
  }
  if (!Number.isFinite(at) || at <= Date.now()) {
    return {
      result: {
        status: 'clarify',
        reply: `${friendlyDate(date)} at ${format12HourTime(
          time,
        )} has already passed. Please say a future time. Nothing was changed.`,
        candidates: [],
      },
    };
  }
  return {
    draft: {
      heading: 'Move reminder',
      title: reminder.task,
      details: [
        `Rings: ${friendlyDate(date)} at ${format12HourTime(time)}.`,
        'Only the reminder moves; the item it belongs to keeps its time.',
      ],
      assumptions,
      warnings: [],
      destructive: false,
      operation: {
        op: 'reschedule_reminder',
        target: ref,
        generation,
        triggerAt: new Date(at).toISOString(),
      },
    },
  };
};

// ---------------------------------------------------------------------------
// Owner/session binding
// ---------------------------------------------------------------------------

/**
 * Changes when the active account changes, a new sign-in starts, or the owner
 * record is removed (guest linking).
 */
const readOwnerEpoch = (
  ownerId: string,
  executor: DatabaseTransaction = db,
): string => {
  const exists = Number(
    executor.executeSync('SELECT COUNT(*) AS n FROM users WHERE id = ?', [
      ownerId,
    ]).rows?.[0]?.n ?? 0,
  );
  const session = executor.executeSync(
    'SELECT user_id, created_at FROM active_session LIMIT 1',
  ).rows?.[0];
  const active = session?.user_id;
  // The session start changes on every sign-in, so a card prepared before a
  // sign-out never confirms after signing back in, even as the same account.
  const started = session?.created_at;
  return `${exists > 0 ? 1 : 0}|${active == null ? '' : String(active)}|${
    started == null ? '' : String(started)
  }`;
};

const MAX_IN_MEMORY_REVIEWS = 200;
const MAX_IN_MEMORY_UNDO_ENTRIES = 100;

const pruneReviews = (now: number): void => {
  for (const [id, review] of reviews) {
    if (review.expiresAt <= now || review.sessionId !== sessionId)
      reviews.delete(id);
  }
  if (reviews.size >= MAX_IN_MEMORY_REVIEWS) {
    for (const [id, review] of reviews) {
      if (review.state !== 'pending') {
        reviews.delete(id);
        if (reviews.size < MAX_IN_MEMORY_REVIEWS) break;
      }
    }
  }
  while (reviews.size >= MAX_IN_MEMORY_REVIEWS) {
    const oldest = reviews.keys().next().value;
    if (oldest === undefined) break;
    reviews.delete(oldest);
  }
};

const formatDetailBullet = (line: string): string => {
  const match = /^([A-Z][A-Za-z ]{1,24}):\s+(.+)$/.exec(line.trim());
  if (!match) return `• ${line}`;
  return `• **${match[1]}:** ${match[2]}`;
};

const composeReply = (draft: Draft): string => {
  const lines: string[] = [
    `**Please review:** ${draft.heading} **${quote(draft.title)}**`,
  ];
  if (draft.details.length > 0) {
    lines.push('', ...draft.details.map(formatDetailBullet));
  }
  if (draft.assumptions.length > 0) {
    lines.push('', ...draft.assumptions.map(line => `• *Assumed:* ${line}`));
  }
  if (draft.warnings.length > 0) {
    lines.push('', ...draft.warnings.map(line => `> **Notice:** ${line}`));
  }
  lines.push('', '> Nothing is saved until you press **Confirm**.');
  return lines.join('\n');
};

/** Strips the pending review prompt wrapper once Confirmed or Cancelled. */
export const formatResolvedReviewContent = (content: string): string =>
  content
    .replace(/^\*\*Please review:\*\*\s*/i, '')
    .replace(/^Please review:\s*/i, '')
    .replace(
      /(?:\r?\n)*>?\s*Nothing is saved until you press (?:\*\*)?Confirm(?:\*\*)?\.\s*$/i,
      '',
    )
    .trim();

const extractEditableFields = (
  op: PlannedOperation,
  ownerId?: string,
): EditableProposalFields | null => {
  switch (op.op) {
    case 'create_task':
      return Object.freeze({
        title: op.title,
        date: op.dueDate,
        time: op.dueTime,
        endTime: null,
        durationMinutes: null,
        category: op.category,
        details: op.notes,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: true,
        supportsDetails: true,
      });
    case 'create_event':
      return Object.freeze({
        title: op.title,
        date: op.date,
        time: op.startTime,
        endTime: op.endTime,
        durationMinutes: computeDurationMinutes(op.startTime, op.endTime),
        category: op.category,
        details: op.location,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: true,
        supportsCategory: true,
        supportsDetails: true,
      });
    case 'create_time_block': {
      const isBatchClasses = Boolean(
        op.notes && op.notes.startsWith('[BATCH_CLASSES:'),
      );
      return Object.freeze({
        title: op.title,
        date: op.date,
        time: op.startTime,
        endTime: op.endTime,
        durationMinutes: computeDurationMinutes(op.startTime, op.endTime),
        category: op.category,
        details: isBatchClasses ? null : op.notes,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: true,
        supportsCategory: !isBatchClasses,
        supportsDetails: !isBatchClasses,
      });
    }
    case 'create_reminder':
      return Object.freeze({
        title: op.title,
        date: op.date,
        time: op.time,
        endTime: null,
        durationMinutes: null,
        category: op.category,
        details: op.details,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: true,
        supportsDetails: true,
      });
    case 'create_note':
      return Object.freeze({
        title: op.title,
        date: null,
        time: null,
        endTime: null,
        durationMinutes: null,
        category: op.category,
        details: op.body,
        supportsDate: false,
        supportsTime: false,
        supportsEndTime: false,
        supportsCategory: true,
        supportsDetails: true,
      });
    case 'create_alarm':
      return Object.freeze({
        title: op.label,
        date: op.oneShotDate,
        time: `${String(op.hour).padStart(2, '0')}:${String(op.minute).padStart(
          2,
          '0',
        )}`,
        endTime: null,
        durationMinutes: null,
        category: null,
        details: null,
        supportsTitle: true,
        supportsDate: op.repeatDays === 0,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: false,
        supportsDetails: false,
      });
    case 'update_alarm':
      return Object.freeze({
        title: op.label,
        date: op.oneShotDate,
        time: `${String(op.hour).padStart(2, '0')}:${String(op.minute).padStart(
          2,
          '0',
        )}`,
        endTime: null,
        durationMinutes: null,
        category: null,
        details: null,
        supportsTitle: true,
        supportsDate: op.repeatDays === 0,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: false,
        supportsDetails: false,
      });
    case 'create_linked_reminder': {
      const parts = localParts(op.reminder.triggerAt);
      return Object.freeze({
        title: op.title,
        date: parts.date,
        time: parts.time,
        endTime: null,
        durationMinutes: null,
        category: null,
        details: null,
        supportsTitle: true,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: false,
        supportsDetails: false,
      });
    }
    case 'reschedule_reminder': {
      const parts = localParts(op.triggerAt);
      return Object.freeze({
        title: op.target.title,
        date: parts.date,
        time: parts.time,
        endTime: null,
        durationMinutes: null,
        category: null,
        details: null,
        supportsTitle: false,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: false,
        supportsDetails: false,
      });
    }
    case 'snooze_reminder':
      return Object.freeze({
        title: op.target.title,
        date: null,
        time: null,
        endTime: null,
        durationMinutes: null,
        snoozeMinutes: op.minutes,
        category: null,
        details: null,
        supportsTitle: false,
        supportsDate: false,
        supportsTime: false,
        supportsEndTime: false,
        supportsSnoozeMinutes: true,
        supportsCategory: false,
        supportsDetails: false,
      });
    case 'update_task': {
      const storedTask = ownerId
        ? tasksStore.getAllTasks(ownerId).find(t => t.id === op.target.id)
        : undefined;
      return Object.freeze({
        title: op.title,
        date: op.dueDate,
        time: op.dueTime,
        endTime: null,
        durationMinutes: null,
        category: op.category ?? storedTask?.category ?? null,
        details:
          op.notes !== undefined ? op.notes : storedTask?.notes ?? null,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: false,
        supportsCategory: true,
        supportsDetails: true,
      });
    }
    case 'update_schedule_item':
      return Object.freeze({
        title: op.title,
        date: op.date,
        time: op.startTime,
        endTime: op.endTime,
        durationMinutes: computeDurationMinutes(op.startTime, op.endTime),
        category: null,
        details: null,
        supportsDate: true,
        supportsTime: true,
        supportsEndTime: true,
        supportsCategory: false,
        supportsDetails: false,
      });
    case 'update_note': {
      const storedNote = ownerId
        ? notesStore.getAll(ownerId).find(n => n.id === op.target.id)
        : undefined;
      return Object.freeze({
        title: op.title,
        date: null,
        time: null,
        endTime: null,
        durationMinutes: null,
        category: op.category ?? storedNote?.category ?? null,
        details: op.body,
        supportsDate: false,
        supportsTime: false,
        supportsEndTime: false,
        supportsCategory: true,
        supportsDetails: true,
      });
    }
    default:
      return null;
  }
};

const parseEditedDateInput = (
  raw: string,
  referenceDate: Date,
): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return isRealDate(trimmed) ? trimmed : null;
  }
  const parsed = parseDateAndTime(trimmed, referenceDate);
  return parsed.date && isRealDate(parsed.date) ? parsed.date : null;
};

const parseEditedTimeInput = (
  raw: string,
  referenceDate: Date,
): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hhmmMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(trimmed);
  if (hhmmMatch) {
    const formatted = `${hhmmMatch[1].padStart(2, '0')}:${hhmmMatch[2]}`;
    return isWallTime(formatted) ? formatted : null;
  }
  const ampmMatch = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm|a\.m\.|p\.m\.)$/i.exec(
    trimmed,
  );
  if (ampmMatch) {
    const rawHour = Number(ampmMatch[1]);
    const min = Number(ampmMatch[2] ?? '0');
    const meridiem = ampmMatch[3].toLowerCase().startsWith('p') ? 'pm' : 'am';
    if (rawHour >= 1 && rawHour <= 12) {
      let hour24 = rawHour;
      if (meridiem === 'pm' && rawHour < 12) hour24 += 12;
      if (meridiem === 'am' && rawHour === 12) hour24 = 0;
      const formatted = `${String(hour24).padStart(2, '0')}:${String(
        min,
      ).padStart(2, '0')}`;
      return isWallTime(formatted) ? formatted : null;
    }
  }
  const parsed = parseDateAndTime(`at ${trimmed}`, referenceDate);
  return parsed.time && isWallTime(parsed.time) ? parsed.time : null;
};

/**
 * Turns a validated intent into a private proposal, a clarification, or a
 * refusal. Writes nothing.
 */
export const prepareReviewedCommand = (
  userId: string,
  intent: ValidatedIntent,
  options: PrepareOptions = {},
): PrepareResult => {
  if (
    !intent ||
    typeof intent !== 'object' ||
    typeof intent.intent !== 'string'
  ) {
    return {
      status: 'invalid',
      reply: 'I could not understand that request. Nothing was changed.',
    };
  }
  const spec = Object.prototype.hasOwnProperty.call(
    INTENT_ROUTES,
    intent.intent,
  )
    ? INTENT_ROUTES[intent.intent]
    : undefined;
  if (!spec || spec.kind !== 'reviewed_mutation') {
    return {
      status: 'invalid',
      reply: 'That request does not change your planner. Nothing was changed.',
    };
  }
  if (!intent.isValid) {
    return {
      status: 'invalid',
      reply: `${
        intent.validationError || 'I could not understand that request.'
      } Nothing was changed.`,
    };
  }

  let clean: CleanIntent;
  try {
    clean = cleanIntent(intent);
  } catch (error) {
    if (error instanceof InvalidFieldError) {
      return {
        status: 'invalid',
        reply: `I could not read the ${error.message} in that request. Please say it again. Nothing was changed.`,
      };
    }
    throw error;
  }

  const now = Date.now();
  const today = formatLocalDate(options.referenceDate || new Date());
  // "Has this time passed?" is judged at the request's own moment.
  const nowMs = options.referenceDate ? options.referenceDate.getTime() : now;
  const surface: ReviewSurface =
    options.surface === 'voice' || options.surface === 'quick'
      ? options.surface
      : 'chat';
  try {
    let built: BuildResult;
    switch (clean.intent) {
      case 'create_task':
        built = buildCreateTask(userId, clean, today, nowMs);
        break;
      case 'create_time_block':
        built = buildCreateTimeBlock(clean, today, userId, nowMs);
        break;
      case 'create_reminder':
        built = buildCreateReminder(userId, clean, today, nowMs);
        break;
      case 'create_note':
        built = buildCreateNote(clean);
        break;
      case 'delete_task':
      case 'delete_time_block':
      case 'delete_note':
        built = buildDelete(
          userId,
          clean,
          today,
          new Date(nowMs),
          options.ringingCall,
        );
        break;
      case 'update_task':
      case 'update_time_block':
      case 'update_note':
        built = buildUpdate(userId, clean, today, {
          clearDueDate: options.clearDueDate,
          clearDueTime: options.clearDueTime,
          clearNotes: options.clearNotes,
          targetId: options.targetId,
        });
        break;
      case 'acknowledge':
      case 'snooze':
      case 'reschedule':
        built = buildReminderAction(userId, clean, options.ringingCall, today);
        break;
      case 'create_alarm':
      case 'update_alarm':
      case 'delete_alarm':
      case 'toggle_alarm':
        built = buildAlarmDraft(
          userId,
          {
            intent: clean.intent,
            title: clean.title,
            targetTitle: clean.targetTitle,
            newTitle: options.clearAlarmLabel ? '' : clean.newTitle,
            date: clean.date,
            time: clean.time,
            targetTime: clean.targetTime,
            recurrenceRule: clean.recurrenceRule,
            alarmEnabled: clean.alarmEnabled,
            bulkScope: clean.bulkScope === 'all_alarms' ? 'all_alarms' : null,
          },
          new Date(nowMs),
        );
        break;
      default:
        return {
          status: 'invalid',
          reply:
            'That request does not change your planner. Nothing was changed.',
        };
    }
    if ('result' in built) return built.result;

    const ownerEpoch = readOwnerEpoch(userId);
    pruneReviews(now);
    // One open proposal per owner and surface: a newer request replaces the older card.
    for (const review of reviews.values()) {
      if (
        review.ownerId === userId &&
        review.proposal.surface === surface &&
        review.state === 'pending'
      ) {
        review.state = 'cancelled';
      }
    }

    const draft = built.draft;
    let conflictAlternatives: string[] = [];
    const planned = draft.operation;
    // Chat and Voice cards both show a conflict and offer the free times as
    // one-tap choices; nothing asks a follow-up question about it in chat.
    if (
      planned.op === 'create_time_block' ||
      planned.op === 'create_event' ||
      planned.op === 'update_schedule_item'
    ) {
      try {
        const conflicts = checkScheduleConflict(
          userId,
          planned.date,
          planned.startTime,
          planned.endTime,
          planned.op === 'update_schedule_item' ? planned.target.id : undefined,
        );
        const alreadyWarned = draft.warnings.some(w =>
          /^Notice: Overlaps with/.test(w),
        );
        if (conflicts.warningMessage && !alreadyWarned)
          draft.warnings.push(conflicts.warningMessage);
        conflictAlternatives = conflicts.alternatives;
      } catch (error) {
        console.warn('[CommandReview] Conflict check unavailable:', error);
      }
    }
    const operationId = generateId('op');
    const expiresAt = now + REVIEW_TTL_MS;
    const hasCreatedReminder = createdReminderIds(draft.operation).length > 0;
    const reminderDelivery: ReminderDeliveryStyle | null = hasCreatedReminder
      ? clean.hasExplicitDeliveryStyle
        ? clean.deliveryStyle
        : draft.recommendedDelivery ?? clean.deliveryStyle
      : null;
    if (
      hasCreatedReminder &&
      !clean.hasExplicitDeliveryStyle &&
      reminderDelivery === 'notify'
    ) {
      draft.assumptions.push(
        'Delivery: notification (learned from how you respond quickly to reminders).',
      );
    }
    const proposal: CommandProposal = Object.freeze({
      operationId,
      conflictAlternatives: Object.freeze(conflictAlternatives),
      ownerId: userId,
      surface,
      intent: clean.intent,
      heading: draft.heading,
      title: draft.title,
      details: Object.freeze([...draft.details]),
      assumptions: Object.freeze([...draft.assumptions]),
      warnings: Object.freeze([...draft.warnings]),
      destructive: draft.destructive,
      expiresAt,
      draftFields: extractEditableFields(draft.operation, userId),
      reminderDelivery,
      reply: composeReply(draft),
    });
    reviews.set(operationId, {
      proposal,
      operation: draft.operation,
      ownerId: userId,
      ownerEpoch,
      sessionId,
      expiresAt,
      state: 'pending',
      reminderDelivery,
    });
    return {status: 'proposal', proposal, reply: proposal.reply};
  } catch (error) {
    console.warn('[CommandReview] Could not prepare a review:', error);
    return {
      status: 'invalid',
      reply: 'I could not read your planner right now. Nothing was changed.',
    };
  }
};

// ---------------------------------------------------------------------------
// Confirm
// ---------------------------------------------------------------------------

const TABLES: Record<TargetType, string> = {
  task: 'tasks',
  event: 'events',
  time_block: 'time_blocks',
  note: 'notes',
  reminder: 'reminders',
};

const verifyTarget = (
  tx: DatabaseTransaction,
  ref: TargetRef,
  ownerId: string,
): Record<string, unknown> => {
  const row = tx.executeSync(`SELECT * FROM ${TABLES[ref.type]} WHERE id = ?`, [
    ref.id,
  ]).rows?.[0];
  if (!row || String(row.user_id) !== ownerId)
    throw new ReviewRefusedError('stale');
  if (row.deleted_at !== null && row.deleted_at !== undefined)
    throw new ReviewRefusedError('stale');
  if (
    assistantOperationStore.revisionOf(ref.type, ref.id, tx) !== ref.revision
  ) {
    throw new ReviewRefusedError('stale');
  }
  return row;
};

const requireFuture = (iso: string): void => {
  if (!(new Date(iso).getTime() > Date.now())) {
    throw new ReviewRefusedError(
      'expired',
      'The time in this review has passed while it was waiting. Nothing was changed. Please ask again.',
    );
  }
};

interface Applied {
  operation: string;
  entityType: string | null;
  entityId: string | null;
  reminderId: string | null;
  reply: string;
}

const scheduleAfterCommit = (
  tx: DatabaseTransaction,
  reminderId: string,
  task: string,
  triggerAt: string,
): void => {
  tx.afterCommit?.(() => {
    scheduleReminderAlarm(reminderId, task, triggerAt).catch((error: unknown) =>
      console.warn(
        '[CommandReview] Saved; alarm registration will be retried by reconcile:',
        error,
      ),
    );
  });
};

/** The new name, quoted or bare, at the end: "... to 'Capstone Meeting'." */
const NEW_NAME = String.raw`['"“]?([^'"”\n]+?)['"”]?\.?$`;
/** What the student calls the card: "it", "the event", "my capstone meeting". */
const RENAMED_THING = String.raw`(?:it|this|that|(?:the|this|that|my|our)\s+[^'"\n]{1,40}?)`;
const RENAME_PATTERNS: readonly RegExp[] = [
  // "change the title (of the event) to X", "set its name as X"
  new RegExp(
    String.raw`(?:change|update|set|make)\s+(?:the\s+|its\s+)?(?:title|name)\s+(?:of\s+${RENAMED_THING}\s+)?(?:(?:to|as|into)\s+)?` +
      NEW_NAME,
    'i',
  ),
  // "rename (the event) to X", "rename it as X", "retitle this to X"
  new RegExp(
    String.raw`(?:re-?name|retitle|relabel)\s+(?:${RENAMED_THING}\s+)?(?:to|as|into)\s+` +
      NEW_NAME,
    'i',
  ),
  // "rename it X", "rename X"
  new RegExp(String.raw`(?:re-?name|retitle)\s+(?:it\s+)?` + NEW_NAME, 'i'),
  // "call it X", "name the event X", "title it: X"
  new RegExp(
    String.raw`(?:call|name|title)\s+${RENAMED_THING}\s*(?:(?:to|as|:)\s*)?\s` +
      NEW_NAME,
    'i',
  ),
];

/**
 * The new title in a rename, without the words around it: "Rename the event
 * to just capstone meeting" gives "capstone meeting" (it used to give "the
 * event to just capstone meeting").
 */
export const renamedTitleIn = (instruction: string): string | undefined => {
  for (const pattern of RENAME_PATTERNS) {
    const raw = instruction.match(pattern)?.[1];
    if (!raw) continue;
    const title = raw
      .replace(/^(?:just|simply|only)\s+/i, '')
      .replace(/\s+(?:instead|please|only|na\s+lang|lang)$/i, '')
      .trim();
    if (title) return title;
  }
  return undefined;
};

/** Re-check every reminder a rename or move will touch. */
const verifyReminderChanges = (
  tx: DatabaseTransaction,
  ownerId: string,
  changes: ReadonlyArray<ReminderChange>,
): void => {
  for (const change of changes) {
    verifyTarget(tx, change.ref, ownerId);
    if (change.triggerAt) requireFuture(change.triggerAt);
  }
};

/**
 * Write the reminder text and time in the same transaction as the item, then
 * re-register each alarm after commit with the new text. A renamed reminder
 * drops its pre-recorded speech so the call never speaks the old title.
 */
const applyReminderChanges = (
  tx: DatabaseTransaction,
  changes: ReadonlyArray<ReminderChange>,
  source: {type: ReminderSourceKind; id: string},
): void => {
  for (const change of changes) {
    if (!change.linked) {
      // Matched by the strict evidence rule and shown on the card: the student
      // confirmed it belongs to this item, so record the exact link before the
      // move or rename makes the evidence stale.
      deliveryStore.linkSource(change.ref.id, source.type, source.id, tx);
    }
    if (change.triggerAt) {
      remindersStore.updateReminderTriggerAt(
        change.ref.id,
        change.triggerAt,
        tx,
      );
    }
    if (change.title !== change.ref.title) {
      const staleAudio = remindersStore.updateReminderText(
        change.ref.id,
        change.title,
        tx,
      );
      if (staleAudio) {
        tx.afterCommit?.(() => {
          deletePreCachedReminderAudio(staleAudio).catch(() => undefined);
        });
      }
    }
    const row = tx.executeSync(
      'SELECT trigger_at FROM reminders WHERE id = ?',
      [change.ref.id],
    ).rows?.[0];
    const triggerAt = change.triggerAt ?? String(row?.trigger_at ?? '');
    if (new Date(triggerAt).getTime() > Date.now()) {
      scheduleAfterCommit(tx, change.ref.id, change.title, triggerAt);
    }
  }
};

const recordReviewedInteraction = (
  tx: DatabaseTransaction,
  userId: string,
  reminderId: string,
  outcome: 'acknowledged' | 'snoozed',
  snoozeMinutes?: number,
): void => {
  const trigger = tx.executeSync(
    'SELECT trigger_at FROM reminders WHERE id = ? AND user_id = ?',
    [reminderId, userId],
  ).rows?.[0]?.trigger_at;
  const at = Date.parse(String(trigger ?? ''));
  const latencySeconds = Number.isFinite(at)
    ? Math.max(0, Math.round((Date.now() - at) / 1000))
    : 0;
  tx.afterCommit?.(() =>
    recordReminderInteraction(userId, {
      reminderId,
      outcome,
      latencySeconds,
      snoozeMinutes,
      channel: 'manual',
    }),
  );
};

const applyOperation = (
  tx: DatabaseTransaction,
  ownerId: string,
  op: PlannedOperation,
): Applied => {
  switch (op.op) {
    case 'create_alarm':
    case 'update_alarm':
    case 'toggle_alarm':
    case 'delete_alarm':
    case 'toggle_many_alarms':
    case 'delete_many_alarms': {
      const done = applyAlarmOperation(tx, ownerId, op);
      if (done.status === 'stale') throw new ReviewRefusedError('stale');
      if (done.status === 'expired')
        throw new ReviewRefusedError(
          'expired',
          'The alarm time in this review has passed while it was waiting. Nothing was changed. Please ask again.',
        );
      return {
        operation: op.op,
        entityType: 'alarm',
        entityId: done.entityId,
        reminderId: null,
        reply: done.reply,
      };
    }
    case 'create_event': {
      tasksStore.insertEvent(
        {
          id: op.eventId,
          userId: ownerId,
          title: op.title,
          date: op.date,
          startTime: op.startTime,
          endTime: op.endTime,
          location: op.location,
          recurrenceRule: op.recurrenceRule || null,
        },
        tx,
      );
      let eventReminderId: string | null = null;
      if (
        op.reminder &&
        new Date(op.reminder.triggerAt).getTime() > Date.now()
      ) {
        remindersStore.insertReminder(
          {
            id: op.reminder.id,
            userId: ownerId,
            task: op.title,
            description: null,
            scheduledAt: op.reminder.scheduledAt,
            triggerAt: op.reminder.triggerAt,
            status: 'pending',
            preCastAudioPath: null,
          },
          tx,
        );
        deliveryStore.linkSource(op.reminder.id, 'event', op.eventId, tx);
        scheduleAfterCommit(
          tx,
          op.reminder.id,
          op.title,
          op.reminder.triggerAt,
        );
        eventReminderId = op.reminder.id;
      }
      return {
        operation: op.op,
        entityType: 'event',
        entityId: op.eventId,
        reminderId: eventReminderId,
        reply: `Scheduled event: "${op.title}" on ${
          op.date
        } from ${format12HourTime(op.startTime)} to ${format12HourTime(
          op.endTime,
        )}${op.location ? ` at ${op.location}` : ''}.`,
      };
    }
    case 'create_task': {
      tasksStore.insertTask(
        {
          id: op.taskId,
          userId: ownerId,
          title: op.title,
          dueDate: op.dueDate,
          dueTime: op.dueTime,
          isCompleted: false,
          priority: op.priority,
          category: op.category,
          notes: op.notes,
          recurrenceRule: null,
        },
        tx,
      );
      let reminderId: string | null = null;
      if (op.reminder) {
        requireFuture(op.reminder.triggerAt);
        remindersStore.insertReminder(
          {
            id: op.reminder.id,
            userId: ownerId,
            task: op.title,
            description: op.notes,
            scheduledAt: op.reminder.scheduledAt,
            triggerAt: op.reminder.triggerAt,
            status: 'pending',
            preCastAudioPath: null,
          },
          tx,
        );
        deliveryStore.linkSource(op.reminder.id, 'task', op.taskId, tx);
        scheduleAfterCommit(
          tx,
          op.reminder.id,
          op.title,
          op.reminder.triggerAt,
        );
        reminderId = op.reminder.id;
      }
      const when = op.dueDate
        ? ` for ${op.dueDate}${
            op.dueTime
              ? reminderId
                ? ` with a reminder at ${format12HourTime(op.dueTime)}`
                : ` at ${format12HourTime(op.dueTime)}`
              : ''
          }`
        : ' with no due date';
      return {
        operation: op.op,
        entityType: 'task',
        entityId: op.taskId,
        reminderId,
        reply: `Added task: "${op.title}"${when}.${
          op.reminder && op.reminder.triggerAt !== op.reminder.scheduledAt
            ? ` ${adaptiveReminderLine(op.reminder)}`
            : ''
        }`,
      };
    }
    case 'create_time_block': {
      let extraCount = 0;
      let cleanNotes = op.notes || undefined;

      const scheduleClassAlarm = (
        blockId: string,
        classTitle: string,
        dateStr: string,
        startTimeStr: string,
        notesStr?: string | null,
      ) => {
        try {
          const classInstant = new Date(`${dateStr}T${startTimeStr}:00`);
          if (isNaN(classInstant.getTime())) return;
          const triggerMs = classInstant.getTime() - 15 * 60 * 1000;
          if (triggerMs > Date.now()) {
            const reminderId = generateId('rem');
            const alertTask = `Upcoming class in 15 mins: ${classTitle}${
              notesStr ? ` (${notesStr})` : ''
            }`;
            const triggerAt = new Date(triggerMs).toISOString();
            const scheduledAt = classInstant.toISOString();

            remindersStore.insertReminder(
              {
                id: reminderId,
                userId: ownerId,
                task: alertTask,
                description: '15-minute class preparation reminder',
                scheduledAt,
                triggerAt,
                status: 'pending',
                preCastAudioPath: null,
              },
              tx,
            );
            deliveryStore.linkSource(reminderId, 'time_block', blockId, tx);
            scheduleAfterCommit(tx, reminderId, alertTask, triggerAt);
          }
        } catch {
          // ignore reminder scheduling failure
        }
      };

      const existingBlocks = timeBlocksStore.getAll(ownerId);
      const findExisting = (
        classTitle: string,
        dateStr: string,
        startTimeStr: string,
      ) => {
        const targetDay = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
        return existingBlocks.find(b => {
          if (b.category !== 'Class' || b.startTime !== startTimeStr)
            return false;
          if (b.title.toLowerCase().trim() !== classTitle.toLowerCase().trim())
            return false;
          const bDay = new Date(`${b.date}T12:00:00Z`).getUTCDay();
          return bDay === targetDay;
        });
      };

      if (op.notes && op.notes.startsWith('[BATCH_CLASSES:')) {
        try {
          const jsonStr = op.notes.slice('[BATCH_CLASSES:'.length, -1);
          const parsed = JSON.parse(jsonStr);
          const extraClasses = Array.isArray(parsed) ? parsed : parsed.classes;
          cleanNotes =
            !Array.isArray(parsed) && parsed.firstClassLocation
              ? parsed.firstClassLocation
              : undefined;

          if (Array.isArray(extraClasses)) {
            for (const item of extraClasses) {
              if (
                typeof item?.title !== 'string' ||
                !item.title.trim() ||
                typeof item?.date !== 'string' ||
                !isRealDate(item.date) ||
                typeof item?.startTime !== 'string' ||
                !isWallTime(item.startTime) ||
                typeof item?.endTime !== 'string' ||
                !isWallTime(item.endTime) ||
                item.endTime === item.startTime
              ) {
                continue;
              }
              const existing = findExisting(
                item.title,
                item.date,
                item.startTime,
              );
              const targetBlockId = existing
                ? existing.id
                : generateId('block');
              if (existing) {
                timeBlocksStore.update(
                  {
                    id: existing.id,
                    title: item.title,
                    date: item.date,
                    startTime: item.startTime,
                    endTime: item.endTime,
                    category: 'Class',
                    notes: item.notes || existing.notes,
                    recurrenceRule:
                      item.recurrenceRule || existing.recurrenceRule,
                  },
                  tx,
                );
              } else {
                timeBlocksStore.insert(
                  {
                    id: targetBlockId,
                    userId: ownerId,
                    title: item.title,
                    date: item.date,
                    startTime: item.startTime,
                    endTime: item.endTime,
                    color: '#3498DB',
                    category: item.category || 'Class',
                    notes: item.notes || undefined,
                    recurrenceRule: item.recurrenceRule || 'FREQ=WEEKLY',
                  },
                  tx,
                );
              }
              scheduleClassAlarm(
                targetBlockId,
                item.title,
                item.date,
                item.startTime,
                item.notes,
              );
              extraCount += 1;
            }
          }
        } catch {
          cleanNotes = undefined;
        }
      }

      const existingPrimary = findExisting(op.title, op.date, op.startTime);
      const primaryBlockId = existingPrimary ? existingPrimary.id : op.blockId;
      if (existingPrimary) {
        timeBlocksStore.update(
          {
            id: existingPrimary.id,
            title: op.title,
            date: op.date,
            startTime: op.startTime,
            endTime: op.endTime,
            category: op.category,
            notes: cleanNotes || existingPrimary.notes,
            recurrenceRule: op.recurrenceRule || existingPrimary.recurrenceRule,
          },
          tx,
        );
      } else {
        timeBlocksStore.insert(
          {
            id: op.blockId,
            userId: ownerId,
            title: op.title,
            date: op.date,
            startTime: op.startTime,
            endTime: op.endTime,
            color: '#3498DB',
            category: op.category,
            notes: cleanNotes,
            recurrenceRule:
              op.recurrenceRule ||
              (op.category === 'Class' ? 'FREQ=WEEKLY' : null),
          },
          tx,
        );
      }
      scheduleClassAlarm(
        primaryBlockId,
        op.title,
        op.date,
        op.startTime,
        cleanNotes,
      );

      return {
        operation: op.op,
        entityType: 'time_block',
        entityId: primaryBlockId,
        reminderId: null,
        reply:
          extraCount > 0
            ? `Scheduled ${
                extraCount + 1
              } classes into your Calendar (repeating weekly).`
            : `Scheduled time block: "${op.title}" on ${
                op.date
              } from ${format12HourTime(op.startTime)} to ${format12HourTime(
                op.endTime,
              )}${op.recurrenceRule ? ' (repeats weekly)' : ''}.`,
      };
    }
    case 'create_reminder': {
      requireFuture(op.reminder.triggerAt);
      tasksStore.insertTask(
        {
          id: op.taskId,
          userId: ownerId,
          title: op.title,
          dueDate: op.date,
          dueTime: op.time,
          isCompleted: false,
          priority: 'High',
          category: op.category,
          notes: op.details,
          recurrenceRule: null,
        },
        tx,
      );
      remindersStore.insertReminder(
        {
          id: op.reminder.id,
          userId: ownerId,
          task: op.title,
          description:
            `${op.recurrenceRule ? `[RRULE:${op.recurrenceRule}] ` : ''}${
              op.details ?? ''
            }`.trim() || null,
          scheduledAt: op.reminder.scheduledAt,
          triggerAt: op.reminder.triggerAt,
          status: 'pending',
          preCastAudioPath: null,
        },
        tx,
      );
      deliveryStore.linkSource(op.reminder.id, 'task', op.taskId, tx);
      scheduleAfterCommit(tx, op.reminder.id, op.title, op.reminder.triggerAt);
      return {
        operation: op.op,
        entityType: 'reminder',
        entityId: op.reminder.id,
        reminderId: op.reminder.id,
        reply: `Reminder set: "${op.title}" on ${op.date} at ${format12HourTime(
          op.time,
        )}.${
          op.reminder.triggerAt !== op.reminder.scheduledAt
            ? ` ${adaptiveReminderLine(op.reminder)}`
            : ''
        }`,
      };
    }
    case 'create_linked_reminder': {
      verifyTarget(tx, op.source, ownerId);
      requireFuture(op.reminder.triggerAt);
      remindersStore.insertReminder(
        {
          id: op.reminder.id,
          userId: ownerId,
          task: op.title,
          description: null,
          scheduledAt: op.reminder.scheduledAt,
          triggerAt: op.reminder.triggerAt,
          status: 'pending',
          preCastAudioPath: null,
        },
        tx,
      );
      if (op.source.type !== 'note' && op.source.type !== 'reminder') {
        deliveryStore.linkSource(
          op.reminder.id,
          op.source.type,
          op.source.id,
          tx,
        );
      }
      scheduleAfterCommit(tx, op.reminder.id, op.title, op.reminder.triggerAt);
      const parts = localParts(op.reminder.triggerAt);
      return {
        operation: op.op,
        entityType: 'reminder',
        entityId: op.reminder.id,
        reminderId: op.reminder.id,
        reply: `Reminder set: "${op.title}" on ${
          parts.date
        } at ${format12HourTime(parts.time)}.`,
      };
    }
    case 'delete_many': {
      let removed = 0;
      for (const item of op.items) {
        const target = item.target;
        verifyTarget(tx, target, ownerId);
        if (
          target.type === 'task' ||
          target.type === 'event' ||
          target.type === 'time_block'
        ) {
          const now = remindersForSource(
            tx,
            ownerId,
            target.type,
            target.id,
            target.title,
            ['pending', 'snoozed'],
          );
          const shown = item.cascadeReminderIds;
          if (
            now.length !== shown.length ||
            sortedIds(now).some((id, index) => id !== shown[index])
          ) {
            throw new ReviewRefusedError('stale');
          }
        }
        if (target.type === 'task') tasksStore.deleteTask(target.id, tx);
        else if (target.type === 'event') tasksStore.deleteEvent(target.id, tx);
        else if (target.type === 'time_block')
          timeBlocksStore.delete(target.id, tx);
        else if (target.type === 'note') notesStore.delete(target.id, tx);
        else if (target.type === 'reminder') {
          remindersStore.deleteReminder(target.id, tx);
          tx.afterCommit?.(() => {
            cancelReminderAlarm(target.id).catch(() => undefined);
            finishNativeIncomingCall(target.id).catch(() => undefined);
          });
        }
        removed += 1;
      }
      return {
        operation: op.op,
        entityType: op.items[0]?.target.type ?? null,
        entityId: null,
        reminderId: null,
        reply: `Removed ${removed} ${op.label}.`,
      };
    }
    case 'complete_many': {
      let updated = 0;
      for (const item of op.items) {
        verifyTarget(tx, item.target, ownerId);
        tasksStore.updateTask({id: item.target.id, isCompleted: true}, tx);
        updated += 1;
      }
      return {
        operation: op.op,
        entityType: 'task',
        entityId: op.items[0]?.target.id ?? null,
        reminderId: null,
        reply: `Marked ${updated} ${op.label} as completed.`,
      };
    }
    case 'reschedule_many': {
      let updated = 0;
      for (const item of op.items) {
        verifyTarget(tx, item.target, ownerId);
        tasksStore.updateTask(
          {
            id: item.target.id,
            ...(op.date ? {dueDate: op.date} : {}),
            ...(op.time ? {dueTime: op.time} : {}),
          },
          tx,
        );
        updated += 1;
      }
      return {
        operation: op.op,
        entityType: 'task',
        entityId: op.items[0]?.target.id ?? null,
        reminderId: null,
        reply: `Moved ${updated} ${op.label}.`,
      };
    }
    case 'create_note': {
      notesStore.insert(
        {
          id: op.noteId,
          userId: ownerId,
          title: op.title,
          body: op.body,
          isPinned: false,
          tags: [op.category],
          category: op.category,
          isVoiceTranscribed: true,
          imageUri: null,
          sortOrder: 0,
        },
        tx,
      );
      return {
        operation: op.op,
        entityType: 'note',
        entityId: op.noteId,
        reminderId: null,
        reply: `Saved note: "${op.title}".`,
      };
    }
    case 'complete_task': {
      verifyTarget(tx, op.target, ownerId);
      const nextCompleted = op.isCompleted !== false;
      tasksStore.updateTask({id: op.target.id, isCompleted: nextCompleted}, tx);
      if (!nextCompleted && op.restoreReminders?.length) {
        const nowMs = Date.now();
        for (const rem of op.restoreReminders) {
          const exists = tx.executeSync(
            'SELECT id FROM reminders WHERE id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1',
            [rem.id, ownerId],
          ).rows?.[0];
          if (!exists) continue;
          remindersStore.updateReminderStatus(
            rem.id,
            rem.status,
            undefined,
            tx,
          );
          if (
            (rem.status === 'pending' || rem.status === 'snoozed') &&
            Date.parse(rem.triggerAt) > nowMs
          ) {
            scheduleAfterCommit(tx, rem.id, rem.task, rem.triggerAt);
          }
        }
      }
      return {
        operation: op.op,
        entityType: 'task',
        entityId: op.target.id,
        reminderId: null,
        reply: nextCompleted
          ? `Marked task "${op.target.title}" as completed. Its pending reminders are turned off.`
          : `Reopened task "${op.target.title}".`,
      };
    }
    case 'update_task': {
      verifyTarget(tx, op.target, ownerId);
      verifyReminderChanges(tx, ownerId, op.reminderChanges);
      tasksStore.updateTask(
        {
          id: op.target.id,
          title: op.title,
          dueDate: op.dueDate,
          dueTime: op.dueTime,
          ...(op.priority ? {priority: op.priority} : {}),
          ...(op.category ? {category: op.category} : {}),
          ...(op.notes !== undefined ? {notes: op.notes} : {}),
        },
        tx,
      );
      applyReminderChanges(tx, op.reminderChanges, {
        type: 'task',
        id: op.target.id,
      });
      const when = op.dueDate
        ? ` for ${op.dueDate}${
            op.dueTime ? ` at ${format12HourTime(op.dueTime)}` : ''
          }`
        : '';
      return {
        operation: op.op,
        entityType: 'task',
        entityId: op.target.id,
        reminderId: op.reminderChanges[0]?.ref.id ?? null,
        reply: `Updated task: "${op.title}"${when}.`,
      };
    }
    case 'update_schedule_item': {
      verifyTarget(tx, op.target, ownerId);
      verifyReminderChanges(tx, ownerId, op.reminderChanges);
      const patch = {
        id: op.target.id,
        title: op.title,
        date: op.date,
        startTime: op.startTime,
        endTime: op.endTime,
      };
      if (op.target.type === 'event') tasksStore.updateEvent(patch, tx);
      else timeBlocksStore.update(patch, tx);
      applyReminderChanges(tx, op.reminderChanges, {
        type: op.target.type === 'event' ? 'event' : 'time_block',
        id: op.target.id,
      });
      const label = op.target.type === 'event' ? 'event' : 'time block';
      return {
        operation: op.op,
        entityType: op.target.type,
        entityId: op.target.id,
        reminderId: op.reminderChanges[0]?.ref.id ?? null,
        reply: `Updated ${label}: "${op.title}" on ${
          op.date
        } from ${format12HourTime(op.startTime)} to ${format12HourTime(
          op.endTime,
        )}.`,
      };
    }
    case 'update_note': {
      verifyTarget(tx, op.target, ownerId);
      notesStore.update(
        {
          id: op.target.id,
          title: op.title,
          body: op.body,
          ...(typeof op.isPinned === 'boolean' ? {isPinned: op.isPinned} : {}),
          ...(op.category ? {category: op.category} : {}),
        },
        tx,
      );
      const actionNoteReply =
        typeof op.isPinned === 'boolean' && op.isLowRiskMetaOnly
          ? `${op.isPinned ? 'Pinned' : 'Unpinned'} note: "${op.title}".`
          : op.category && op.isLowRiskMetaOnly
          ? `Moved note "${op.title}" to ${op.category}.`
          : `Updated note: "${op.title}".`;
      return {
        operation: op.op,
        entityType: 'note',
        entityId: op.target.id,
        reminderId: null,
        reply: actionNoteReply,
      };
    }
    case 'delete_item': {
      const target = op.target;
      verifyTarget(tx, target, ownerId);
      if (
        target.type === 'task' ||
        target.type === 'event' ||
        target.type === 'time_block'
      ) {
        // The store cascade below removes exactly these reminders; a reminder
        // that appeared, changed title or was linked since the card was shown
        // makes the review stale instead of removing something not listed.
        const now = remindersForSource(
          tx,
          ownerId,
          target.type,
          target.id,
          target.title,
          ['pending', 'snoozed'],
        );
        const shown = op.cascadeReminderIds;
        if (
          now.length !== shown.length ||
          sortedIds(now).some((id, index) => id !== shown[index])
        ) {
          throw new ReviewRefusedError('stale');
        }
      }
      let reply: string;
      if (target.type === 'task') {
        tasksStore.deleteTask(target.id, tx);
        reply = `Removed task: "${target.title}".`;
      } else if (target.type === 'event') {
        tasksStore.deleteEvent(target.id, tx);
        reply = `Removed event: "${target.title}".`;
      } else if (target.type === 'time_block') {
        timeBlocksStore.delete(target.id, tx);
        reply = `Removed time block: "${target.title}".`;
      } else if (target.type === 'note') {
        notesStore.delete(target.id, tx);
        reply = `Deleted note: "${target.title}".`;
      } else {
        remindersStore.deleteReminder(target.id, tx);
        tx.afterCommit?.(() => {
          cancelReminderAlarm(target.id).catch(() => undefined);
          finishNativeIncomingCall(target.id).catch(() => undefined);
        });
        reply = `Cancelled reminder: "${target.title}".`;
      }
      return {
        operation: op.op,
        entityType: target.type,
        entityId: target.id,
        reminderId: target.type === 'reminder' ? target.id : null,
        reply,
      };
    }
    case 'acknowledge_reminder': {
      recordReviewedInteraction(tx, ownerId, op.target.id, 'acknowledged');
      const row = verifyTarget(tx, op.target, ownerId);
      const guard = (inner: DatabaseTransaction) =>
        deliveryStore.assertFence(inner, op.target.id, ownerId, op.generation);
      remindersStore.acknowledgeReminder(op.target.id, guard, tx);
      const current = remindersStore.getReminderById(op.target.id);
      const next = current
        ? createNextRecurringReminder(current, ownerId, tx)
        : null;
      if (next) scheduleAfterCommit(tx, next.id, next.task, next.triggerAt);
      const audio =
        typeof row.precast_audio_path === 'string'
          ? row.precast_audio_path
          : null;
      tx.afterCommit?.(() => {
        cancelReminderAlarm(op.target.id).catch(() => undefined);
        finishNativeIncomingCall(op.target.id).catch(() => undefined);
        deletePreCachedReminderAudio(audio).catch(() => undefined);
      });
      return {
        operation: op.op,
        entityType: 'reminder',
        entityId: op.target.id,
        reminderId: op.target.id,
        reply: `Acknowledged "${
          op.target.title
        }". The reminder is stopped; the task itself is not marked done.${
          next ? ' Its next recurring reminder is scheduled.' : ''
        }`,
      };
    }
    case 'snooze_reminder': {
      recordReviewedInteraction(
        tx,
        ownerId,
        op.target.id,
        'snoozed',
        op.minutes,
      );
      const row = verifyTarget(tx, op.target, ownerId);
      if (Number(row.snooze_count ?? 0) >= op.maxSnoozes)
        throw new ReviewRefusedError('stale');
      const triggerAt = new Date(
        Date.now() + op.minutes * 60 * 1000,
      ).toISOString();
      const guard = (inner: DatabaseTransaction) =>
        deliveryStore.assertFence(inner, op.target.id, ownerId, op.generation);
      remindersStore.snoozeReminderAt(op.target.id, triggerAt, guard, tx);
      scheduleAfterCommit(tx, op.target.id, op.target.title, triggerAt);
      tx.afterCommit?.(() => {
        finishNativeIncomingCall(op.target.id).catch(() => undefined);
      });
      return {
        operation: op.op,
        entityType: 'reminder',
        entityId: op.target.id,
        reminderId: op.target.id,
        reply: `Snoozed "${op.target.title}" for ${op.minutes} minutes.`,
      };
    }
    case 'reschedule_reminder': {
      const row = verifyTarget(tx, op.target, ownerId);
      requireFuture(op.triggerAt);
      deliveryStore.assertFence(tx, op.target.id, ownerId, op.generation);
      remindersStore.updateReminderTriggerAt(op.target.id, op.triggerAt, tx);
      if (row.status === 'triggered') {
        remindersStore.updateReminderStatus(
          op.target.id,
          'pending',
          undefined,
          tx,
        );
      }
      scheduleAfterCommit(tx, op.target.id, op.target.title, op.triggerAt);
      tx.afterCommit?.(() => {
        finishNativeIncomingCall(op.target.id).catch(() => undefined);
      });
      const parts = localParts(op.triggerAt);
      return {
        operation: op.op,
        entityType: 'reminder',
        entityId: op.target.id,
        reminderId: op.target.id,
        reply: `Rescheduled "${op.target.title}" to ${
          parts.date
        } at ${format12HourTime(parts.time)}.`,
      };
    }
  }
};

/**
 * Applies a proposal once. Re-checks everything the proposal relied on inside
 * the write transaction; any mismatch rolls back and nothing is written.
 */
export const confirmReviewedCommand = (
  activeUserId: string,
  operationId: string,
): ConfirmResult => {
  let existing: OperationReceipt | null = null;
  try {
    existing = assistantOperationStore.getReceipt(operationId);
  } catch (error) {
    console.warn('[CommandReview] Could not read operation receipts:', error);
    return refused('failed');
  }
  if (existing) {
    if (existing.userId !== activeUserId) return refused('owner_mismatch');
    return {
      status: 'applied',
      receipt: existing,
      reply: existing.reply,
      repeated: true,
    };
  }

  const review = reviews.get(operationId);
  if (!review) return refused('not_found');
  if (review.ownerId !== activeUserId) return refused('owner_mismatch');
  if (review.sessionId !== sessionId) {
    reviews.delete(operationId);
    return refused('session_ended');
  }
  if (review.state === 'cancelled') return refused('cancelled');
  if (review.state === 'refused') return refused('stale');
  if (Date.now() >= review.expiresAt) {
    reviews.delete(operationId);
    return refused('expired');
  }

  let receipt: OperationReceipt | null = null;
  try {
    db.transactionSync(tx => {
      if (readOwnerEpoch(review.ownerId, tx) !== review.ownerEpoch) {
        throw new ReviewRefusedError('owner_mismatch');
      }
      const applied = applyOperation(tx, review.ownerId, review.operation);
      // Same transaction as the reminder, so the alarm registered after the
      // commit already knows it is notify-only.
      if (review.reminderDelivery === 'notify') {
        for (const reminderId of createdReminderIds(review.operation)) {
          reminderDeliveryStyleStore.set(reminderId, 'notify', tx);
        }
      }
      receipt = assistantOperationStore.insertReceipt(
        {
          operationId,
          userId: review.ownerId,
          intent: review.proposal.intent,
          operation: applied.operation,
          entityType: applied.entityType,
          entityId: applied.entityId,
          reminderId: applied.reminderId,
          reply: applied.reply,
        },
        tx,
      );
    });
  } catch (error) {
    if (error instanceof ReviewRefusedError) {
      if (error.reason === 'expired') reviews.delete(operationId);
      else review.state = 'refused';
      return refused(error.reason, error.userMessage);
    }
    if (error instanceof DeliveryFenceError) {
      review.state = 'refused';
      return refused('stale');
    }
    console.error(
      '[CommandReview] Confirm failed; nothing was written:',
      error,
    );
    return refused('failed');
  }
  reviews.delete(operationId);
  const saved = receipt as OperationReceipt | null;
  if (!saved) return refused('failed');
  return {
    status: 'applied',
    receipt: saved,
    reply: saved.reply,
    repeated: false,
  };
};

/** The saved receipt's reply when this operation was already applied for this owner. */
export const appliedReviewReply = (
  activeUserId: string,
  operationId: string,
): string | null => {
  try {
    const receipt = assistantOperationStore.getReceipt(operationId);
    return receipt && receipt.userId === activeUserId ? receipt.reply : null;
  } catch {
    return null;
  }
};

/** Discards a proposal. Never writes. Returns false when there was nothing to cancel. */
export const cancelReviewedCommand = (
  activeUserId: string,
  operationId: string,
): boolean => {
  const review = reviews.get(operationId);
  if (!review || review.ownerId !== activeUserId || review.state !== 'pending')
    return false;
  review.state = 'cancelled';
  return true;
};

const ALARM_REPEAT_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

const repeatDaysToRrule = (repeatDays: number): string | null => {
  const mask = repeatDays & 127;
  if (!mask) return null;
  if (mask === 127) return 'FREQ=DAILY';
  const days = ALARM_REPEAT_CODES.filter((_, idx) =>
    Boolean(mask & (1 << idx)),
  );
  return days.length ? `FREQ=WEEKLY;BYDAY=${days.join(',')}` : null;
};

const EXPLICIT_MERIDIEM_RE =
  /\b(?:a\.?\s*m\.?|p\.?\s*m\.?|noon|midday|mid-day|midnight|morning|afternoon|evening|night|tonight)\b|\d(?::\d{2})?\s*(?:am|pm)\b/i;

const END_TIME_ONLY_RE =
  /\b(?:end\s*time|ends?\s+(?:at|by)|ending\s+(?:at|by)|finish(?:es|ing)?\s+(?:at|by)|(?:extend|shorten)\b[^.!?\n]*\b(?:to|until|till))\b|^(?:actually\s*,?\s*|no\s*,?\s*)?(?:until|till|'til)\s+/i;

const START_TIME_CUE_RE = /\b(?:start\s*time|starts?\s+at|from|between)\b/i;

const shiftHourIfPmDraft = (
  hhmm: string | null,
  draftIsPm: boolean,
  hasExplicitMeridiem: boolean,
): string | null => {
  if (!hhmm || !draftIsPm || hasExplicitMeridiem) return hhmm;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return hhmm;
  const h = Number(match[1]);
  const m = match[2];
  if (h >= 1 && h < 12) {
    return `${String(h + 12).padStart(2, '0')}:${m}`;
  }
  return hhmm;
};

/**
 * Extracts date/time revision fields from `instruction` with awareness of the
 * existing draft's meridiem (e.g. "change it to 7:30 to 8" on a 7 PM - 8 PM
 * draft preserves PM) and end-time-only phrasing ("change the end time to 8:30").
 */
export const parseDraftTimeRevision = (
  instruction: string,
  existingStartTime: string | null,
  supportsEndTime: boolean,
  referenceDate: Date = new Date(),
): {
  date: string | null;
  time: string | null;
  endTime: string | null;
  endTimeOnly: boolean;
  durationMinutes: number | null;
} => {
  const parsed = parseDateAndTime(instruction, referenceDate);
  let time = parsed.time;
  let endTime = parsed.endTime;
  let durationMinutes = parsed.durationMinutes;

  // Recover bare time ranges like "change it to 7:30 to 8" or "to 7 to 8"
  // where `parseDateAndTime` skipped the range because "to" is not in its
  // range prefix list and neither endpoint repeated AM/PM.
  if (!endTime) {
    const bareColonRange =
      /\b(\d{1,2}:\d{2}\s*(?:to|until|till|'til|[-–—])\s*\d{1,2}(?::\d{2})?)\b/i.exec(
        instruction,
      );
    const barePrefixedHourRange =
      !bareColonRange &&
      /\b(?:change|make|move|set|shift|switch|reschedule|put|actually)\b[^.!?\n]*?\b(?:to|at)\s+(\d{1,2}\s*(?:to|until|till|'til|[-–—])\s*\d{1,2})\b/i.exec(
        instruction,
      );
    const rangeExpr =
      bareColonRange?.[1] ||
      (barePrefixedHourRange ? barePrefixedHourRange[1] : null);
    if (rangeExpr) {
      const recovered = parseDateAndTime(`from ${rangeExpr}`, referenceDate);
      if (recovered.time && recovered.endTime) {
        time = recovered.time;
        endTime = recovered.endTime;
        durationMinutes = recovered.durationMinutes;
      }
    }
  }

  if (!durationMinutes) {
    const durPhrase = instruction.match(
      /(?:for|make\s+(?:it|that)|set\s+(?:the\s+)?duration\s+to|duration:?)\s*(half\s+an?\s+(?:hour|hr)|an?\s+(?:hour|hr)|(?:\d+(?:\.\d+)?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|fifty|sixty)\s*(?:hours?|hrs?|minutes?|mins?))/i,
    );
    if (durPhrase) {
      durationMinutes =
        parseDateAndTime('for ' + durPhrase[1], referenceDate)
          .durationMinutes || null;
    }
  }

  const hasExplicitMeridiem = EXPLICIT_MERIDIEM_RE.test(instruction);
  const draftIsPm = Boolean(
    existingStartTime &&
      isWallTime(existingStartTime) &&
      Number(existingStartTime.slice(0, 2)) >= 12,
  );
  const endTimeOnly = Boolean(
    supportsEndTime &&
      time &&
      !endTime &&
      END_TIME_ONLY_RE.test(instruction) &&
      !START_TIME_CUE_RE.test(instruction),
  );

  if (endTimeOnly) {
    const resolvedEnd = shiftHourIfPmDraft(
      time,
      draftIsPm,
      hasExplicitMeridiem,
    );
    return {
      date: parsed.date,
      time: null,
      endTime: resolvedEnd,
      endTimeOnly: true,
      durationMinutes,
    };
  }

  time = shiftHourIfPmDraft(time, draftIsPm, hasExplicitMeridiem);
  endTime = shiftHourIfPmDraft(endTime, draftIsPm, hasExplicitMeridiem);
  return {
    date: parsed.date,
    time,
    endTime,
    endTimeOnly: false,
    durationMinutes,
  };
};

/** Replace a pending draft with a newly validated review; old tokens expire. */
export const reviseReviewedCommand = (
  ownerId: string,
  operationId: string,
  instruction: string,
): PrepareResult => {
  const current = reviews.get(operationId);
  if (
    !current ||
    current.ownerId !== ownerId ||
    current.state !== 'pending' ||
    current.sessionId !== sessionId ||
    current.expiresAt <= Date.now()
  ) {
    return {
      status: 'invalid',
      reply: 'That draft is no longer available. Nothing was changed.',
    };
  }
  const op = current.operation;
  if (
    op.op !== 'create_task' &&
    op.op !== 'create_reminder' &&
    op.op !== 'create_time_block' &&
    op.op !== 'create_event' &&
    op.op !== 'create_note' &&
    op.op !== 'create_alarm' &&
    op.op !== 'update_task' &&
    op.op !== 'update_schedule_item' &&
    op.op !== 'update_note'
  ) {
    return {
      status: 'invalid',
      reply: 'Please cancel this draft and prepare a new request.',
    };
  }
  const referenceDate = new Date();
  // A date in a question is not an instruction to move this draft.
  if (
    /^(?:what|which|when|where|who|why|show|list|check|find|search|do\s+i|am\s+i|is\s+there)\b/i.test(
      instruction.trim(),
    ) &&
    !/^(?:what|how)\s+about\b/i.test(instruction.trim())
  ) {
    return {
      status: 'invalid',
      reply: 'That is a question, so the draft was not changed.',
    };
  }
  const supportsEndTime =
    op.op === 'create_time_block' ||
    op.op === 'create_event' ||
    op.op === 'update_schedule_item';
  const existingStartTime =
    op.op === 'create_time_block' ||
    op.op === 'create_event' ||
    op.op === 'update_schedule_item'
      ? op.startTime
      : op.op === 'create_reminder'
      ? op.time
      : op.op === 'create_task' || op.op === 'update_task'
      ? op.dueTime
      : op.op === 'create_alarm'
      ? `${String(op.hour).padStart(2, '0')}:${String(op.minute).padStart(
          2,
          '0',
        )}`
      : null;

  const parsed = parseDraftTimeRevision(
    instruction,
    existingStartTime,
    supportsEndTime,
    referenceDate,
  );
  const durationMinutes = parsed.durationMinutes;

  let nextDelivery: ReminderDeliveryStyle | null = current.reminderDelivery;
  let deliveryChanged = false;
  if (current.reminderDelivery !== null) {
    if (
      /\b(?:notify\s+only|notification\s+only|just\s+(?:a\s+)?notif(?:y|ication)|don['’]?t\s+call|no\s+call|instead\s+of\s+(?:a\s+)?call)\b/i.test(
        instruction,
      )
    ) {
      nextDelivery = 'notify';
      deliveryChanged = true;
    } else if (
      /\b(?:call\s+me|reminder\s+call|ring\s+me|as\s+a\s+call)\b/i.test(
        instruction,
      )
    ) {
      nextDelivery = 'call';
      deliveryChanged = true;
    }
  }

  const explicitTitle = renamedTitleIn(instruction);
  const body = instruction
    .match(
      /(?:(?:change|update|set|make)\s+(?:the\s+)?)?(?:body|content|details?|description|notes?)\s*(?:to|:)\s*['"\u201c]?([^'"\u201d\n]+?)['"\u201d]?\.?$/i,
    )?.[1]
    ?.trim();
  const fallbackRename =
    !explicitTitle &&
    !parsed.date &&
    !parsed.time &&
    !parsed.endTime &&
    !durationMinutes &&
    !body &&
    !deliveryChanged
      ? instruction
          .match(
            /^(?:actually\s*,?\s*|no\s*,?\s*)?(?:change|make|set)\s+(?:it|that)\s+(?:to\s+)?['"\u201c]?([^'"\u201d\n]+?)['"\u201d]?\.?$/i,
          )?.[1]
          ?.trim()
      : undefined;
  const renamed = explicitTitle || fallbackRename;
  if (
    !parsed.date &&
    !parsed.time &&
    !parsed.endTime &&
    !durationMinutes &&
    !renamed &&
    !body &&
    !deliveryChanged
  ) {
    return {
      status: 'invalid',
      reply: 'Which date, time, title or note content should I change?',
    };
  }

  if (op.op === 'create_alarm') {
    const alarmTime =
      parsed.time ||
      `${String(op.hour).padStart(2, '0')}:${String(op.minute).padStart(
        2,
        '0',
      )}`;
    const result = prepareReviewedCommand(
      ownerId,
      {
        intent: 'create_alarm',
        title: renamed || op.label || null,
        date: parsed.date || op.oneShotDate,
        time: alarmTime,
        endTime: null,
        durationMinutes: null,
        category: 'Personal',
        details: null,
        snoozeMinutes: null,
        confidence: 1,
        source: 'fast_path',
        rawTranscript: instruction,
        isValid: true,
        recurrenceRule: repeatDaysToRrule(op.repeatDays),
      },
      {surface: current.proposal.surface},
    );
    if (result.status === 'proposal') current.state = 'cancelled';
    return result;
  }

  const isUpdate =
    op.op === 'update_task' ||
    op.op === 'update_schedule_item' ||
    op.op === 'update_note';

  const blockStart = supportsEndTime ? parsed.time || op.startTime : null;
  const blockEnd =
    supportsEndTime && blockStart
      ? parsed.endTime ||
        addMinutesToTime(
          blockStart,
          durationMinutes || computeDurationMinutes(op.startTime, op.endTime),
        )
      : null;

  const intentType: ParsedIntentType =
    op.op === 'create_event'
      ? 'create_time_block'
      : op.op === 'update_schedule_item'
      ? 'update_time_block'
      : op.op;

  const targetEntityType: CrudTargetEntityType | undefined =
    op.op === 'create_event'
      ? 'event'
      : isUpdate && 'target' in op
      ? op.target.type
      : undefined;

  const result = prepareReviewedCommand(
    ownerId,
    {
      intent: intentType,
      ...(targetEntityType ? {targetEntityType} : {}),
      title: isUpdate && 'target' in op ? op.target.title : renamed || op.title,
      ...(isUpdate && 'target' in op ? {targetTitle: op.target.title} : {}),
      ...(isUpdate ? {newTitle: renamed || op.title} : {}),
      date:
        parsed.date ||
        (op.op === 'create_task' || op.op === 'update_task'
          ? op.dueDate
          : 'date' in op
          ? op.date
          : null),
      time:
        (parsed.endTimeOnly ? existingStartTime : parsed.time) ||
        existingStartTime,
      endTime: blockEnd || parsed.endTime || null,
      durationMinutes: durationMinutes || null,
      category:
        'category' in op && typeof op.category === 'string'
          ? op.category
          : 'Academic',
      ...(op.op === 'create_task' || (op.op === 'update_task' && op.priority)
        ? {priority: op.priority}
        : {}),
      ...(op.op === 'create_event' ? {location: op.location} : {}),
      details:
        body ||
        (op.op === 'create_note' || op.op === 'update_note'
          ? op.body
          : op.op === 'create_reminder'
          ? op.details
          : op.op === 'create_event'
          ? op.location
          : 'notes' in op
          ? op.notes
          : null) ||
        null,
      snoozeMinutes: null,
      confidence: 1,
      source: 'fast_path',
      rawTranscript: instruction,
      isValid: true,
      recurrenceRule: 'recurrenceRule' in op ? op.recurrenceRule : null,
      deliveryStyle: nextDelivery,
    },
    {surface: current.proposal.surface},
  );
  if (result.status === 'proposal') current.state = 'cancelled';
  return result;
};

/**
 * Updates fields of a pending review proposal from structured inline UI edits
 * without writing anything to storage until Confirm.
 */
export const editReviewedCommand = (
  ownerId: string,
  operationId: string,
  patch: ReviewEditPatch,
  referenceDate: Date = new Date(),
): PrepareResult => {
  const current = reviews.get(operationId);
  if (
    !current ||
    current.ownerId !== ownerId ||
    current.state !== 'pending' ||
    current.sessionId !== sessionId ||
    current.expiresAt <= Date.now()
  ) {
    return {
      status: 'invalid',
      reply: 'That draft is no longer available. Nothing was changed.',
    };
  }
  const fields = extractEditableFields(current.operation, ownerId);
  if (!fields) {
    return {
      status: 'invalid',
      reply: 'This draft cannot be edited inline.',
    };
  }
  const op = current.operation;

  let nextTitle = fields.title;
  if (fields.supportsTitle !== false && patch.title !== undefined) {
    const trimmedTitle = patch.title.trim();
    const allowEmptyTitle = op.op === 'create_alarm' || op.op === 'update_alarm';
    if (!trimmedTitle && !allowEmptyTitle) {
      return {
        status: 'invalid',
        reply: 'Please enter a title before saving.',
      };
    }
    nextTitle = trimmedTitle;
  }

  let nextDate = fields.date;
  if (fields.supportsDate && patch.date !== undefined) {
    const rawDate = patch.date === null ? '' : patch.date.trim();
    if (!rawDate) {
      if (
        op.op === 'create_task' ||
        op.op === 'update_task' ||
        op.op === 'create_alarm' ||
        op.op === 'update_alarm'
      ) {
        nextDate = null;
      } else {
        return {
          status: 'invalid',
          reply: 'Please enter a valid date (YYYY-MM-DD).',
        };
      }
    } else {
      const parsedDate = parseEditedDateInput(rawDate, referenceDate);
      if (!parsedDate) {
        return {
          status: 'invalid',
          reply:
            'Please enter a valid date (for example YYYY-MM-DD or tomorrow).',
        };
      }
      nextDate = parsedDate;
    }
  }

  let nextTime = fields.time;
  if (fields.supportsTime && patch.time !== undefined) {
    const rawTime = patch.time === null ? '' : patch.time.trim();
    if (!rawTime) {
      if (op.op === 'create_task' || op.op === 'update_task') {
        nextTime = null;
      } else {
        return {
          status: 'invalid',
          reply:
            'Please enter a valid start time (for example 15:00 or 3:00 PM).',
        };
      }
    } else {
      const parsedTime = parseEditedTimeInput(rawTime, referenceDate);
      if (!parsedTime) {
        return {
          status: 'invalid',
          reply: 'Please enter a valid time (for example 15:00 or 3:00 PM).',
        };
      }
      nextTime = parsedTime;
    }
  }

  if (
    (op.op === 'create_task' || op.op === 'update_task') &&
    patch.date !== undefined &&
    nextDate === null &&
    patch.time === undefined
  ) {
    nextTime = null;
  }

  let nextEndTime = fields.endTime;
  if (fields.supportsEndTime) {
    if (patch.endTime !== undefined) {
      const rawEnd = patch.endTime === null ? '' : patch.endTime.trim();
      if (!rawEnd) {
        return {
          status: 'invalid',
          reply:
            'Please enter a valid end time (for example 16:00 or 4:00 PM).',
        };
      }
      const parsedEnd = parseEditedTimeInput(rawEnd, referenceDate);
      if (!parsedEnd) {
        return {
          status: 'invalid',
          reply:
            'Please enter a valid end time (for example 16:00 or 4:00 PM).',
        };
      }
      nextEndTime = parsedEnd;
    } else if (patch.time !== undefined && nextTime && fields.time) {
      const oldDuration = computeDurationMinutes(
        fields.time,
        fields.endTime || fields.time,
      );
      nextEndTime = addMinutesToTime(nextTime, oldDuration || 60);
    }
  }

  if (op.op === 'create_alarm' || op.op === 'update_alarm') {
    const alarmTime =
      nextTime ||
      `${String(op.hour).padStart(2, '0')}:${String(op.minute).padStart(
        2,
        '0',
      )}`;
    const result = prepareReviewedCommand(
      ownerId,
      {
        intent: op.op,
        title: op.op === 'create_alarm' ? nextTitle || null : null,
        ...(op.op === 'update_alarm'
          ? {
              targetTime: `${String(op.target.hour).padStart(2, '0')}:${String(
                op.target.minute,
              ).padStart(2, '0')}`,
              targetTitle: op.target.label || null,
              newTitle: nextTitle || null,
            }
          : {}),
        date: op.repeatDays === 0 ? nextDate : null,
        time: alarmTime,
        endTime: null,
        durationMinutes: null,
        category: 'Personal',
        details: null,
        snoozeMinutes: null,
        confidence: 1,
        source: 'fast_path',
        rawTranscript: nextTitle || alarmTime,
        isValid: true,
        recurrenceRule: repeatDaysToRrule(op.repeatDays),
      },
      {
        surface: current.proposal.surface,
        referenceDate,
        clearAlarmLabel: op.op === 'update_alarm' && nextTitle === '',
      },
    );
    if (result.status === 'proposal') {
      current.state = 'cancelled';
    }
    return result;
  }

  if (op.op === 'create_linked_reminder') {
    if (!nextDate || !nextTime) {
      return {
        status: 'invalid',
        reply: 'Please enter a valid date and time for this reminder.',
      };
    }
    const triggerMs = localInstant(nextDate, nextTime);
    const nowMs = referenceDate.getTime();
    if (!Number.isFinite(triggerMs) || triggerMs <= nowMs) {
      return {
        status: 'invalid',
        reply: `${friendlyDate(nextDate)} at ${format12HourTime(
          nextTime,
        )} has already passed. Please choose a future time.`,
      };
    }
    const nextOp: PlannedOperation = {
      op: 'create_linked_reminder',
      source: op.source,
      title: nextTitle,
      reminder: {
        id: op.reminder.id,
        scheduledAt: op.reminder.scheduledAt,
        triggerAt: new Date(triggerMs).toISOString(),
      },
    };
    const nextDraft: Draft = {
      heading: 'Set reminder',
      title: nextTitle,
      details: [
        `Rings: ${friendlyDate(nextDate)} at ${format12HourTime(nextTime)}.`,
        'It is linked to that item, so deleting the item removes it too.',
      ],
      assumptions: [],
      warnings: [],
      destructive: false,
      operation: nextOp,
    };
    const now = Date.now();
    const nextOperationId = generateId('op');
    const expiresAt = now + REVIEW_TTL_MS;
    const nextDelivery = patch.reminderDelivery ?? current.reminderDelivery;
    const proposal: CommandProposal = Object.freeze({
      operationId: nextOperationId,
      conflictAlternatives: Object.freeze([]),
      ownerId,
      surface: current.proposal.surface,
      intent: current.proposal.intent,
      heading: nextDraft.heading,
      title: nextDraft.title,
      details: Object.freeze([...nextDraft.details]),
      assumptions: Object.freeze([]),
      warnings: Object.freeze([]),
      destructive: false,
      expiresAt,
      draftFields: extractEditableFields(nextOp),
      reminderDelivery: nextDelivery,
      reply: composeReply(nextDraft),
    });
    current.state = 'cancelled';
    reviews.set(nextOperationId, {
      proposal,
      operation: nextOp,
      ownerId,
      ownerEpoch: current.ownerEpoch,
      sessionId,
      expiresAt,
      state: 'pending',
      reminderDelivery: nextDelivery,
    });
    return {status: 'proposal', proposal, reply: proposal.reply};
  }

  if (op.op === 'reschedule_reminder') {
    const result = prepareReviewedCommand(
      ownerId,
      {
        intent: 'reschedule',
        title: null,
        date: nextDate,
        time: nextTime,
        endTime: null,
        durationMinutes: null,
        category: 'Academic',
        details: null,
        snoozeMinutes: null,
        confidence: 1,
        source: 'fast_path',
        rawTranscript: `${nextDate ?? ''} ${nextTime ?? ''}`.trim(),
        isValid: true,
      },
      {
        surface: current.proposal.surface,
        referenceDate,
        ringingCall: {reminderId: op.target.id, generation: op.generation},
      },
    );
    if (result.status === 'proposal') {
      current.state = 'cancelled';
    }
    return result;
  }

  if (op.op === 'snooze_reminder') {
    const nextMinutes =
      patch.snoozeMinutes !== undefined && patch.snoozeMinutes !== null
        ? Math.round(Number(patch.snoozeMinutes))
        : op.minutes;
    if (
      !Number.isFinite(nextMinutes) ||
      nextMinutes < 1 ||
      nextMinutes > 120
    ) {
      return {
        status: 'invalid',
        reply: 'Please enter a snooze length between 1 and 120 minutes.',
      };
    }
    const result = prepareReviewedCommand(
      ownerId,
      {
        intent: 'snooze',
        title: null,
        date: null,
        time: null,
        endTime: null,
        durationMinutes: null,
        category: 'Academic',
        details: null,
        snoozeMinutes: nextMinutes,
        confidence: 1,
        source: 'fast_path',
        rawTranscript: `snooze ${nextMinutes} minutes`,
        isValid: true,
      },
      {
        surface: current.proposal.surface,
        referenceDate,
        ringingCall: {reminderId: op.target.id, generation: op.generation},
      },
    );
    if (result.status === 'proposal') {
      current.state = 'cancelled';
    }
    return result;
  }

  const nextCategory =
    fields.supportsCategory && patch.category !== undefined
      ? (patch.category || '').trim() || fields.category || null
      : fields.category;

  let nextDetails: string | null = fields.details;
  if (
    op.op === 'create_time_block' &&
    op.notes &&
    op.notes.startsWith('[BATCH_CLASSES:')
  ) {
    nextDetails = op.notes;
  } else if (fields.supportsDetails && patch.details !== undefined) {
    const rawDetails = patch.details === null ? '' : patch.details.trim();
    nextDetails = rawDetails || null;
  }

  const isUpdate =
    op.op === 'update_task' ||
    op.op === 'update_schedule_item' ||
    op.op === 'update_note';

  let intentType: ParsedIntentType;
  switch (op.op) {
    case 'create_task':
    case 'create_time_block':
    case 'create_reminder':
    case 'create_note':
    case 'update_task':
    case 'update_note':
      intentType = op.op;
      break;
    case 'create_event':
      intentType = 'create_time_block';
      break;
    case 'update_schedule_item':
      intentType = 'update_time_block';
      break;
    default:
      return {
        status: 'invalid',
        reply: 'This draft cannot be edited inline.',
      };
  }

  const targetEntityType: CrudTargetEntityType | undefined =
    op.op === 'create_event'
      ? 'event'
      : isUpdate && 'target' in op
      ? op.target.type === 'event'
        ? 'event'
        : op.target.type
      : undefined;

  const result = prepareReviewedCommand(
    ownerId,
    {
      intent: intentType,
      title: isUpdate && 'target' in op ? op.target.title : nextTitle,
      ...(isUpdate && 'target' in op ? {targetTitle: op.target.title} : {}),
      ...(isUpdate ? {newTitle: nextTitle} : {}),
      ...(isUpdate && nextCategory ? {newCategory: nextCategory} : {}),
      ...(targetEntityType ? {targetEntityType} : {}),
      date: nextDate,
      time: nextTime,
      endTime: nextEndTime,
      durationMinutes:
        nextTime && nextEndTime
          ? computeDurationMinutes(nextTime, nextEndTime)
          : fields.durationMinutes,
      priority:
        op.op === 'create_task' || op.op === 'update_task'
          ? op.priority ?? undefined
          : undefined,
      isPinned:
        op.op === 'update_note' ? op.isPinned ?? undefined : undefined,
      category: nextCategory || 'Personal',
      details: nextDetails,
      snoozeMinutes: null,
      confidence: 1,
      source: 'fast_path',
      rawTranscript: nextTitle,
      isValid: true,
      ...(op.op === 'create_event' ? {location: nextDetails} : {}),
      recurrenceRule:
        op.op === 'create_reminder' ||
        op.op === 'create_time_block' ||
        op.op === 'create_event'
          ? op.recurrenceRule ?? null
          : null,
      deliveryStyle: patch.reminderDelivery ?? current.reminderDelivery,
    },
    {
      surface: current.proposal.surface,
      referenceDate,
      clearDueDate: op.op === 'update_task' && nextDate === null,
      clearDueTime: op.op === 'update_task' && nextTime === null,
      clearNotes:
        (op.op === 'update_task' && nextDetails === null) ||
        (op.op === 'update_note' &&
          (nextDetails === null || nextDetails === '')),
      ...(isUpdate && 'target' in op ? {targetId: op.target.id} : {}),
    },
  );
  if (result.status === 'proposal') {
    current.state = 'cancelled';
  }
  return result;
};

/**
 * Switches an open card between "Call me" and "Notify only" (audit finding
 * 16). Same card and operation ID; nothing is written until Confirm.
 */
export const setReviewReminderDelivery = (
  ownerId: string,
  operationId: string,
  style: ReminderDeliveryStyle,
): PrepareResult => {
  const current = reviews.get(operationId);
  if (
    !current ||
    current.ownerId !== ownerId ||
    current.state !== 'pending' ||
    current.sessionId !== sessionId ||
    current.expiresAt <= Date.now()
  ) {
    return {
      status: 'invalid',
      reply: 'That draft is no longer available. Nothing was changed.',
    };
  }
  if (current.reminderDelivery === null) {
    return {status: 'invalid', reply: 'This card does not create a reminder.'};
  }
  if (style !== 'call' && style !== 'notify') {
    return {status: 'invalid', reply: 'Choose Call me or Notify only.'};
  }
  current.reminderDelivery = style;
  const proposal: CommandProposal = Object.freeze({
    ...current.proposal,
    reminderDelivery: style,
  });
  reviews.set(operationId, {...current, proposal});
  return {status: 'proposal', proposal, reply: proposal.reply};
};

/** The newest proposal that can still be confirmed for this owner and surface. */
export const latestPendingReview = (
  ownerId: string,
  surface: ReviewSurface = 'chat',
): CommandProposal | null => {
  const now = Date.now();
  let latest: PendingReview | null = null;
  for (const review of reviews.values()) {
    if (
      review.ownerId === ownerId &&
      review.proposal.surface === surface &&
      review.state === 'pending' &&
      review.sessionId === sessionId &&
      review.expiresAt > now &&
      (!latest || review.expiresAt > latest.expiresAt)
    ) {
      latest = review;
    }
  }
  return latest ? latest.proposal : null;
};

/**
 * Returns true for safe, easily reversible low-risk actions (task completion,
 * checklist item toggle, note pin/category toggle, reminder ack/snooze) that
 * should execute immediately without requiring a confirmation gate.
 */
export const isLowRiskOperation = (op: PlannedOperation): boolean =>
  op.op === 'complete_task' ||
  op.op === 'acknowledge_reminder' ||
  op.op === 'snooze_reminder' ||
  (op.op === 'update_note' && op.isLowRiskMetaOnly === true);

export type ExecuteLowRiskResult =
  | {
      status: 'applied';
      receipt: OperationReceipt;
      reply: string;
      entityType: RevisionEntityType;
      entityId: string | null;
      /** Present when the action can be reversed from a snackbar. */
      undo?: UndoOffer;
    }
  | {
      status: 'clarify';
      reply: string;
      candidates: readonly ClarificationCandidate[];
    }
  | {status: 'invalid'; reply: string}
  | {status: 'requires_review'};

/**
 * What `executeLowRiskCommand` would do, worked out without writing anything
 * (Developer benchmarks). `would_apply` names the operation it would apply.
 */
export type LowRiskDryRun =
  | Exclude<ExecuteLowRiskResult, {status: 'applied'}>
  | {status: 'would_apply'; operation: PlannedOperation['op']};

type LowRiskPlan =
  | Exclude<ExecuteLowRiskResult, {status: 'applied'}>
  | {status: 'ready'; clean: CleanIntent; draft: Draft};

/** Validation and lookup shared by the real and the dry run. Reads only. */
const planLowRisk = (
  userId: string,
  intent: ValidatedIntent,
  options: PrepareOptions,
): LowRiskPlan => {
  if (!userId || typeof userId !== 'string') {
    return {
      status: 'invalid',
      reply: 'No active account is loaded. Nothing was changed.',
    };
  }
  if (!intent.isValid) {
    return {
      status: 'invalid',
      reply: `${
        intent.validationError || 'I could not understand that request.'
      } Nothing was changed.`,
    };
  }
  let clean: CleanIntent;
  try {
    clean = cleanIntent(intent);
  } catch (error) {
    if (error instanceof InvalidFieldError) {
      return {
        status: 'invalid',
        reply: `I could not read the ${error.message} in that request. Nothing was changed.`,
      };
    }
    throw error;
  }

  const today = formatLocalDate(options.referenceDate || new Date());
  try {
    let built: BuildResult;
    switch (clean.intent) {
      case 'update_task':
      case 'update_time_block':
      case 'update_note':
        built = buildUpdate(userId, clean, today, {
          clearDueDate: options.clearDueDate,
          clearDueTime: options.clearDueTime,
        });
        break;
      case 'acknowledge':
      case 'snooze':
      case 'reschedule':
        built = buildReminderAction(userId, clean, options.ringingCall, today);
        break;
      default:
        return {status: 'requires_review'};
    }
    if ('result' in built) {
      if (built.result.status === 'clarify') {
        return {
          status: 'clarify',
          reply: built.result.reply,
          candidates: built.result.candidates,
        };
      }
      if (built.result.status === 'invalid') {
        return {status: 'invalid', reply: built.result.reply};
      }
      return {status: 'requires_review'};
    }
    if (!isLowRiskOperation(built.draft.operation)) {
      return {status: 'requires_review'};
    }
    return {status: 'ready', clean, draft: built.draft};
  } catch (error) {
    if (error instanceof ReviewRefusedError && error.userMessage) {
      return {status: 'invalid', reply: error.userMessage};
    }
    console.warn('[CommandReview] Low-risk execution failed:', error);
    return {
      status: 'invalid',
      reply:
        'I could not complete that request right now. Nothing was changed.',
    };
  }
};

/**
 * The same checks as `executeLowRiskCommand`, stopping before the write: no
 * transaction, receipt, outbox entry, undo entry or alarm. Developer
 * benchmarks use it so a timed request never changes the planner.
 */
export const planLowRiskCommand = (
  userId: string,
  intent: ValidatedIntent,
  options: PrepareOptions = {},
): LowRiskDryRun => {
  const plan = planLowRisk(userId, intent, options);
  return plan.status === 'ready'
    ? {status: 'would_apply', operation: plan.draft.operation.op}
    : plan;
};

/**
 * Validates and immediately executes low-risk actions inside one SQLite
 * transaction (with operation receipt + sync outbox), returning
 * `requires_review` when a request is higher-risk and must show a review card.
 */
export const executeLowRiskCommand = (
  userId: string,
  intent: ValidatedIntent,
  options: PrepareOptions = {},
): ExecuteLowRiskResult => {
  const plan = planLowRisk(userId, intent, options);
  if (plan.status !== 'ready') return plan;
  const {clean} = plan;
  const built = {draft: plan.draft};
  try {
    const operationId = generateId('op');
    let savedReceipt: OperationReceipt | null = null;
    let appliedEntityType: RevisionEntityType = 'task';
    let appliedEntityId: string | null = null;
    let undo: UndoOffer | undefined;
    db.transactionSync(tx => {
      const pendingUndo = inverseOf(tx, built.draft.operation);
      const applied = applyOperation(tx, userId, built.draft.operation);
      if (pendingUndo)
        undo = rememberUndo(tx, userId, operationId, pendingUndo);
      appliedEntityType =
        applied.entityType === 'event' ||
        applied.entityType === 'time_block' ||
        applied.entityType === 'reminder' ||
        applied.entityType === 'note'
          ? applied.entityType
          : 'task';
      appliedEntityId = applied.entityId;
      savedReceipt = assistantOperationStore.insertReceipt(
        {
          operationId,
          userId,
          intent: clean.intent,
          operation: applied.operation,
          entityType: applied.entityType,
          entityId: applied.entityId,
          reminderId: applied.reminderId,
          reply: applied.reply,
        },
        tx,
      );
    });
    const receipt = savedReceipt as OperationReceipt | null;
    if (!receipt) {
      return {status: 'invalid', reply: 'Could not save that change.'};
    }
    return {
      status: 'applied',
      receipt,
      reply: receipt.reply,
      entityType: appliedEntityType,
      entityId: appliedEntityId,
      ...(undo ? {undo} : {}),
    };
  } catch (error) {
    if (error instanceof ReviewRefusedError && error.userMessage) {
      return {status: 'invalid', reply: error.userMessage};
    }
    console.warn('[CommandReview] Low-risk execution failed:', error);
    return {
      status: 'invalid',
      reply:
        'I could not complete that request right now. Nothing was changed.',
    };
  }
};

// ---------------------------------------------------------------------------
// Undo for immediate actions (audit finding 10)
// ---------------------------------------------------------------------------

interface UndoEntry {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
  /** Puts the item back exactly as it was; checked against the revision left by the action. */
  readonly inverse: PlannedOperation;
  readonly label: string;
}

const undoEntries = new Map<string, UndoEntry>();

/** What the snackbar shows after an immediate action. */
export interface UndoOffer {
  readonly token: string;
  readonly label: string;
  readonly expiresAt: number;
}

/**
 * Builds the inverse of a low-risk action from the row as it was before the
 * action ran. Acknowledge and snooze change reminder delivery and are not
 * offered (the reminder itself can be snoozed or re-set instead).
 */
const inverseOf = (
  tx: DatabaseTransaction,
  op: PlannedOperation,
): {inverse: PlannedOperation; label: string} | null => {
  if (op.op === 'complete_task') {
    const row = tx.executeSync(
      'SELECT user_id, title, is_completed FROM tasks WHERE id = ?',
      [op.target.id],
    ).rows?.[0];
    if (!row) return null;
    const wasCompleted = Number(row.is_completed ?? 0) === 1;
    const ownerId = String(row.user_id ?? '');
    const restoreReminders =
      op.isCompleted !== false && ownerId
        ? remindersForSource(tx, ownerId, 'task', op.target.id, row.title, [
            'pending',
            'snoozed',
            'triggered',
          ])
            .map(r => {
              const statusRow = tx.executeSync(
                'SELECT status FROM reminders WHERE id = ? LIMIT 1',
                [r.id],
              ).rows?.[0];
              const status = String(statusRow?.status ?? '');
              if (
                status !== 'pending' &&
                status !== 'snoozed' &&
                status !== 'triggered'
              ) {
                return null;
              }
              return {
                id: r.id,
                task: r.task,
                status: status as 'pending' | 'snoozed' | 'triggered',
                triggerAt: r.trigger_at,
              };
            })
            .filter(
              (
                item,
              ): item is {
                id: string;
                task: string;
                status: 'pending' | 'snoozed' | 'triggered';
                triggerAt: string;
              } => item !== null,
            )
        : undefined;
    return {
      inverse: {
        op: 'complete_task',
        target: op.target,
        isCompleted: wasCompleted,
        ...(restoreReminders?.length ? {restoreReminders} : {}),
      },
      label:
        op.isCompleted !== false
          ? `Marked “${op.target.title}” done`
          : `Reopened “${op.target.title}”`,
    };
  }
  if (op.op === 'update_note') {
    const row = tx.executeSync(
      'SELECT title, body, is_pinned, category FROM notes WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      [op.target.id],
    ).rows?.[0] as
      | {
          title?: unknown;
          body?: unknown;
          is_pinned?: unknown;
          category?: unknown;
        }
      | undefined;
    if (!row) return null;
    const noteTitle = String(row.title ?? '');
    const noteBody = String(row.body ?? '');
    const notePinned = Number(row.is_pinned ?? 0) === 1;
    const noteCategory = row.category == null ? '' : String(row.category);
    const label =
      typeof op.isPinned === 'boolean' && op.body === noteBody
        ? `${op.isPinned ? 'Pinned' : 'Unpinned'} “${noteTitle}”`
        : op.body !== noteBody
        ? `Updated checklist in “${noteTitle}”`
        : `Updated “${noteTitle}”`;
    return {
      inverse: {
        op: 'update_note',
        target: op.target,
        title: noteTitle,
        body: noteBody,
        ...(typeof op.isPinned === 'boolean' ? {isPinned: notePinned} : {}),
        ...(op.category ? {category: noteCategory} : {}),
        isLowRiskMetaOnly: true,
      },
      label,
    };
  }
  return null;
};

/** Records an undo for an action that just ran inside `tx`. */
const rememberUndo = (
  tx: DatabaseTransaction,
  ownerId: string,
  operationId: string,
  pending: {inverse: PlannedOperation; label: string},
): UndoOffer => {
  const target =
    'target' in pending.inverse ? (pending.inverse.target as TargetRef) : null;
  const inverse =
    target && 'target' in pending.inverse
      ? ({
          ...pending.inverse,
          target: {
            ...target,
            // The action itself bumped the revision; undo must see exactly that.
            revision: assistantOperationStore.revisionOf(
              target.type,
              target.id,
              tx,
            ),
          },
        } as PlannedOperation)
      : pending.inverse;
  const now = Date.now();
  for (const [token, entry] of undoEntries) {
    if (entry.expiresAt <= now) undoEntries.delete(token);
  }
  while (undoEntries.size >= MAX_IN_MEMORY_UNDO_ENTRIES) {
    const oldest = undoEntries.keys().next().value;
    if (oldest === undefined) break;
    undoEntries.delete(oldest);
  }
  const expiresAt = now + UNDO_TTL_MS;
  undoEntries.set(operationId, {
    ownerId,
    sessionId,
    expiresAt,
    inverse,
    label: pending.label,
  });
  return {token: operationId, label: pending.label, expiresAt};
};

export type UndoResult =
  | {status: 'undone'; reply: string}
  | {status: 'refused'; reply: string};

/**
 * Reverses an immediate action from its snackbar. Refuses if the item changed
 * since (another edit wins), if the offer expired, or for another account.
 */
export const undoLowRiskCommand = (
  activeUserId: string,
  token: string,
): UndoResult => {
  const entry = undoEntries.get(token);
  if (!entry) {
    return {
      status: 'refused',
      reply: 'That change can no longer be undone.',
    };
  }
  if (entry.sessionId !== sessionId || Date.now() >= entry.expiresAt) {
    undoEntries.delete(token);
    return {
      status: 'refused',
      reply: 'That change can no longer be undone.',
    };
  }
  if (entry.ownerId !== activeUserId) {
    return {
      status: 'refused',
      reply: 'That change can no longer be undone.',
    };
  }
  undoEntries.delete(token);
  try {
    db.transactionSync(tx => {
      applyOperation(tx, entry.ownerId, entry.inverse);
      assistantOperationStore.insertReceipt(
        {
          operationId: generateId('op'),
          userId: entry.ownerId,
          intent: 'update_task',
          operation: `undo_${entry.inverse.op}`,
          entityType:
            'target' in entry.inverse
              ? (entry.inverse.target as TargetRef).type
              : null,
          entityId:
            'target' in entry.inverse
              ? (entry.inverse.target as TargetRef).id
              : null,
          reminderId: null,
          reply: `Undid: ${entry.label}.`,
        },
        tx,
      );
    });
  } catch (error) {
    if (!(error instanceof ReviewRefusedError)) {
      console.warn('[CommandReview] Undo failed:', error);
    }
    return {
      status: 'refused',
      reply:
        'That item changed after the action, so it was not undone. Nothing was changed.',
    };
  }
  return {status: 'undone', reply: `Undone. ${entry.label} was reversed.`};
};

/** Current review session token; changes on sign-out or session reset. */
export const getReviewSessionId = (): string => sessionId;

/** Ends the review session: every open proposal becomes unconfirmable. */
export const endReviewSession = (): void => {
  reviews.clear();
  undoEntries.clear();
  sessionId = generateId('review_session');
};
