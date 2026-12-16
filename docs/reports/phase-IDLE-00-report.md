# IDLE-00 — Locked-screen delivery investigation

**Scope** Investigation only, 16 December 2026 at 02:52 UTC for an Infinix Hot 50 Pro+. The reported symptom was silence with the screen off, followed by an alert on unlock or opening LAFINA. The exact alert type and installed version are unknown. This assumes a powered-on, sleeping phone.

**Revision** `main` at `f245bb0fa53448b7c134b65c0a4e5e5d1285f5f6`, app 1.0.12, Android version code 108.
**Status** READY FOR REVIEW for investigation only. Device validation remains open. No app code, release or phone settings changed.

## 1. Findings

**Reopening can trigger a call that was never registered with Android.** The scheduler stops its JavaScript poller when the app backgrounds. If registration failed and no retry succeeded before sleep, there is no native alert for that reminder. On return the app checks pending calls, then scans for overdue reminders. A two-minute-old failed registration reproduced one `jsFallback` call event. The fallback starts a ringtone only in a resumed app. More than 15 minutes late, the normal overdue scan marks an unprotected reminder missed. The 15 minutes apply to this scan, not to every native call or retry.

- [App.tsx](../../App.tsx#L877) and [reminderRescheduler.ts](../../src/scheduler/reminderRescheduler.ts#L37) handle resume. [reminderPoller.ts](../../src/scheduler/reminderPoller.ts#L45) claims and emits the fallback. [IncomingCallScreen.tsx](../../src/ui/screens/IncomingCallScreen.tsx#L595) starts its sound.
- Calendar saves the local reminder first and logs any rejected native booking [in the editor](../../src/ui/screens/calendar/hooks/useScheduleItemModal.ts#L326). A retry needs another reconciliation. A failed booking on the affected phone is plausible but unconfirmed.

**A delayed reminder can also disappear on resume.** This is the highest-priority confirmed defect. The overdue scan counts a due item as `triggered` before any alert. It then runs [reconciliation](../../src/scheduler/deliveryReconciler.ts#L138), which retains only future jobs and [cancels](../../src/scheduler/deliveryReconciler.ts#L227) the overdue Android registration. The local registration receipt remains. The [fallback](../../src/scheduler/deliveryReconciler.ts#L338) trusts that receipt even after a successful live listing comes back empty. Neither path delivers. This reproduced for exact and inexact bookings. The health view still counted one registered reminder. An already-fired native call can separately open through the pending-call queue.

**Calendar alarms have a different failure mode.** The native [alarm scheduler](../../android/app/src/main/java/com/lafina/capstone/LafinaAlarms.kt#L62) cancels previous bookings before replacement. A failed [booking pass](../../src/scheduler/alarmService.ts#L153) resolves after logging a warning. [Calendar](../../src/ui/screens/calendar/components/AlarmsView.tsx#L433) still calculates a next time from the saved definition. A rejected booking reproduced that mismatch. Calendar alarms use a native media service and alarm volume. The reminder fallback above does not replay a missed Calendar alarm. A past dated one-shot can be [retired on reconciliation](../../android/app/src/main/java/com/lafina/capstone/LafinaAlarmModule.kt#L70) without a ring.

**Two other timing hazards reproduced.** A job inserted while Android registrations are being listed can be absent from the current pass but included in the [cached change fingerprint](../../src/scheduler/deliveryReconciler.ts#L429), skipping the next poll until a new change or an unconditional pass. For a live inexact booking the foreground poller can claim the reminder up to 30 seconds early. The test used 20 seconds. Once claimed, the native alarm is cancelled and pausing stops foreground audio. The conditions on the phone remain unknown.

## 2. What Android and the app can report

- [Native reminder delivery](../../android/app/src/main/java/com/lafina/capstone/LafinaReminderModule.kt#L695) uses `setAlarmClock` for calls and `setExactAndAllowWhileIdle` for notification-only alerts when available. Both reminders and Calendar alarms can fall back to an inexact booking. Android documents [alarm timing](https://developer.android.com/develop/background-work/services/alarms) and [idle limits](https://developer.android.com/training/monitoring-device-state/doze-standby).
- A [locked reminder call](../../android/app/src/main/java/com/lafina/capstone/LafinaReminderModule.kt#L889) depends on a high-importance notification with ringtone audio and a full-screen intent. The native lock-screen call activity has no independent alarm player. The app checks notification access globally. The active reminder channels can have separate [sound and importance settings](https://developer.android.com/develop/ui/views/notifications/channels). Android also [controls full-screen access](https://source.android.com/docs/core/permissions/fsi-limits).
- The [health sheet](../../src/ui/components/profile/ReminderHealth.tsx#L184) labels any app outside the [power allowlist](https://developer.android.com/reference/android/os/PowerManager#isIgnoringBatteryOptimizations(java.lang.String)) “Restricted”. The test app had `ignoresOptimization=false` and `bgRestricted=false` at the same time. LAFINA never checks [isBackgroundRestricted](https://developer.android.com/reference/android/app/ActivityManager#isBackgroundRestricted()). Manufacturer-specific restrictions remain possible. The model name and this label cannot establish the cause.
- [Delivery records](../../src/storage/reminderHealthStore.ts#L39) label a successful return from `notify()` as “Notification shown”. That does not establish visibility or sound. `posted_notification` and `call_timeout` lack specific labels. [Displayed timestamps](../../src/ui/components/profile/ReminderHealth.tsx#L249) truncate UTC strings without converting them to local time.

## 3. Verification

| Check | Result |
| --- | --- |
| Scheduler investigation with in-memory SQLite and a fake native registry | All 8 cases reproduced their predicted behavior. These tests characterize the current defects. [Case results](evidence/idle-alerts-2026-12-16/scheduler.log) |
| Android JVM tests | 115 passed across 13 suites. |
| `npm run preflight` | TypeScript and ESLint passed. Jest had 3,533 passed, 2 failed and 1 skipped. The two failures in `__tests__/audit/batch2CardEditButtons.test.tsx` at lines 105 and 258 reproduced in isolation. All six tests in that suite passed when the test process alone used its 4 December 2026 reference date. No test was edited to change the gate. |
| `npm run check:architecture` | Passed independently after Jest stopped preflight. [Verification log](evidence/idle-alerts-2026-12-16/verification.log) |
| Infinix Hot 50 Pro+, installed app, prolonged idle, physical sound and vibration, reboot, PIN unlock | NOT RUN. Owner will check on the handset. No USB debugging needed. |

### Native code test

A disposable Android 15 / API 35 x86_64 emulator (`sdk_gphone64_x86_64`, AVD `LafinaIdle35`) ran a separate debug package with 16 hash-matched Kotlin files from this checkout, the relevant manifest declarations and a small launcher. The launcher set up a synthetic guest and invoked `scheduleRegistration` or `bookTest` directly. It bypassed React Native, SQLite, real profiles, app startup and the production save flow. No phone was used. Audio output was disabled on the emulator.

| Scenario | Observed result before manual unlock |
| --- | --- |
| Call with notifications allowed | No app PID before the due time. The screen woke and `ReminderCallActivity` had focus. The native fired receipt was 5.465 seconds after the target on this loaded emulator. |
| Call with notifications denied | Exact and full-screen access remained allowed. Android fired the receiver. LAFINA wrote `posted`, the screen stayed asleep, and on test launch there were zero active notifications and one pending call. This is a false-positive delivery record. |
| Clock test alarm | The isolated rerun started with no app PID before the due time. The screen woke. `AlarmRingingActivity` had focus and `LafinaAlarmService` was in the foreground with notification 7402. |
| Notification only | The emulator entered deep idle. Notification 7303 was present with the screen still asleep, as expected. |

[Filtered emulator records](evidence/idle-alerts-2026-12-16/android.log) show the actual idle states. Forced deep idle stopped at `INACTIVE` for imminent alarm-clock bookings. These are screen-off tests. Earlier runs retained previous alarms, and one alarm setup lost its emulator connection briefly. The table uses only the isolated runs. An emulator cannot establish how Infinix handles background restrictions. Single observations only. No benchmark JSON, percentiles or physical audio measurements.

### Reproduction commands and local logs

Run from the checkout root. Temporary diagnostic fixtures and raw logs are local in `tmp/idle-alert-check/`. The native harness uses synthetic data only. It must never replace the installed app.

```powershell
npm run preflight
npm run check:architecture
.\android\gradlew.bat -p android --offline --no-daemon --max-workers=3 :app:testDebugUnitTest
node node_modules/jest/bin/jest.js --runInBand --testMatch '<rootDir>/tmp/idle-alert-check/idle.test.ts' --verbose
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/audit/batch2CardEditButtons.test.tsx
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/audit/batch2CardEditButtons.test.tsx --setupFilesAfterEnv='<rootDir>/tmp/idle-alert-check/card-reference.js'
.\android\gradlew.bat --offline --no-daemon --max-workers=2 -p tmp/idle-alert-check/harness assembleDebug
```

For the scheduler cases the test uses the registry helpers in `__tests__/scheduler/agyPort03Delivery.test.ts`. With a pending reminder at now minus 120 seconds, compare a failed receipt and no native registration against a registered receipt and a matching delayed registration. Run `rescheduleUserReminders(owner)`, then inspect cancellation, the foreground claim, emitted call count and remaining registration. For the native tests the launcher scheduled each alert 18 seconds ahead, returned home and put the screen to sleep. The test attempted deep idle, checked power, window, notification and service state and read the synthetic delivery receipts. Only the test package changed permissions.

## 4. Recommendations for a separately approved fix

1. Preserve overdue, current-owner registrations during the grace period until the native receiver or foreground fallback atomically claims them. Check live state and prior claims before dispatch. Keep the generation, account and already-delivered checks to avoid double rings. Recheck changes made during an in-progress pass.
2. Report per-alarm booking failures and retry eligible future items. A saved definition must be distinguishable from a confirmed Android booking. Keep notification-only reminders notification-only.
3. Show actual background restriction, battery optimization, active channel importance and sound separately. Record native firing, notification request, blocking and lock-screen opening separately. Display local timestamps. Include a timed reminder-call test alongside the alarm test.

## 5. Phone checklist after a fix is available

1. On the updated app, open **Profile → Reminders & schedule → Check my reminders work**. Record notification, exact alarm and full-screen access, plus any failed or inexact registrations. Check the Android reminder-call and notification channels and ring and alarm volumes. Keep the original settings for a baseline.
2. Run **Test alarm in 1 minute**. Return home and lock the powered-on phone. Expect the alarm screen and alarm sound before unlocking. Dismiss it. Repeat with a real one-shot Calendar alarm.
3. Separately create a call-style reminder and a notification-only reminder. Use their reminder times, allowing for any lead time. Leave the phone unplugged and locked, including a longer idle interval. Expect a ringing call screen and then, for the separate notification-only case, a notification without a call. No mic use before answering.
4. If one fails, note the scheduled time, first sound, first visible alert, unlock and app-open times separately. Check **Recent delivery records** under **Check my reminders work** and the app's actual Android background setting. Compare one change at a time. Keep private reminder text out of screenshots.

## 6. Scope and decision

Only this report and filtered evidence were added to the checkout for review. No app source, release, policy, ADR, schema, backend, phone settings or credentials changed. The two date-sensitive Jest failures remain open. This investigation does not certify a fix, and no update was published.
