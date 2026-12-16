import {NativeModules} from 'react-native';
import type {Reminder} from '../storage/remindersStore';
import {deliveryStore} from '../storage/deliveryStore';
import type {ReminderDeliveryStyle} from '../storage/reminderDeliveryStyleStore';
import {remindersStore} from '../storage/remindersStore';
import {resolveReminderDeliveryStyle} from './reminderDeliveryPolicy';
import {getReminderPreferences} from './userPreferences';

/**
 * `acknowledge` and `snooze` come from a notify-only reminder's notification
 * (audit finding 16); they are applied without showing the call screen.
 */
export type NativeCallAction =
  | 'call'
  | 'answer'
  | 'decline'
  | 'acknowledge'
  | 'snooze'
  | 'timeout';

export interface NativeCallTrigger {
  timeoutCount?: number;
  retryAtMs?: number;
  reminderId: string;
  task: string;
  action: NativeCallAction;
  /** Delivery identity captured by the native alarm (absent from old builds). */
  ownerId?: string;
  generation?: number;
}

/** One live registration in the native delivery registry (no reminder text). */
export interface NativeDeliveryRegistration {
  reminderId: string;
  ownerId: string;
  generation: number;
  triggerAtMs: number;
  /** False when the registry entry exists but Android no longer holds the alarm. */
  armed: boolean;
  /** False when Android lacked exact-alarm access and booked only an inexact alarm. */
  exact?: boolean;
  /** Native delivery style ('call' | 'notify') when reported by updated builds. */
  style?: ReminderDeliveryStyle;
}

/** Redacted native evidence: identifiers and an event code, never task text. */
export interface NativeDeliveryReceipt {
  atMs: number;
  event: string;
  reminderId: string;
  ownerId: string;
  generation: number;
}

export type ReminderChannel =
  | 'high'
  | 'standard'
  | 'silent'
  | 'blocked'
  | 'unknown';

export interface ReminderPermissionStatus {
  callChannel?: ReminderChannel;
  reminderChannel?: ReminderChannel;
  canScheduleExactAlarms: boolean;
  canUseFullScreenIntent: boolean;
  notificationsEnabled: boolean;
}

interface ScheduleAlarmOptions {
  autoSnoozeMinutes: number;
  remainingSnoozes: number;
  reminderId: string;
  task: string;
  triggerAtMs: number;
  ownerId: string;
  generation: number;
  /** Ignored by older native builds, which keep ringing a call. */
  style: ReminderDeliveryStyle;
}

interface LafinaReminderNativeModule {
  cancelAlarmIdentity?: (
    reminderId: string,
    ownerId: string,
    generation: number,
  ) => Promise<boolean>;
  claimIncomingCall?: (
    reminderId: string,
    ownerId: string,
    generation: number,
  ) => Promise<boolean>;
  scheduleExactAlarm: (options: ScheduleAlarmOptions) => Promise<boolean>;
  cancelAlarm: (reminderId: string) => Promise<boolean>;
  listPendingCalls?: () => Promise<NativeCallTrigger[]>;
  finishIncomingCallIdentity?: (
    reminderId: string,
    ownerId: string,
    generation: number,
    silenceOnly: boolean,
  ) => Promise<boolean>;
  silenceIncomingCall?: (
    reminderId: string,
    ownerId: string,
    generation: number,
  ) => Promise<boolean>;
  consumePendingCall: () => Promise<NativeCallTrigger | null>;
  finishIncomingCall: (reminderId: string) => Promise<boolean>;
  startActiveCall?: (task: string) => Promise<boolean>;
  stopActiveCall?: () => Promise<boolean>;
  getPermissionStatus: () => Promise<ReminderPermissionStatus>;
  openExactAlarmSettings: () => Promise<boolean>;
  openFullScreenIntentSettings: () => Promise<boolean>;
  openNotificationSettings?: () => Promise<boolean>;
  startRingtone?: () => Promise<boolean>;
  stopRingtone?: () => Promise<boolean>;
  setAlertPreferences?: (options: Record<string, unknown>) => Promise<boolean>;
  getActiveNotificationChannelId?: (kind: 'notify' | 'call') => Promise<string>;
  listDeliveryRegistrations?: () => Promise<NativeDeliveryRegistration[]>;
  setDeliveryOwner?: (ownerId: string) => Promise<boolean>;
  /** Exactly-one-engine claim for the in-app fallback ringer. */
  deliverDueReminder?: (
    options: Omit<
      ScheduleAlarmOptions,
      'autoSnoozeMinutes' | 'remainingSnoozes'
    >,
  ) => Promise<string>;
  claimForegroundDelivery?: (
    reminderId: string,
    ownerId: string,
    generation: number,
  ) => Promise<'claimed' | 'already_claimed' | 'stale' | string>;
  drainDeliveryReceipts?: () => Promise<NativeDeliveryReceipt[]>;
}

const getNativeModule = (): LafinaReminderNativeModule | null => {
  const module = NativeModules.LafinaReminder as
    | LafinaReminderNativeModule
    | undefined;
  return module?.scheduleExactAlarm ? module : null;
};

/** Native delivery (Android AlarmManager) is the authoritative engine when present. */
export const isNativeReminderDeliveryAvailable = (): boolean =>
  getNativeModule() !== null;

/** Internal: the native module with the AGY-PORT 03 registry methods, if any. */
export const getNativeDeliveryModule = (): LafinaReminderNativeModule | null =>
  getNativeModule();

const errorCode = (error: unknown): string => {
  const code = (error as {code?: unknown} | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'native_rejected';
};

const recordReceipt = (
  reminderId: string,
  generation: number,
  outcome: 'registered' | 'failed',
  code: string | null,
): void => {
  if (generation < 1) return;
  try {
    deliveryStore.recordRegistration(reminderId, generation, outcome, code);
  } catch (error) {
    console.warn(
      '[ReminderAlarm] Could not record registration receipt:',
      error,
    );
  }
};

export const scheduleReminderAlarm = async (
  reminderId: string,
  task: string,
  triggerAt: string,
): Promise<void> => {
  const module = getNativeModule();
  if (!module) {
    throw new Error('Native reminder module is unavailable.');
  }

  const triggerAtMs = new Date(triggerAt).getTime();
  if (!Number.isFinite(triggerAtMs) || triggerAtMs <= Date.now()) {
    throw new Error('Reminder trigger must be a valid future time.');
  }

  // The registration carries the job's current identity. Without a job (a
  // caller that registers before inserting) generation 0 is sent; the next
  // reconcile replaces it with the real identity.
  let job = null;
  try {
    job = deliveryStore.get(reminderId);
  } catch (error) {
    console.warn('[ReminderAlarm] Delivery job unavailable:', error);
  }
  const ownerId = job?.userId ?? '';
  const generation = job?.generation ?? 0;
  const style = resolveReminderDeliveryStyle(
    reminderId,
    ownerId || undefined,
    triggerAtMs,
  );

  let scheduled: boolean;
  const preferences = getReminderPreferences(ownerId);
  const snoozeCount =
    remindersStore.getReminderById(reminderId)?.snoozeCount ?? 0;
  try {
    scheduled = await module.scheduleExactAlarm({
      reminderId,
      task,
      triggerAtMs,
      ownerId,
      generation,
      style,
      autoSnoozeMinutes: preferences.autoSnoozeDurationMinutes,
      remainingSnoozes: Math.max(0, preferences.maxSnoozeCount - snoozeCount),
    });
  } catch (error) {
    recordReceipt(reminderId, generation, 'failed', errorCode(error));
    throw error;
  }
  if (!scheduled) {
    recordReceipt(reminderId, generation, 'failed', 'native_returned_false');
    throw new Error('Android rejected the exact reminder alarm.');
  }
  recordReceipt(reminderId, generation, 'registered', null);
};

export const cancelReminderAlarm = async (
  reminderId: string,
  ownerId?: string,
  generation?: number | null,
): Promise<void> => {
  const module = getNativeModule();
  if (!module) return;
  if (module.cancelAlarmIdentity && ownerId && generation != null) {
    await module.cancelAlarmIdentity(reminderId, ownerId, generation);
    return;
  }
  await module.cancelAlarm(reminderId);
};

export const finishNativeIncomingCall = async (
  reminderId: string,
  ownerId?: string,
  generation?: number | null,
  silenceOnly = false,
): Promise<void> => {
  const module = getNativeModule();
  if (!module) return;
  if (module.finishIncomingCallIdentity && ownerId && generation != null) {
    await module.finishIncomingCallIdentity(
      reminderId,
      ownerId,
      generation,
      silenceOnly,
    );
    return;
  }
  if (!silenceOnly) await module.finishIncomingCall(reminderId);
};

export const startActiveCallSession = async (task: string): Promise<void> => {
  const module = getNativeModule();
  if (!module?.startActiveCall) return;
  if (!(await module.startActiveCall(task)))
    throw new Error('Active call startup was cancelled.');
};

export const stopActiveCallSession = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.stopActiveCall) return;
  await module.stopActiveCall();
};

export const silenceNativeIncomingCall = async (
  reminderId: string,
  ownerId?: string | null,
  generation?: number | null,
): Promise<void> => {
  const module = getNativeModule();
  if (!module) return;
  try {
    if (module.silenceIncomingCall) {
      await module.silenceIncomingCall(
        reminderId,
        ownerId ?? '',
        generation ?? 0,
      );
      return;
    }
    if (module.finishIncomingCallIdentity && ownerId && generation) {
      await module.finishIncomingCallIdentity(
        reminderId,
        ownerId,
        generation,
        true,
      );
    }
  } catch {
    // Non-fatal: ringtone will still stop when finishNativeIncomingCall runs.
  }
};

export const startNativeRingtone = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.startRingtone) return;
  try {
    await module.startRingtone();
  } catch {
    // Non-fatal: vibration and screen UI continue.
  }
};

export const stopNativeRingtone = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.stopRingtone) return;
  try {
    await module.stopRingtone();
  } catch {
    // Non-fatal.
  }
};

export const consumePendingNativeCall =
  async (): Promise<NativeCallTrigger | null> => {
    const module = getNativeModule();
    if (!module?.consumePendingCall) return null;
    return module.consumePendingCall();
  };

export const getReminderPermissionStatus =
  async (): Promise<ReminderPermissionStatus | null> => {
    const module = getNativeModule();
    if (!module?.getPermissionStatus) return null;
    return module.getPermissionStatus();
  };

export const openExactAlarmSettings = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.openExactAlarmSettings) return;
  await module.openExactAlarmSettings();
};

export const openFullScreenIntentSettings = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.openFullScreenIntentSettings) return;
  await module.openFullScreenIntentSettings();
};

export const openNotificationSettings = async (): Promise<void> => {
  const module = getNativeModule();
  if (!module?.openNotificationSettings) return;
  await module.openNotificationSettings();
};

export const getActiveNotificationChannelId = async (
  kind: 'notify' | 'call',
): Promise<string | null> => {
  const module = getNativeModule();
  if (!module?.getActiveNotificationChannelId) return null;
  try {
    return await module.getActiveNotificationChannelId(kind);
  } catch {
    return null;
  }
};

export const reconcileReminderAlarms = async (
  reminders: Reminder[],
): Promise<void> => {
  const futureReminders = reminders.filter(
    reminder =>
      (reminder.status === 'pending' || reminder.status === 'snoozed') &&
      new Date(reminder.triggerAt).getTime() > Date.now(),
  );

  for (const reminder of futureReminders) {
    try {
      await scheduleReminderAlarm(
        reminder.id,
        reminder.task,
        reminder.triggerAt,
      );
    } catch (error) {
      console.error(
        '[ReminderAlarm] Failed to reconcile alarm:',
        reminder.id,
        error,
      );
    }
  }
};

export const consumePendingNativeCalls = async (): Promise<
  NativeCallTrigger[]
> => {
  const module = getNativeModule();
  if (module?.listPendingCalls) return module.listPendingCalls();
  const old = await consumePendingNativeCall();
  return old ? [old] : [];
};
