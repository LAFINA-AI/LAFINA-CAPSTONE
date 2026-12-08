/**
 * Pass 4 audit regression tests covering:
 * - VoiceConversationController: soft-reconnect optimistic UI mute does NOT poison priorNativeMuted rollback
 * - speechService: fallbackAudioPath / markdown-only strings are not cancelled, and nested prefixes share cache key
 * - UpdateSheet: dismissing `needs-install` via Modal onRequestClose snoozes the version for 24h
 * - multiActionService: trailing space on 2-digit times ("12:00 ") is preserved for typing "12:00 PM"
 * - commandReview: clearing update_task notes includes "Clear notes." in confirmation details
 * - QuickChatConversation: activeSessionId resetting prev -> null mid-send (30m idle) does NOT abort the active send
 */
import React from 'react';
import {AppState, Modal} from 'react-native';
import RNFS from 'react-native-fs';
import NetInfo from '@react-native-community/netinfo';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import {db, initDatabase, tasksStore, userStore} from '../../src/storage';
import {DEFAULT_ONLINE_VOICE} from '../../src/storage/onlineVoiceSettingsStore';
import {
  endReviewSession,
  prepareReviewedCommand,
} from '../../src/ai/nlu/commandReview';
import {reviseMultiItem} from '../../src/ai/voiceActions/multiActionService';
import type {MultiActionBatchData} from '../../src/ai/voiceActions/types';
import {createCallSpeechProvider} from '../../src/cloud/speechService';
import {cloudClient} from '../../src/cloud/cloudClient';
import {accountLinkService} from '../../src/cloud/accountLinkService';
import {VoiceConversationController} from '../../src/cloud/voiceConversation/controller';
import type {VoiceConversationDeps} from '../../src/cloud/voiceConversation/controller';
import type {
  ConversationClock,
  TransportEvent,
  VoiceSessionGrant,
} from '../../src/cloud/voiceConversation/types';
import {createUpdateService} from '../../src/updates/updateService';
import type {
  NativeUpdater,
  UpdaterInfo,
} from '../../src/updates/nativeUpdater';
import {EMPTY_MEMORY} from '../../src/updates/updatePrompt';
import {APP_VERSION} from '../../src/appVersion';
import {AppUpdatePrompt} from '../../src/ui/components/updates/AppUpdatePrompt';
import {
  loadUpdateMemory,
  saveUpdateMemory,
} from '../../src/ui/components/updates/updateMemory';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';
import {quickChatController} from '../../src/ai/quickChat/quickChatController';
import {quickChatPresence} from '../../src/ui/quickChat/quickChatPresence';
import {QuickChatPanel} from '../../src/ui/quickChat/QuickChatPanel';

jest.mock('../../src/cloud/onlineModeGate', () => ({
  resolveOnlineMode: jest.fn(() =>
    Promise.resolve({enabled: false, reason: 'auth_required'}),
  ),
}));

const BASE_INTENT = {
  title: null,
  date: null,
  time: null,
  endTime: null,
  durationMinutes: null,
  category: 'Academic',
  details: null,
  snoozeMinutes: null,
  confidence: 1,
  source: 'fast_path' as const,
  rawTranscript: 'test',
  isValid: true,
};

const flush = async () => {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
};

const fakeClock = () => {
  let now = 1_000;
  let seq = 0;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const clock: ConversationClock & {advance(ms: number): void} = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, {at: now + ms, fn});
      return id;
    },
    clearTimeout: handle => {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
  };
  return clock;
};

describe('Pass 4 audit regression tests', () => {
  const userId = 'student-pass4';
  const refNow = new Date('2026-12-05T10:00:00');

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM tasks');
    db.executeSync('DELETE FROM reminders');
    db.executeSync('DELETE FROM messages');
    db.executeSync('DELETE FROM chat_sessions');
    db.executeSync('DELETE FROM users');
    endReviewSession();
    quickChatController.resetForTests();
    quickChatPresence.resetForTests();
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Pass4 Student',
        'pass4@ustp.edu.ph',
        'student',
        0,
        0,
        0,
        0,
        now,
        now,
      ],
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('VoiceConversationController soft-reconnect mute failure rolls back to confirmedNativeMuted (not optimistic snapshot.muted)', async () => {
    const clock = fakeClock();
    const listeners = new Map<string, (event: TransportEvent) => void>();
    const emit = (event: TransportEvent) => {
      for (const fn of [...listeners.values()]) fn(event);
    };
    let reconnectCount = 0;
    let finishReconnect!: () => void;
    const reconnectGate = new Promise<void>(resolve => {
      finishReconnect = resolve;
    });
    const grant: VoiceSessionGrant = {
      sessionId: '11111111-2222-3333-4444-555555555555',
      signedUrl: 'wss://example.test/convai',
      grant: 'grant-1',
      voiceId: 'voice-1',
      expiresAt: '2026-12-05T12:00:00Z',
      maxDurationSeconds: 300,
      maxTurns: 30,
    };

    const deps: VoiceConversationDeps = {
      autoReconnect: true,
      gates: {
        isGuest: () => false,
        isSignedInOwner: () => true,
        isOnlineMode: () => true,
        isOnline: async () => true,
        hasConsent: () => true,
        ensureMicPermission: async () => true,
      },
      getVoice: () => ({id: 'voice-1', name: 'Lafina'}),
      useHandbook: () => true,
      clock,
      api: {
        capabilities: async () => ({
          ok: true as const,
          data: {
            enabled: true,
            maxDurationSeconds: 300,
            maxTurns: 30,
            resume: true,
          },
        }),
        createSession: async () => ({ok: true as const, data: grant}),
        connected: async () => null,
        end: async () => null,
        status: async () => ({
          ok: true as const,
          data: {status: 'active', lastErrorCode: null, lastErrorMessage: null},
        }),
      },
      transport: {
        available: () => true,
        subscribe: (key, fn) => {
          listeners.set(key, fn);
          return () => listeners.delete(key);
        },
        start: async () => {},
        detach: async () => true,
        reconnect: async () => {
          reconnectCount += 1;
          await reconnectGate;
        },
        end: async () => true,
        setMuted: async () => false,
        stopResponse: async () => true,
        sendMessage: async () => true,
      },
      persistence: {userTurn: () => {}, assistantTurn: () => {}},
      onFinalUserText: () => {},
      log: () => {},
      newRequestId: () => 'req-pass4-soft-mute',
    };

    const controller = new VoiceConversationController(deps);
    await controller.start();
    emit({kind: 'open'});
    await flush();
    expect(controller.getSnapshot().muted).toBe(false);

    // Network loss -> soft reconnect starts (detach clears parked, transportOpening=true)
    controller.networkChanged(false);
    clock.advance(5_000);
    await flush();
    controller.networkChanged(true);
    clock.advance(5_000);
    await flush();
    expect(reconnectCount).toBe(1);

    // Tap Mute during in-flight soft reconnect -> optimistic snapshot.muted becomes true
    await controller.setMuted(true);
    expect(controller.getSnapshot().muted).toBe(true);

    // Soft reconnect settles, queueMute fails -> MUST roll back to confirmedNativeMuted (false)
    finishReconnect();
    await flush();

    const snap = controller.getSnapshot();
    expect(snap.muted).toBe(false);
    expect(snap.micCapturing).toBe(true);
    expect(snap.notice).toMatch(/could not be muted/i);
    await controller.end();
  });

  test('speechService plays markdown-only fallbackAudioPath without cancelling & shares cache key for nested markdown "> - Item"', async () => {
    (RNFS.exists as jest.Mock).mockResolvedValue(true);
    (RNFS.writeFile as jest.Mock).mockResolvedValue(undefined);
    (RNFS.unlink as jest.Mock).mockResolvedValue(undefined);
    jest.spyOn(userStore, 'getActiveSessionToken').mockReturnValue({
      userId,
      accessToken: 'tok-p4',
      refreshToken: null,
    });
    jest.spyOn(cloudClient, 'getAccessToken').mockReturnValue('tok-p4');
    jest.spyOn(cloudClient, 'isOnline').mockResolvedValue(true);
    jest.spyOn(accountLinkService, 'refreshCloudProfile').mockResolvedValue({
      status: 'offline',
      message: 'offline',
    });

    const ttsCalls: string[] = [];
    jest.spyOn(cloudClient, 'request').mockImplementation(async endpoint => {
      if (endpoint === '/v1/ai/tts/capabilities') {
        return {status: 'success', data: {provider: 'elevenlabs', enabled: true}};
      }
      ttsCalls.push(endpoint);
      return {
        status: 'success',
        data: {
          requestId: 'req-tts-p4',
          audioBase64: Buffer.from('RIFF_PASS4').toString('base64'),
          provider: 'elevenlabs',
          mimeType: 'audio/mpeg',
          voice: DEFAULT_ONLINE_VOICE.id,
        },
      };
    });

    const provider = createCallSpeechProvider(userId, {isOnlineMode: () => true});

    // Nested prefix "> - Item" converges idempotently across prepareText + speakText (only 1 TTS call)
    await provider.prepareText?.('> - Item');
    const nestedResult = await provider.speakText('> - Item');
    expect(nestedResult.source).toBe('elevenlabs');
    expect(ttsCalls).toHaveLength(1);

    // Markdown-only "---" with fallbackAudioPath plays instead of returning cancelled
    jest.spyOn(cloudClient, 'isOnline').mockResolvedValue(false);
    const fallbackResult = await provider.speakText('---', {
      fallbackAudioPath: '/tmp/precast.mp3',
    });
    expect(fallbackResult.source).toBe('native_tts');
    await provider.dispose?.();
  });

  test('UpdateSheet dismissing needs-install via Modal onRequestClose snoozes for 24h', async () => {
    saveUpdateMemory({...EMPTY_MEMORY, lastSeenVersion: APP_VERSION});
    (NetInfo.fetch as jest.Mock).mockResolvedValue({
      isConnected: true,
      isInternetReachable: true,
      type: 'cellular',
      details: {isConnectionExpensive: true},
    });
    jest.spyOn(AppState, 'addEventListener').mockImplementation(() => ({
      remove: jest.fn(),
    } as unknown as ReturnType<typeof AppState.addEventListener>));

    const info: UpdaterInfo = {
      nativeVersionCode: 7,
      nativeVersionName: APP_VERSION,
      isDebug: false,
      updatesEnabled: true,
      runningVersion: null,
      pendingVersion: null,
      rejectedVersions: [],
      signerSha256: ['b'.repeat(64)],
      supportedAbis: ['arm64-v8a'],
    };
    const manifestObj = {
      schema: 1,
      product: 'com.lafina.capstone',
      version: '9.2.0',
      platform: 'android',
      nativeVersionCode: 8,
      file: 'lafina-android-bundle-9.2.0.zip',
      size: 3_000_000,
      sha256: 'c'.repeat(64),
      signedAt: '2026-12-04T00:00:00.000Z',
      apk: {
        file: 'LAFINA-v9.2.0-arm64-v8a.apk',
        size: 140_000_000,
        sha256: 'd'.repeat(64),
        versionCode: 8,
        abis: ['arm64-v8a'],
        signerSha256: 'a'.repeat(64),
      },
    };
    const body = JSON.stringify({
      payload: Buffer.from(JSON.stringify(manifestObj)).toString('base64'),
      signature: 'Z29vZA==',
    });
    const native: NativeUpdater = {
      updatesEnabled: true,
      buildType: 'release',
      getInfo: jest.fn(async () => info),
      verifyManifest: jest.fn(async payload =>
        Buffer.from(payload, 'base64').toString('utf8'),
      ),
      downloadBundle: jest.fn(async () => true),
      downloadApk: jest.fn(async () => true),
      installApk: jest.fn(async () => true),
      canInstallApks: jest.fn(async () => true),
      openInstallPermissionSettings: jest.fn(async () => true),
      cancelDownload: jest.fn(),
      markLaunchSuccessful: jest.fn(async () => true),
      restart: jest.fn(async () => true),
      onProgress: jest.fn(() => ({remove: jest.fn()})),
      onInstallStatus: jest.fn(() => ({remove: jest.fn()})),
    };
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => body,
    })) as unknown as typeof fetch;

    const service = createUpdateService({
      native,
      fetchImpl,
      currentVersion: APP_VERSION,
    });

    render(
      <ThemeProvider userId={null}>
        <AppUpdatePrompt suppressed={false} service={service} />
      </ThemeProvider>,
    );

    expect(await screen.findByTestId('update-sheet')).toBeTruthy();
    expect(service.getState().phase).toBe('needs-install');

    fireEvent(screen.UNSAFE_getAllByType(Modal)[0], 'requestClose');
    expect(loadUpdateMemory().snoozedVersion).toBe('9.2.0');
  });

  test('multiActionService keeps trailing space on 2-digit times ("12:00 ") while typing "12:00 PM"', () => {
    const batch: MultiActionBatchData = {
      id: 'batch-p4',
      sessionId: 'sess-p4',
      ownerId: userId,
      revision: 1,
      status: 'draft',
      items: [
        {
          id: 'item-p4',
          kind: 'event',
          title: 'Lunch Study',
          date: '2026-12-20',
          time: '12:00',
          endTime: '13:00',
          status: 'draft',
        },
      ],
    };

    const withSpace = reviseMultiItem(batch, 'item-p4', {time: '12:00 '});
    expect(withSpace.items[0].time).toBe('12:00 ');

    const completedAmPm = reviseMultiItem(withSpace, 'item-p4', {
      time: '12:00 PM',
    });
    expect(completedAmPm.items[0].time).toBe('12:00');
  });

  test('commandReview clearing update_task notes shows "Clear notes." in confirmation details', () => {
    tasksStore.insertTask({
      id: 'task-p4-clear',
      userId,
      title: 'Math HW',
      dueDate: '2026-12-10',
      dueTime: null,
      category: 'Academic',
      priority: 'Medium',
      isCompleted: false,
      notes: 'Chapter 4',
    });

    const prep = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_task',
        title: 'Math HW',
        details: null,
      },
      {
        surface: 'chat',
        referenceDate: refNow,
        clearNotes: true,
        targetId: 'task-p4-clear',
      },
    );

    expect(prep.status).toBe('proposal');
    if (prep.status !== 'proposal') return;
    expect(prep.proposal.details).toContain('Clear notes.');
  });

  test('QuickChatConversation does not abort an active send when activeSessionId resets prev -> null mid-send (30m idle)', async () => {
    const startMs = new Date(2026, 10, 18, 10, 0, 0).getTime();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(startMs);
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

    // First turn creates an active session id
    fireEvent.changeText(
      screen.getByTestId('quick-chat-input'),
      'Remind me to read notes at 4pm tomorrow',
    );
    fireEvent.press(screen.getByTestId('quick-chat-send'));
    expect(
      await screen.findByTestId('quick-review-card', {}, {timeout: 10000}),
    ).toBeTruthy();
    fireEvent.press(screen.getByTestId('quick-review-cancel'));
    await waitFor(() =>
      expect(screen.queryByTestId('quick-review-card')).toBeNull(),
    );

    // Advance clock > 30 min so next send() triggers activeSessionId -> null mid-request
    nowSpy.mockReturnValue(startMs + 31 * 60 * 1000);
    fireEvent.changeText(
      screen.getByTestId('quick-chat-input'),
      'Remind me to review lab at 6pm tomorrow',
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('quick-chat-send'));
    });

    // Review card from the post-idle send must still appear instead of being aborted!
    expect(
      await screen.findByTestId('quick-review-card', {}, {timeout: 10000}),
    ).toBeTruthy();
  });
});
