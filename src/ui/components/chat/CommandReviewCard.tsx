import React, {useEffect, useState} from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {CircleAlert, ClipboardCheck, Pencil} from 'lucide-react-native';
import {Fonts, FontSize, Layout, Spacing} from '../../theme';
import {useTheme} from '../../contexts/ThemeContext';
import {useThemedStyles} from '../../theme/createThemedStyles';
import type {ThemeColors} from '../../contexts/ThemeContext';
import type {
  CommandProposal,
  PrepareResult,
  ReviewEditPatch,
} from '../../../ai/nlu/commandReview';
import type {ReminderDeliveryStyle} from '../../../storage/reminderDeliveryStyleStore';
import {
  ReviewDeliverySelector,
  ReviewInlineEditor,
} from './ReviewInlineEditor';

export interface CommandReviewCardProps {
  proposal: CommandProposal;
  expired: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  onEdit?: (patch: ReviewEditPatch) => PrepareResult | null;
  /** Switches the reminder this card creates between a call and a notification. */
  onDeliveryChange?: (style: ReminderDeliveryStyle) => void;
  editError?: string | null;
  /** Prefix for test IDs, for example "chat-review" or "voice-review". */
  testIDPrefix: string;
}

/** "13:30" → "1:30 PM" for the alternative-time buttons. */
const to12Hour = (hhmm: string): string => {
  const [h, m] = hhmm.split(':').map(part => parseInt(part, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
};

/** Parses "HH:MM - HH:MM" from the conflict checker into a start/end pair. */
const parseAlternative = (
  value: string,
): {start: string; end: string} | null => {
  const match = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(value.trim());
  if (!match) return null;
  const pad = (t: string) => (t.length === 4 ? `0${t}` : t);
  return {start: pad(match[1]), end: pad(match[2])};
};

/**
 * The exact change the assistant prepared (AGY-PORT 04). Nothing is saved until
 * Confirm; Cancel saves nothing. When editable, fields can be adjusted inline
 * before confirming. Defaults the assistant filled in are listed under
 * "Assumed" so none of them is silent.
 */
export const CommandReviewCard: React.FC<CommandReviewCardProps> = ({
  proposal,
  expired,
  busy,
  onConfirm,
  onCancel,
  onDismiss,
  onEdit,
  onDeliveryChange,
  editError,
  testIDPrefix,
}) => {
  const {colors, isModern, modernPalette, modernShadows} = useTheme();
  const themed = useThemedStyles(getThemedStyles);
  const accent = proposal.destructive
    ? colors.error
    : isModern
    ? modernPalette.accent
    : colors.primary;
  const action = `${proposal.heading} “${proposal.title}”`;
  const fields = proposal.draftFields ?? null;
  const canEdit = Boolean(!expired && fields && onEdit);

  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEditing(false);
  }, [proposal.operationId, expired, fields]);

  const openEditor = () => {
    if (!fields || busy || expired) return;
    setEditing(true);
  };

  // Free times offered when the requested time overlaps something. One tap
  // moves the draft there; it is still only saved on Confirm (audit finding 5).
  const alternatives =
    canEdit && fields?.supportsTime && fields.supportsEndTime
      ? (proposal.conflictAlternatives ?? [])
          .map(parseAlternative)
          .filter((slot): slot is {start: string; end: string} => slot !== null)
          .slice(0, 4)
      : [];

  const renderDetailLine = (line: string, index: number) => {
    const trimmed = line.trim();
    const fieldMatch = /^([A-Z][A-Za-z ]{1,24}):\s+(.+)$/.exec(trimmed);
    if (fieldMatch) {
      return (
        <Text
          key={`d-${index}`}
          style={[styles.line, styles.detailLine, themed.secondaryText]}
        >
          <Text style={[styles.detailLabel, themed.primaryText]}>
            {`${fieldMatch[1]}: `}
          </Text>
          {fieldMatch[2]}
        </Text>
      );
    }
    const leadMatch =
      /^(No due date\.|No reminder(?:\s*\([^)]+\))?\.?|Repeats [^.]+\.)(?:\s+(.+))?$/i.exec(
        trimmed,
      );
    if (leadMatch) {
      return (
        <Text
          key={`d-${index}`}
          style={[styles.line, styles.detailLine, themed.secondaryText]}
        >
          <Text style={[styles.detailStatusLead, themed.primaryText]}>
            {leadMatch[1]}
          </Text>
          {leadMatch[2] ? ` ${leadMatch[2]}` : ''}
        </Text>
      );
    }
    return (
      <Text
        key={`d-${index}`}
        style={[styles.line, styles.detailLine, themed.secondaryText]}
      >
        {line}
      </Text>
    );
  };

  return (
    <View
      style={[
        styles.card,
        themed.card,
        isModern
          ? [
              modernShadows.card,
              {
                backgroundColor: modernPalette.card,
                borderColor: proposal.destructive
                  ? colors.error
                  : modernPalette.border,
              },
            ]
          : {borderColor: accent},
      ]}
      accessibilityLabel={`Review before saving: ${action}`}
      testID={`${testIDPrefix}-card`}
    >
      <View style={styles.headerRow}>
        <ClipboardCheck size={16} color={accent} />
        <Text
          style={[styles.kicker, {color: accent}]}
          accessibilityRole="header"
        >
          {editing
            ? 'Edit draft'
            : proposal.destructive
            ? 'Review before deleting'
            : 'Review before saving'}
        </Text>
      </View>
      <Text
        style={[styles.action, themed.primaryText]}
        testID={`${testIDPrefix}-action`}
      >
        {action}
      </Text>

      {editing && fields && !expired && onEdit ? (
        <ReviewInlineEditor
          proposal={proposal}
          fields={fields}
          busy={busy}
          accent={accent}
          editError={editError}
          onEdit={onEdit}
          onCancel={() => setEditing(false)}
          onSaved={() => setEditing(false)}
          testIDPrefix={testIDPrefix}
        />
      ) : (
        <>
          {proposal.details.length > 0 ? (
            <View
              style={[
                styles.detailsBox,
                isModern
                  ? {
                      backgroundColor: modernPalette.surface,
                      borderColor: modernPalette.border,
                    }
                  : {
                      backgroundColor: colors.inputBg,
                      borderColor: colors.border,
                    },
              ]}
              testID={`${testIDPrefix}-details`}
            >
              {proposal.details.length > 6 ? (
                <ScrollView
                  style={styles.detailsScroll}
                  nestedScrollEnabled={true}
                  showsVerticalScrollIndicator={true}
                >
                  {proposal.details.map(renderDetailLine)}
                </ScrollView>
              ) : (
                proposal.details.map(renderDetailLine)
              )}
            </View>
          ) : null}
          {proposal.assumptions.length > 0 ? (
            <View
              style={[
                styles.assumptions,
                themed.assumptions,
                isModern && {backgroundColor: modernPalette.softViolet},
              ]}
              testID={`${testIDPrefix}-assumptions`}
            >
              <Text style={[styles.sectionLabel, themed.secondaryText]}>
                Assumed
              </Text>
              {proposal.assumptions.map((line, index) => (
                <Text
                  key={`a-${index}`}
                  style={[styles.line, themed.primaryText]}
                >
                  {line}
                </Text>
              ))}
            </View>
          ) : null}
          {proposal.warnings.map((line, index) => (
            <View
              key={`w-${index}`}
              style={styles.warningRow}
              testID={`${testIDPrefix}-warning`}
            >
              <CircleAlert size={14} color={colors.warning} />
              <Text
                style={[styles.line, styles.warningText, themed.primaryText]}
              >
                {line}
              </Text>
            </View>
          ))}

          {!editing && alternatives.length > 0 ? (
            <View
              style={styles.alternatives}
              testID={`${testIDPrefix}-alternatives`}
            >
              <Text style={[styles.sectionLabel, themed.secondaryText]}>
                Free instead
              </Text>
              <View style={styles.alternativeRow}>
                {alternatives.map(slot => (
                  <TouchableOpacity
                    key={`${slot.start}-${slot.end}`}
                    style={[styles.alternativeChip, themed.secondaryButton]}
                    onPress={() =>
                      onEdit?.({time: slot.start, endTime: slot.end})
                    }
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={`Move to ${to12Hour(
                      slot.start,
                    )} to ${to12Hour(slot.end)}`}
                    accessibilityState={{disabled: busy}}
                    testID={`${testIDPrefix}-alternative-${slot.start}`}
                  >
                    <Text style={[styles.alternativeText, themed.primaryText]}>
                      {to12Hour(slot.start)} – {to12Hour(slot.end)}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          ) : null}

          {!expired && proposal.reminderDelivery && onDeliveryChange ? (
            <ReviewDeliverySelector
              value={proposal.reminderDelivery}
              onChange={onDeliveryChange}
              busy={busy}
              accent={accent}
              testIDPrefix={testIDPrefix}
            />
          ) : null}

          {expired ? (
            <>
              <Text
                style={[styles.footnote, {color: colors.error}]}
                accessibilityLiveRegion="polite"
                testID={`${testIDPrefix}-expired`}
              >
                This review expired, so nothing was saved. Ask again to start
                over.
              </Text>
              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={[styles.button, themed.secondaryButton]}
                  onPress={onDismiss}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss expired review"
                  testID={`${testIDPrefix}-dismiss`}
                >
                  <Text style={[styles.buttonText, themed.primaryText]}>
                    Dismiss
                  </Text>
                </TouchableOpacity>
              </View>
            </>
          ) : (
            <>
              <Text style={[styles.footnote, themed.secondaryText]}>
                {proposal.destructive
                  ? 'Nothing is removed until you confirm. This review expires in 30 minutes.'
                  : 'Nothing is saved until you confirm. This review expires in 30 minutes.'}
              </Text>
              <View style={styles.buttonRow}>
                {canEdit ? (
                  <TouchableOpacity
                    style={[
                      styles.button,
                      styles.editButton,
                      themed.secondaryButton,
                    ]}
                    onPress={openEditor}
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={`Edit: ${action}`}
                    accessibilityState={{disabled: busy}}
                    testID={`${testIDPrefix}-edit`}
                  >
                    <Pencil size={14} color={colors.textPrimary} />
                    <Text style={[styles.buttonText, themed.primaryText]}>
                      Edit
                    </Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  style={[styles.button, themed.secondaryButton]}
                  onPress={onCancel}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel: ${action}`}
                  accessibilityState={{disabled: busy}}
                  testID={`${testIDPrefix}-cancel`}
                >
                  <Text style={[styles.buttonText, themed.primaryText]}>
                    Cancel
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.button,
                    {backgroundColor: accent},
                    busy && styles.buttonBusy,
                  ]}
                  onPress={onConfirm}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={`Confirm: ${action}`}
                  accessibilityState={{disabled: busy, busy}}
                  testID={`${testIDPrefix}-confirm`}
                >
                  {busy ? (
                    <ActivityIndicator
                      size="small"
                      color={colors.textOnPrimary}
                    />
                  ) : (
                    <Text
                      style={[styles.buttonText, {color: colors.textOnPrimary}]}
                    >
                      Confirm
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            </>
          )}
        </>
      )}
    </View>
  );
};

const getThemedStyles = (colors: ThemeColors) => ({
  card: {backgroundColor: colors.cardBg},
  primaryText: {color: colors.textPrimary},
  secondaryText: {color: colors.textSecondary},
  assumptions: {backgroundColor: colors.inputBg},
  secondaryButton: {
    backgroundColor: colors.inputBg,
    borderColor: colors.border,
  },
});

const styles = StyleSheet.create({
  card: {
    width: '100%',
    borderWidth: 1,
    borderRadius: Layout.borderRadiusCard,
    padding: Spacing.lg,
    marginVertical: Spacing.sm,
    gap: Spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  kicker: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  action: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.bodyLarge,
    fontWeight: '700',
    marginBottom: Spacing.xxs,
  },
  line: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
    lineHeight: 20,
  },
  detailsBox: {
    borderWidth: 1,
    borderRadius: Layout.borderRadiusButton,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    marginTop: Spacing.xxs,
    gap: Spacing.xs,
  },
  detailsScroll: {
    maxHeight: 200,
  },
  detailLine: {
    lineHeight: 21,
  },
  detailLabel: {
    fontWeight: '700',
  },
  detailStatusLead: {
    fontWeight: '600',
  },
  assumptions: {
    borderRadius: Layout.borderRadiusButton,
    padding: Spacing.sm,
    marginTop: Spacing.xs,
    gap: Spacing.xxs,
  },
  sectionLabel: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.caption,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  warningRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.xs,
    marginTop: Spacing.xs,
  },
  warningText: {
    flex: 1,
  },
  alternatives: {
    marginTop: Spacing.sm,
    gap: Spacing.xs,
  },
  alternativeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
  },
  alternativeChip: {
    borderWidth: 1,
    borderRadius: Layout.borderRadiusCard,
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.sm,
    minHeight: 36,
    justifyContent: 'center',
  },
  alternativeText: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
  },
  footnote: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
    marginTop: Spacing.sm,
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
  editButton: {
    flexDirection: 'row',
    gap: Spacing.xs,
  },
  buttonBusy: {
    opacity: 0.7,
  },
  buttonText: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.body,
    fontWeight: '700',
  },
});
