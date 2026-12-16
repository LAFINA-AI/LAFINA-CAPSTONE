# IDLE-01 — Android alarms and reminder calls while locked

**AWAITING DEVICE VALIDATION** · 16 December 2026 UTC · `main` · candidate `v1.0.13` · Android build 109

The owner requested fixes for the [IDLE-00 investigation](phase-IDLE-00-report.md), authorized the signed GitHub release after automated checks and reserved the Infinix Hot 50 Pro+ test for themselves. The base is `f245bb0fa53448b7c134b65c0a4e5e5d1285f5f6` (v1.0.12, build 108). No phone or USB connection was used.

## 1. Scope completed

This change covers a powered-on Android phone with the display off. A saved alarm and a reminder call can wake a sleeping phone through Android. Android controls exact timing, sound, background execution, notifications and full-screen access. The original cause on this specific handset remains unconfirmed.

## 2. Change summary

| Area | Behavior | Evidence |
| --- | --- | --- |
| Reminder scheduler, poller, delivery store and App lifecycle | The foreground check waits for the due time. A matching delayed alarm survives reconciliation during the existing 15-minute grace period. The broadcast and recovery share a native claim. A successful live listing can supersede a stale receipt. Delivery keeps the call or notification style. | `agyPort03Delivery.test.ts`, Android recovery probe |
| Registration and Calendar save | Read current jobs after listing, recheck the generation before scheduling, retry changed or failed work once and leave failures eligible for later retries. Warn if a Calendar alert still cannot register. | Scheduler and SQLite tests |
| Android alarm and reminder modules, receiver and service | Request the alarm-clock wakeup for alarms and calls. Try the exact idle API on rejection, then allow an inexact wakeup when necessary. Replace bookings in place. Save the occurrence time and fence duplicate broadcasts. A failure booking the next occurrence or call timeout no longer interrupts the current presentation. | `AlarmScheduleTest.kt`, locked-screen probe |
| Alarm list and store | Isolate individual booking failures. Retry against the same owner's unchanged definitions, clear stale next times, show failures with Retry and exclude unconfirmed alarms from the next-alarm calculation. | `alarms.test.tsx` |
| Reminder health and permission sheet | Report background restriction separately from battery optimisation, show channel sound and importance, and distinguish notification requests, blocking and lock-screen focus. Show local timestamps and exclude past receipts from upcoming counts. Add a one-minute reminder call test. | Profile and health tests |
| Release and fixtures | Bump the native version, add [student release notes](../releases/v1.0.13.md) and pin the date-sensitive card edit test to its own fixture time. | Preflight, release checks |

## 3. Tests and real outcomes

Automated results are in the [verification log](evidence/idle-fix-2026-12-16/verification.log) and [selected Android records](evidence/idle-fix-2026-12-16/android.log). The Android tests used a temporary debug package, a synthetic local guest and a small launcher on a headless Android 15 API 35 x86_64 emulator (`sdk_gphone64_x86_64`, AVD `LafinaIdle35`). The final harness matched all 16 applicable production Kotlin files by hash. It called the native entry points directly. App startup, the React Native save flow and real account data were outside this emulator test.

| Check | Procedure | Result |
| --- | --- | --- |
| TypeScript, ESLint, Jest, architecture | `npm run preflight` | PASS. All 268 suites passed, 3,546 tests passed and one was skipped. 550 modules and zero import cycles. |
| Release helper | `node --test scripts/tests/release-update.test.mjs` | PASS. All 8 tests passed. |
| Android | From android, JDK 17, `gradlew.bat --offline --no-daemon --max-workers=2 :app:testDebugUnitTest :app:assembleRelease -PreactNativeArchitectures=arm64-v8a` | PASS. 118 tests in 13 suites. Local signed APK passed apksigner, expected certificate, build 109 and arm64 checks. |
| Reminder call | Schedule a call, go home, sleep the display and remove the background test process. Check keyguard, alarm, process, window focus and native receipts. | PASS. No process at the pre-trigger sample. Android restarted it, woke the display and focused ReminderCallActivity. |
| Calendar alarm | Store a dated one-shot definition, call `LafinaAlarms.book` and repeat the same sleep and background process test. | PASS. AlarmRingingActivity focused, the alarm service ran in the foreground and the system recorded an alarm audio player. |
| Notification only | Force deep idle after scheduling, then check the active notification while still asleep. | PASS. Notification 7303 appeared in IDLE. |
| Notifications denied | Revoke notification permission for the test package and schedule a call. | PASS. Recorded `post_denied` and no active notification. The pending call was retained. |
| Recovery | Request the same missing notification twice after its due time. | PASS. One notification request and one duplicate claim rejection. |
| Infinix, physical sound, vibration, long unattended idle, reboot, PIN unlock and in-app install | Owner test below | NOT RUN |

The first short emulated alarm and call samples showed the receiver or service but did not yet confirm a visible screen. The repeat checked window focus with more time and a saved alarm. The emulator connection briefly dropped after the saved alarm evidence was captured and reconnected before the recovery probe. No audible output was enabled. No production device logs were collected.

The initial preflight identified a failure in the interrupted-cancellation test. The final code limits immediate retries to bookings and schedule changes, leaving an interrupted cancellation for the next pass. The unchanged test passed on rerun. The initial offline build lacked a release dependency, downloaded through Gradle. A later CMake error with the Android Studio Java runtime cleared on the workflow's JDK 17. GitHub's [release workflow](../../.github/workflows/release.yml) runs a separate build and signs the public artifacts for [v1.0.13](https://github.com/LAFINA-AI/LAFINA-CAPSTONE/releases/tag/v1.0.13). The verification log records the local build.

## 4. Timing and device coverage

All timings are single observations on an emulator under build load. For the final locked call, Android recorded firing 851 ms after target and lock-screen focus 3,931 ms after target. For the saved Calendar alarm, the firing record was 1,422 ms after target. During the earlier deep-idle notification test the firing record was 8,283 ms late. Android stayed INACTIVE when a clock alarm was imminent. Only the notification case demonstrated forced deep IDLE. These samples give no reliable p50, p95 or handset latency estimate. No benchmark JSON, speech benchmark or memory measurement applies.

## 5. Reliability, privacy and permissions

No added permissions, backend changes, microphone activation or new dependencies. The health test button deliberately creates a regular reminder with the user's normal sync settings and an explicit call style. The alarm test is temporary. Android can still delay inexact alarms. Disabled channels, silent mode, low volume, Do Not Disturb, background restrictions, a powered-off phone or a force-stopped app can limit delivery. The update cannot grant access or change the user's system settings.

## 6. Owner verification on the Infinix Hot 50 Pro+

1. Open **Profile → About → Check for updates**. Install **1.0.13** when prompted, reopen LAFINA and confirm the version. Keep the phone powered on.
2. Open **Profile → Reminders & schedule → Check my reminders work**. Check notifications, exact alarms, full-screen access, channel sound and background activity. Check both ringtone and alarm volume. If Android reports restrictions, allow background activity for LAFINA and review any device-specific autostart setting.
3. Run **Test alarm in 1 minute**. Go home and lock the phone. Expect a visible ringing alarm before unlock. Dismiss it. Repeat with a saved Calendar alarm and test Snooze.
4. Separately run **Test reminder call in 1 minute**. Lock again. Expect a ringing simulated call before unlock. Answer or decline, then verify no duplicate at unlock. Check a notification-only reminder separately and expect only a notification.
5. Repeat with a longer idle interval while unplugged. If anything is delayed, record the target time, first sound or screen, unlock and reopen times, then check **Recent delivery records**. Leave private reminder text out of shared screenshots.

## 7. Documentation

The investigation, release notes, this report and filtered evidence accompany the fix. No schema or ADR changes. The repository architecture check runs under preflight. No separate Graphify run.

## 8. Remaining validation

Handset-specific power management and audio remain unverified. Delivery on this phone requires the owner checks above. The owner authorized publication before testing on the phone.

## 9. Review decision

Keep IDLE-01 open for device validation. No later phase has started.
