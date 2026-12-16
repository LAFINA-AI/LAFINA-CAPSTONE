/**
 * Batch 2 regression tests: Edit buttons across Call LAFINA draft cards,
 * extended editable intents, post-save Edit buttons, and related card fixes.
 */
import React from 'react';
import {fireEvent, render} from '@testing-library/react-native';
import {
  db,
  initDatabase,
  alarmsStore,
  tasksStore,
  remindersStore,
  notesStore,
} from '../../src/storage';
import {
  editReviewedCommand,
  prepareReviewedCommand,
} from '../../src/ai/nlu/commandReview';
import {reviseMultiItem} from '../../src/ai/voiceActions/multiActionService';
import {ActionCardHost} from '../../src/ui/components/callLafina/ActionCardHost';
import {ChatMessageItem} from '../../src/ui/components/chat/ChatMessageItem';
import {quickChatTargetFor} from '../../src/ui/quickChat/quickChatTargets';
import {ThemeProvider} from '../../src/ui/contexts/ThemeContext';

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

describe('Batch 2 card Edit buttons and inline-edit fixes', () => {
  const userId = 'student-batch2';
  const refNow = new Date('2026-12-04T09:00:00');

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    jest.useFakeTimers({now: refNow});
    db.executeSync('DELETE FROM alarms');
    db.executeSync('DELETE FROM reminders');
    db.executeSync('DELETE FROM tasks');
    db.executeSync('DELETE FROM notes');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'Batch2 Student',
        'batch2@ustp.edu.ph',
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
    jest.useRealTimers();
  });

  test('ActionCardHost renders Edit button and inline editor on ReminderDraftCard, CalendarDraftCard, and NoteDraftCard', () => {
    const taskRes = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'create_task',
        title: 'Submit Thesis Draft',
        date: '2026-12-10',
        time: '15:00',
      },
      {surface: 'voice', referenceDate: refNow},
    );
    expect(taskRes.status).toBe('proposal');
    if (taskRes.status !== 'proposal') return;

    const onEdit = jest.fn(patch =>
      editReviewedCommand(userId, taskRes.proposal.operationId, patch, refNow),
    );
    const onDelivery = jest.fn();

    const reminderView = render(
      <ThemeProvider userId={userId}>
        <ActionCardHost
          proposal={taskRes.proposal}
          onEdit={onEdit}
          onDeliveryChange={onDelivery}
          testIDPrefix="call-task"
        />
      </ThemeProvider>,
    );

    expect(reminderView.getByTestId('reminder-draft-card')).toBeTruthy();
    expect(reminderView.getByTestId('call-task-delivery-notify')).toBeTruthy();
    fireEvent.press(reminderView.getByTestId('call-task-delivery-notify'));
    expect(onDelivery).toHaveBeenCalledWith('notify');

    fireEvent.press(reminderView.getByTestId('call-task-edit'));
    fireEvent.changeText(
      reminderView.getByTestId('call-task-edit-title'),
      'Submit Final Thesis',
    );
    fireEvent.press(reminderView.getByTestId('call-task-edit-save'));
    expect(onEdit).toHaveBeenCalledWith({title: 'Submit Final Thesis'});

    // CalendarDraftCard
    const blockRes = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'create_time_block',
        title: 'Study Physics',
        date: '2026-12-10',
        time: '14:00',
        endTime: '16:00',
      },
      {surface: 'voice', referenceDate: refNow},
    );
    expect(blockRes.status).toBe('proposal');
    if (blockRes.status !== 'proposal') return;

    const calView = render(
      <ThemeProvider userId={userId}>
        <ActionCardHost
          proposal={blockRes.proposal}
          onEdit={jest.fn()}
          testIDPrefix="call-block"
        />
      </ThemeProvider>,
    );
    expect(calView.getByTestId('calendar-draft-card')).toBeTruthy();
    expect(calView.getByTestId('call-block-edit')).toBeTruthy();

    // NoteDraftCard
    const noteRes = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'create_note',
        title: 'Lab Formulas',
        details: 'F = ma',
      },
      {surface: 'voice', referenceDate: refNow},
    );
    expect(noteRes.status).toBe('proposal');
    if (noteRes.status !== 'proposal') return;

    const noteView = render(
      <ThemeProvider userId={userId}>
        <ActionCardHost
          proposal={noteRes.proposal}
          onEdit={jest.fn()}
          testIDPrefix="call-note"
        />
      </ThemeProvider>,
    );
    expect(noteView.getByTestId('note-draft-card')).toBeTruthy();
    expect(noteView.getByTestId('call-note-edit')).toBeTruthy();
  });

  test('editReviewedCommand supports create_alarm, update_alarm, reschedule_reminder, and snooze_reminder', () => {
    const alarmDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'create_alarm',
        title: 'Morning class',
        time: '06:30',
        date: '2026-12-10',
      },
      {surface: 'chat', referenceDate: refNow},
    );
    expect(alarmDraft.status).toBe('proposal');
    if (alarmDraft.status !== 'proposal') return;
    expect(alarmDraft.proposal.draftFields).toBeTruthy();
    const editedAlarm = editReviewedCommand(
      userId,
      alarmDraft.proposal.operationId,
      {time: '7:15 AM', title: 'Physics class'},
      refNow,
    );
    expect(editedAlarm.status).toBe('proposal');
    if (editedAlarm.status === 'proposal') {
      expect(editedAlarm.proposal.draftFields?.time).toBe('07:15');
      expect(editedAlarm.proposal.draftFields?.title).toBe('Physics class');
    }

    // update_alarm
    alarmsStore.create(userId, {
      hour: 6,
      minute: 0,
      repeatDays: 0,
      oneShotDate: '2026-12-10',
      label: 'Gym',
    });
    const updateAlarmDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_alarm',
        targetTime: '06:00',
        time: '06:45',
      },
      {surface: 'chat', referenceDate: refNow},
    );
    expect(updateAlarmDraft.status).toBe('proposal');
    if (updateAlarmDraft.status === 'proposal') {
      expect(updateAlarmDraft.proposal.draftFields?.time).toBe('06:45');
      const editedUpdate = editReviewedCommand(
        userId,
        updateAlarmDraft.proposal.operationId,
        {time: '7:00 AM'},
        refNow,
      );
      expect(editedUpdate.status).toBe('proposal');
      if (editedUpdate.status === 'proposal') {
        expect(editedUpdate.proposal.draftFields?.time).toBe('07:00');
      }
    }

    // reschedule_reminder & snooze_reminder
    const futureTrigger = new Date('2026-12-10T10:00:00').toISOString();
    remindersStore.insertReminder({
      id: 'rem-b2',
      userId,
      task: 'Submit Lab Report',
      description: null,
      scheduledAt: futureTrigger,
      triggerAt: futureTrigger,
      status: 'pending',
      preCastAudioPath: null,
    });
    const reschedDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'reschedule',
        date: '2026-12-11',
        time: '14:00',
      },
      {
        surface: 'voice',
        referenceDate: refNow,
        ringingCall: {reminderId: 'rem-b2', generation: 1},
      },
    );
    expect(reschedDraft.status).toBe('proposal');
    if (reschedDraft.status === 'proposal') {
      expect(reschedDraft.proposal.draftFields?.supportsDate).toBe(true);
      expect(reschedDraft.proposal.draftFields?.supportsTime).toBe(true);
      const editedResched = editReviewedCommand(
        userId,
        reschedDraft.proposal.operationId,
        {time: '4:30 PM'},
        refNow,
      );
      expect(editedResched.status).toBe('proposal');
      if (editedResched.status === 'proposal') {
        expect(editedResched.proposal.draftFields?.time).toBe('16:30');
      }
    }

    const snoozeDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'snooze',
        snoozeMinutes: 10,
      },
      {
        surface: 'voice',
        referenceDate: refNow,
        ringingCall: {reminderId: 'rem-b2', generation: 1},
      },
    );
    expect(snoozeDraft.status).toBe('proposal');
    if (snoozeDraft.status === 'proposal') {
      expect(snoozeDraft.proposal.draftFields?.supportsSnoozeMinutes).toBe(true);
      expect(snoozeDraft.proposal.draftFields?.snoozeMinutes).toBe(10);
      const editedSnooze = editReviewedCommand(
        userId,
        snoozeDraft.proposal.operationId,
        {snoozeMinutes: 25},
        refNow,
      );
      expect(editedSnooze.status).toBe('proposal');
      if (editedSnooze.status === 'proposal') {
        expect(editedSnooze.proposal.draftFields?.snoozeMinutes).toBe(25);
      }
    }
  });

  test('editReviewedCommand preserves pending category and notes on update_task and category on update_note', () => {
    tasksStore.insertTask({
      id: 'task-b2',
      userId,
      title: 'Math Homework',
      priority: 'Medium',
      category: 'Personal',
      isCompleted: false,
      dueDate: '2026-12-10',
      dueTime: '15:00',
      notes: 'Chapter 3',
    });

    const updateTaskDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_task',
        targetTitle: 'Math Homework',
        newCategory: 'Academic',
        details: 'Chapter 3 and 4',
      },
      {surface: 'chat', referenceDate: refNow},
    );
    expect(updateTaskDraft.status).toBe('proposal');
    if (updateTaskDraft.status === 'proposal') {
      expect(updateTaskDraft.proposal.draftFields?.category).toBe('Academic');
      expect(updateTaskDraft.proposal.draftFields?.details).toBe(
        'Chapter 3 and 4',
      );
      const edited = editReviewedCommand(
        userId,
        updateTaskDraft.proposal.operationId,
        {time: '16:00'},
        refNow,
      );
      expect(edited.status).toBe('proposal');
      if (edited.status === 'proposal') {
        expect(edited.proposal.draftFields?.category).toBe('Academic');
        expect(edited.proposal.draftFields?.details).toBe('Chapter 3 and 4');
      }
    }

    notesStore.insert({
      id: 'note-b2',
      userId,
      title: 'Chemistry Notes',
      body: 'Old body',
      category: 'Personal',
      isPinned: false,
      tags: [],
      isVoiceTranscribed: false,
      imageUri: null,
    });
    const updateNoteDraft = prepareReviewedCommand(
      userId,
      {
        ...BASE_INTENT,
        intent: 'update_note',
        targetTitle: 'Chemistry Notes',
        newCategory: 'Academic',
        details: 'Updated body',
      },
      {surface: 'chat', referenceDate: refNow},
    );
    expect(updateNoteDraft.status).toBe('proposal');
    if (updateNoteDraft.status === 'proposal') {
      expect(updateNoteDraft.proposal.draftFields?.category).toBe('Academic');
      const editedNote = editReviewedCommand(
        userId,
        updateNoteDraft.proposal.operationId,
        {title: 'Organic Chem Notes'},
        refNow,
      );
      expect(editedNote.status).toBe('proposal');
      if (editedNote.status === 'proposal') {
        expect(editedNote.proposal.draftFields?.category).toBe('Academic');
      }
    }
  });

  test('ChatMessageItem shows Edit button on confirmed review bubble with entity info', () => {
    const onOpenReviewEntity = jest.fn();
    const now = new Date().toISOString();
    const view = render(
      <ThemeProvider userId={userId}>
        <ChatMessageItem
          item={{
            id: 'msg-confirmed-1',
            sessionId: 'sess-1',
            sender: 'assistant',
            content: 'Create task "Review Physics"',
            createdAt: now,
            updatedAt: now,
            reviewResolution: {
              status: 'confirmed',
              resolvedAt: now,
              entityType: 'task',
              entityId: 'task-123',
            },
          }}
          onOpenReviewEntity={onOpenReviewEntity}
        />
      </ThemeProvider>,
    );

    fireEvent.press(view.getByTestId('chat-review-edit-saved-msg-confirmed-1'));
    expect(onOpenReviewEntity).toHaveBeenCalledWith('task', 'task-123');
  });

  test('quickChatTargetFor routes alarms to Tools -> Alarms and honors openEditor flag', () => {
    expect(
      quickChatTargetFor(userId, {entityType: 'alarm', entityId: 'alm-1'}),
    ).toEqual({
      ownerId: userId,
      screen: 'notes',
      notesTab: 'alarms',
      entityId: 'alm-1',
    });

    expect(
      quickChatTargetFor(userId, {entityType: 'task', entityId: 'task-1'}, true),
    ).toEqual({
      ownerId: userId,
      screen: 'notes',
      notesTab: 'todo',
      entityKind: 'task',
      entityId: 'task-1',
      openEditor: true,
    });
  });

  test('reviseMultiItem accepts 12-hour times and normalizes to HH:MM', () => {
    const batch = {
      id: 'batch-1',
      sessionId: 'sess-1',
      ownerId: userId,
      revision: 1,
      status: 'draft' as const,
      items: [
        {
          id: 'item-1',
          kind: 'reminder' as const,
          title: 'Take meds',
          date: '2026-12-10',
          time: '09:00',
          status: 'draft' as const,
        },
      ],
    };
    const updated = reviseMultiItem(batch, 'item-1', {time: '3:30 PM'});
    expect(updated.items[0].time).toBe('15:30');
  });
});
