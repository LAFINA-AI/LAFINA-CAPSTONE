/**
 * Batch 1 IncomingCallScreen regression tests:
 * - jsFallback rings via native startRingtone / stopRingtone
 * - online failure.kind === 'audio' and unexpected restart_required fall back to offline voice
 */
import React from 'react';
import {NativeModules, PermissionsAndroid} from 'react-native';
import {act, fireEvent, render, waitFor} from '@testing-library/react-native';
import {IncomingCallScreen} from '../../src/ui/screens/IncomingCallScreen';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';
import {
  db,
  initDatabase,
  localSettingsStore,
} from '../../src/storage';
import {cloudClient} from '../../src/cloud/cloudClient';
import {
  DIRECT_DATA_CONSENT_KEY,
  VOICE_CONSENT_KEY,
} from '../../src/cloud/voiceConversation';

jest.mock('../../src/scheduler', () => ({
  answerCall: jest.fn(() => Promise.resolve(true)),
  resumeOfflineCall: jest.fn(() => true),
  detectCallKeyword: jest.fn(() => null),
  declineCall: jest.fn(() => Promise.resolve()),
  endAnsweredCall: jest.fn(() => Promise.resolve()),
  getReminderPreferences: jest.fn(() => ({snoozeDurationMinutes: 5})),
  manualAcknowledgeCall: jest.fn(() => Promise.resolve('done')),
  manualSnoozeCall: jest.fn(() => Promise.resolve('done')),
  prepareCallSpeech: jest.fn(() => Promise.resolve()),
}));

const mockEndAndWait = jest.fn(() => Promise.resolve());
let mockOnlineProps: {
  onSnapshot?: (snapshot: Record<string, unknown>) => void;
} = {};

jest.mock('../../src/ui/components/call/OnlineReminderConversation', () => {
  const ReactLib = require('react');
  const {View} = require('react-native');
  return {
    OnlineReminderConversation: ReactLib.forwardRef(
      (props: Record<string, unknown>, ref: React.Ref<unknown>) => {
        mockOnlineProps = props as typeof mockOnlineProps;
        ReactLib.useImperativeHandle(ref, () => ({
          endAndWait: mockEndAndWait,
          setMuted: jest.fn(),
          stopResponse: jest.fn(),
          sendText: jest.fn(() => Promise.resolve(true)),
          sendContext: jest.fn(() => Promise.resolve(true)),
        }));
        return ReactLib.createElement(View, {
          testID: 'online-reminder-conversation',
        });
      },
    ),
  };
});

jest.mock('../../src/cloud/speechService', () => ({
  createCallSpeechProvider: jest.fn(() => ({
    speakText: jest.fn(() => Promise.resolve({source: 'native_tts'})),
    stopSpeech: jest.fn(() => Promise.resolve()),
    dispose: jest.fn(() => Promise.resolve()),
  })),
}));

const scheduler = require('../../src/scheduler');

describe('Batch 1 IncomingCallScreen ringtone & fallback fixes', () => {
  const userId = 'student-b1-screen';

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM local_settings');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Screen Student',
        'screen@ustp.edu.ph',
        'student',
        0,
        0,
        0,
        0,
        now,
        now,
      ],
    );
    localSettingsStore.set(userId, VOICE_CONSENT_KEY, 'true');
    localSettingsStore.set(userId, DIRECT_DATA_CONSENT_KEY, 'true');
    jest.spyOn(cloudClient, 'isOnline').mockResolvedValue(true);
    jest
      .spyOn(PermissionsAndroid, 'request')
      .mockResolvedValue(PermissionsAndroid.RESULTS.GRANTED);
    (scheduler.answerCall as jest.Mock).mockReset().mockResolvedValue(true);
    (scheduler.resumeOfflineCall as jest.Mock)
      .mockReset()
      .mockReturnValue(true);
    mockEndAndWait.mockReset().mockResolvedValue(undefined);
    (NativeModules.LafinaReminder.startRingtone as jest.Mock).mockClear();
    (NativeModules.LafinaReminder.stopRingtone as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('jsFallback=true starts and stops native ringtone; native trigger does not double-ring', async () => {
    const nativeRender = render(
      <ThemeProvider userId={userId}>
        <IncomingCallScreen
          visible
          reminderId="rem-native-ring"
          task="Native Call"
          userId={userId}
          onClose={jest.fn()}
          jsFallback={false}
        />
      </ThemeProvider>,
    );
    expect(NativeModules.LafinaReminder.startRingtone).not.toHaveBeenCalled();
    nativeRender.unmount();

    const fallbackRender = render(
      <ThemeProvider userId={userId}>
        <IncomingCallScreen
          visible
          reminderId="rem-js-ring"
          task="JS Fallback Call"
          userId={userId}
          onClose={jest.fn()}
          jsFallback
        />
      </ThemeProvider>,
    );
    expect(NativeModules.LafinaReminder.startRingtone).toHaveBeenCalledTimes(1);
    fallbackRender.unmount();
    expect(NativeModules.LafinaReminder.stopRingtone).toHaveBeenCalled();
  });

  test('online audio failure falls back to offline voice when app is active', async () => {
    const screen = render(
      <ThemeProvider userId={userId}>
        <IncomingCallScreen
          visible
          reminderId="rem-audio-fallback"
          task="Lab Check-In"
          userId={userId}
          onClose={jest.fn()}
        />
      </ThemeProvider>,
    );

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Answer reminder call'));
    });

    await act(async () => {
      mockOnlineProps.onSnapshot?.({
        phase: 'failed',
        turns: [],
        failure: {
          kind: 'audio',
          message: 'Audio focus could not be claimed.',
        },
      });
    });

    await waitFor(() =>
      expect(scheduler.resumeOfflineCall).toHaveBeenCalledWith(
        'rem-audio-fallback',
        userId,
      ),
    );
  });

  test('non-intentional restart_required falls back to offline voice when app is active', async () => {
    const screen = render(
      <ThemeProvider userId={userId}>
        <IncomingCallScreen
          visible
          reminderId="rem-restart-fallback"
          task="Group Sync"
          userId={userId}
          onClose={jest.fn()}
        />
      </ThemeProvider>,
    );

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Answer reminder call'));
    });

    await act(async () => {
      mockOnlineProps.onSnapshot?.({
        phase: 'restart_required',
        turns: [],
        restartReason: 'The conversation ended.',
      });
    });

    await waitFor(() =>
      expect(scheduler.resumeOfflineCall).toHaveBeenCalledWith(
        'rem-restart-fallback',
        userId,
      ),
    );
  });
});
