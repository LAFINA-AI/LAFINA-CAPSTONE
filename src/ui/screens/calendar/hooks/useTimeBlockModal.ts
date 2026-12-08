import {useState, useCallback} from 'react';
import {Alert} from 'react-native';
import {Colors} from '../../../theme';
import type {TimeBlock} from '../../../../storage';
import {
  baseScheduleEntityId,
  resolveScheduleEntryTarget,
  scheduleEntriesStore,
  timeBlocksStore,
} from '../../../../storage';
import {TimeBlockForm, TimeBlockModalState} from '../types';
import {generateId} from '../../../../utils';
import {formatLocalDate} from '../utils/calendarHelpers';

interface UseTimeBlockModalOptions {
  userId: string;
  selectedDate: Date;
  onSaved: () => void;
  onRefresh: () => void;
  resetForm?: () => TimeBlockForm;
}

const defaultForm = (initialDate?: Date): TimeBlockForm => ({
  title: '',
  date: formatLocalDate(initialDate || new Date()),
  startTime: '09:00',
  endTime: '10:00',
  category: 'Academic',
  color: Colors.blue,
  notes: '',
  recurrenceRule: null,
});

export const useTimeBlockModal = (
  options: UseTimeBlockModalOptions,
): TimeBlockModalState => {
  const {userId, selectedDate, onSaved, onRefresh} = options;
  const [visible, setVisible] = useState(false);
  const [editingBlock, setEditingBlock] = useState<TimeBlock | null>(null);
  const [form, setForm] = useState<TimeBlockForm>(defaultForm(selectedDate));
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showStartPicker, setShowStartPicker] = useState(false);
  const [showEndPicker, setShowEndPicker] = useState(false);

  const updateField = useCallback(
    <K extends keyof TimeBlockForm>(key: K, value: TimeBlockForm[K]) => {
      setForm(prev => {
        const next = {...prev, [key]: value};
        if (key === 'startTime') {
          const startStr = value as string;
          const [rawH, rawM] = startStr.split(':').map(Number);
          const h = Number.isFinite(rawH) ? rawH : 0;
          const m = Number.isFinite(rawM) ? rawM : 0;
          const endTotal = h * 60 + m + 60;
          if (endTotal > 24 * 60) {
            next.endTime = '23:59';
          } else if (endTotal === 24 * 60) {
            next.endTime = '00:00';
          } else {
            const nextH = Math.floor(endTotal / 60)
              .toString()
              .padStart(2, '0');
            const nextM = (endTotal % 60).toString().padStart(2, '0');
            next.endTime = `${nextH}:${nextM}`;
          }
        }
        return next;
      });
    },
    [],
  );

  const openNewBlock = useCallback(
    (initialHour?: number, targetDate?: Date) => {
      setEditingBlock(null);
      const dateToUse = targetDate || selectedDate;
      const startH = initialHour !== undefined ? initialHour : 9;
      const endH = (startH + 1) % 24;
      setForm({
        ...defaultForm(dateToUse),
        date: formatLocalDate(dateToUse),
        startTime: `${String(startH).padStart(2, '0')}:00`,
        endTime: `${String(endH).padStart(2, '0')}:00`,
      });
      setVisible(true);
    },
    [selectedDate],
  );

  const openNewSlot = useCallback(
    (slot: {
      date: string;
      startTime: string;
      endTime: string;
      title?: string;
      category?: string;
      color?: string;
      notes?: string;
    }) => {
      setEditingBlock(null);
      setForm({
        title: slot.title ?? '',
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        category: slot.category ?? 'Learning',
        color: slot.color ?? Colors.blue,
        notes: slot.notes ?? '',
        recurrenceRule: null,
      });
      setVisible(true);
    },
    [],
  );

  const openEditBlock = useCallback(
    (block: TimeBlock) => {
      const baseId = baseScheduleEntityId(block.id);
      const storedBase =
        baseId !== block.id
          ? timeBlocksStore.getAll(userId).find(b => b.id === baseId) ?? null
          : null;
      const baseBlock = storedBase ?? {...block, id: baseId};
      setEditingBlock(baseBlock);
      setForm({
        title: baseBlock.title,
        date: baseBlock.date,
        startTime: baseBlock.startTime,
        endTime: baseBlock.endTime,
        category: baseBlock.category,
        color: baseBlock.color,
        notes: baseBlock.notes || '',
        recurrenceRule: baseBlock.recurrenceRule || null,
      });
      setVisible(true);
    },
    [userId],
  );

  const close = useCallback(() => setVisible(false), []);

  const save = useCallback(
    (recurrenceRule?: string | null) => {
      if (!form.title.trim()) {
        Alert.alert('Error', 'Please enter a title.');
        return;
      }
      if (
        form.startTime === form.endTime ||
        (form.endTime !== '00:00' && form.startTime > form.endTime)
      ) {
        Alert.alert(
          'Invalid Time Range',
          form.startTime === form.endTime
            ? 'End time must be after start time.'
            : 'Start time cannot be after end time.',
        );
        return;
      }

      const dateStr = form.date || formatLocalDate(selectedDate);
      const rule =
        recurrenceRule !== undefined
          ? recurrenceRule
          : form.recurrenceRule || null;

      if (editingBlock) {
        const oldTarget = resolveScheduleEntryTarget({
          kind: 'block',
          rawBlock: editingBlock,
        });
        const cleanTitle = form.title.trim();
        timeBlocksStore.update({
          id: editingBlock.id,
          title: cleanTitle,
          date: dateStr,
          startTime: form.startTime,
          endTime: form.endTime,
          color: form.color,
          category: form.category,
          notes: form.notes,
          recurrenceRule: rule,
        });
        const newTarget = resolveScheduleEntryTarget({
          kind: 'block',
          rawBlock: {
            ...editingBlock,
            title: cleanTitle,
            startTime: form.startTime,
            endTime: form.endTime,
            category: form.category,
            recurrenceRule: rule,
          },
        });
        if (oldTarget.targetId !== newTarget.targetId) {
          scheduleEntriesStore.rekeyTarget(
            userId,
            oldTarget.targetId,
            newTarget.targetId,
          );
        }
      } else {
        timeBlocksStore.insert({
          id: generateId('block'),
          userId,
          title: form.title.trim(),
          date: dateStr,
          startTime: form.startTime,
          endTime: form.endTime,
          color: form.color,
          category: form.category,
          notes: form.notes,
          recurrenceRule: rule,
        });
      }

      setVisible(false);
      onSaved();
      onRefresh();
    },
    [form, editingBlock, selectedDate, userId, onSaved, onRefresh],
  );

  const handleDelete = useCallback(
    (id: string) => {
      Alert.alert(
        'Delete Block',
        'Are you sure you want to delete this time block?',
        [
          {text: 'Cancel', style: 'cancel'},
          {
            text: 'Delete',
            style: 'destructive',
            onPress: () => {
              const targetId = baseScheduleEntityId(id);
              timeBlocksStore.delete(targetId);
              if (
                editingBlock &&
                baseScheduleEntityId(editingBlock.id) === targetId
              ) {
                const target = resolveScheduleEntryTarget({
                  kind: 'block',
                  rawBlock: editingBlock,
                });
                scheduleEntriesStore.removeEntriesForTarget(
                  userId,
                  target.targetId,
                  [targetId, ...target.fallbackIds],
                );
              } else {
                scheduleEntriesStore.removeEntriesForTarget(userId, targetId);
              }
              setVisible(false);
              onSaved();
              onRefresh();
            },
          },
        ],
      );
    },
    [editingBlock, onSaved, onRefresh, userId],
  );

  return {
    visible,
    editingBlock,
    form,
    showDatePicker,
    showStartPicker,
    showEndPicker,
    openNewBlock,
    openNewSlot,
    openEditBlock,
    close,
    updateField,
    save,
    delete: handleDelete,
    setShowDatePicker,
    setShowStartPicker,
    setShowEndPicker,
  };
};
