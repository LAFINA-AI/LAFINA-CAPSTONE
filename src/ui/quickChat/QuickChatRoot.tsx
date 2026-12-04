import React, {useCallback, useEffect, useRef, useState} from 'react';
import {DeviceEventEmitter, StyleSheet, View} from 'react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {ThemeProvider, useTheme} from '../contexts/ThemeContext';
import {db, initDatabase, onAlarmsChanged, userStore} from '../../storage';
import {
  hasActiveAlarmLifecycle,
  reconcileAlarms,
} from '../../scheduler/alarmService';
import {backendSelection} from '../../cloud/backendSelection';
import {floatingAssistantNative} from '../../utils/floatingAssistantNative';
import {QuickChatPanel} from './QuickChatPanel';
import type {QuickChatPanelState} from './QuickChatPanel';
import {quickChatPresence} from './quickChatPresence';
import {confirmLaunch} from '../../updates';

/** Native `QuickChatActivity.EVENT_VISIBILITY`, sent before the host resumes. */
export const QUICK_CHAT_VISIBILITY_EVENT = 'LAFINA_QUICK_CHAT_VISIBILITY';

let visibilityBridge: {remove: () => void} | null = null;
/** True after Quick Chat's own `initDatabase` succeeded in this JS runtime. */
let storagePrepared = false;

/** Test-only reset. */
export const resetQuickChatStorageForTests = (): void => {
  storagePrepared = false;
};

/**
 * Keeps `quickChatPresence.isOpen()` equal to "the Quick Chat activity is
 * the resumed LAFINA screen". Installed once when the bundle loads (this
 * module is imported by `index.js`), so the main root's AppState handler
 * sees the flag even before the Quick Chat root renders.
 */
export const installQuickChatVisibilityBridge = (): void => {
  if (visibilityBridge) return;
  visibilityBridge = DeviceEventEmitter.addListener(
    QUICK_CHAT_VISIBILITY_EVENT,
    (event: {visible?: unknown} | null) => {
      quickChatPresence.setOpen(event?.visible === true);
    },
  );
};

installQuickChatVisibilityBridge();

type Phase =
  | {kind: 'loading'}
  | {kind: 'panel'; state: QuickChatPanelState; userId: string | null};

/** Sends the theme's primary color to the orb (it is drawn natively). */
const OrbColorSync: React.FC = () => {
  const {colors} = useTheme();
  useEffect(() => {
    // Ignored by the wrapper unless it is #RRGGBB or #RRGGBBAA.
    void floatingAssistantNative.setOrbAppearance(colors.primary);
  }, [colors.primary]);
  return null;
};

/**
 * Floating LAFINA (ADR-036): the second React root, `LafinaQuickChat`,
 * rendered by `QuickChatActivity` on the shared React host. Storage is
 * ready before the theme reads any setting (ADR-036 Decision 8).
 */
export const QuickChatRoot: React.FC = () => {
  const [phase, setPhase] = useState<Phase>({kind: 'loading'});
  const mountedRef = useRef(true);
  const resolveGenRef = useRef(0);

  const resolve = useCallback(async () => {
    const gen = ++resolveGenRef.current;
    // Once prepared in this JS runtime, a reopen skips the schema pass; the
    // health check below still runs every time.
    if (!storagePrepared || db.getHealth().status !== 'ready') {
      try {
        await initDatabase();
        storagePrepared = true;
      } catch (error) {
        storagePrepared = false;
        console.warn('[QuickChat] Storage is not ready:', error);
      }
    }
    if (!mountedRef.current || resolveGenRef.current !== gen) return;
    const health = db.getHealth();
    if (health.status === 'unavailable' || health.status === 'quarantined') {
      setPhase({kind: 'panel', state: 'storage', userId: null});
      return;
    }
    try {
      backendSelection.applySaved();
    } catch (error) {
      console.warn('[QuickChat] Saved server could not be applied:', error);
    }
    let user: ReturnType<typeof userStore.getCurrentUser> = null;
    try {
      user = userStore.getCurrentUser();
    } catch (error) {
      console.warn('[QuickChat] Current student could not be read:', error);
    }
    if (!mountedRef.current || resolveGenRef.current !== gen) return;
    if (!user || user.isNewUser) {
      setPhase({kind: 'panel', state: 'no_user', userId: null});
      return;
    }
    setPhase({kind: 'panel', state: 'ready', userId: user.id});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // Mounting means the activity was just created and is coming to the front.
    const unmountPresence = quickChatPresence.mountRoot();
    void resolve();
    // Reopened later: the student may have signed out or switched in between.
    let wasOpen = quickChatPresence.isOpen();
    const unsubscribe = quickChatPresence.subscribe(() => {
      const nowOpen = quickChatPresence.isOpen();
      if (nowOpen && !wasOpen) void resolve();
      wasOpen = nowOpen;
    });
    return () => {
      mountedRef.current = false;
      resolveGenRef.current += 1;
      unsubscribe();
      unmountPresence();
    };
  }, [resolve]);

  // Keep native Android alarms booked if the student creates/edits/toggles an
  // alarm in Quick Chat while MainActivity's alarm lifecycle is not mounted.
  useEffect(() => {
    if (phase.kind !== 'panel' || phase.state !== 'ready' || !phase.userId) {
      return undefined;
    }
    const owner = phase.userId;
    return onAlarmsChanged(changedOwner => {
      if (changedOwner === owner && !hasActiveAlarmLifecycle(owner)) {
        void reconcileAlarms(owner).catch(() => undefined);
      }
    });
  }, [phase]);

  // Keep a downloaded app update only after storage initialized and the panel is ready.
  useEffect(() => {
    if (phase.kind === 'panel' && phase.state !== 'storage') {
      confirmLaunch();
    }
  }, [phase]);

  if (phase.kind === 'loading') {
    return <View style={styles.fill} testID="quick-chat-loading" />;
  }

  return (
    <SafeAreaProvider>
      <ThemeProvider userId={phase.userId}>
        <OrbColorSync />
        <QuickChatPanel userId={phase.userId} state={phase.state} />
      </ThemeProvider>
    </SafeAreaProvider>
  );
};

const styles = StyleSheet.create({fill: {flex: 1}});

export default QuickChatRoot;
