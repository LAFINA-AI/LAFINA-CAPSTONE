import React, {useEffect, useState} from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {Fonts, FontSize, Layout, Spacing} from '../../theme';
import {useTheme} from '../../contexts/ThemeContext';
import {useThemedStyles} from '../../theme/createThemedStyles';
import type {ThemeColors} from '../../contexts/ThemeContext';
import type {
  CommandProposal,
  EditableProposalFields,
  PrepareResult,
  ReviewEditPatch,
} from '../../../ai/nlu/commandReview';
import type {ReminderDeliveryStyle} from '../../../storage/reminderDeliveryStyleStore';

const DELIVERY_CHOICES: ReadonlyArray<{
  style: ReminderDeliveryStyle;
  label: string;
}> = [
  {style: 'call', label: 'Call me'},
  {style: 'notify', label: 'Notify only'},
];

const SNOOZE_PRESETS = [5, 10, 15, 30] as const;

const toLocalIsoDate = (offsetDays: number = 0): string => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const to12HourDisplay = (hhmm: string | null): string => {
  if (!hhmm) return '';
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return hhmm;
  const hour24 = Number(match[1]);
  const minute = match[2];
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute} ${period}`;
};

interface DraftFormSnapshot {
  title: string;
  date: string;
  time: string;
  endTime: string;
  snoozeMinutes: string;
  category: string;
  details: string;
}

const snapshotFromFields = (
  fields: EditableProposalFields,
): DraftFormSnapshot => ({
  title: fields.title,
  date: fields.date ?? '',
  time: to12HourDisplay(fields.time),
  endTime: to12HourDisplay(fields.endTime),
  snoozeMinutes:
    fields.snoozeMinutes != null ? String(fields.snoozeMinutes) : '',
  category: fields.category ?? '',
  details: fields.details ?? '',
});

export interface ReviewDeliverySelectorProps {
  value: ReminderDeliveryStyle;
  onChange: (style: ReminderDeliveryStyle) => void;
  busy: boolean;
  accent: string;
  testIDPrefix: string;
}

/** Switches a reminder draft between "Call me" and "Notify only" before Confirm. */
export const ReviewDeliverySelector: React.FC<ReviewDeliverySelectorProps> = ({
  value,
  onChange,
  busy,
  accent,
  testIDPrefix,
}) => {
  const {colors} = useTheme();
  const themed = useThemedStyles(getThemedStyles);
  return (
    <View style={styles.deliveryContainer} testID={`${testIDPrefix}-delivery`}>
      <Text style={[styles.sectionLabel, themed.secondaryText]}>
        When it is due
      </Text>
      <View style={styles.chipRow} accessibilityRole="radiogroup">
        {DELIVERY_CHOICES.map(choice => {
          const selected = value === choice.style;
          return (
            <TouchableOpacity
              key={choice.style}
              style={[
                styles.deliveryChip,
                selected
                  ? {backgroundColor: accent, borderColor: accent}
                  : themed.secondaryButton,
              ]}
              onPress={() => {
                if (!selected) onChange(choice.style);
              }}
              disabled={busy}
              accessibilityRole="radio"
              accessibilityLabel={choice.label}
              accessibilityState={{checked: selected, disabled: busy}}
              testID={`${testIDPrefix}-delivery-${choice.style}`}
            >
              <Text
                style={[
                  styles.deliveryChipText,
                  selected ? {color: colors.textOnPrimary} : themed.primaryText,
                ]}
              >
                {choice.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
};

export interface ReviewInlineEditorProps {
  proposal: CommandProposal;
  fields: EditableProposalFields;
  busy: boolean;
  accent: string;
  editError?: string | null;
  onEdit: (patch: ReviewEditPatch) => PrepareResult | null | unknown;
  onCancel: () => void;
  onSaved: () => void;
  testIDPrefix: string;
}

/** Shared inline draft editor for CommandReviewCard and Call LAFINA draft cards. */
export const ReviewInlineEditor: React.FC<ReviewInlineEditorProps> = ({
  proposal,
  fields,
  busy,
  accent,
  editError,
  onEdit,
  onCancel,
  onSaved,
  testIDPrefix,
}) => {
  const {colors} = useTheme();
  const themed = useThemedStyles(getThemedStyles);
  const action = `${proposal.heading} “${proposal.title}”`;
  const [hideEditError, setHideEditError] = useState(true);
  const [form, setForm] = useState<DraftFormSnapshot>(() =>
    snapshotFromFields(fields),
  );
  const [baseline, setBaseline] = useState<DraftFormSnapshot>(form);

  useEffect(() => {
    const next = snapshotFromFields(fields);
    setForm(next);
    setBaseline(next);
    setHideEditError(true);
  }, [proposal.operationId, fields]);

  const isAlarm =
    proposal.intent === 'create_alarm' || proposal.intent === 'update_alarm';
  const isEvent = /event/i.test(proposal.heading);
  const isNote =
    proposal.intent === 'create_note' || proposal.intent === 'update_note';
  const allowNoDate =
    proposal.intent === 'create_task' || proposal.intent === 'update_task';
  const showTitle = fields.supportsTitle !== false;

  const categoryChoices =
    fields.category &&
    fields.category !== 'Academic' &&
    fields.category !== 'Personal'
      ? [fields.category, 'Academic', 'Personal']
      : ['Academic', 'Personal'];

  const detailsLabel = isNote ? 'Note content' : isEvent ? 'Location' : 'Notes';
  const detailsPlaceholder = isNote
    ? 'Note content'
    : isEvent
    ? 'Optional location'
    : 'Optional notes';

  const handleSaveEdit = () => {
    if (busy) return;
    const patch: ReviewEditPatch = {};
    if (showTitle) {
      const trimmedTitle = form.title.trim();
      if (trimmedTitle !== baseline.title) {
        patch.title = trimmedTitle;
      }
    }
    if (fields.supportsDate && form.date.trim() !== baseline.date) {
      patch.date = form.date.trim() || null;
    }
    if (fields.supportsTime && form.time.trim() !== baseline.time) {
      patch.time = form.time.trim() || null;
    }
    if (fields.supportsEndTime && form.endTime.trim() !== baseline.endTime) {
      patch.endTime = form.endTime.trim() || null;
    }
    if (
      fields.supportsSnoozeMinutes &&
      form.snoozeMinutes.trim() !== baseline.snoozeMinutes
    ) {
      const parsed = Number(form.snoozeMinutes.trim());
      patch.snoozeMinutes = Number.isFinite(parsed) ? parsed : NaN;
    }
    if (fields.supportsCategory && form.category.trim() !== baseline.category) {
      patch.category = form.category.trim() || 'Personal';
    }
    if (fields.supportsDetails && form.details.trim() !== baseline.details) {
      patch.details = form.details.trim() || null;
    }

    if (Object.keys(patch).length === 0) {
      setHideEditError(true);
      onSaved();
      return;
    }

    setHideEditError(false);
    const result = onEdit(patch) as PrepareResult | null | undefined;
    if (result?.status === 'proposal') {
      onSaved();
    }
  };

  return (
    <View style={styles.editForm} testID={`${testIDPrefix}-edit-form`}>
      <ScrollView
        style={styles.editFieldsScroll}
        contentContainerStyle={styles.editFieldsContent}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {showTitle ? (
          <View style={styles.fieldGroup}>
            <Text style={[styles.fieldLabel, themed.secondaryText]}>
              {isAlarm ? 'Label' : 'Title'}
            </Text>
            <TextInput
              style={[styles.input, themed.input]}
              value={form.title}
              onChangeText={value => setForm(prev => ({...prev, title: value}))}
              placeholder={isAlarm ? 'Optional alarm label' : 'Title'}
              placeholderTextColor={colors.textSecondary}
              editable={!busy}
              accessibilityLabel={isAlarm ? 'Edit alarm label' : 'Edit title'}
              testID={`${testIDPrefix}-edit-title`}
            />
          </View>
        ) : null}

        {fields.supportsDate ? (
          <View style={styles.fieldGroup}>
            <Text style={[styles.fieldLabel, themed.secondaryText]}>Date</Text>
            <View style={styles.chipRow}>
              <TouchableOpacity
                style={[styles.chip, themed.secondaryButton]}
                onPress={() =>
                  setForm(prev => ({...prev, date: toLocalIsoDate(0)}))
                }
                disabled={busy}
                testID={`${testIDPrefix}-edit-date-today`}
              >
                <Text style={[styles.chipText, themed.primaryText]}>Today</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.chip, themed.secondaryButton]}
                onPress={() =>
                  setForm(prev => ({...prev, date: toLocalIsoDate(1)}))
                }
                disabled={busy}
                testID={`${testIDPrefix}-edit-date-tomorrow`}
              >
                <Text style={[styles.chipText, themed.primaryText]}>
                  Tomorrow
                </Text>
              </TouchableOpacity>
              {allowNoDate ? (
                <TouchableOpacity
                  style={[styles.chip, themed.secondaryButton]}
                  onPress={() =>
                    setForm(prev => ({...prev, date: '', time: ''}))
                  }
                  disabled={busy}
                  testID={`${testIDPrefix}-edit-date-clear`}
                >
                  <Text style={[styles.chipText, themed.secondaryText]}>
                    No date
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
            <TextInput
              style={[styles.input, themed.input]}
              value={form.date}
              onChangeText={value => setForm(prev => ({...prev, date: value}))}
              placeholder="YYYY-MM-DD"
              placeholderTextColor={colors.textSecondary}
              editable={!busy}
              accessibilityLabel="Edit date"
              testID={`${testIDPrefix}-edit-date`}
            />
          </View>
        ) : null}

        {fields.supportsTime ? (
          <View style={styles.timeRow}>
            <View style={[styles.fieldGroup, styles.timeField]}>
              <Text style={[styles.fieldLabel, themed.secondaryText]}>
                {fields.supportsEndTime ? 'Start time' : 'Time'}
              </Text>
              <TextInput
                style={[styles.input, themed.input]}
                value={form.time}
                onChangeText={value =>
                  setForm(prev => ({...prev, time: value}))
                }
                placeholder="3:00 PM or 15:00"
                placeholderTextColor={colors.textSecondary}
                editable={!busy}
                accessibilityLabel="Edit time"
                testID={`${testIDPrefix}-edit-time`}
              />
            </View>
            {fields.supportsEndTime ? (
              <View style={[styles.fieldGroup, styles.timeField]}>
                <Text style={[styles.fieldLabel, themed.secondaryText]}>
                  End time
                </Text>
                <TextInput
                  style={[styles.input, themed.input]}
                  value={form.endTime}
                  onChangeText={value =>
                    setForm(prev => ({...prev, endTime: value}))
                  }
                  placeholder="4:00 PM or 16:00"
                  placeholderTextColor={colors.textSecondary}
                  editable={!busy}
                  accessibilityLabel="Edit end time"
                  testID={`${testIDPrefix}-edit-end-time`}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {fields.supportsSnoozeMinutes ? (
          <View style={styles.fieldGroup}>
            <Text style={[styles.fieldLabel, themed.secondaryText]}>
              Snooze length (minutes)
            </Text>
            <View style={styles.chipRow}>
              {SNOOZE_PRESETS.map(minutes => {
                const selected = form.snoozeMinutes.trim() === String(minutes);
                return (
                  <TouchableOpacity
                    key={minutes}
                    style={[
                      styles.chip,
                      selected
                        ? {backgroundColor: accent, borderColor: accent}
                        : themed.secondaryButton,
                    ]}
                    onPress={() =>
                      setForm(prev => ({
                        ...prev,
                        snoozeMinutes: String(minutes),
                      }))
                    }
                    disabled={busy}
                    testID={`${testIDPrefix}-edit-snooze-${minutes}`}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        selected
                          ? {color: colors.textOnPrimary}
                          : themed.primaryText,
                      ]}
                    >
                      {minutes}m
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <TextInput
              style={[styles.input, themed.input]}
              value={form.snoozeMinutes}
              onChangeText={value =>
                setForm(prev => ({...prev, snoozeMinutes: value}))
              }
              keyboardType="number-pad"
              placeholder="10"
              placeholderTextColor={colors.textSecondary}
              editable={!busy}
              accessibilityLabel="Edit snooze minutes"
              testID={`${testIDPrefix}-edit-snooze-minutes`}
            />
          </View>
        ) : null}

        {fields.supportsCategory ? (
          <View style={styles.fieldGroup}>
            <Text style={[styles.fieldLabel, themed.secondaryText]}>
              Category
            </Text>
            <View style={styles.chipRow}>
              {categoryChoices.map(cat => {
                const selected =
                  form.category.toLowerCase() === cat.toLowerCase();
                return (
                  <TouchableOpacity
                    key={cat}
                    style={[
                      styles.chip,
                      selected
                        ? {backgroundColor: accent, borderColor: accent}
                        : themed.secondaryButton,
                    ]}
                    onPress={() =>
                      setForm(prev => ({...prev, category: cat}))
                    }
                    disabled={busy}
                    testID={`${testIDPrefix}-edit-category-${cat.toLowerCase()}`}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        selected
                          ? {color: colors.textOnPrimary}
                          : themed.primaryText,
                      ]}
                    >
                      {cat}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}

        {fields.supportsDetails ? (
          <View style={styles.fieldGroup}>
            <Text style={[styles.fieldLabel, themed.secondaryText]}>
              {detailsLabel}
            </Text>
            <TextInput
              style={[styles.input, styles.multilineInput, themed.input]}
              value={form.details}
              onChangeText={value =>
                setForm(prev => ({...prev, details: value}))
              }
              placeholder={detailsPlaceholder}
              placeholderTextColor={colors.textSecondary}
              multiline
              editable={!busy}
              accessibilityLabel={`Edit ${detailsLabel.toLowerCase()}`}
              testID={`${testIDPrefix}-edit-details`}
            />
          </View>
        ) : null}
      </ScrollView>

      {editError && !hideEditError ? (
        <Text
          style={[styles.errorText, {color: colors.error}]}
          accessibilityLiveRegion="polite"
          testID={`${testIDPrefix}-edit-error`}
        >
          {editError}
        </Text>
      ) : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, themed.secondaryButton]}
          onPress={() => {
            setHideEditError(true);
            onCancel();
          }}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Cancel editing ${action}`}
          testID={`${testIDPrefix}-edit-cancel`}
        >
          <Text style={[styles.buttonText, themed.primaryText]}>Back</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, {backgroundColor: accent}]}
          onPress={handleSaveEdit}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Save edits to ${action}`}
          testID={`${testIDPrefix}-edit-save`}
        >
          <Text style={[styles.buttonText, {color: colors.textOnPrimary}]}>
            Save
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const getThemedStyles = (colors: ThemeColors) => ({
  primaryText: {color: colors.textPrimary},
  secondaryText: {color: colors.textSecondary},
  input: {
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
    color: colors.textPrimary,
  },
  secondaryButton: {
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
  },
});

const styles = StyleSheet.create({
  deliveryContainer: {
    marginTop: Spacing.sm,
    gap: Spacing.xs,
  },
  sectionLabel: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.caption,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  deliveryChip: {
    borderWidth: 1,
    borderRadius: Layout.borderRadiusCard,
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.sm,
    minHeight: 36,
    justifyContent: 'center',
  },
  deliveryChipText: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
  },
  editForm: {
    marginTop: Spacing.xs,
    gap: Spacing.sm,
  },
  editFieldsScroll: {
    maxHeight: 280,
  },
  editFieldsContent: {
    gap: Spacing.sm,
  },
  fieldGroup: {
    gap: Spacing.xxs,
  },
  fieldLabel: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.caption,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  input: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
    borderWidth: 1,
    borderRadius: Layout.borderRadiusButton,
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.xs,
    minHeight: 40,
  },
  multilineInput: {
    minHeight: 68,
    textAlignVertical: 'top',
  },
  timeRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  timeField: {
    flex: 1,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
    marginBottom: Spacing.xxs,
  },
  chip: {
    borderWidth: 1,
    borderRadius: Layout.borderRadiusButton,
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.xxs,
  },
  chipText: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
    fontWeight: '600',
  },
  errorText: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
  },
  buttonRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: Spacing.sm,
    marginTop: Spacing.sm,
  },
  button: {
    minHeight: 44,
    minWidth: 84,
    paddingHorizontal: Spacing.md,
    borderRadius: Layout.borderRadiusButton,
    borderWidth: 1,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.body,
    fontWeight: '700',
  },
});
