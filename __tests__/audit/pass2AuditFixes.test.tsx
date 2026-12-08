/**
 * Pass 2 bug audit regression tests:
 * - editReviewedCommand: reminder snooze targeting & 120m cap, alarm label clear,
 *   task category/notes preservation + clear, duplicate-title targetId disambiguation
 * - multiActionService: single-digit time entry ("3:00 PM") & explicit endTime clear
 * - quickChatTargetFor: alarm entityId propagation
 * - chatSyncStore: reviewResolution.entityType/entityId preservation across remote sync
 * - VoiceConversationController: muteDirty preserved across soft-reconnect retries,
 *   post-connect mute failure rollback
 * - GwaSkill: stepUstpGrade skips invalid 3.25..4.75 values
 * - userStore: Remember Me encrypts passwords and migrates legacy plaintext rows
 * - useTimeBlockModal: rejects zero-duration time blocks
 * - updateService: manual check recovers from stuck installing flag
 */
import React from 'react';
import {Alert} from 'react-native';
import {act, render} from '@testing-library/react-native';
import {
  alarmsStore,
  db,
  initDatabase,
  remindersStore,
  tasksStore,
  timeBlocksStore,
  userStore,
} from '../../src/storage';
import {
  confirmReviewedCommand,
  editReviewedCommand,
  prepareReviewedCommand,
} from '../../src/ai/nlu/commandReview';
import {reviseMultiItem} from '../../src/ai/voiceActions/multiActionService';
import {quickChatTargetFor} from '../../src/ui/quickChat/quickChatTargets';
import {chatSyncStore} from '../../src/storage/chatSyncStore';
import {VoiceConversationController} from '../../src/cloud/voiceConversation/controller';
import type {VoiceConversationDeps} from '../../src/cloud/voiceConversation/controller';
import type {
  ConversationClock,
  TransportEvent,
  VoiceSessionGrant,
} from '../../src/cloud/voiceConversation/types';
import {stepUstpGrade} from '../../src/ui/screens/skills/GwaSkill';
import {useTimeBlockModal} from '../../src/ui/screens/calendar/hooks/useTimeBlockModal';
import {createUpdateService} from '../../src/updates/updateService';
import {UPDATE_CONFIG} from '../../src/updates/updateConfig';
import type {
  InstallStatus,
  NativeUpdater,
  UpdaterInfo,
} from '../../src/updates/nativeUpdater';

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

describe('Pass 2 bug audit regression tests', () => {
  const userId = 'student-pass2';
  const refNow = new Date('2030-12-04T09:00:00');

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM alarms');
    db.executeSync('DELETE FROM reminders');
    db.executeSync('DELETE FROM tasks');
    db.executeSync('DELETE FROM time_blocks');
    db.executeSync('DELETE FROM messages');
    db.executeSync('DELETE FROM chat_sessions');
    db.executeSync('DELETE FROM remember_me');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Pass2 Student',
        'pass2@ustp.edu.ph',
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

  describe('commandReview inline edit fixes', () => {
    test('editing snooze targets the exact ringing reminder when multiple exist and allows up to 120m', async () => {
      const trigger1 = new Date('2026-12-04T09:00:00').toISOString();
      const trigger2 = new Date('2026-12-04T10:00:00').toISOString();
      remindersStore.insertReminder({
        id: 'rem-1',
        userId,
        task: 'Take vitamins',
        description: null,
        scheduledAt: trigger1,
        triggerAt: trigger1,
        status: 'pending',
        preCastAudioPath: null,
      });
      remindersStore.insertReminder({
        id: 'rem-2',
        userId,
        task: 'Submit lab report',
        description: null,
        scheduledAt: trigger2,
        triggerAt: trigger2,
        status: 'pending',
        preCastAudioPath: null,
      });

      const prep = prepareReviewedCommand(
        userId,
        {
          ...BASE_INTENT,
          intent: 'snooze',
          snoozeMinutes: 10,
        },
        {
          surface: 'voice',
          referenceDate: refNow,
          ringingCall: {reminderId: 'rem-1', generation: 1},
        },
      );
      expect(prep.status).toBe('proposal');
      if (prep.status !== 'proposal') return;

      const edited = editReviewedCommand(
        userId,
        prep.proposal.operationId,
        {snoozeMinutes: 90},
        refNow,
      );
      expect(edited.status).toBe('proposal');
      if (edited.status !== 'proposal') return;
      expect(edited.proposal.draftFields?.snoozeMinutes).toBe(90);

      // Over 120m cap is rejected as invalid
      const overCap = editReviewedCommand(
        userId,
        edited.proposal.operationId,
        {snoozeMinutes: 180},
        refNow,
      );
      expect(overCap.status).toBe('invalid');

      // Confirming the 90m edit snoozes rem-1 (not rem-2)
      const applied = await confirmReviewedCommand(
        userId,
        edited.proposal.operationId,
      );
      expect(applied.status).toBe('applied');
      if (applied.status === 'applied') {
        expect(applied.receipt.entityId).toBe('rem-1');
      }
    });

    test('editing update_alarm with empty label clears the alarm label', async () => {
      const alarm = alarmsStore.create(userId, {
        label: 'Morning Jog',
        hour: 6,
        minute: 30,
        repeatDays: 0,
        oneShotDate: '2030-12-05',
      });
      const prep = prepareReviewedCommand(
        userId,
        {
          ...BASE_INTENT,
          intent: 'update_alarm',
          targetTime: '06:30',
          time: '07:00',
        },
        {surface: 'chat', referenceDate: refNow},
      );
      expect(prep.status).toBe('proposal');
      if (prep.status !== 'proposal') return;

      const edited = editReviewedCommand(
        userId,
        prep.proposal.operationId,
        {title: ''},
        refNow,
      );
      expect(edited.status).toBe('proposal');
      if (edited.status !== 'proposal') return;

      const applied = await confirmReviewedCommand(
        userId,
        edited.proposal.operationId,
      );
      expect(applied.status).toBe('applied');
      const reloaded = alarmsStore
        .list(userId)
        .find(item => item.id === alarm.id);
      expect(reloaded?.label).toBe('');
      expect(reloaded?.hour).toBe(7);
      expect(reloaded?.minute).toBe(0);
    });

    test('editing update_task preserves existing category/notes, allows clearing notes, and disambiguates duplicate titles by targetId', async () => {
      tasksStore.insertTask({
        id: 'task-dup-1',
        userId,
        title: 'Study Physics',
        dueDate: '2030-12-06',
        dueTime: null,
        category: 'Learning',
        priority: 'Medium',
        isCompleted: false,
        notes: 'Chapters 1-3',
      });
      tasksStore.insertTask({
        id: 'task-dup-2',
        userId,
        title: 'Study Physics',
        dueDate: '2030-12-07',
        dueTime: null,
        category: 'Personal',
        priority: 'Medium',
        isCompleted: false,
        notes: 'Lab manual',
      });

      const prep = prepareReviewedCommand(
        userId,
        {
          ...BASE_INTENT,
          intent: 'update_task',
          title: 'Study Physics',
          date: '2030-12-08',
        },
        {surface: 'chat', referenceDate: refNow, targetId: 'task-dup-1'},
      );
      expect(prep.status).toBe('proposal');
      if (prep.status !== 'proposal') return;
      expect(prep.proposal.draftFields?.category).toBe('Learning');
      expect(prep.proposal.draftFields?.details).toBe('Chapters 1-3');

      const edited = editReviewedCommand(
        userId,
        prep.proposal.operationId,
        {details: ''},
        refNow,
      );
      expect(edited.status).toBe('proposal');
      if (edited.status !== 'proposal') return;

      const applied = await confirmReviewedCommand(
        userId,
        edited.proposal.operationId,
      );
      expect(applied.status).toBe('applied');
      const allTasks = tasksStore.getAllTasks(userId);
      const t1 = allTasks.find(t => t.id === 'task-dup-1');
      const t2 = allTasks.find(t => t.id === 'task-dup-2');
      expect(t1?.notes || '').toBe('');
      expect(t1?.category).toBe('Learning');
      expect(t1?.dueDate).toBe('2030-12-08');
      expect(t2?.notes).toBe('Lab manual');
    });
  });

  describe('multiActionService time & endTime editing', () => {
    test('preserves single-digit 3:00 during typing, converts 3:00 PM to 15:00, and lets user clear endTime', () => {
      const batch: Parameters<typeof reviseMultiItem>[0] = {
        id: 'batch-1',
        sessionId: 'sess-1',
        ownerId: userId,
        revision: 1,
        status: 'draft',
        items: [
          {
            id: 'item-1',
            kind: 'event',
            title: 'Study Group',
            date: '2026-12-05',
            time: '14:00',
            endTime: '15:00',
            status: 'draft',
          },
        ],
      };
      const typing = reviseMultiItem(batch, 'item-1', {time: '3:00'});
      expect(typing.items[0].time).toBe('3:00');

      const withPm = reviseMultiItem(typing, 'item-1', {time: '3:00 PM'});
      expect(withPm.items[0].time).toBe('15:00');

      const clearedEnd = reviseMultiItem(withPm, 'item-1', {
        endTime: undefined,
      });
      expect(clearedEnd.items[0].endTime).toBeUndefined();
    });
  });

  describe('Quick Chat alarm target & chatSyncStore metadata preservation', () => {
    test('quickChatTargetFor alarm includes entityId and openEditor', () => {
      const target = quickChatTargetFor(
        userId,
        {entityType: 'alarm', entityId: 'alarm-42'},
        true,
      );
      expect(target).toEqual({
        ownerId: userId,
        screen: 'notes',
        notesTab: 'alarms',
        entityId: 'alarm-42',
        openEditor: true,
      });
    });

    test('chatSyncStore.applyRemoteMessage preserves local reviewResolution entityType and entityId', () => {
      const now = new Date().toISOString();
      const later = new Date(Date.now() + 5_000).toISOString();
      const sessionId = `new_${userId}_1`;
      const messageId = 'msg-sync-1';

      db.executeSync(
        'INSERT INTO chat_sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [sessionId, userId, 'Sync Test', now, now],
      );
      db.executeSync(
        `INSERT INTO messages (id, session_id, sender, content, metadata_json, seq, created_at, updated_at)
         VALUES (?, ?, 'assistant', 'Saved your task.', ?, 1, ?, ?)`,
        [
          messageId,
          sessionId,
          JSON.stringify({
            reviewResolution: {
              operationId: 'op-1',
              intent: 'create_task',
              status: 'applied',
              title: 'Read Chapter 4',
              entityType: 'task',
              entityId: 'task-99',
            },
          }),
          now,
          now,
        ],
      );

      chatSyncStore.applyRemoteMessage(
        db,
        userId,
        messageId,
        {
          session_id: '1',
          sender: 'assistant',
          content: 'Saved your task.',
          review_resolution: {
            operation_id: 'op-1',
            intent: 'create_task',
            status: 'applied',
            title: 'Read Chapter 4',
          },
          created_at: now,
        },
        later,
      );

      const row = db.executeSync(
        'SELECT metadata_json FROM messages WHERE id = ?',
        [messageId],
      ).rows[0] as {metadata_json: string};
      const parsed = JSON.parse(row.metadata_json);
      expect(parsed.reviewResolution.entityType).toBe('task');
      expect(parsed.reviewResolution.entityId).toBe('task-99');
    });
  });

  describe('VoiceConversationController mute reconciliation', () => {
    const makeGrant = (): VoiceSessionGrant => ({
      sessionId: '11111111-2222-3333-4444-555555555555',
      signedUrl: 'wss://example.test/convai',
      grant: 'grant-1',
      voiceId: 'voice-1',
      expiresAt: '2026-12-04T12:00:00Z',
      maxDurationSeconds: 300,
      maxTurns: 30,
    });

    test('mute toggled during failed soft-reconnect attempt #1 is applied on attempt #2 and post-connect failure rolls back', async () => {
      const clock = fakeClock();
      const listeners = new Map<string, (event: TransportEvent) => void>();
      const emit = (event: TransportEvent) => {
        for (const fn of [...listeners.values()]) fn(event);
      };
      const muteCalls: boolean[] = [];
      let failNextMute = false;
      let startCount = 0;

      let reconnectCount = 0;
      let finishReconnect1!: () => void;
      const reconnect1Gate = new Promise<void>(resolve => {
        finishReconnect1 = resolve;
      });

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
          createSession: async () => ({ok: true as const, data: makeGrant()}),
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
          start: async () => {
            startCount += 1;
          },
          detach: async () => true,
          reconnect: async () => {
            reconnectCount += 1;
            if (reconnectCount === 1) {
              await reconnect1Gate;
              throw new Error('transient reconnect failure');
            }
          },
          end: async () => true,
          setMuted: async (_key, muted) => {
            muteCalls.push(muted);
            return !failNextMute;
          },
          stopResponse: async () => true,
          sendMessage: async () => true,
        },
        persistence: {
          userTurn: () => {},
          assistantTurn: () => {},
        },
        onFinalUserText: () => {},
        log: () => {},
        newRequestId: () => 'req-pass2',
      };

      const controller = new VoiceConversationController(deps);

      await controller.start();
      emit({kind: 'open'});
      await flush();
      expect(controller.getSnapshot().phase).toBe('listening');
      expect(startCount).toBe(1);

      // Network loss -> triggers soft reconnect attempt #1 (held open in transportOpening)
      controller.networkChanged(false);
      clock.advance(5_000);
      await flush();
      controller.networkChanged(true);
      clock.advance(5_000);
      await flush();
      expect(reconnectCount).toBe(1);

      // User mutes while soft reconnect attempt #1 is opening
      await controller.setMuted(true);
      expect(controller.getSnapshot().muted).toBe(true);
      expect(muteCalls).toEqual([]);

      // Attempt #1 fails -> attempt #2 starts and connects (must still apply muteDirty=true!)
      finishReconnect1();
      await flush();
      clock.advance(10_000);
      await flush();
      expect(reconnectCount).toBe(2);

      emit({kind: 'open'});
      await flush();
      expect(muteCalls).toContain(true);

      // Post-connect native setMuted failure rolls back UI snapshot.muted
      failNextMute = true;
      await controller.setMuted(false);
      await flush();
      expect(controller.getSnapshot().muted).toBe(true);

      await controller.end();
    });
  });

  describe('GWA grade stepping, Remember Me encryption, TimeBlock zero-duration & Updater', () => {
    test('stepUstpGrade steps strictly along USTP scale and skips 3.25..4.75', () => {
      expect(stepUstpGrade(null, 0.25)).toBe(1.0);
      expect(stepUstpGrade(2.75, 0.25)).toBe(3.0);
      expect(stepUstpGrade(3.0, 0.25)).toBe(4.0);
      expect(stepUstpGrade(4.0, 0.25)).toBe(5.0);
      expect(stepUstpGrade(5.0, 0.25)).toBe(5.0);
      expect(stepUstpGrade(5.0, -0.25)).toBe(4.0);
      expect(stepUstpGrade(4.0, -0.25)).toBe(3.0);
      expect(stepUstpGrade(3.0, -0.25)).toBe(2.75);
      expect(stepUstpGrade(1.0, -0.25)).toBe(1.0);
    });

    test('userStore Remember Me never stores plaintext and migrates legacy plaintext rows', async () => {
      userStore.setRememberMe(true, 'sync@ustp.edu.ph', 'ShouldNeverPersist');
      const syncRow = db.executeSync(
        'SELECT password FROM remember_me WHERE id = 1',
      ).rows[0] as {password: string | null};
      expect(syncRow.password).toBeNull();

      // Simulate legacy plaintext row from older app versions
      const now = new Date().toISOString();
      db.executeSync(
        'INSERT OR REPLACE INTO remember_me (id, enabled, email, password, updated_at) VALUES (1, 1, ?, ?, ?)',
        ['legacy@ustp.edu.ph', 'LegacyPlain123', now],
      );
      const migrated = await userStore.getRememberMeDecrypted();
      expect(migrated.enabled).toBe(true);
      expect(migrated.email).toBe('legacy@ustp.edu.ph');
      expect(migrated.password).toBe('LegacyPlain123');

      const afterRow = db.executeSync(
        'SELECT password FROM remember_me WHERE id = 1',
      ).rows[0] as {password: string | null};
      expect(afterRow.password).toMatch(/^ks_v1:/);
      expect(afterRow.password).not.toBe('LegacyPlain123');
    });

    test('useTimeBlockModal rejects zero-duration time blocks', () => {
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      let hookApi!: ReturnType<typeof useTimeBlockModal>;
      const Harness = () => {
        hookApi = useTimeBlockModal({
          userId,
          selectedDate: refNow,
          onSaved: jest.fn(),
          onRefresh: jest.fn(),
        });
        return null;
      };
      render(<Harness />);

      act(() => {
        hookApi.updateField('title', 'Zero Block');
        hookApi.updateField('startTime', '09:00');
        hookApi.updateField('endTime', '09:00');
      });
      act(() => {
        hookApi.save();
      });
      expect(alertSpy).toHaveBeenCalledWith(
        'Invalid Time Range',
        'End time must be after start time.',
      );
      expect(timeBlocksStore.getAll(userId)).toHaveLength(0);

      alertSpy.mockClear();
      act(() => {
        hookApi.updateField('startTime', '00:00');
        hookApi.updateField('endTime', '00:00');
      });
      act(() => {
        hookApi.save();
      });
      expect(alertSpy).toHaveBeenCalledWith(
        'Invalid Time Range',
        'End time must be after start time.',
      );
      alertSpy.mockRestore();
    });

    test('updateService manual check recovers when native installer left installing=true', async () => {
      const SIGNER = 'a'.repeat(64);
      const installListeners: Array<(status: InstallStatus) => void> = [];
      const info: UpdaterInfo = {
        nativeVersionCode: 107,
        nativeVersionName: '1.0.11',
        isDebug: false,
        updatesEnabled: true,
        runningVersion: null,
        pendingVersion: null,
        rejectedVersions: [],
        signerSha256: [SIGNER],
        supportedAbis: ['arm64-v8a'],
      };
      const manifestBody = JSON.stringify({
        schema: 1,
        product: 'com.lafina.capstone',
        version: '1.0.12',
        platform: 'android',
        nativeVersionCode: 108,
        file: 'lafina-android-bundle-1.0.12.zip',
        size: 100,
        sha256: 'c'.repeat(64),
        signedAt: '2026-12-04T00:00:00.000Z',
        apk: {
          versionCode: 108,
          file: 'LAFINA-v1.0.12-arm64-v8a.apk',
          size: 1024,
          sha256: 'd'.repeat(64),
          abis: ['arm64-v8a'],
          signerSha256: SIGNER,
        },
      });
      const signedManifest = JSON.stringify({
        payload: Buffer.from(manifestBody, 'utf8').toString('base64'),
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
        restart: jest.fn(async () => true),
        markLaunchSuccessful: jest.fn(async () => true),
        onProgress: jest.fn(() => ({remove: jest.fn()})),
        onInstallStatus: jest.fn(cb => {
          installListeners.push(cb);
          return {remove: jest.fn()};
        }),
      };
      const fetchMock = jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => signedManifest,
        json: async () => JSON.parse(signedManifest),
      })) as unknown as typeof fetch;

      const service = createUpdateService({
        native,
        fetchImpl: fetchMock,
        config: {
          ...UPDATE_CONFIG,
          publicKey: 'Z29vZA==',
        },
      });

      const found = await service.check({quiet: false});
      expect(found.phase).toBe('available');
      expect(found.kind).toBe('apk');
      await service.download();
      expect(service.getState().phase).toBe('ready');

      // Simulate native package installer entering confirming and never sending cancel/fail
      installListeners.forEach(cb => cb({status: 'confirming', message: null}));
      expect(service.getState().installing).toBe(true);

      // Quiet check keeps waiting, manual check clears stale installing flag
      const quietRes = await service.check({quiet: true});
      expect(quietRes.installing).toBe(true);

      const manualRes = await service.check({quiet: false});
      expect(manualRes.installing).toBe(false);
    });
  });
});
