/**
 * Batch 3B regression tests:
 * - Impossible calendar oneShotDate (e.g. 2026-02-30) rejected by alarmsStore
 * - startAlarmLifecycle fences stale syncAlarmEvents / reconcileAlarms across owner switches
 * - quickChatPresence.mountRoot() fences rapid remounts against stale unmount cleanup
 * - Opening & closing History in QuickChatPanel preserves QuickChatSuccessCard
 */
import React from 'react';
import {NativeModules, Platform} from 'react-native';
import {act, fireEvent, render, screen} from '@testing-library/react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';
import {
  alarmsStore,
  db,
  initDatabase,
  userStore,
  validateAlarmInput,
} from '../../src/storage';
import {
  hasActiveAlarmLifecycle,
  startAlarmLifecycle,
} from '../../src/scheduler/alarmService';
import {quickChatPresence} from '../../src/ui/quickChat/quickChatPresence';
import {quickChatController} from '../../src/ai/quickChat/quickChatController';
import {QuickChatPanel} from '../../src/ui/quickChat/QuickChatPanel';
import {endReviewSession} from '../../src/ai/nlu/commandReview';

jest.mock('../../src/cloud/onlineModeGate', () => ({
  resolveOnlineMode: jest.fn(() =>
    Promise.resolve({enabled: false, reason: 'auth_required'}),
  ),
}));

const native = NativeModules as Record<string, any>;
const originalOS = Platform.OS;

describe('Batch 3B alarms, presence fencing, and Quick Chat fixes', () => {
  beforeAll(async () => {
    await initDatabase();
    userStore.createGuestUser();
  });

  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', {
      value: 'android',
      configurable: true,
    });
    db.executeSync('DELETE FROM alarms');
    endReviewSession();
    quickChatController.resetForTests();
    quickChatPresence.resetForTests();
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', {
      value: originalOS,
      configurable: true,
    });
    jest.restoreAllMocks();
  });

  test('validateAlarmInput rejects impossible calendar dates like 2026-02-30', () => {
    expect(
      validateAlarmInput({
        hour: 7,
        minute: 0,
        repeatDays: 0,
        oneShotDate: '2026-02-30',
        label: 'Bad Date',
      }),
    ).toEqual({ok: false, error: 'Invalid alarm date.'});

    expect(
      validateAlarmInput({
        hour: 7,
        minute: 0,
        repeatDays: 0,
        oneShotDate: '2026-02-28',
        label: 'Good Date',
      }),
    ).toEqual({ok: true});
  });

  test('startAlarmLifecycle fences stale syncAlarmEvents so old owner cannot overwrite native alarms', async () => {
    let resolveDrainA!: (events: any[]) => void;
    const drainEvents = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDrainA = resolve;
          }),
      )
      .mockResolvedValue([]);
    const reconcile = jest.fn(async (list: any[]) =>
      list.map(item => ({id: item.id, nextTriggerMs: null})),
    );
    const prevAlarmModule = native.LafinaAlarm;
    native.LafinaAlarm = {
      ...prevAlarmModule,
      drainEvents,
      reconcile,
    };

    try {
      const now = new Date().toISOString();
      for (const uid of ['owner-a', 'owner-b']) {
        db.executeSync(
          `INSERT OR IGNORE INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
           VALUES (?, ?, ?, 'student', 0, 0, 0, 0, ?, ?)`,
          [uid, uid, `${uid}@ustp.edu.ph`, now, now],
        );
      }
      const alarmA = alarmsStore.create('owner-a', {
        hour: 6,
        minute: 30,
        repeatDays: 0,
        oneShotDate: '2099-05-01',
        label: 'Owner A Alarm',
      });
      alarmsStore.create('owner-b', {
        hour: 8,
        minute: 0,
        repeatDays: 0,
        oneShotDate: '2099-05-01',
        label: 'Owner B Alarm',
      });

      const stopA = startAlarmLifecycle('owner-a');
      expect(hasActiveAlarmLifecycle('owner-a')).toBe(true);
      // Immediately switch to owner B while owner A's drainEvents is still pending.
      stopA();
      const stopB = startAlarmLifecycle('owner-b');
      expect(hasActiveAlarmLifecycle('owner-a')).toBe(false);
      expect(hasActiveAlarmLifecycle('owner-b')).toBe(true);

      // Flush owner B's startup sync + reconcile.
      for (let i = 0; i < 6; i += 1) await Promise.resolve();

      // Now owner A's stale drainEvents resolves with a one_shot_done event.
      resolveDrainA([
        {
          alarmId: alarmA.id,
          kind: 'one_shot_done',
          atMs: Date.now(),
          generation: alarmA.generation,
        },
      ]);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();

      // Native reconcile must NEVER have been called with owner-a's alarm list!
      for (const call of reconcile.mock.calls) {
        const owners = (call[0] as Array<{ownerId: string}>).map(
          item => item.ownerId,
        );
        expect(owners).not.toContain('owner-a');
      }
      expect(reconcile).toHaveBeenCalled();

      stopB();
      expect(hasActiveAlarmLifecycle('owner-b')).toBe(false);
    } finally {
      native.LafinaAlarm = prevAlarmModule;
    }
  });

  test('quickChatPresence.mountRoot fences rapid remounts against stale cleanup', () => {
    const unmountOld = quickChatPresence.mountRoot();
    expect(quickChatPresence.isOpen()).toBe(true);

    // New QuickChatRoot mounts before old cleanup runs.
    const unmountNew = quickChatPresence.mountRoot();
    expect(quickChatPresence.isOpen()).toBe(true);

    // Old root's cleanup runs — must NOT mark Quick Chat closed!
    unmountOld();
    expect(quickChatPresence.isOpen()).toBe(true);

    // New root's cleanup runs — now Quick Chat closes cleanly.
    unmountNew();
    expect(quickChatPresence.isOpen()).toBe(false);
  });

  test('opening and closing History in QuickChatPanel preserves QuickChatSuccessCard', async () => {
    const userId = 'quick-hist-preserve';
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT OR IGNORE INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, 'Student', 'qhp@ustp.edu.ph', 'student', 0, 0, 0, 0, ?, ?)`,
      [userId, now, now],
    );

    render(
      <SafeAreaProvider
        initialMetrics={{
          frame: {x: 0, y: 0, width: 400, height: 800},
          insets: {top: 0, left: 0, right: 0, bottom: 0},
        }}
      >
        <ThemeProvider userId={userId}>
          <QuickChatPanel userId={userId} state="ready" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    fireEvent.changeText(
      screen.getByTestId('quick-chat-input'),
      'add task submit lab report tomorrow',
    );
    fireEvent.press(screen.getByTestId('quick-chat-send'));
    expect(
      await screen.findByTestId('quick-review-card', {}, {timeout: 10000}),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByTestId('quick-review-confirm'));
    });
    expect(await screen.findByTestId('quick-success-card')).toBeTruthy();

    // Toggle History open, then toggle it closed without switching sessions.
    fireEvent.press(screen.getByTestId('quick-chat-history'));
    expect(await screen.findByTestId('quick-chat-history-view')).toBeTruthy();
    fireEvent.press(screen.getByTestId('quick-chat-history'));
    expect(screen.queryByTestId('quick-chat-history-view')).toBeNull();

    // Success card must still be preserved!
    expect(screen.getByTestId('quick-success-card')).toBeTruthy();
  });
});
