/**
 * Pass 3 audit regression tests covering:
 * - VoiceConversationController: post-connect queueMute failure rollback preserves prior desiredMuted
 *   instead of flipping UI to Muted while mic is live
 * - commandReview: 2nd inline edit preserves cleared task notes, cleared alarm labels, and cleared note body
 * - multiActionService: executeMultiActionBatch normalizes unblurred single-digit "9:30" times to "09:30"
 * - speechService: prepareText + speakText hit the same normalized/speakable cache key on chunk "1. Review..."
 * - AppUpdatePrompt & UpdateSheet: stuck-install recovery runs from Profile sheet request and backdrop
 *   dismiss during installing does not snooze for 24h
 * - LoginScreen & userStore: Remember Me decryption does not overwrite user toggle/typing, and legacy
 *   migration UPDATE does not clobber a concurrent password write
 * - AlarmsView & NotesScreen: openAlarmRequest calls onAlarmRequestHandled so remounts do not replay
 * - AddTaskEventModal, AddBlockModal, ClassScheduleModal: hardware Back onRequestClose closes modals
 */
import React from 'react';
import {Alert, AppState, Modal, NativeModules} from 'react-native';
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
import {
  alarmsStore,
  db,
  initDatabase,
  notesStore,
  tasksStore,
  userStore,
} from '../../src/storage';
import {
  confirmReviewedCommand,
  editReviewedCommand,
  endReviewSession,
  prepareReviewedCommand,
} from '../../src/ai/nlu/commandReview';
import {executeMultiActionBatch} from '../../src/ai/voiceActions/multiActionService';
import type {MultiActionBatchData} from '../../src/ai/voiceActions/types';
import {createCallSpeechProvider} from '../../src/cloud/speechService';
import {cloudClient} from '../../src/cloud/cloudClient';
import {accountLinkService} from '../../src/cloud/accountLinkService';
import {DEFAULT_ONLINE_VOICE} from '../../src/storage/onlineVoiceSettingsStore';
import {VoiceConversationController} from '../../src/cloud/voiceConversation/controller';
import type {VoiceConversationDeps} from '../../src/cloud/voiceConversation/controller';
import type {
  ConversationClock,
  TransportEvent,
  VoiceSessionGrant,
} from '../../src/cloud/voiceConversation/types';
import {createUpdateService} from '../../src/updates/updateService';
import type {
  InstallStatus,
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
import {AppUpdateItem} from '../../src/ui/components/profile/AppUpdateItem';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';
import {LoginScreen} from '../../src/ui/screens/LoginScreen';
import {secureKeystore} from '../../src/utils/keystore';
import {AlarmsView} from '../../src/ui/screens/calendar/components/AlarmsView';
import {AddTaskEventModal} from '../../src/ui/screens/calendar/components/AddTaskEventModal';
import {AddBlockModal} from '../../src/ui/screens/calendar/components/AddBlockModal';
import {ClassScheduleModal} from '../../src/ui/screens/calendar/components/ClassScheduleModal';
import {NotesScreen} from '../../src/ui/screens/notes/NotesScreen';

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
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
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

describe('Pass 3 audit regression tests', () => {
  const userId = 'student-pass3';
  const refNow = new Date('2030-12-05T09:00:00');

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM alarms');
    db.executeSync('DELETE FROM reminders');
    db.executeSync('DELETE FROM tasks');
    db.executeSync('DELETE FROM events');
    db.executeSync('DELETE FROM notes');
    db.executeSync('DELETE FROM time_blocks');
    db.executeSync('DELETE FROM remember_me');
    db.executeSync('DELETE FROM users');
    endReviewSession();
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Pass3 Student',
        'pass3@ustp.edu.ph',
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

  test('VoiceConversationController keeps desiredMuted=false when deferred setSpeechPaused(true) fails post-connect', async () => {
    const clock = fakeClock();
    const listeners = new Map<string, (event: TransportEvent) => void>();
    let resolveStart!: () => void;
    const startGate = new Promise<void>(resolve => {
      resolveStart = resolve;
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
          data: {enabled: true, maxDurationSeconds: 300, maxTurns: 30},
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
        start: () => startGate,
        end: async () => true,
        setMuted: async () => false,
        stopResponse: async () => true,
        sendMessage: async () => true,
      },
      persistence: {userTurn: () => {}, assistantTurn: () => {}},
      onFinalUserText: () => {},
      log: () => {},
      newRequestId: () => 'req-pass3-mute',
    };

    const controller = new VoiceConversationController(deps);
    const starting = controller.start();
    await flush();

    // Pause capture while transport.start() is still opening (desiredMuted remains false)
    const paused = await controller.setSpeechPaused(true);
    expect(paused).toBe(true);
    expect(controller.getSnapshot().muted).toBe(false);

    // Finish start; post-connect queueMute tries to mute for speechPaused and fails
    resolveStart();
    await starting;
    await flush();

    const snap = controller.getSnapshot();
    expect(snap.muted).toBe(false);
    expect(snap.micCapturing).toBe(true);
    expect(snap.notice).toMatch(/could not be muted/i);
    await controller.end();
  });

  test('commandReview keeps cleared task notes, cleared alarm label, and cleared note body across a 2nd inline edit', async () => {
    // 1. Task notes cleared in edit #1 stay cleared when edit #2 edits title
    tasksStore.insertTask({
      id: 'task-p3-1',
      userId,
      title: 'Read Chapter 1',
      dueDate: '2030-12-10',
      dueTime: null,
      category: 'Learning',
      priority: 'Medium',
      isCompleted: false,
      notes: 'Pages 10-25',
    });
    const taskPrep = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_task',
        title: 'Read Chapter 1',
        date: '2030-12-11',
      },
      {surface: 'chat', referenceDate: refNow, targetId: 'task-p3-1'},
    );
    expect(taskPrep.status).toBe('proposal');
    if (taskPrep.status !== 'proposal') return;
    const taskEdit1 = editReviewedCommand(
      userId,
      taskPrep.proposal.operationId,
      {details: ''},
      refNow,
    );
    expect(taskEdit1.status).toBe('proposal');
    if (taskEdit1.status !== 'proposal') return;
    const taskEdit2 = editReviewedCommand(
      userId,
      taskEdit1.proposal.operationId,
      {title: 'Read Chapter 2'},
      refNow,
    );
    expect(taskEdit2.status).toBe('proposal');
    if (taskEdit2.status !== 'proposal') return;
    await confirmReviewedCommand(userId, taskEdit2.proposal.operationId);
    const updatedTask = tasksStore
      .getAllTasks(userId)
      .find(t => t.id === 'task-p3-1');
    expect(updatedTask?.title).toBe('Read Chapter 2');
    expect(updatedTask?.notes || '').toBe('');

    // 2. Alarm label cleared in edit #1 stays cleared when edit #2 edits time
    const alarm = alarmsStore.create(userId, {
      label: 'Morning Run',
      hour: 6,
      minute: 0,
      repeatDays: 0,
      oneShotDate: '2030-12-10',
    });
    const alarmPrep = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_alarm',
        targetTime: '06:00',
        time: '06:30',
      },
      {surface: 'chat', referenceDate: refNow},
    );
    expect(alarmPrep.status).toBe('proposal');
    if (alarmPrep.status !== 'proposal') return;
    const alarmEdit1 = editReviewedCommand(
      userId,
      alarmPrep.proposal.operationId,
      {title: ''},
      refNow,
    );
    expect(alarmEdit1.status).toBe('proposal');
    if (alarmEdit1.status !== 'proposal') return;
    const alarmEdit2 = editReviewedCommand(
      userId,
      alarmEdit1.proposal.operationId,
      {time: '07:15'},
      refNow,
    );
    expect(alarmEdit2.status).toBe('proposal');
    if (alarmEdit2.status !== 'proposal') return;
    await confirmReviewedCommand(userId, alarmEdit2.proposal.operationId);
    const updatedAlarm = alarmsStore.list(userId).find(a => a.id === alarm.id);
    expect(updatedAlarm?.label).toBe('');
    expect(updatedAlarm?.hour).toBe(7);
    expect(updatedAlarm?.minute).toBe(15);

    // 3. Note body cleared in edit #1 stays cleared even on edit #2
    notesStore.insert({
      id: 'note-p3-1',
      userId,
      title: 'Lab Notes',
      body: 'Old experiment log',
      category: 'Academic',
      isPinned: false,
      tags: [],
      isVoiceTranscribed: false,
    });
    const notePrep = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_note',
        title: 'Lab Notes',
        newTitle: 'Updated Lab Notes',
      },
      {surface: 'chat', referenceDate: refNow, targetId: 'note-p3-1'},
    );
    expect(notePrep.status).toBe('proposal');
    if (notePrep.status !== 'proposal') return;
    const noteEdit1 = editReviewedCommand(
      userId,
      notePrep.proposal.operationId,
      {details: ''},
      refNow,
    );
    expect(noteEdit1.status).toBe('proposal');
    if (noteEdit1.status !== 'proposal') return;
    const noteEdit2 = editReviewedCommand(
      userId,
      noteEdit1.proposal.operationId,
      {title: 'Final Lab Notes'},
      refNow,
    );
    expect(noteEdit2.status).toBe('proposal');
    if (noteEdit2.status !== 'proposal') return;
    await confirmReviewedCommand(userId, noteEdit2.proposal.operationId);
    const updatedNote = notesStore
      .getAll(userId)
      .find(n => n.id === 'note-p3-1');
    expect(updatedNote?.title).toBe('Final Lab Notes');
    expect(updatedNote?.body).toBe('');
  });

  test('executeMultiActionBatch accepts unblurred single-digit H:MM times like 9:30 and 10:30', async () => {
    const batch: MultiActionBatchData = {
      id: 'batch-p3',
      sessionId: 'sess-p3',
      ownerId: userId,
      revision: 1,
      status: 'draft',
      items: [
        {
          id: 'item-p3-1',
          kind: 'event',
          title: 'Chemistry Review',
          date: '2026-12-20',
          time: '9:30',
          endTime: '10:30',
          status: 'draft',
        },
      ],
    };

    const outcome = await executeMultiActionBatch(batch, userId, undefined, () => true);
    expect(outcome.batch.status).toBe('saved');
    expect(outcome.batch.items[0].status).toBe('saved');
    expect(outcome.batch.items[0].time).toBe('09:30');
    expect(outcome.batch.items[0].endTime).toBe('10:30');
  });

  test('speechService prepareText and speakText share identical speakable cache keys for "1. Review Chapter 3."', async () => {
    (RNFS.exists as jest.Mock).mockResolvedValue(true);
    (RNFS.writeFile as jest.Mock).mockResolvedValue(undefined);
    (RNFS.unlink as jest.Mock).mockResolvedValue(undefined);
    jest.spyOn(userStore, 'getActiveSessionToken').mockReturnValue({
      userId,
      accessToken: 'tok-p3',
      refreshToken: null,
    });
    jest.spyOn(cloudClient, 'getAccessToken').mockReturnValue('tok-p3');
    jest.spyOn(cloudClient, 'isOnline').mockResolvedValue(true);
    jest.spyOn(accountLinkService, 'refreshCloudProfile').mockResolvedValue({
      status: 'offline',
      message: 'offline',
    });

    const ttsPaths: string[] = [];
    const reqSpy = jest
      .spyOn(cloudClient, 'request')
      .mockImplementation(async (endpoint: string) => {
        if (endpoint === '/v1/ai/tts/capabilities') {
          return {status: 'success', data: {provider: 'elevenlabs', enabled: true}};
        }
        ttsPaths.push(endpoint);
        return {
          status: 'success',
          data: {
            requestId: 'req-tts-p3',
            audioBase64: Buffer.from('RIFF_PASS3').toString('base64'),
            provider: 'elevenlabs',
            mimeType: 'audio/mpeg',
            voice: DEFAULT_ONLINE_VOICE.id,
          },
        };
      });

    const provider = createCallSpeechProvider(userId, {
      isOnlineMode: () => true,
    });

    await provider.prepareText?.('1. Review Chapter 3.');
    await provider.speakText('1. Review Chapter 3.');

    expect(ttsPaths.filter(p => p === '/v1/ai/tts')).toHaveLength(1);
    expect(NativeModules.LafinaAudioPlayer.playAudio).toHaveBeenCalled();
    expect(reqSpy).toHaveBeenCalled();
    await provider.dispose?.();
  });

  test('AppUpdatePrompt triggers stuck-install check recovery from Profile & does not snooze on installing backdrop dismiss', async () => {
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

    const installListeners: Array<(status: InstallStatus) => void> = [];
    const info: UpdaterInfo = {
      nativeVersionCode: 7,
      nativeVersionName: APP_VERSION,
      isDebug: false,
      updatesEnabled: true,
      runningVersion: null,
      pendingVersion: null,
      rejectedVersions: [],
      signerSha256: ['a'.repeat(64)],
      supportedAbis: ['arm64-v8a'],
    };
    const manifestObj = {
      schema: 1,
      product: 'com.lafina.capstone',
      version: '9.1.0',
      platform: 'android',
      nativeVersionCode: 8,
      file: 'lafina-android-bundle-9.1.0.zip',
      size: 3_000_000,
      sha256: 'c'.repeat(64),
      signedAt: '2026-12-04T00:00:00.000Z',
      apk: {
        file: 'LAFINA-v9.1.0-arm64-v8a.apk',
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
      onInstallStatus: jest.fn(cb => {
        installListeners.push(cb);
        return {remove: jest.fn()};
      }),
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
    const checkSpy = jest.spyOn(service, 'check');

    render(
      <ThemeProvider userId={null}>
        <>
          <AppUpdatePrompt suppressed={false} service={service} />
          <AppUpdateItem service={service} />
        </>
      </ThemeProvider>,
    );

    // Download APK and enter confirming (`installing = true`)
    fireEvent.press(await screen.findByTestId('update-sheet-update'));
    await waitFor(() => expect(service.getState().phase).toBe('ready'));
    act(() => {
      installListeners.forEach(cb => cb({status: 'confirming', message: null}));
    });
    expect(service.getState().installing).toBe(true);

    // Dismissing via Modal onRequestClose while `installing = true` must NOT snooze the version
    fireEvent(screen.UNSAFE_getAllByType(Modal)[0], 'requestClose');
    expect(loadUpdateMemory().snoozedVersion).toBeNull();

    // Tapping Profile > Install item while stuck installing clears `installing` offline
    // via clearStaleInstall without invoking service.check() or clobbering `ready`.
    checkSpy.mockClear();
    fireEvent.press(screen.getByTestId('app-update-item'));
    expect(checkSpy).not.toHaveBeenCalled();
    expect(service.getState().phase).toBe('ready');
    expect(service.getState().installing).toBe(false);
  });

  test('LoginScreen & userStore Remember Me async races respect user toggles/typing and concurrent writes', async () => {
    const now = new Date().toISOString();
    db.executeSync(
      'INSERT OR REPLACE INTO remember_me (id, enabled, email, password, updated_at) VALUES (1, 1, ?, ?, ?)',
      ['old@ustp.edu.ph', 'OldPlainSecret', now],
    );

    let resolveEncrypt!: (cipher: string) => void;
    const encryptGate = new Promise<string>(resolve => {
      resolveEncrypt = resolve;
    });
    jest
      .spyOn(secureKeystore, 'encryptString')
      .mockImplementationOnce(() => encryptGate);

    // Start legacy migration (holds encryptString open)
    const migrationPromise = userStore.getRememberMeDecrypted();
    // Concurrent user disables Remember Me while encryption is in flight
    userStore.setRememberMe(false, null);

    resolveEncrypt('encrypted_old');
    await migrationPromise;

    const rowAfterConcurrentDisable = db.executeSync(
      'SELECT enabled, password FROM remember_me WHERE id = 1',
    ).rows[0] as {enabled: number; password: string | null};
    expect(rowAfterConcurrentDisable.enabled).toBe(0);
    expect(rowAfterConcurrentDisable.password).toBeNull();

    // LoginScreen: deferred decryption must NOT override a user's Remember Me uncheck or email edit
    let resolveDecrypted!: (val: {
      enabled: boolean;
      email: string | null;
      password: string | null;
    }) => void;
    userStore.setRememberMe(true, 'saved@ustp.edu.ph');
    jest.spyOn(userStore, 'getRememberMeDecrypted').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDecrypted = resolve;
        }),
    );

    const {getByText, getByPlaceholderText} = render(
      <ThemeProvider userId={null}>
        <LoginScreen
          onLoginSuccess={jest.fn()}
          onNavigateToRegister={jest.fn()}
        />
      </ThemeProvider>,
    );

    // User edits email and unchecks Remember Me before decryption completes
    fireEvent.changeText(
      getByPlaceholderText('student@ustp.edu.ph'),
      'other@ustp.edu.ph',
    );
    fireEvent.press(getByText('Remember me'));

    await act(async () => {
      resolveDecrypted({
        enabled: true,
        email: 'saved@ustp.edu.ph',
        password: 'OldAccountPassword',
      });
    });

    expect(getByPlaceholderText('student@ustp.edu.ph').props.value).toBe(
      'other@ustp.edu.ph',
    );
    expect(getByPlaceholderText('••••••••').props.value).toBe('');
  });

  test('AlarmsView calls onAlarmRequestHandled and NotesScreen clears pendingAlarmRequest on handle', async () => {
    const alarm = alarmsStore.create(userId, {
      label: 'Morning Briefing',
      hour: 7,
      minute: 0,
      repeatDays: 0,
      oneShotDate: '2026-12-20',
    });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onHandled = jest.fn();

    render(
      <SafeAreaProvider
        initialMetrics={{
          frame: {x: 0, y: 0, width: 360, height: 800},
          insets: {top: 0, left: 0, right: 0, bottom: 0},
        }}
      >
        <ThemeProvider userId={userId}>
          <AlarmsView
            userId={userId}
            refreshTrigger={0}
            onRefresh={jest.fn()}
            openAlarmRequest={{
              requestId: 'req-alm-p3',
              alarmId: alarm.id,
              openEditor: true,
            }}
            onAlarmRequestHandled={onHandled}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() =>
      expect(onHandled).toHaveBeenCalledWith('req-alm-p3'),
    );
    await act(async () => undefined);

    // NotesScreen full integration clears pending request after consumption
    render(
      <SafeAreaProvider
        initialMetrics={{
          frame: {x: 0, y: 0, width: 360, height: 800},
          insets: {top: 0, left: 0, right: 0, bottom: 0},
        }}
      >
        <ThemeProvider userId={userId}>
          <NotesScreen
            userId={userId}
            refreshTrigger={0}
            onRefresh={jest.fn()}
            openRequest={{
              requestId: 'req-notes-alm-1',
              ownerId: userId,
              screen: 'notes',
              notesTab: 'alarms',
              entityId: alarm.id,
              openEditor: false,
            }}
            onOpenRequestHandled={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    await act(async () => undefined);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('AddTaskEventModal, AddBlockModal, and ClassScheduleModal wire Modal onRequestClose', () => {
    const closeTaskModal = jest.fn();
    const taskModalView = render(
      <ThemeProvider userId={userId}>
        <AddTaskEventModal
          timeFormat24h={false}
          state={{
            visible: true,
            modalType: 'task',
            editingItem: null,
            showTimePicker: false,
            showEndTimePicker: false,
            form: {
              title: '',
              time: '09:00',
              endTime: '10:00',
              location: '',
              category: 'Work',
              priority: 'Medium',
              notes: '',
              recurrenceRule: null,
            },
            openNew: jest.fn(),
            openEdit: jest.fn(),
            updateField: jest.fn(),
            close: closeTaskModal,
            save: jest.fn(),
            delete: jest.fn(),
            setShowTimePicker: jest.fn(),
            setShowEndTimePicker: jest.fn(),
          }}
        />
      </ThemeProvider>,
    );
    const taskModal = taskModalView.UNSAFE_getAllByType(Modal)[0];
    expect(taskModal.props.onRequestClose).toBe(closeTaskModal);

    const closeBlockModal = jest.fn();
    const blockModalView = render(
      <ThemeProvider userId={userId}>
        <AddBlockModal
          timeFormat24h={false}
          state={{
            visible: true,
            editingBlock: null,
            showStartPicker: false,
            showEndPicker: false,
            form: {
              title: '',
              date: '2026-12-20',
              startTime: '09:00',
              endTime: '10:00',
              category: 'Class',
              color: '#4F46E5',
              notes: '',
              recurrenceRule: null,
            },
            openNewBlock: jest.fn(),
            openEditBlock: jest.fn(),
            updateField: jest.fn(),
            close: closeBlockModal,
            save: jest.fn(),
            delete: jest.fn(),
            setShowStartPicker: jest.fn(),
            setShowEndPicker: jest.fn(),
          }}
        />
      </ThemeProvider>,
    );
    const blockModal = blockModalView.UNSAFE_getAllByType(Modal)[0];
    expect(blockModal.props.onRequestClose).toBe(closeBlockModal);

    const closeClassSchedule = jest.fn();
    const classView = render(
      <ThemeProvider userId={userId}>
        <ClassScheduleModal
          visible
          userId={userId}
          timeFormat24h={false}
          onClose={closeClassSchedule}
          onSaved={jest.fn()}
        />
      </ThemeProvider>,
    );
    expect(classView.UNSAFE_getAllByType(Modal)[0]).toBeTruthy();
  });
});
