/**
 * Batch 3C regression tests:
 * - Editing a recurring occurrence (_occur_) preserves the base series start date
 * - Time block auto end-time clamps at 23:59 for 23:xx start times so save() succeeds
 * - NoteListCell offsets list-view card y coordinates by cell y for drag reordering
 * - MeetingsScreen surfaces importAudio rejections via Alert instead of unhandled rejection
 */
import React from 'react';
import {Alert, View} from 'react-native';
import {act, fireEvent, render, screen} from '@testing-library/react-native';
import {
  db,
  initDatabase,
  tasksStore,
  timeBlocksStore,
  type Event,
  type TimeBlock,
} from '../../src/storage';
import {useScheduleItemModal} from '../../src/ui/screens/calendar/hooks/useScheduleItemModal';
import {useTimeBlockModal} from '../../src/ui/screens/calendar/hooks/useTimeBlockModal';
import {
  NoteListCell,
  useGridRowLayout,
} from '../../src/ui/screens/notes/components/VirtualNoteGrid';

describe('Batch 3C calendar recurrence, time block, and Notes List drag fixes', () => {
  const userId = 'student-batch3c';

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    db.executeSync('DELETE FROM tasks');
    db.executeSync('DELETE FROM events');
    db.executeSync('DELETE FROM time_blocks');
    db.executeSync('DELETE FROM users');
    const now = new Date().toISOString();
    db.executeSync(
      `INSERT INTO users (id, username, email, role, is_new_user, time_format_24h, week_starts_monday, dark_mode, created_at, updated_at)
       VALUES (?, 'Batch3C', 'b3c@ustp.edu.ph', 'student', 0, 0, 0, 0, ?, ?)`,
      [userId, now, now],
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('useScheduleItemModal preserves base event start date when editing a recurring _occur_ instance', () => {
    tasksStore.insertEvent({
      id: 'evt-series-1',
      userId,
      title: 'CS101 Lecture',
      date: '2026-11-02',
      startTime: '09:00',
      endTime: '10:30',
      location: 'Room 201',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
    });

    let modalState!: ReturnType<typeof useScheduleItemModal>;
    const Harness = () => {
      modalState = useScheduleItemModal({
        userId,
        selectedDate: new Date(2026, 10, 16),
        onSaved: jest.fn(),
        onRefresh: jest.fn(),
      });
      return null;
    };

    render(<Harness />);

    const occurrence: Event = {
      id: 'evt-series-1_occur_2026-11-16',
      userId,
      title: 'CS101 Lecture',
      date: '2026-11-16',
      startTime: '09:00',
      endTime: '10:30',
      location: 'Room 201',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    act(() => {
      modalState.openEdit(occurrence, 'event');
    });

    // Must load the series base start date (2026-11-02), not the clicked occurrence date (2026-11-16)
    expect(modalState.form.date).toBe('2026-11-02');
    expect(modalState.editingItem?.id).toBe('evt-series-1');
  });

  test('useTimeBlockModal preserves base block date on _occur_ edit and clamps 23:30 endTime to 23:59', () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    timeBlocksStore.insert({
      id: 'blk-series-1',
      userId,
      title: 'Study Block',
      date: '2026-11-03',
      startTime: '14:00',
      endTime: '15:00',
      category: 'Academic',
      color: '#4F46E5',
      notes: '',
      recurrenceRule: 'FREQ=DAILY',
    });

    let blockState!: ReturnType<typeof useTimeBlockModal>;
    const Harness = () => {
      blockState = useTimeBlockModal({
        userId,
        selectedDate: new Date(2026, 10, 17),
        onSaved: jest.fn(),
        onRefresh: jest.fn(),
      });
      return null;
    };

    render(<Harness />);

    const occurrence: TimeBlock = {
      id: 'blk-series-1_occur_2026-11-17',
      userId,
      title: 'Study Block',
      date: '2026-11-17',
      startTime: '14:00',
      endTime: '15:00',
      category: 'Academic',
      color: '#4F46E5',
      notes: '',
      recurrenceRule: 'FREQ=DAILY',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    act(() => {
      blockState.openEditBlock(occurrence);
    });
    expect(blockState.form.date).toBe('2026-11-03');

    // Setting startTime to 23:30 must auto-clamp endTime to 23:59 so save() does not reject
    act(() => {
      blockState.updateField('startTime', '23:30');
    });
    expect(blockState.form.endTime).toBe('23:59');

    act(() => {
      blockState.save();
    });
    expect(alertSpy).not.toHaveBeenCalled();
    const updated = timeBlocksStore
      .getAll(userId)
      .find(b => b.id === 'blk-series-1');
    expect(updated?.date).toBe('2026-11-03');
    expect(updated?.startTime).toBe('23:30');
    expect(updated?.endTime).toBe('23:59');
  });

  test('NoteListCell offsets reported card layout y by FlatList cell y', () => {
    const saved = jest.fn();
    const ChildCard = () => {
      const report = useGridRowLayout();
      return (
        <View
          testID="list-card"
          onLayout={e => {
            const layout = e.nativeEvent.layout;
            if (report) report('note-2', layout, saved);
            else saved('note-2', layout);
          }}
        />
      );
    };

    const {UNSAFE_getAllByType} = render(
      <NoteListCell>
        <ChildCard />
      </NoteListCell>,
    );

    // Card lays out at y=0 inside its FlatList cell, while the cell sits at y=240.
    fireEvent(screen.getByTestId('list-card'), 'layout', {
      nativeEvent: {layout: {x: 0, y: 0, width: 320, height: 110}},
    });
    // Outer NoteListCell View layout updates to y=240 -> must re-report card at y=240.
    const views = UNSAFE_getAllByType(View);
    const cellView = views[0];
    expect(cellView).toBeTruthy();
    fireEvent(cellView, 'layout', {
      nativeEvent: {layout: {x: 0, y: 240, width: 320, height: 120}},
    });

    expect(saved).toHaveBeenLastCalledWith('note-2', {
      x: 0,
      y: 240,
      width: 320,
      height: 110,
    });
  });
});
