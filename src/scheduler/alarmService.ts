import {AppState, NativeModules, Platform} from 'react-native';
import {db} from '../storage/database';
import {alarmsStore, onAlarmsChanged} from '../storage/alarmsStore';
import type {Alarm} from '../storage/alarmsStore';
import {nextAlarmTrigger} from './alarmSchedule';
import {migrateAlarmReminders} from './alarmMigration';

/**
 * Alarm plan A2: keeps Android's copy of the active student's alarms in step
 * with SQLite, and records what native did (rang, dismissed, snoozed, timed
 * out). Native never writes lafina.db (ADR-016); this is the only bridge.
 */

export interface AlarmNativeEvent {
  alarmId: string;
  kind:
    | 'fired'
    | 'dismissed'
    | 'snoozed'
    | 'timed_out'
    | 'one_shot_done'
    | 'booking_failed';
  atMs: number;
  generation: number;
}

export interface AlarmHealth {
  canScheduleExactAlarms: boolean;
  canUseFullScreenIntent: boolean;
  notificationsEnabled: boolean;
  ignoringBatteryOptimizations: boolean;
  backgroundRestricted?: boolean;
  manufacturer: string;
  /** False when nothing native is available (tests without it, other platforms). */
  available: boolean;
}

interface Booking {
  id: string;
  nextTriggerMs: number | null;
  exact?: boolean;
  failed?: boolean;
}

interface NativeAlarmModule {
  reconcile(alarms: Record<string, unknown>[]): Promise<Booking[]>;
  drainEvents(): Promise<AlarmNativeEvent[]>;
  testAlarm(seconds: number): Promise<number>;
  testAlarmWithSound?: (
    seconds: number,
    soundUri: string | null,
  ) => Promise<number>;
  setAlarmAudioPreferences?: (options: {
    defaultAlarmSoundUri: string | null;
    alarmVibrationPattern: string;
    alarmVolumeRampSec: number;
  }) => Promise<boolean>;
  stopRinging(): Promise<boolean>;
  getStatus(): Promise<Omit<AlarmHealth, 'available'>>;
  openBatterySettings(): Promise<boolean>;
}

const native = (): NativeAlarmModule | null =>
  Platform.OS === 'android'
    ? (NativeModules.LafinaAlarm as NativeAlarmModule | undefined) ?? null
    : null;

const toNative = (alarm: Alarm) => ({
  id: alarm.id,
  ownerId: alarm.userId,
  hour: alarm.hour,
  minute: alarm.minute,
  repeatDays: alarm.repeatDays,
  oneShotDate: alarm.oneShotDate,
  label: alarm.label || 'Alarm',
  enabled: alarm.enabled,
  snoozeMinutes: alarm.snoozeMinutes,
  vibrate: alarm.vibrate,
  soundUri: alarm.soundUri,
  generation: alarm.generation,
  briefing: alarm.briefing,
});

/** Brands whose battery savers are known to stop alarm apps (guidance only). */
const AGGRESSIVE_OEMS =
  /xiaomi|redmi|poco|oppo|realme|vivo|oneplus|huawei|honor|infinix|tecno|itel|samsung/i;

export const needsBatteryGuidance = (health: AlarmHealth): boolean =>
  health.available &&
  (health.backgroundRestricted === true ||
    (!health.ignoringBatteryOptimizations &&
      AGGRESSIVE_OEMS.test(health.manufacturer)));

/** How long after Dismiss opening LAFINA still plays the morning briefing. */
export const BRIEFING_WINDOW_MS = 10 * 60 * 1000;

const NATIVE_ALARM_TIMEOUT_MS = 5_000;

const boundedNativeAlarm = <T>(work: Promise<T>, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `${what} did not answer within ${NATIVE_ALARM_TIMEOUT_MS} ms`,
          ),
        ),
      NATIVE_ALARM_TIMEOUT_MS,
    );
    work.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

let activeOwner: string | null = null;
let lifecycleSeq = 0;
let lifecycleActive = false;
let pending: Promise<void> = Promise.resolve();
// Booking results refresh the UI without triggering another store reconciliation.
const bookingListeners = new Set<(owner: string) => void>();
export const onAlarmBookingsChanged = (listener: (owner: string) => void) => {
  bookingListeners.add(listener);
  return () => {
    bookingListeners.delete(listener);
  };
};
const briefingListeners = new Set<(alarm: Alarm) => void>();

/** True while `startAlarmLifecycle` is actively observing `userId`'s alarms. */
export const hasActiveAlarmLifecycle = (userId: string): boolean =>
  lifecycleActive && activeOwner === userId;

/** Called when a wake-up alarm with a morning briefing was dismissed (A4). */
export const onAlarmDismissedForBriefing = (
  listener: (alarm: Alarm) => void,
) => {
  briefingListeners.add(listener);
  return () => {
    briefingListeners.delete(listener);
  };
};

/**
 * Hands native exactly the active owner's alarms (none when signed out) and
 * stores each alarm's next ring for the screens. Serialized, so two quick
 * edits can't book out of order.
 */
export const reconcileAlarms = (
  userId: string | null,
  expectedSeq: number = lifecycleSeq,
): Promise<void> => {
  const isStale = () =>
    expectedSeq !== undefined && expectedSeq !== lifecycleSeq;
  if (isStale()) return Promise.resolve();
  const run = async (): Promise<void> => {
    if (isStale()) return;
    const alarms = userId ? alarmsStore.list(userId) : [];
    const module = native();
    if (!module) {
      db.transactionSync(tx => {
        for (const alarm of alarms) {
          const next = nextAlarmTrigger(alarm);
          const nextIso = next ? next.toISOString() : null;
          if (alarm.nextTriggerAt !== nextIso) {
            alarmsStore.setNextTrigger(alarm.id, nextIso, tx);
          }
        }
      });
      return;
    }
    const expected = new Set(
      alarms
        .filter(
          alarm => nextAlarmTrigger({...alarm, lastOutcome: null}) !== null,
        )
        .map(alarm => alarm.id),
    );
    const failed = (alarm: Alarm, entry?: Booking) =>
      alarm.enabled &&
      (!entry ||
        entry.failed ||
        (expected.has(alarm.id) && !Number.isFinite(entry.nextTriggerMs)));
    let byId = new Map<string, Booking>();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const results = await boundedNativeAlarm(
          Promise.resolve(module.reconcile(alarms.map(toNative))),
          'Alarm reconcile',
        );
        byId = new Map(results.map(entry => [entry.id, entry]));
      } catch (error) {
        console.warn('[alarmService] Could not confirm alarm bookings:', error);
      }
      if (isStale()) return;
      // Native replaces the whole list. Never retry an obsolete owner's snapshot.
      const current = userId ? alarmsStore.list(userId) : [];
      if (
        current.length !== alarms.length ||
        current.some(
          (item, index) =>
            item.id !== alarms[index].id ||
            item.generation !== alarms[index].generation,
        )
      )
        return;
      if (!alarms.some(alarm => failed(alarm, byId.get(alarm.id)))) break;
    }
    let changed = false;
    db.transactionSync(tx => {
      for (const alarm of alarms) {
        const entry = byId.get(alarm.id);
        const error = failed(alarm, entry);
        const next = entry?.nextTriggerMs;
        const nextIso =
          !error && next != null && Number.isFinite(next)
            ? new Date(next).toISOString()
            : null;
        if (alarm.nextTriggerAt !== nextIso) {
          alarmsStore.setNextTrigger(alarm.id, nextIso, tx);
          changed = true;
        }
        const outcome = error
          ? 'booking_failed'
          : nextIso && entry?.exact === false
          ? 'booked_inexact'
          : alarm.lastOutcome === 'booking_failed' ||
            alarm.lastOutcome === 'booked_inexact'
          ? 'registered'
          : null;
        if (outcome && outcome !== alarm.lastOutcome) {
          alarmsStore.recordOutcome(
            alarm.id,
            outcome,
            new Date().toISOString(),
            tx,
          );
          changed = true;
        }
      }
    });
    if (changed && userId)
      bookingListeners.forEach(listener => listener(userId));
  };
  pending = pending.then(run, run);
  return pending;
};

/** Records native's queued events: last ring, outcome, finished one-shots. */
export const syncAlarmEvents = async (
  userId: string | null,
  now: number = Date.now(),
  expectedSeq?: number,
): Promise<AlarmNativeEvent[]> => {
  const isStale = () =>
    expectedSeq !== undefined && expectedSeq !== lifecycleSeq;
  if (isStale()) return [];
  const module = native();
  if (!module) return [];
  let events: AlarmNativeEvent[] = [];
  try {
    events = await boundedNativeAlarm(
      Promise.resolve(module.drainEvents()),
      'Alarm event drain',
    );
  } catch (error) {
    console.warn('[alarmService] Could not read alarm events:', error);
    return [];
  }
  let changed = false;
  const dismissedBriefings: Alarm[] = [];
  if (Array.isArray(events) && events.length > 0) {
    db.transactionSync(tx => {
      for (const event of events) {
        if (!event || typeof event.alarmId !== 'string') continue;
        const atMs = Number.isFinite(event.atMs) ? event.atMs : now;
        const at = new Date(atMs).toISOString();
        if (event.kind === 'one_shot_done') {
          alarmsStore.markOneShotDone(event.alarmId, event.generation, tx);
          changed = true;
        } else {
          alarmsStore.recordOutcome(event.alarmId, event.kind, at, tx);
        }
        // A wake-up briefing only soon after the student dismissed the alarm
        // (long enough to unlock the phone, never hours later).
        if (
          !isStale() &&
          userId &&
          event.kind === 'dismissed' &&
          now - atMs >= -60_000 &&
          now - atMs < BRIEFING_WINDOW_MS
        ) {
          const alarm = alarmsStore.get(event.alarmId, userId, tx);
          if (alarm?.briefing) dismissedBriefings.push(alarm);
        }
      }
    });
  }
  if (!isStale()) {
    for (const alarm of dismissedBriefings) {
      for (const listener of Array.from(briefingListeners)) {
        try {
          listener(alarm);
        } catch (error) {
          console.warn('[alarmService] Briefing listener failed:', error);
        }
      }
    }
    if (changed) await reconcileAlarms(userId, expectedSeq);
  }
  return events;
};

export const getAlarmHealth = async (): Promise<AlarmHealth> => {
  const module = native();
  if (!module)
    return {
      canScheduleExactAlarms: true,
      canUseFullScreenIntent: true,
      notificationsEnabled: true,
      ignoringBatteryOptimizations: true,
      manufacturer: '',
      available: false,
    };
  try {
    return {...(await module.getStatus()), available: true};
  } catch {
    return {
      canScheduleExactAlarms: false,
      canUseFullScreenIntent: false,
      notificationsEnabled: false,
      ignoringBatteryOptimizations: false,
      manufacturer: '',
      available: true,
    };
  }
};

/** Rings a test alarm (default 60 s from now). Resolves the time, or null. */
export const ringTestAlarm = async (
  seconds = 60,
  soundUri?: string | null,
): Promise<Date | null> => {
  const module = native();
  if (!module) return null;
  try {
    if (soundUri !== undefined && module.testAlarmWithSound) {
      return new Date(await module.testAlarmWithSound(seconds, soundUri));
    }
    return new Date(await module.testAlarm(seconds));
  } catch (error) {
    console.warn('[alarmService] Test alarm failed:', error);
    return null;
  }
};

export const openBatterySettings = async (): Promise<boolean> => {
  try {
    return (await native()?.openBatterySettings()) ?? false;
  } catch {
    return false;
  }
};

/** The next ring among the owner's alarms (for Home and Schedule). */
export const nextAlarm = (
  userId: string,
  now: Date = new Date(),
): {alarm: Alarm; at: Date} | null => {
  let best: {alarm: Alarm; at: Date} | null = null;
  for (const alarm of alarmsStore.list(userId)) {
    const at = nextAlarmTrigger(alarm, now);
    if (at && (!best || at.getTime() < best.at.getTime())) best = {alarm, at};
  }
  return best;
};

/**
 * App lifecycle: book on start, on owner change, after every change and when
 * the app comes back; read native's events at the same points. Returns the
 * cleanup for React's effect.
 */
export const startAlarmLifecycle = (userId: string | null): (() => void) => {
  const seq = ++lifecycleSeq;
  activeOwner = userId;
  lifecycleActive = true;
  // Alarm plan A4: old "Alarm" reminders become real alarms (idempotent).
  if (userId) migrateAlarmReminders(userId);
  void syncAlarmEvents(userId, undefined, seq)
    .then(() =>
      seq === lifecycleSeq ? reconcileAlarms(userId, seq) : undefined,
    )
    .catch(() => undefined);
  const unsubscribeStore = onAlarmsChanged(changedOwner => {
    if (seq === lifecycleSeq && changedOwner === activeOwner) {
      void reconcileAlarms(activeOwner, seq).catch(() => undefined);
    }
  });
  const subscription = AppState.addEventListener('change', state => {
    if (seq === lifecycleSeq && state === 'active') {
      void syncAlarmEvents(activeOwner, undefined, seq)
        .then(() =>
          seq === lifecycleSeq ? reconcileAlarms(activeOwner, seq) : undefined,
        )
        .catch(() => undefined);
    }
  });
  return () => {
    if (seq === lifecycleSeq) {
      lifecycleSeq += 1;
      activeOwner = null;
      lifecycleActive = false;
    }
    unsubscribeStore();
    subscription.remove();
  };
};
