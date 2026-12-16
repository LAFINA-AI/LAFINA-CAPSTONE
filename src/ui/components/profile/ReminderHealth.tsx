import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { TriangleAlert } from 'lucide-react-native';
import { ToolSheet } from '../tools';
import { useTheme } from '../../contexts/ThemeContext';
import { useThemedStyles } from '../../theme/createThemedStyles';
import type { ThemeColors } from '../../contexts/ThemeContext';
import { Fonts, FontSize, Spacing } from '../../theme';
import { readReminderHealth, recoverReminderHealth, scheduleTestReminderCall } from '../../../scheduler/reminderHealth';
import type { ReminderChannel } from '../../../scheduler/reminderAlarm';
import type { ReminderHealthSnapshot } from '../../../scheduler/reminderHealth';
import {
  openExactAlarmSettings,
  openFullScreenIntentSettings,
  openNotificationSettings,
} from '../../../scheduler/reminderAlarm';
import {
  getAlarmHealth,
  needsBatteryGuidance,
  openBatterySettings,
  ringTestAlarm,
} from '../../../scheduler/alarmService';
import type { AlarmHealth } from '../../../scheduler/alarmService';

interface ReminderHealthProps {
  userId: string;
  visible: boolean;
  onClose: () => void;
}

const access = (value: boolean | undefined): string =>
  value === undefined ? 'Unavailable' : value ? 'Allowed' : 'Not allowed';

const channelLabel = (value?: ReminderChannel) => {
  switch (value) {
    case 'blocked': return 'Blocked';
    case 'silent': return 'Silent';
    case 'standard': return 'Sound on, no pop-up';
    case 'high': return 'Sound on, high priority';
    default: return 'Unavailable';
  }
};

/**
 * AGY-PORT 09: Android access next to this device's delivery evidence, for
 * the signed-in owner only. Neither part claims that a reminder will ring.
 * Refreshes on open and whenever the app returns from system settings; a
 * result for an earlier owner or an earlier open is discarded.
 */
export const ReminderHealth: React.FC<ReminderHealthProps> = ({ userId, visible, onClose }) => {
  const { colors } = useTheme();
  const themed = useThemedStyles(getThemedStyles);
  const [snapshot, setSnapshot] = useState<ReminderHealthSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [alarmHealth, setAlarmHealth] = useState<AlarmHealth | null>(null);
  const epoch = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const current = ++epoch.current;
    setLoading(true);
    const value = await readReminderHealth(userId);
    const alarms = await getAlarmHealth();
    if (current !== epoch.current) return;
    setSnapshot(value.userId === userId ? value : null);
    setAlarmHealth(alarms);
    setLoading(false);
  }, [userId]);

  useEffect(() => {
    if (!visible) return undefined;
    setSnapshot(null);
    setMessage('');
    setBusy(false);
    void refresh();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void refresh();
    });
    return () => {
      epoch.current += 1;
      subscription.remove();
    };
  }, [visible, refresh]);

  const openSettings = async (open: () => Promise<void>) => {
    if (busy) return;
    const current = epoch.current;
    setBusy(true);
    try {
      await open();
    } catch {
      if (current === epoch.current) {
        setMessage('Android settings could not open. Open LAFINA in the system app settings.');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const retry = async () => {
    if (busy) return;
    const current = epoch.current;
    setBusy(true);
    setMessage('Requesting registration…');
    try {
      const result = await recoverReminderHealth(userId);
      if (current !== epoch.current) return;
      setMessage(result.message);
      await refresh();
    } catch {
      if (current === epoch.current) {
        setMessage('Could not refresh reminder registration. Try again.');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const shown = snapshot && snapshot.userId === userId ? snapshot : null;
  const local = shown?.local ?? null;
  const permissions = shown?.permissions ?? null;

  const testCall = async () => {
    if (busy) return;
    const current = epoch.current;
    setBusy(true);
    try {
      const scheduled = await scheduleTestReminderCall(userId);
      if (current !== epoch.current) return;
      setMessage(scheduled
        ? 'Test call scheduled in 1 minute. Lock your phone now. Android settings can affect timing and sound.'
        : 'Could not confirm the test call. Check your reminders and tap Retry reminder registration.');
      await refresh();
    } catch {
      if (current === epoch.current) setMessage('Could not set the test call. Check your reminders.');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const button = (label: string, onPress: () => void, testID: string) => (
    <TouchableOpacity
      key={label}
      testID={testID}
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={[styles.button, themed.button, busy && styles.disabled]}
    >
      <Text style={[styles.buttonText, themed.text]}>{label}</Text>
    </TouchableOpacity>
  );

  const row = (label: string, value: string | number, testID: string) => (
    <View style={styles.row} key={testID}>
      <Text style={[styles.rowLabel, themed.muted]}>{label}</Text>
      <Text testID={testID} style={[styles.rowValue, themed.text]}>
        {String(value)}
      </Text>
    </View>
  );

  return (
    <ToolSheet visible={visible} title="Alarm & Reminder Health" onClose={onClose}>
      <Text style={[styles.section, themed.text]}>Android access</Text>
      {shown || !loading ? (
        <>
          {row('Notifications', access(permissions?.notificationsEnabled), 'health-notifications')}
          {row('Call channel', channelLabel(permissions?.callChannel), 'health-call-channel')}
          {row('Reminder channel', channelLabel(permissions?.reminderChannel), 'health-notify-channel')}
          {row('Exact alarms', access(permissions?.canScheduleExactAlarms), 'health-exact')}
          {row(
            'Full-screen calls',
            access(permissions?.canUseFullScreenIntent),
            'health-full-screen',
          )}
        </>
      ) : (
        <Text style={themed.muted}>Checking…</Text>
      )}
      <Text style={[styles.note, themed.muted]}>
        Allowed means your phone can deliver reminders. It does not show that one rang. Without exact alarms, reminders can be late.
      </Text>

      <Text style={[styles.section, themed.text]}>Reminders on this device</Text>
      {local ? (
        <>
          {row('Upcoming', local.armed, 'health-armed')}
          {row('Accepted by Android', local.registered, 'health-registered')}
          {row('Of those, inexact (may be late)', local.inexact, 'health-inexact')}
          {row('Waiting to register', local.queued, 'health-queued')}
          {row('Registration failed', local.blocked, 'health-blocked')}
          {row('Held back (already done)', local.suppressed, 'health-suppressed')}
          {row('Ringing now', local.ringing, 'health-ringing')}
        </>
      ) : (
        <Text testID="health-local-unavailable" style={themed.muted}>
          {loading && !shown ? 'Checking…' : 'Delivery records unavailable.'}
        </Text>
      )}

      <Text style={[styles.section, themed.text]}>Alarms &amp; battery saver</Text>
      {alarmHealth?.available ? (
        <>
          {row(
            'Battery optimisation',
            alarmHealth.ignoringBatteryOptimizations ? 'Exempt' : 'Optimised',
            'health-battery',
          )}
          {row('Background activity', alarmHealth.backgroundRestricted == null
            ? 'Unavailable' : alarmHealth.backgroundRestricted ? 'Restricted' : 'No Android restriction reported',
            'health-background')}
          {needsBatteryGuidance(alarmHealth) && (
            <View
              accessibilityRole="alert"
              style={[
                styles.batteryWarningCard,
                {
                  borderColor: colors.warning,
                  backgroundColor: colors.cardBg,
                },
              ]}
            >
              <View style={styles.batteryWarningHeader}>
                <TriangleAlert size={16} color={colors.warning} />
                <Text style={[styles.batteryWarningTitle, themed.text]}>
                  This phone’s battery saver may stop alarms
                </Text>
              </View>
              <Text testID="health-battery-guidance" style={[styles.batteryWarningBody, themed.muted]}>
                {`On ${alarmHealth.manufacturer} phones the battery saver can stop alarms. In Battery settings, set LAFINA to "Don't optimize" or "No restrictions", and allow it to start in the background.`}
              </Text>
            </View>
          )}
          {button('Battery settings', () => void openSettings(async () => {
            await openBatterySettings();
          }), 'health-open-battery')}
          {button('Test alarm in 1 minute', () => {
            void ringTestAlarm(60).then(at =>
              setMessage(
                at
                  ? 'Test alarm scheduled in 1 minute. Check the alarm volume and lock your phone now.'
                  : 'The test alarm could not be set.',
              ),
            );
          }, 'health-test-alarm')}
          <Text style={[styles.note, themed.muted]}>
            The call test saves a reminder with your usual sync settings. Run each test separately.
          </Text>
          {button('Test reminder call in 1 minute', () => void testCall(), 'health-test-call')}
        </>
      ) : (
        <Text style={themed.muted}>
          {loading ? 'Checking…' : 'Alarm checks are available on Android only.'}
        </Text>
      )}

      {button('Refresh', () => void refresh(), 'health-refresh')}
      {button('Notification settings', () => void openSettings(openNotificationSettings), 'health-open-notifications')}
      {button('Exact alarm access', () => void openSettings(openExactAlarmSettings), 'health-open-exact')}
      {button(
        'Full-screen call access',
        () => void openSettings(openFullScreenIntentSettings),
        'health-open-full-screen',
      )}
      {button('Retry reminder registration', () => void retry(), 'health-retry')}
      {message ? (
        <Text testID="health-message" accessibilityLiveRegion="polite" style={[styles.note, themed.text]}>
          {message}
        </Text>
      ) : null}

      {local && local.recent.length > 0 && (
        <>
          <Text style={[styles.section, themed.text]}>Recent delivery records</Text>
          {local.recent.map((item, index) => (
            <Text key={`${item.at}-${index}`} style={[styles.recent, themed.muted]}>
              {`${new Date(item.at).toLocaleString()}  ${item.label}`}
            </Text>
          ))}
        </>
      )}
    </ToolSheet>
  );
};

const styles = StyleSheet.create({
  section: {
    fontFamily: Fonts.heading,
    fontSize: FontSize.body,
    fontWeight: 'bold',
    marginTop: Spacing.md,
    marginBottom: Spacing.sm,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  rowLabel: {
    flex: 1,
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
  },
  rowValue: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
    fontWeight: '600',
  },
  note: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
    marginTop: Spacing.sm,
  },
  button: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: Spacing.md,
    marginTop: Spacing.sm,
  },
  buttonText: {
    fontFamily: Fonts.body,
    fontSize: FontSize.body,
  },
  disabled: {
    opacity: 0.5,
  },
  recent: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
    paddingVertical: 2,
  },
  batteryWarningCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: Spacing.md,
    marginTop: Spacing.sm,
    gap: 6,
  },
  batteryWarningHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  batteryWarningTitle: {
    flex: 1,
    fontFamily: Fonts.heading,
    fontSize: FontSize.body,
    fontWeight: '700',
  },
  batteryWarningBody: {
    fontFamily: Fonts.body,
    fontSize: FontSize.small,
    lineHeight: 18,
  },
});

const getThemedStyles = (colors: ThemeColors) => ({
  text: {
    color: colors.textPrimary,
  },
  muted: {
    color: colors.textSecondary,
  },
  button: {
    borderColor: colors.border,
  },
});
