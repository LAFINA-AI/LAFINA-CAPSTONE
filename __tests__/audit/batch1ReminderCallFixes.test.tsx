/**
 * Batch 1 regression tests: reminder call timing & voice reply reliability.
 * Covers JS/TS behavior with Jest mocks (not a substitute for device checks).
 */
import React from 'react';
import {NativeModules} from 'react-native';
import {fireEvent, render} from '@testing-library/react-native';
import {
  db,
  initDatabase,
  remindersStore,
  deliveryStore,
  preferencesStore,
  getDefaultUserPreferences,
} from '../../src/storage';
import {
  answerCall,
  disconnectCall,
  retryOfflineVoice,
  shouldDispatchInJs,
} from '../../src/scheduler';
import type {CallSpeechProvider} from '../../src/scheduler';
import {CallAnsweredView} from '../../src/ui/components/call/CallAnsweredView';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';

const speech = NativeModules.LafinaSpeechToText;
const reminderNative = NativeModules.LafinaReminder;

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

describe('Batch 1 reminder call timing & voice reply fixes', () => {
  const userId = 'student-batch1';
  const originalStartListening = speech.startListening;
  const originalStartActiveCall = reminderNative.startActiveCall;

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM reminders');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Batch1 Student',
        'batch1@ustp.edu.ph',
        'student',
        0,
        0,
        0,
        0,
        now,
        now,
      ],
    );
    preferencesStore.save(userId, getDefaultUserPreferences());
  });

  afterEach(() => {
    disconnectCall();
    speech.startListening = originalStartListening;
    reminderNative.startActiveCall = originalStartActiveCall;
    jest.restoreAllMocks();
  });

  test('shouldDispatchInJs allows foreground JS dispatch when native registration is inexact', () => {
    const now = new Date().toISOString();
    remindersStore.insertReminder({
      id: 'rem-inexact',
      userId,
      task: 'Submit Physics Lab',
      description: null,
      scheduledAt: now,
      triggerAt: now,
      status: 'pending',
      preCastAudioPath: null,
    });
    const job = deliveryStore.get('rem-inexact')!;
    deliveryStore.recordRegistration('rem-inexact', job.generation, 'registered');

    const exactMap = new Map([
      [
        'rem-inexact',
        {
          reminderId: 'rem-inexact',
          ownerId: userId,
          generation: job.generation,
          triggerAtMs: Date.now(),
          armed: true,
          exact: true,
        },
      ],
    ]);
    expect(shouldDispatchInJs('rem-inexact', exactMap)).toBe(false);

    const inexactMap = new Map([
      [
        'rem-inexact',
        {
          reminderId: 'rem-inexact',
          ownerId: userId,
          generation: job.generation,
          triggerAtMs: Date.now(),
          armed: true,
          exact: false,
        },
      ],
    ]);
    expect(shouldDispatchInJs('rem-inexact', inexactMap)).toBe(true);
  });

  test('answerCall keeps foreground voice active when active-call FGS fails with SERVICE_START_FAILED, and passes leadInIgnoreMs', async () => {
    const now = new Date().toISOString();
    remindersStore.insertReminder({
      id: 'rem-fgs-fail',
      userId,
      task: 'Attend Calculus Review',
      description: null,
      scheduledAt: now,
      triggerAt: now,
      status: 'pending',
      preCastAudioPath: null,
    });

    reminderNative.startActiveCall = jest.fn(() =>
      Promise.reject(
        Object.assign(new Error('FGS not allowed'), {
          code: 'SERVICE_START_FAILED',
        }),
      ),
    );
    const startListening = jest.fn(
      () =>
        new Promise(() => {
          // keep capture open
        }),
    );
    speech.startListening = startListening;

    const provider: CallSpeechProvider = {
      speakText: jest.fn(async () => ({source: 'native_tts' as const})),
      stopSpeech: jest.fn(async () => undefined),
    };

    const accepted = await answerCall('rem-fgs-fail', userId, true, provider);
    expect(accepted).toBe(true);
    await flushMicrotasks();

    expect(startListening).toHaveBeenCalledTimes(1);
    expect(startListening).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'automatic',
        context: 'reminder_call',
        leadInIgnoreMs: 350,
      }),
    );
  });

  test('answerCall disables voice when active-call service fails with PERMISSION_DENIED', async () => {
    const now = new Date().toISOString();
    remindersStore.insertReminder({
      id: 'rem-perm-denied',
      userId,
      task: 'Read Chapter 4',
      description: null,
      scheduledAt: now,
      triggerAt: now,
      status: 'pending',
      preCastAudioPath: null,
    });

    reminderNative.startActiveCall = jest.fn(() =>
      Promise.reject(
        Object.assign(new Error('No RECORD_AUDIO'), {
          code: 'PERMISSION_DENIED',
        }),
      ),
    );
    const startListening = jest.fn();
    speech.startListening = startListening;

    const provider: CallSpeechProvider = {
      speakText: jest.fn(async () => ({source: 'native_tts' as const})),
      stopSpeech: jest.fn(async () => undefined),
    };

    const accepted = await answerCall(
      'rem-perm-denied',
      userId,
      true,
      provider,
    );
    expect(accepted).toBe(true);
    await flushMicrotasks();

    expect(startListening).not.toHaveBeenCalled();
  });

  test('retryOfflineVoice restarts offline listening without re-playing TTS after a transient mic error', async () => {
    const now = new Date().toISOString();
    remindersStore.insertReminder({
      id: 'rem-retry-voice',
      userId,
      task: 'Submit Essay Draft',
      description: null,
      scheduledAt: now,
      triggerAt: now,
      status: 'pending',
      preCastAudioPath: null,
    });

    const startListening = jest
      .fn()
      .mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error('busy'), {code: 'CAPTURE_BUSY'}),
        ),
      )
      .mockImplementationOnce(() => new Promise(() => undefined));
    speech.startListening = startListening;

    const speakText = jest.fn(async () => ({source: 'native_tts' as const}));
    const provider: CallSpeechProvider = {
      speakText,
      stopSpeech: jest.fn(async () => undefined),
    };

    await answerCall('rem-retry-voice', userId, true, provider);
    await flushMicrotasks();
    expect(startListening).toHaveBeenCalledTimes(1);
    expect(speakText).toHaveBeenCalledTimes(1);

    // User taps "Tap to speak"
    expect(retryOfflineVoice('rem-retry-voice', userId)).toBe(true);
    await flushMicrotasks();

    expect(speakText).toHaveBeenCalledTimes(1);
    expect(startListening).toHaveBeenCalledTimes(2);
    expect(startListening.mock.calls[1][0].leadInIgnoreMs).toBeUndefined();
  });

  test('CallAnsweredView shows Tap to speak button when connected and invokes onRetryVoice', () => {
    const onRetryVoice = jest.fn();
    const {getByTestId} = render(
      <ThemeProvider userId={userId}>
        <CallAnsweredView
          task="Finish Capstone"
          callState="connected"
          resolution={null}
          snoozeMinutes={5}
          onSnooze={jest.fn()}
          onAcknowledge={jest.fn()}
          onDecline={jest.fn()}
          transcript=""
          reply="Microphone busy. Use the buttons below."
          onRetryVoice={onRetryVoice}
        />
      </ThemeProvider>,
    );

    const btn = getByTestId('reminder-call-retry-voice');
    fireEvent.press(btn);
    expect(onRetryVoice).toHaveBeenCalledTimes(1);
  });
});
