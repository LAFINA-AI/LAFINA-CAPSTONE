/**
 * Regression tests for Call LAFINA & Reminder Call agent audit fixes:
 * - "remove ALL of my overdue items" -> bulk overdue task + standalone reminder deletion
 * - Query vs mutation disambiguation ("what's overdue?" stays read-only)
 * - shouldUseOnlineIntentExtraction skips DeepSeek when bulkScope is already extracted
 * - Bulk complete/reschedule overdue tasks, bulk alarm delete/toggle, and Taglish mutations
 * - Turn policy destructive confirm/cancel and grouped confirm ("save them all")
 * - localVoiceData reminders kind, overdue filter, and student voice context
 * - Online Call LAFINA VoiceConversationPanel tool/delete/multi-turn/card/compound guards
 * - Reminder Call: ringingReminderChange, callCommand, callDispatcher ghost/echo/snooze-limit,
 *   and IncomingCallScreen delete-ringing, linked-task done, editable card revision, & multi-turn fallback
 */
import React from 'react';
import {
  AppState,
  DeviceEventEmitter,
  PermissionsAndroid,
} from 'react-native';
import {act, fireEvent, render, waitFor} from '@testing-library/react-native';
import {
  alarmsStore,
  db,
  initDatabase,
  localSettingsStore,
  remindersStore,
  tasksStore,
  userStore,
} from '../../src/storage';
import {notesStore} from '../../src/storage/notesStore';
import {chatOrchestrator} from '../../src/ai/chatOrchestrator';
import {
  confirmReviewedCommand,
  endReviewSession,
  latestPendingReview,
  prepareReviewedCommand,
} from '../../src/ai/nlu/commandReview';
import {
  formatLocalDate,
  parseIntentFastPath,
} from '../../src/ai/nlu/fastPathParser';
import {validateIntent} from '../../src/ai/nlu/types';
import {shouldUseOnlineIntentExtraction} from '../../src/ai/onlineIntentExtractor';
import {parseRingingReminderChange} from '../../src/ai/nlu/ringingReminderChange';
import * as speechCapture from '../../src/ai/native/speechCapture';
import {cloudClient} from '../../src/cloud/cloudClient';
import * as isGuestAccountModule from '../../src/cloud/entitlements';
import {
  defaultVoiceConversationDeps,
  VOICE_CONSENT_KEY,
  voiceConsent,
} from '../../src/cloud/voiceConversation';
import type {
  TransportEvent,
  VoiceTransport,
} from '../../src/cloud/voiceConversation';
import {
  buildStudentVoiceContext,
  readLocalVoiceData,
} from '../../src/cloud/voiceConversation/localVoiceData';
import {
  hasDraftApproval,
  isDraftCancel,
} from '../../src/cloud/voiceConversation/turnPolicy';
import * as scheduler from '../../src/scheduler';
import {detectCallKeyword} from '../../src/scheduler/callCommand';
import {
  answerCall as realAnswerCall,
  disconnectCall as realDisconnectCall,
} from '../../src/scheduler/callDispatcher';
import * as reminderActions from '../../src/scheduler/reminderActions';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';
import {useCommandReview} from '../../src/ui/hooks/useCommandReview';
import {VoiceConversationPanel} from '../../src/ui/components/voice/VoiceConversationPanel';
import {IncomingCallScreen} from '../../src/ui/screens/IncomingCallScreen';

let mockOnlineProps: Record<string, unknown> | null = null;
const mockEndAndWait = jest.fn(async (): Promise<void> => undefined);
const mockSetMuted = jest.fn();
const mockStopResponse = jest.fn();
const mockSendText = jest.fn(async (_text: string): Promise<boolean> => true);
const mockSendContext = jest.fn(async (_text: string): Promise<boolean> => true);

jest.mock('../../src/scheduler', () => ({
  ...jest.requireActual('../../src/scheduler'),
  answerCall: jest.fn(),
  declineCall: jest.fn(),
  endAnsweredCall: jest.fn(),
  manualAcknowledgeCall: jest.fn(),
  manualSnoozeCall: jest.fn(),
  resumeOfflineCall: jest.fn(),
  prepareCallSpeech: jest.fn(),
}));

jest.mock('../../src/ui/components/call/OnlineReminderConversation', () => {
  const ReactModule = require('react');
  const {View} = require('react-native');
  return {
    OnlineReminderConversation: ReactModule.forwardRef(
      (props: Record<string, unknown>, ref: unknown) => {
        mockOnlineProps = props;
        ReactModule.useImperativeHandle(
          ref,
          () => ({
            endAndWait: mockEndAndWait,
            setMuted: mockSetMuted,
            stopResponse: mockStopResponse,
            sendText: mockSendText,
            sendContext: mockSendContext,
          }),
          [],
        );
        return ReactModule.createElement(View, {
          testID: 'online-reminder-conversation',
        });
      },
    ),
  };
});

jest.mock('../../src/cloud/speechService', () => ({
  createCallSpeechProvider: () => ({
    speakText: jest.fn(async () => ({source: 'native_tts'})),
    stopSpeech: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  }),
}));

const SESSION_ID = '22222222-3333-4444-5555-666666666666';
const originalAppState = AppState.currentState;
let serial = 0;
let activeUser: string | null = null;

const createStudent = (label: string): string => {
  serial += 1;
  const id = `callagent-${label}-${serial}`;
  const now = new Date().toISOString();
  db.executeSync(
    `INSERT OR IGNORE INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
     VALUES (?, ?, ?, 'student', 0, 0, 0, 0, ?, ?)`,
    [id, id, `${id}@example.invalid`, now, now],
  );
  return id;
};

const signInStudent = (userId: string) => {
  activeUser = userId;
  jest.spyOn(userStore, 'getActiveSessionToken').mockImplementation(() => ({
    userId: activeUser,
    accessToken: 'synthetic-token',
    refreshToken: null,
  }));
  localSettingsStore.set(userId, 'chat.onlineMode', 'true');
  localSettingsStore.set(userId, VOICE_CONSENT_KEY, 'true');
  localSettingsStore.set(
    userId,
    'voiceConversation.directDataConsent.v1',
    'true',
  );
};

const fakeVoiceServer = () => {
  jest.spyOn(cloudClient, 'request').mockImplementation(async (path: string) => {
    if (path === '/v1/ai/voice/capabilities') {
      return {
        status: 'success',
        data: {
          enabled: true,
          maxDurationSeconds: 300,
          maxTurns: 30,
          detail: null,
        },
      } as never;
    }
    if (path === '/v1/ai/voice/sessions') {
      return {
        status: 'success',
        data: {
          sessionId: SESSION_ID,
          signedUrl:
            'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a&conversation_signature=s',
          grant: 'synthetic-grant',
          voiceId: 'default_voice',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          maxDurationSeconds: 300,
          maxTurns: 30,
        },
      } as never;
    }
    if (path.startsWith(`/v1/ai/voice/sessions/${SESSION_ID}`)) {
      return {
        status: 'success',
        data: {status: 'active', lastErrorCode: null, lastErrorMessage: null},
      } as never;
    }
    return {
      status: 'error',
      error: {code: 'offline', message: 'n/a'},
    } as never;
  });
};

const fakeTransport = () => {
  let listener: ((event: TransportEvent) => void) | null = null;
  const calls = {start: 0, sent: [] as string[]};
  const transport: VoiceTransport = {
    available: () => true,
    start: async () => {
      calls.start += 1;
    },
    setMuted: async () => true,
    stopResponse: async () => true,
    sendMessage: async (_key, payload) => {
      calls.sent.push(payload);
      return true;
    },
    end: async () => true,
    subscribe: (_key, fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  const message = (payload: object) =>
    act(() => {
      listener?.({kind: 'message', data: JSON.stringify(payload)});
    });
  return {transport, calls, message};
};

let eventSeq = 9000;
const said = (text: string) => ({
  type: 'user_transcript',
  user_transcription_event: {user_transcript: text, event_id: ++eventSeq},
});
const toolCall = (name: string, id: string, parameters: object) => ({
  type: 'client_tool_call',
  client_tool_call: {tool_name: name, tool_call_id: id, parameters},
});
const toolResult = (sent: string[], id: string): string | null => {
  for (const frame of sent) {
    const parsed = JSON.parse(frame) as {
      type?: string;
      tool_call_id?: string;
      result?: string;
    };
    if (parsed.type === 'client_tool_result' && parsed.tool_call_id === id) {
      return parsed.result ?? '';
    }
  }
  return null;
};

const PanelHost: React.FC<{userId: string; transport: VoiceTransport}> = ({
  userId,
  transport,
}) => {
  const review = useCommandReview(userId, 'voice');
  return (
    <VoiceConversationPanel
      userId={userId}
      review={review}
      onBack={() => undefined}
      deps={id => ({
        ...defaultVoiceConversationDeps(id),
        transport,
        log: () => undefined,
      })}
    />
  );
};

const startVoiceCall = async (label: string) => {
  const userId = createStudent(label);
  signInStudent(userId);
  fakeVoiceServer();
  const fake = fakeTransport();
  const utils = render(
    <ThemeProvider userId={userId}>
      <PanelHost userId={userId} transport={fake.transport} />
    </ThemeProvider>,
  );
  fireEvent.press(utils.getByTestId('voice-conversation-start'));
  await waitFor(() => expect(fake.calls.start).toBe(1));
  return {userId, utils, ...fake};
};

const localOffsetDate = (daysOffset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  return formatLocalDate(d);
};

beforeAll(async () => {
  await initDatabase();
});

beforeEach(() => {
  mockOnlineProps = null;
  Object.assign(AppState, {currentState: 'active'});
  jest
    .spyOn(PermissionsAndroid, 'request')
    .mockResolvedValue(PermissionsAndroid.RESULTS.GRANTED);
  jest.spyOn(isGuestAccountModule, 'isGuestAccount').mockReturnValue(false);
  (scheduler.answerCall as jest.Mock).mockReset().mockResolvedValue(true);
  (scheduler.declineCall as jest.Mock).mockReset().mockResolvedValue(undefined);
  (scheduler.endAnsweredCall as jest.Mock)
    .mockReset()
    .mockResolvedValue(undefined);
  (scheduler.manualAcknowledgeCall as jest.Mock)
    .mockReset()
    .mockResolvedValue(undefined);
  (scheduler.manualSnoozeCall as jest.Mock)
    .mockReset()
    .mockResolvedValue(undefined);
  (scheduler.resumeOfflineCall as jest.Mock).mockReset().mockReturnValue(true);
  (scheduler.prepareCallSpeech as jest.Mock)
    .mockReset()
    .mockResolvedValue(undefined);
  mockEndAndWait.mockClear();
  mockSetMuted.mockClear();
  mockStopResponse.mockClear();
  mockSendText.mockClear();
  mockSendContext.mockClear();
});

afterEach(() => {
  if (activeUser) {
    endReviewSession();
  }
  activeUser = null;
  Object.assign(AppState, {currentState: originalAppState});
  jest.restoreAllMocks();
});

describe('NLU, bulk scopes, alarms, Taglish & online extraction guard', () => {
  it('removes ALL overdue tasks and standalone overdue reminders without double-deleting linked reminders, preserving upcoming items', () => {
    const userId = createStudent('overdue-remove');
    activeUser = userId;
    const pastDate = localOffsetDate(-2);
    const futureDate = localOffsetDate(2);
    const pastIso = new Date(Date.now() - 86_400_000).toISOString();
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();

    tasksStore.insertTask({
      id: 't-over-1',
      userId,
      title: 'Overdue Quiz',
      dueDate: pastDate,
      dueTime: '09:00',
      isCompleted: false,
      priority: 'High',
      category: 'Academic',
    });
    tasksStore.insertTask({
      id: 't-future-1',
      userId,
      title: 'Future Exam',
      dueDate: futureDate,
      dueTime: '14:00',
      isCompleted: false,
      priority: 'Medium',
      category: 'Academic',
    });
    // Linked reminder whose delivery job points to t-over-1
    remindersStore.insertReminder({
      id: 'r-linked',
      userId,
      task: 'Overdue Quiz',
      description: null,
      scheduledAt: pastIso,
      triggerAt: pastIso,
      status: 'pending',
      preCastAudioPath: null,
    });
    db.executeSync(
      `UPDATE reminder_delivery_jobs SET source_type = 'task', source_id = ? WHERE reminder_id = ?`,
      ['t-over-1', 'r-linked'],
    );
    // Standalone overdue reminder & upcoming reminder
    remindersStore.insertReminder({
      id: 'r-standalone-over',
      userId,
      task: 'Standalone Late Reminder',
      description: null,
      scheduledAt: pastIso,
      triggerAt: pastIso,
      status: 'pending',
      preCastAudioPath: null,
    });
    remindersStore.insertReminder({
      id: 'r-upcoming',
      userId,
      task: 'Future Doctor Call',
      description: null,
      scheduledAt: futureIso,
      triggerAt: futureIso,
      status: 'pending',
      preCastAudioPath: null,
    });

    const parsed = parseIntentFastPath('remove ALL of my overdue items');
    const validated = validateIntent(parsed);
    expect(parsed.intent).toBe('delete_task');
    expect(parsed.bulkScope).toBe('overdue_items');
    expect(
      shouldUseOnlineIntentExtraction('remove ALL of my overdue items', validated),
    ).toBe(false);

    const prepared = prepareReviewedCommand(userId, validated, {
      surface: 'voice',
    });
    expect(prepared.status).toBe('proposal');
    if (prepared.status !== 'proposal') throw new Error('Expected proposal');
    expect(prepared.proposal.destructive).toBe(true);
    expect(prepared.proposal.heading).toMatch(/^Delete 2/);
    // Only t-over-1 + r-standalone-over should appear (no duplicate r-linked)
    expect(prepared.proposal.title).toContain('overdue items');
    expect(prepared.proposal.details.join(' ')).toContain('Overdue Quiz');
    expect(prepared.proposal.details.join(' ')).toContain('Standalone Late Reminder');
    expect(prepared.proposal.details.join(' ')).not.toContain('Future Exam');

    confirmReviewedCommand(userId, prepared.proposal.operationId);

    expect(tasksStore.getAllTasks(userId).map(t => t.id)).toEqual(['t-future-1']);
    expect(remindersStore.getAllReminders(userId).map(r => r.id)).toEqual(['r-upcoming']);
  });

  it('keeps "what\'s overdue?" as a read-only overdue schedule query', () => {
    const parsed = parseIntentFastPath("what's overdue?");
    expect(parsed.intent).toBe('query_schedule');
    expect(parsed.details).toBe('overdue');
  });

  it('supports bulk complete/reschedule overdue tasks, bulk alarm delete/toggle, and Taglish mutations', () => {
    const userId = createStudent('bulk-variants');
    activeUser = userId;
    const pastDate = localOffsetDate(-1);
    tasksStore.insertTask({
      id: 't-bulk-1',
      userId,
      title: 'Math Homework',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'Medium',
      category: 'Academic',
    });
    tasksStore.insertTask({
      id: 't-bulk-2',
      userId,
      title: 'Overdue Essay',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'Medium',
      category: 'Academic',
    });
    alarmsStore.create(userId, {hour: 6, minute: 30, label: 'Morning'});
    alarmsStore.create(userId, {hour: 7, minute: 0, label: 'Class'});

    const completeOverdue = parseIntentFastPath('mark all overdue tasks as done');
    expect(completeOverdue.intent).toBe('update_task');
    expect(completeOverdue.bulkScope).toBe('overdue_items');
    expect(completeOverdue.isCompleted).toBe(true);

    const moveOverdue = parseIntentFastPath('move all overdue tasks to tomorrow');
    expect(moveOverdue.intent).toBe('update_task');
    expect(moveOverdue.bulkScope).toBe('overdue_items');
    expect(moveOverdue.date).toBe(localOffsetDate(1));

    const toggleAlarms = parseIntentFastPath('turn off all alarms');
    expect(toggleAlarms.intent).toBe('toggle_alarm');
    expect(toggleAlarms.bulkScope).toBe('all_alarms');
    const togglePrepared = prepareReviewedCommand(
      userId,
      validateIntent(toggleAlarms),
      {surface: 'voice'},
    );
    expect(togglePrepared.status).toBe('proposal');
    if (togglePrepared.status === 'proposal') {
      confirmReviewedCommand(userId, togglePrepared.proposal.operationId);
    }
    expect(alarmsStore.list(userId).every(a => !a.enabled)).toBe(true);

    const deleteAlarms = parseIntentFastPath('delete all alarms');
    expect(deleteAlarms.intent).toBe('delete_alarm');
    expect(deleteAlarms.bulkScope).toBe('all_alarms');
    const delAlarmsPrepared = prepareReviewedCommand(
      userId,
      validateIntent(deleteAlarms),
      {surface: 'voice'},
    );
    expect(delAlarmsPrepared.status).toBe('proposal');
    if (delAlarmsPrepared.status === 'proposal') {
      confirmReviewedCommand(userId, delAlarmsPrepared.proposal.operationId);
    }
    expect(alarmsStore.list(userId)).toHaveLength(0);

    const taglishBulk = parseIntentFastPath('burahin lahat ng overdue');
    expect(taglishBulk.intent).toBe('delete_task');
    expect(taglishBulk.bulkScope).toBe('overdue_items');

    const taglishSingle = parseIntentFastPath('pa-remove ng math homework');
    expect(taglishSingle.intent).toBe('delete_task');
    expect(taglishSingle.targetTitle?.toLowerCase()).toContain('math homework');
  });
});

describe('Turn policy & localVoiceData', () => {
  it('recognizes destructive confirmations/cancellations and "save them all"', () => {
    expect(hasDraftApproval('yes, remove all of them', '', {destructive: true})).toBe(true);
    expect(hasDraftApproval('save them all', '')).toBe(true);
    expect(isDraftCancel("don't delete them", {destructive: true})).toBe(true);
  });

  it('reads reminders, overdue items, and builds enriched student voice context', () => {
    const userId = createStudent('voice-data');
    activeUser = userId;
    const pastIso = new Date(Date.now() - 3_600_000).toISOString();
    const pastDate = localOffsetDate(-1);
    tasksStore.insertTask({
      id: 't-overdue-vd',
      userId,
      title: 'Overdue Physics Sheet',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'High',
      category: 'Academic',
    });
    remindersStore.insertReminder({
      id: 'r-overdue-vd',
      userId,
      task: 'Pay Lab Fee',
      description: null,
      scheduledAt: pastIso,
      triggerAt: pastIso,
      status: 'pending',
      preCastAudioPath: null,
    });
    alarmsStore.create(userId, {hour: 6, minute: 0, label: 'Wake Up'});
    notesStore.insert({
      id: 'n-vd',
      userId,
      title: 'Lecture Notes',
      body: 'Chapter 3 formulas',
      isPinned: false,
      tags: [],
      category: 'Academic',
      isVoiceTranscribed: false,
    });

    const remJson = JSON.parse(readLocalVoiceData(userId, 'reminders', ''));
    expect(remJson.reminders.map((r: {title: string}) => r.title)).toContain('Pay Lab Fee');
    expect(remJson.reminders[0].overdue).toBe(true);

    const todosOverdue = JSON.parse(readLocalVoiceData(userId, 'todos', 'overdue'));
    expect(todosOverdue.todos.map((t: {title: string}) => t.title)).toContain(
      'Overdue Physics Sheet',
    );

    const calOverdue = JSON.parse(readLocalVoiceData(userId, 'calendar', 'overdue'));
    expect(calOverdue.tasks.map((t: {title: string}) => t.title)).toContain(
      'Overdue Physics Sheet',
    );
    expect(remJson.reminders[0].overdue).toBe(true);

    const ctx = buildStudentVoiceContext(userId);
    expect(ctx).toContain('Overdue tasks');
    expect(ctx).toContain('Active & Overdue Reminders:');
    expect(ctx).toContain('Saved Alarms:');
    expect(ctx).toContain('remove');
  });
});

describe('Online Call LAFINA VoiceConversationPanel tool & delete flows', () => {
  it('handles "remove ALL of my overdue items" -> prepares delete card -> confirms via "yes, remove all of them"', async () => {
    const call = await startVoiceCall('online-delete-all');
    const pastDate = localOffsetDate(-1);
    tasksStore.insertTask({
      id: 't-call-over',
      userId: call.userId,
      title: 'Overdue Bio Lab',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'High',
      category: 'Academic',
    });

    call.message(said('remove ALL of my overdue items'));
    call.message(
      toolCall('prepare_lafina_action', 'del-tool-1', {
        action: 'delete_task',
        title: 'Overdue Bio Lab',
      }),
    );

    const card = await call.utils.findByTestId('voice-conversation-review-card');
    expect(card).toHaveTextContent(/Overdue Bio Lab/);
    await waitFor(() =>
      expect(toolResult(call.calls.sent, 'del-tool-1')).toMatch(/Review card is now on screen/),
    );
    expect(tasksStore.getAllTasks(call.userId)).toHaveLength(1);

    call.message(said('yes, remove all of them'));
    await waitFor(() =>
      expect(tasksStore.getAllTasks(call.userId)).toHaveLength(0),
    );
    call.utils.unmount();
  });

  it('supports multi-turn suggested delete fallback and blocks stale delete turns from hijacking later requests', async () => {
    const call = await startVoiceCall('multiturn-stale');
    const futureDate = localOffsetDate(3);
    tasksStore.insertTask({
      id: 't-stale-1',
      userId: call.userId,
      title: 'Old Task',
      dueDate: futureDate,
      isCompleted: false,
      priority: 'Medium',
      category: 'Academic',
    });

    // Multi-turn suggestion: student asked a question, agent proposes delete via fields
    call.message(said('what tasks can I drop?'));
    call.message(
      toolCall('prepare_lafina_action', 'del-suggest', {
        request: 'delete Old Task',
      }),
    );
    await call.utils.findByTestId('voice-conversation-review-card');
    await waitFor(() =>
      expect(toolResult(call.calls.sent, 'del-suggest')).toMatch(/Review card is now on screen/),
    );

    // Cancel old card and send an unrelated read/talk turn; stale delete turn must NOT hijack next prepare_lafina_action
    call.message(said("don't delete it"));
    await waitFor(() =>
      expect(latestPendingReview(call.userId, 'voice')).toBeNull(),
    );
    call.message(said('how is my schedule looking?'));
    call.message(
      toolCall('prepare_lafina_action', 'no-hijack', {
        request: 'create task Read Chapter 4',
        action: 'create_task',
        title: 'Read Chapter 4',
      }),
    );
    const card2 = await call.utils.findByTestId('voice-conversation-review-card');
    expect(card2).toHaveTextContent(/Read Chapter 4/);
    call.utils.unmount();
  });

  it('does not redirect mixed non-create commands to multi-create batch, and handles confirm_draft on open batch', async () => {
    const call = await startVoiceCall('compound-batch');
    const pastDate = localOffsetDate(-1);
    tasksStore.insertTask({
      id: 't-comp-1',
      userId: call.userId,
      title: 'Quiz Review',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'Medium',
      category: 'Academic',
    });

    // Mixed non-create command should not fail into multi-create batch
    call.message(said('remove all overdue items and also check my tasks'));
    await waitFor(() =>
      expect(call.utils.queryByTestId('multi-action-card-scroll')).toBeNull(),
    );

    // Now prepare a real multi-item batch and test confirm_draft placeholder ID before student approves
    call.message(said('add a task Study Bio at 4pm and add a task Study Chem at 6pm'));
    call.message(
      toolCall('prepare_multi_action', 'prep-batch-1', {
        text: 'add a task Study Bio at 4pm and add a task Study Chem at 6pm',
      }),
    );
    await call.utils.findByTestId('multi-action-card-scroll');
    call.message(toolCall('confirm_draft', 'conf-batch-1', {cardId: 'current', revision: 1}));
    await waitFor(() =>
      expect(toolResult(call.calls.sent, 'conf-batch-1')).toMatch(/Not saved yet/),
    );
    call.utils.unmount();
  });
});

describe('Reminder Call: ringingReminderChange, callCommand, callDispatcher & IncomingCallScreen', () => {
  it('distinguishes snooze from new reminder with subject and parses duration phrases', () => {
    expect(parseRingingReminderChange('remind me in half an hour')).toEqual({
      kind: 'snooze',
      minutes: 30,
    });
    expect(parseRingingReminderChange('remind me in 20 minutes to call mom')).toBeNull();

    expect(detectCallKeyword('half an hour', {casual: true})).toEqual({
      intent: 'snooze',
      minutes: 30,
    });
    expect(detectCallKeyword('snooze for an hour and a half')).toEqual({
      intent: 'snooze',
      minutes: 90,
    });
    expect(detectCallKeyword('push back for 10 minutes')).toEqual({
      intent: 'snooze',
      minutes: 10,
    });
    expect(detectCallKeyword('cancel everything')).toBeNull();
  });

  it('callDispatcher filters low-VAD ghost/echo transcripts and keeps call connected on snooze-limit failure', async () => {
    const userId = createStudent('dispatcher');
    activeUser = userId;
    const dueIso = new Date().toISOString();
    remindersStore.insertReminder({
      id: 'r-disp-1',
      userId,
      task: 'Drink Water',
      description: null,
      scheduledAt: dueIso,
      triggerAt: dueIso,
      status: 'pending',
      preCastAudioPath: null,
    });

    let captureCount = 0;
    jest.spyOn(speechCapture, 'hasOfflineSpeechCapture').mockReturnValue(true);
    jest.spyOn(speechCapture, 'startOfflineSpeechCapture').mockImplementation(() => {
      captureCount += 1;
      const cid = `cap-${captureCount}`;
      if (captureCount === 1) {
        return {
          captureId: cid,
          cancel: jest.fn(async () => undefined),
          result: Promise.resolve({
            captureId: cid,
            transcript: 'Thanks for watching.',
            durationMs: 400,
            captureDurationMs: 400,
            inferenceDurationMs: 50,
            speechDetected: false,
            maxVadProbability: 0.1,
            cancelled: false,
          }),
        };
      }
      if (captureCount === 2) {
        return {
          captureId: cid,
          cancel: jest.fn(async () => undefined),
          result: Promise.resolve({
            captureId: cid,
            transcript: 'snooze for 10 minutes',
            durationMs: 900,
            captureDurationMs: 900,
            inferenceDurationMs: 60,
            speechDetected: true,
            maxVadProbability: 0.85,
            cancelled: false,
          }),
        };
      }
      return {
        captureId: cid,
        cancel: jest.fn(async () => undefined),
        result: new Promise(() => undefined),
      };
    });
    jest.spyOn(reminderActions, 'snoozeReminderAction').mockResolvedValue({
      ok: false,
      outcome: 'rejected',
      message: 'Reached the limit of 3 snoozes for this reminder.',
      triggerAt: null,
    });

    const states: Array<{state: string; text?: string}> = [];
    const sub = DeviceEventEmitter.addListener(
      'LAFINA_CALL_STATE_CHANGE',
      (ev: {state: string; text?: string}) => states.push(ev),
    );

    const fakeSpeechProvider = {
      speakText: jest.fn(async () => ({source: 'native_tts' as const})),
      stopSpeech: jest.fn(async () => undefined),
      dispose: jest.fn(async () => undefined),
    };
    const started = await realAnswerCall('r-disp-1', userId, true, fakeSpeechProvider);
    expect(started).toBe(true);

    await waitFor(() =>
      expect(
        states.some(
          s =>
            s.state === 'connected' &&
            /limit of 3 snoozes/i.test(s.text || ''),
        ),
      ).toBe(true),
    );
    expect(captureCount).toBeGreaterThanOrEqual(2);
    expect(states.some(s => s.state === 'ended')).toBe(false);

    sub.remove();
    realDisconnectCall();
  });

  it('IncomingCallScreen handles delete-this-reminder, linked-task completion, editable card revision, and multi-turn fallback', async () => {
    const userId = createStudent('incoming-agent');
    activeUser = userId;
    const dueIso = new Date().toISOString();
    const pastDate = localOffsetDate(-1);
    tasksStore.insertTask({
      id: 't-linked-call',
      userId,
      title: 'Finish Lab Report',
      dueDate: pastDate,
      isCompleted: false,
      priority: 'High',
      category: 'Academic',
    });
    remindersStore.insertReminder({
      id: 'rem-call-1',
      userId,
      task: 'Lab Ping',
      description: null,
      scheduledAt: dueIso,
      triggerAt: dueIso,
      status: 'pending',
      preCastAudioPath: null,
    });
    db.executeSync(
      `UPDATE reminder_delivery_jobs SET source_type = 'task', source_id = ? WHERE reminder_id = ?`,
      ['t-linked-call', 'rem-call-1'],
    );

    signInStudent(userId);
    fakeVoiceServer();
    jest.spyOn(voiceConsent, 'read').mockReturnValue(true);

    const screen = render(
      <ThemeProvider userId={userId}>
        <IncomingCallScreen
          visible
          reminderId="rem-call-1"
          task="Lab Ping"
          userId={userId}
          onClose={jest.fn()}
        />
      </ThemeProvider>,
    );

    fireEvent.press(screen.getByLabelText('Answer reminder call'));
    await waitFor(() =>
      expect(screen.queryByTestId('online-reminder-conversation')).not.toBeNull(),
    );

    const onSpokenTurn = mockOnlineProps?.onSpokenTurn as (text: string) => void;
    const onPlannerTool = mockOnlineProps?.onPlannerTool as (
      name: string,
      params: Record<string, unknown>,
      isCurrent: () => boolean,
    ) => Promise<string>;

    // 1. "delete this reminder" prepares a delete card targeting rem-call-1
    await act(async () => {
      onSpokenTurn('delete this reminder');
    });
    await waitFor(() => {
      const pending = latestPendingReview(userId, 'voice');
      expect(pending?.destructive).toBe(true);
      expect(pending?.heading).toMatch(/Delete/i);
      expect(pending?.title).toBe('Lab Ping');
    });
    await act(async () => {
      onSpokenTurn("don't delete it");
    });

    // 2. Editable card revision: "add a task review chemistry at 5pm", then "change it to 6pm"
    await act(async () => {
      onSpokenTurn('add a task review chemistry at 5pm');
    });
    await waitFor(() => {
      const pending = latestPendingReview(userId, 'voice');
      expect(pending?.title).toMatch(/review chemistry/i);
    });
    await act(async () => {
      onSpokenTurn('change it to 6pm');
    });
    await waitFor(() => {
      const pending = latestPendingReview(userId, 'voice');
      expect(pending?.details.join(' ')).toMatch(/6:00 PM/);
    });
    await act(async () => {
      onSpokenTurn('cancel it');
    });

    // 3. Multi-turn fallback when reading.text is "yes, go ahead" and prepare_lafina_action passes structured fields
    await act(async () => {
      onSpokenTurn('yes, go ahead');
    });
    const toolAnswer = await act(async () =>
      onPlannerTool(
        'prepare_lafina_action',
        {
          action: 'create_task',
          title: 'Follow-up Study',
          date: localOffsetDate(1),
          time: '09:00',
        },
        () => true,
      ),
    );
    expect(toolAnswer).toMatch(/Review card is now on screen/);
    expect(latestPendingReview(userId, 'voice')?.title).toBe('Follow-up Study');
    await act(async () => {
      onSpokenTurn('cancel it');
    });

    // 4. Linked task completion last (settles call): "I already finished it" resolves "Finish Lab Report" via resolveReminderSource
    const processSpy = jest.spyOn(chatOrchestrator, 'processMessage');
    await act(async () => {
      onSpokenTurn('I already finished it');
    });
    await waitFor(() =>
      expect(processSpy).toHaveBeenCalledWith(
        userId,
        'Mark task "Finish Lab Report" as done',
        expect.objectContaining({reviewSurface: 'voice', temporaryChat: true}),
      ),
    );
    await waitFor(() =>
      expect(scheduler.manualAcknowledgeCall).toHaveBeenCalled(),
    );
    // Unmount cleanly before restoreAllMocks
    screen.unmount();
    DeviceEventEmitter.removeAllListeners();
  });
});
