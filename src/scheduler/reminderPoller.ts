import {AppState, DeviceEventEmitter} from 'react-native';
import {callLifecycle} from './callLifecycle';
import {remindersStore} from '../storage/remindersStore';
import {db} from '../storage/database';
import {alertSuppression} from '../storage/sourceReminders';
import {deliveryStore} from '../storage/deliveryStore';
import {cancelReminderAlarm, finishNativeIncomingCall} from './reminderAlarm';
import {
  claimForegroundRing,
  LATE_GRACE_MS,
  readLiveNativeRegistrations,
  reconcileIfDeliveryChanged,
  shouldDispatchInJs,
} from './deliveryReconciler';
import type {NativeRegistrationSnapshot} from './deliveryReconciler';

let pollerInterval: ReturnType<typeof setInterval> | null = null;
let activeUserId: string | null = null;
let pollerSeq = 0;

export const EVENT_CALL_TRIGGER = 'LAFINA_CALL_TRIGGER';

/**
 * Checks for due reminders and dispatches the call trigger if any are found.
 * A look-ahead must never claim an upcoming alarm before the phone locks.
 *
 * AGY-PORT 03: this is the fallback engine only. A generation the native
 * AlarmManager registry holds is left to Android, so one reminder generation
 * never rings from both engines.
 */
const isPollValid = (userId: string, seq: number): boolean =>
  AppState.currentState === 'active' &&
  seq === pollerSeq &&
  (activeUserId === null || activeUserId === userId);

const runReminderPoll = async (userId: string, seq: number): Promise<void> => {
  if (!isPollValid(userId, seq)) return;
  try {
    const upcoming = remindersStore.getUpcomingReminders(userId, 1);
    const now = new Date();
    let liveRegistrations: NativeRegistrationSnapshot;
    let registrationsRead = false;

    for (const reminder of upcoming) {
      if (!isPollValid(userId, seq)) return;
      const triggerTime = new Date(reminder.triggerAt);

      if (
        triggerTime <= now &&
        triggerTime.getTime() >= now.getTime() - LATE_GRACE_MS
      ) {
        if (!registrationsRead) {
          liveRegistrations = await readLiveNativeRegistrations();
          if (!isPollValid(userId, seq)) return;
          registrationsRead = true;
        }
        if (!shouldDispatchInJs(reminder.id, liveRegistrations)) continue;

        // Suppress only when this reminder's own task is completed or the same
        // alert was already acknowledged (exact link, strict evidence or exact
        // duplicate); a shared title alone never silences a reminder.
        if (alertSuppression(db, reminder)) {
          remindersStore.acknowledgeReminder(reminder.id);
          void cancelReminderAlarm(reminder.id).catch(() => undefined);
          void finishNativeIncomingCall(reminder.id).catch(() => undefined);
          continue;
        }

        // The listing above was read before awaiting native state. A native
        // call adopted meanwhile (for example a timed-out call moved to its
        // retry time by `recoverNativeCall`) is no longer due and must not
        // ring again, nor have its retry registration claimed away.
        const current = remindersStore.getReminderById(reminder.id);
        if (
          !current ||
          current.userId !== userId ||
          (current.status !== 'pending' && current.status !== 'snoozed') ||
          current.triggerAt !== reminder.triggerAt ||
          new Date(current.triggerAt).getTime() > Date.now()
        ) {
          continue;
        }

        // Exactly one engine per generation: native may have fired since the
        // listing above; after this claim it can no longer ring this one.
        const job = deliveryStore.get(reminder.id);
        if (
          job &&
          (callLifecycle.protects(userId, reminder.id, job.generation) ||
            deliveryStore.hasNativeFire(reminder.id, userId, job.generation))
        )
          continue;
        if (
          !(await claimForegroundRing(reminder.id, userId, job?.generation, {
            task: current.task,
            triggerAtMs: triggerTime.getTime(),
          }))
        )
          continue;
        if (!isPollValid(userId, seq)) return;

        // 1. Re-verify inside the write transaction (user may have acknowledged,
        // snoozed, edited, or deleted while claimForegroundRing awaited native).
        let committedTrigger = false;
        let committedTask = reminder.task;
        db.transactionSync(tx => {
          const row = tx.executeSync(
            `SELECT user_id, task, status, trigger_at FROM reminders WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
            [reminder.id],
          ).rows?.[0] as
            | {
                user_id?: string;
                task?: string;
                status?: string;
                trigger_at?: string;
              }
            | undefined;
          if (
            !row ||
            row.user_id !== userId ||
            (row.status !== 'pending' && row.status !== 'snoozed') ||
            new Date(String(row.trigger_at ?? '')).getTime() > Date.now()
          ) {
            return;
          }
          if (
            job?.generation != null &&
            !deliveryStore.checkFence(reminder.id, userId, job.generation, tx)
              .ok
          ) {
            return;
          }
          committedTask = String(row.task ?? reminder.task);
          remindersStore.updateReminderStatus(
            reminder.id,
            'triggered',
            undefined,
            tx,
          );
          callLifecycle.put(
            userId,
            {
              reminderId: reminder.id,
              ownerId: userId,
              generation: job?.generation,
              action: 'call',
            },
            'queued',
            tx,
          );
          committedTrigger = true;
        });
        if (!committedTrigger) continue;
        if (job) {
          deliveryStore.recordEvent({
            reminderId: job.reminderId,
            userId: job.userId,
            generation: job.generation,
            event: 'js_dispatched',
          });
        }

        // 2. Emit call event for UI and Call Dispatcher, with the captured identity
        DeviceEventEmitter.emit(EVENT_CALL_TRIGGER, {
          reminderId: reminder.id,
          task: committedTask,
          audioPath: reminder.preCastAudioPath,
          ownerId: reminder.userId,
          generation: job?.generation,
          jsFallback: true,
        });
      }
    }
  } catch (error) {
    console.error('[ReminderPoller] Error checking reminders:', error);
  }
  if (!isPollValid(userId, seq)) return;
  // A writer that retired or moved a job without cancelling its alarm is
  // corrected now, not only at the next start, resume or sync.
  try {
    await reconcileIfDeliveryChanged(userId);
  } catch (error) {
    console.warn('[ReminderPoller] Delivery reconcile failed:', error);
  }
};

/**
 * Starts the foreground poller loop (defaults to every 15 seconds).
 */
export const startReminderPoller = (
  userId: string,
  intervalMs: number = 15000,
): void => {
  if (pollerInterval) {
    clearInterval(pollerInterval);
  }

  pollerSeq += 1;
  activeUserId = userId;
  console.log(`[ReminderPoller] Poller started for user ${userId}`);

  // Run immediately on start
  void checkAndTriggerReminders(userId);

  pollerInterval = setInterval(() => {
    if (activeUserId) {
      void checkAndTriggerReminders(activeUserId);
    }
  }, intervalMs);
};

/**
 * Stops the foreground poller loop.
 */
export const stopReminderPoller = (): void => {
  pollerSeq += 1;
  if (pollerInterval) {
    clearInterval(pollerInterval);
    pollerInterval = null;
    console.log('[ReminderPoller] Poller stopped');
  }
  activeUserId = null;
};

// Startup, resume and interval callbacks can overlap while native listing awaits.
let pollWork: Promise<void> = Promise.resolve();
export const checkAndTriggerReminders = (userId: string): Promise<void> => {
  const seq = pollerSeq;
  const next = pollWork.then(() => runReminderPoll(userId, seq));
  pollWork = next.catch(() => undefined);
  return next;
};
