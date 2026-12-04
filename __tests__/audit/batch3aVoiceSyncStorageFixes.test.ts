/**
 * Batch 3A regression tests:
 * - Mute toggled while transport is opening reconciles with native once connected
 * - VoiceConversationController.clearFailure() resets terminal failed snapshot to idle
 * - Presentation Mode isolates quickChat.history.v1 & advances session generation
 * - Clear All Data clears quickChat.history.v1; guest upgrade migrates it
 * - chatStore.addGeneralMessage falls back when pinned session was deleted
 */
import {
  db,
  initDatabase,
  chatStore,
  localSettingsStore,
  enterPresentationSandbox,
  exitPresentationSandbox,
  isPresentationManagedSettingKey,
  guestMigration,
} from '../../src/storage';
import {
  authorizeDataReset,
  resetPersonalData,
} from '../../src/storage/accountDataReset';
import {GUEST_USER_ID} from '../../src/constants';
import {getSessionGeneration} from '../../src/storage/sessionEpoch';
import {VoiceConversationController} from '../../src/cloud/voiceConversation/controller';
import type {VoiceConversationDeps} from '../../src/cloud/voiceConversation/controller';
import type {
  VoiceConversationApi,
  VoiceSessionGrant,
  VoiceTransport,
} from '../../src/cloud/voiceConversation/types';

const makeGrant = (
  over: Partial<VoiceSessionGrant> = {},
): VoiceSessionGrant => ({
  sessionId: '11111111-2222-3333-4444-555555555555',
  signedUrl: 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a',
  grant: 'grant-1',
  voiceId: 'v1',
  expiresAt: '2026-12-31T00:05:00Z',
  maxDurationSeconds: 300,
  maxTurns: 30,
  ...over,
});

const makeDeps = (
  overrides: {
    isOnline?: () => Promise<boolean>;
    transportStart?: VoiceTransport['start'];
    setMuted?: VoiceTransport['setMuted'];
  } = {},
): {
  deps: VoiceConversationDeps;
  setMuted: jest.Mock<Promise<boolean>, [string, boolean]>;
} => {
  const setMuted = (overrides.setMuted ??
    jest.fn(() => Promise.resolve(true))) as jest.Mock<
    Promise<boolean>,
    [string, boolean]
  >;
  const api: VoiceConversationApi = {
    capabilities: jest.fn(async () => ({
      ok: true as const,
      data: {enabled: true, maxDurationSeconds: 300, maxTurns: 30},
    })),
    createSession: jest.fn(async () => ({
      ok: true as const,
      data: makeGrant(),
    })),
    connected: jest.fn(async () => null),
    end: jest.fn(async () => null),
    status: jest.fn(async () => ({
      ok: true as const,
      data: {status: 'active', lastErrorCode: null, lastErrorMessage: null},
    })),
  };
  const transport: VoiceTransport = {
    available: () => true,
    start: overrides.transportStart ?? jest.fn(async () => undefined),
    end: jest.fn(async () => true),
    setMuted,
    stopResponse: jest.fn(async () => true),
    sendMessage: jest.fn(async () => true),
    subscribe: jest.fn(() => () => undefined),
  };
  const deps: VoiceConversationDeps = {
    gates: {
      isGuest: () => false,
      isSignedInOwner: () => true,
      isOnlineMode: () => true,
      isOnline: overrides.isOnline ?? (async () => true),
      hasConsent: () => true,
      ensureMicPermission: async () => true,
    },
    getVoice: () => ({id: 'v1', name: 'Test Voice'}),
    useHandbook: () => true,
    api,
    transport,
    persistence: {
      userTurn: () => undefined,
      assistantTurn: () => undefined,
    },
    newRequestId: () => 'req-b3a',
  };
  return {deps, setMuted};
};

describe('Batch 3A voice mute, sync, presentation, and chat storage fixes', () => {
  const userId = 'student-batch3a';

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM messages');
    db.executeSync('DELETE FROM chat_sessions');
    db.executeSync('DELETE FROM local_settings');
    db.executeSync('DELETE FROM active_session');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Batch3A Student',
        'b3a@ustp.edu.ph',
        'student',
        0,
        0,
        0,
        0,
        now,
        now,
      ],
    );
    db.executeSync(
      `INSERT INTO active_session (user_id, created_at, updated_at) VALUES (?, ?, ?)`,
      [userId, now, now],
    );
  });

  test('toggling mute while transport.start is in flight reconciles mute with native on connect', async () => {
    let resolveStart: (() => void) | undefined;
    const {deps, setMuted} = makeDeps({
      transportStart: jest.fn(
        () =>
          new Promise<void>(resolve => {
            resolveStart = resolve;
          }),
      ),
    });

    const controller = new VoiceConversationController(deps);

    const startPromise = controller.start();
    for (let i = 0; i < 20 && !resolveStart; i += 1) {
      await Promise.resolve();
    }
    expect(resolveStart).toBeDefined();

    // User taps Mute while transportOpening === true
    await controller.setMuted(true);
    expect(controller.getSnapshot().muted).toBe(true);
    expect(setMuted).not.toHaveBeenCalled();

    // Native transport finishes opening -> controller must immediately mute native
    resolveStart?.();
    await startPromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(setMuted).toHaveBeenCalledWith(expect.any(String), true);
    expect(controller.getSnapshot().muted).toBe(true);
    expect(controller.getSnapshot().micCapturing).toBe(false);

    controller.dispose();
  });

  test('clearFailure resets terminal failed snapshot to idle', async () => {
    const {deps} = makeDeps({
      isOnline: async () => false,
    });
    const controller = new VoiceConversationController(deps);

    await controller.start();
    expect(controller.getSnapshot().phase).toBe('failed');
    controller.clearFailure();
    expect(controller.getSnapshot().phase).toBe('idle');
    expect(controller.getSnapshot().failure).toBeNull();
    controller.dispose();
  });

  test('Presentation Mode manages quickChat.history.v1 and advances session generation on enter/exit', () => {
    expect(isPresentationManagedSettingKey('quickChat.history.v1')).toBe(true);
    localSettingsStore.set(
      userId,
      'quickChat.history.v1',
      JSON.stringify([
        {id: 'q1', title: 'Private', preview: 'hi', messages: []},
      ]),
    );
    const genBefore = getSessionGeneration();
    const entered = enterPresentationSandbox(userId);
    expect(entered.entered).toBe(true);
    expect(getSessionGeneration()).toBeGreaterThan(genBefore);
    expect(
      localSettingsStore.get(userId, 'quickChat.history.v1', null),
    ).toBeNull();

    const genMid = getSessionGeneration();
    const exited = exitPresentationSandbox(userId);
    expect(exited.restored).toBe(true);
    expect(getSessionGeneration()).toBeGreaterThan(genMid);
    expect(
      localSettingsStore.get(userId, 'quickChat.history.v1', null),
    ).toContain('Private');
  });

  test('Clear All Data clears quickChat.history.v1', () => {
    localSettingsStore.set(
      userId,
      'quickChat.history.v1',
      JSON.stringify([{id: 'q2', title: 'Temp', preview: 'p', messages: []}]),
    );
    const authority = authorizeDataReset(userId);
    expect(authority).not.toBeNull();
    const outcome = resetPersonalData(authority);
    expect(outcome.admitted).toBe(true);
    expect(
      localSettingsStore.get(userId, 'quickChat.history.v1', null),
    ).toBeNull();
  });

  test('guest upgrade migrates quickChat.history.v1 to cloud account', async () => {
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [GUEST_USER_ID, 'Guest', null, 'student', 0, 0, 0, 0, now, now],
    );
    localSettingsStore.set(
      GUEST_USER_ID,
      'quickChat.history.v1',
      JSON.stringify([
        {id: 'gq1', title: 'Guest Quick', preview: 'hi', messages: []},
      ]),
    );

    await guestMigration.linkGuestToCloudAccount(userId, 'b3a@ustp.edu.ph');

    expect(
      localSettingsStore.get(userId, 'quickChat.history.v1', null),
    ).toContain('Guest Quick');
    expect(
      localSettingsStore.get(GUEST_USER_ID, 'quickChat.history.v1', null),
    ).toBeNull();
  });

  test('chatStore.addGeneralMessage falls back to current session if preferredSessionId was deleted', () => {
    const first = chatStore.startNewChat(userId, 'general');
    chatStore.addMessage(userId, 'user', 'Hello', null, null, first);
    const deleted = chatStore.startNewChat(userId, 'general');
    chatStore.addMessage(userId, 'user', 'Temp chat', null, null, deleted);
    chatStore.deleteSession(userId, deleted);

    const saved = chatStore.addGeneralMessage(
      userId,
      'assistant',
      'Recovered call turn',
      {localReply: true},
      deleted,
    );
    expect(saved).not.toBeNull();
    expect(saved?.content).toBe('Recovered call turn');
    expect(saved?.sessionId).not.toBe(deleted);
  });
});
