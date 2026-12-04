/**
 * Call Lafina 2.0 Task & Reminder Draft Review Card (F-030, P07-01).
 *
 * Dedicated structured card for preparing tasks and scheduled alarms.
 * Displays title, due date, trigger time, priority assumptions, and warnings.
 * Preserves transaction boundaries: no writes to SQLite until Confirm.
 */

import React, {useEffect, useState} from 'react';
import {StyleSheet, Text, TouchableOpacity, View} from 'react-native';
import {Bell, CircleAlert, CheckSquare, Pencil} from 'lucide-react-native';
import {Fonts, FontSize, Layout, Spacing} from '../../../theme';
import {useTheme} from '../../../contexts/ThemeContext';
import {useThemedStyles} from '../../../theme/createThemedStyles';
import type {ThemeColors} from '../../../contexts/ThemeContext';
import type {
  CommandProposal,
  ReviewEditPatch,
} from '../../../../ai/nlu/commandReview';
import type {ReminderDeliveryStyle} from '../../../../storage/reminderDeliveryStyleStore';
import {
  ReviewDeliverySelector,
  ReviewInlineEditor,
} from '../../chat/ReviewInlineEditor';
import {ConfirmSaveButton} from './ConfirmSaveButton';
import {CardDetailLine} from './CardDetailLine';

export interface ReminderDraftCardProps {
  proposal: CommandProposal;
  expired?: boolean;
  busy?: boolean;
  /** The card was just saved: it shows "Saved" while it leaves. */
  saved?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  onEdit?: (patch: ReviewEditPatch) => unknown;
  onDeliveryChange?: (style: ReminderDeliveryStyle) => void;
  editError?: string | null;
  testIDPrefix?: string;
}

export const ReminderDraftCard: React.FC<ReminderDraftCardProps> = ({
  proposal,
  expired = false,
  busy = false,
  saved = false,
  onConfirm,
  onCancel,
  onDismiss,
  onEdit,
  onDeliveryChange,
  editError,
  testIDPrefix = 'reminder-draft',
}) => {
  const {colors} = useTheme();
  const themed = useThemedStyles(getThemedStyles);

  const isReminder = proposal.intent === 'create_reminder';
  const Icon = isReminder ? Bell : CheckSquare;
  const accent = proposal.destructive ? colors.error : colors.primary;
  const actionText = `${proposal.heading} “${proposal.title}”`;
  const fields = proposal.draftFields ?? null;
  const canEdit = Boolean(!expired && !saved && fields && onEdit);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEditing(false);
  }, [proposal.operationId, expired, saved, fields]);

  return (
    <View
      style={[styles.card, themed.card, {borderColor: accent}]}
      accessibilityLabel={`Review task before saving: ${actionText}`}
      testID={`${testIDPrefix}-card`}
    >
      <View testID="reminder-draft-card" pointerEvents="none" />
      <View style={styles.headerRow}>
        <Icon size={16} color={accent} />
        <Text
          style={[styles.kicker, {color: accent}]}
          accessibilityRole="header"
        >
          {isReminder ? 'Reminder Review' : 'Task Review'}
        </Text>
      </View>

      <Text
        style={[styles.action, themed.primaryText]}
        testID={`${testIDPrefix}-action`}
      >
        <Text style={[styles.actionVerb, themed.secondaryText]}>
          {`${proposal.heading} `}
        </Text>
        <Text style={styles.actionTitle}>{`“${proposal.title}”`}</Text>
      </Text>

      {editing && fields && !expired && !saved && onEdit ? (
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
          <View style={[styles.detailsBox, themed.detailsBox]}>
            {proposal.details.map((line, index) => (
              <CardDetailLine
                key={`detail-${index}`}
                line={line}
                testID={`${testIDPrefix}-detail-${index}`}
              />
            ))}
          </View>

          {proposal.assumptions.length > 0 ? (
            <View
              style={[styles.assumptionsBox, themed.assumptionsBox]}
              testID={`${testIDPrefix}-assumptions`}
            >
              <Text style={[styles.sectionLabel, themed.secondaryText]}>
                Assumed Defaults
              </Text>
              {proposal.assumptions.map((line, index) => (
                <Text
                  key={`assump-${index}`}
                  style={[styles.line, themed.primaryText]}
                >
                  {line}
                </Text>
              ))}
            </View>
          ) : null}

          {proposal.warnings.map((line, index) => (
            <View
              key={`warn-${index}`}
              style={styles.warningRow}
              testID={`${testIDPrefix}-warning`}
            >
              <CircleAlert size={14} color={colors.warning} />
              <Text style={[styles.line, styles.warningText, themed.primaryText]}>
                {line}
              </Text>
            </View>
          ))}

          {!expired && !saved && proposal.reminderDelivery && onDeliveryChange ? (
            <ReviewDeliverySelector
              value={proposal.reminderDelivery}
              onChange={onDeliveryChange}
              busy={busy}
              accent={accent}
              testIDPrefix={testIDPrefix}
            />
          ) : null}

          {expired ? (
            <View style={styles.expiredContainer}>
              <Text
                style={[styles.footnote, {color: colors.error}]}
                testID={`${testIDPrefix}-expired`}
              >
                This proposal expired. Nothing was saved to your tasks or reminders.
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
            </View>
          ) : (
            <View style={styles.footerContainer}>
              <Text style={[styles.footnote, themed.secondaryText]}>
                {saved ? 'Saved.' : 'Nothing is saved until you confirm.'}
              </Text>
              <View style={styles.buttonRow}>
                {canEdit ? (
                  <TouchableOpacity
                    style={[
                      styles.button,
                      styles.editButton,
                      themed.secondaryButton,
                    ]}
                    onPress={() => setEditing(true)}
                    disabled={busy || saved}
                    accessibilityRole="button"
                    accessibilityLabel={`Edit: ${actionText}`}
                    accessibilityState={{disabled: busy || saved}}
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
                  disabled={busy || saved}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel: ${actionText}`}
                  accessibilityState={{disabled: busy || saved}}
                  testID={`${testIDPrefix}-cancel`}
                >
                  <Text style={[styles.buttonText, themed.primaryText]}>
                    Cancel
                  </Text>
                </TouchableOpacity>
                <ConfirmSaveButton
                  busy={busy}
                  saved={saved}
                  color={accent}
                  onPress={onConfirm}
                  accessibilityLabel={`Confirm: ${actionText}`}
                  testID={`${testIDPrefix}-confirm`}
                  buttonStyle={styles.button}
                  busyStyle={styles.buttonBusy}
                  textStyle={styles.buttonText}
                />
              </View>
            </View>
          )}
        </>
      )}
    </View>
  );
};

const getThemedStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    detailsBox: {
      backgroundColor: colors.inputBg,
    },
    card: {
      backgroundColor: colors.surface,
    },
    primaryText: {
      color: colors.textPrimary,
    },
    secondaryText: {
      color: colors.textSecondary,
    },
    assumptionsBox: {
      backgroundColor: colors.inputBg,
      borderColor: colors.border,
    },
    secondaryButton: {
      backgroundColor: colors.inputBg,
      borderColor: colors.border,
      borderWidth: 1,
    },
  });

const styles = StyleSheet.create({
  card: {
    marginVertical: Spacing.xs,
    padding: Spacing.md,
    borderRadius: Layout.borderRadiusCard,
    borderWidth: 1.5,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    marginBottom: Spacing.xs,
  },
  kicker: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
    textTransform: 'uppercase',
  },
  action: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.bodyLarge,
    lineHeight: 24,
    marginBottom: Spacing.sm,
  },
  actionVerb: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
  },
  actionTitle: {
    fontWeight: '700',
  },
  detailsBox: {
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: Spacing.xs,
  },
  line: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
    lineHeight: 20,
    marginVertical: 2,
  },
  assumptionsBox: {
    marginTop: Spacing.xs,
    padding: Spacing.sm,
    borderRadius: Layout.borderRadiusButton,
    borderWidth: 1,
  },
  sectionLabel: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.small,
    marginBottom: 2,
  },
  warningRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    marginTop: Spacing.xs,
  },
  warningText: {
    flex: 1,
  },
  expiredContainer: {
    marginTop: Spacing.sm,
  },
  footerContainer: {
    marginTop: Spacing.sm,
  },
  footnote: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
    marginBottom: Spacing.xs,
  },
  buttonRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: Spacing.sm,
  },
  button: {
    minHeight: 44,
    minWidth: 84,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: Layout.borderRadiusButton,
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
  },
});
