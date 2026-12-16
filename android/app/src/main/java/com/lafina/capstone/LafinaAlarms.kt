package com.lafina.capstone

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import java.time.ZoneId

/**
 * Alarm phase A1: books LAFINA alarms with AlarmManager.setAlarmClock, the
 * most protected exact-alarm API (exempt from Doze, shown as the system's
 * next alarm). Each alarm has two possible bookings: its next regular
 * occurrence and, after Snooze, the snooze. Identity lives in the Intent data
 * URI, so request codes stay constant and a changed alarm replaces its booking.
 */
object LafinaAlarms {
  const val DEFINITIONS_PREFS = "lafina_alarm_definitions_v1"
  const val EVENTS_PREFS = "lafina_alarm_events_v1"
  private const val KEY_EVENTS = "queue"

  const val ACTION_FIRE = "com.lafina.capstone.ALARM_FIRE"
  const val ACTION_DISMISS = "com.lafina.capstone.ALARM_DISMISS"
  const val ACTION_SNOOZE = "com.lafina.capstone.ALARM_SNOOZE"
  const val ACTION_STOPPED = "com.lafina.capstone.ALARM_STOPPED"
  const val ACTION_UPDATED = "com.lafina.capstone.ALARM_UPDATED"
  const val EXTRA_ALARM_ID = "alarmId"
  const val EXTRA_GENERATION = "generation"
  const val EXTRA_TRIGGER_AT = "triggerAt"
  const val EXTRA_IS_SNOOZE = "isSnooze"
  const val EXTRA_IS_TEST = "isTest"
  const val EXTRA_SOUND_URI = "soundUri"
  const val EXTRA_OPEN_ALARMS = "lafinaOpenAlarms"
  const val TEST_ALARM_ID = "__lafina_test_alarm__"

  private const val REQUEST_CODE = 7401

  /** One lock for the registry, bookings and the event queue (receiver vs. bridge threads). */
  val LOCK = Any()

  private class PrefsStore(private val preferences: SharedPreferences) : DeliveryKeyValueStore {
    override fun all(): Map<String, String> =
        preferences.all.mapNotNull { (key, value) -> (value as? String)?.let { key to it } }.toMap()
    override fun get(key: String): String? = preferences.getString(key, null)
    override fun put(key: String, value: String) {
      check(preferences.edit().putString(key, value).commit()) { "alarm registry write failed" }
    }
    override fun remove(key: String) {
      check(preferences.edit().remove(key).commit()) { "alarm registry write failed" }
    }
  }

  fun registry(context: Context): AlarmRegistryCore =
      AlarmRegistryCore(PrefsStore(context.getSharedPreferences(DEFINITIONS_PREFS, Context.MODE_PRIVATE)))

  private fun zone(): ZoneId = ZoneId.systemDefault()

  private fun bookings(context: Context) =
      context.getSharedPreferences("lafina_alarm_bookings_v1", Context.MODE_PRIVATE)

  fun isExact(context: Context, id: String) = bookings(context).getBoolean("exact:$id", true)

  /** Called under LOCK. An already queued broadcast can race a recovery booking. */
  fun markFired(context: Context, alarm: AlarmDefinition, at: Long, snooze: Boolean): Boolean {
    val prefs = bookings(context)
    val key = "fired:$snooze:${alarm.id}"
    if (prefs.getLong("gen:${alarm.id}", -1L) == alarm.generation && prefs.getLong(key, 0L) >= at) return false
    prefs.edit().putLong("gen:${alarm.id}", alarm.generation).putLong(key, at).commit()
    return true
  }

  /** Replace in place. Cancelling first would lose a working wakeup if Android refuses the update. */
  fun book(context: Context, definition: AlarmDefinition): Long? {
    val id = definition.id
    if (!definition.enabled) {
      cancelBookings(context, id)
      return null
    }
    val prefs = bookings(context)
    val now = System.currentTimeMillis()
    val same = prefs.getLong("gen:$id", -1L) == definition.generation
    val snooze = definition.snoozeUntilMs.takeIf { it > now }
        ?: AlarmSchedule.pendingOccurrence(definition.snoozeUntilMs, now, if (same) prefs.getLong("fired:true:$id", 0L) else 0L)
    val regular = if (!definition.isRepeating && snooze != null) null else {
      AlarmSchedule.pendingOccurrence(if (same) prefs.getLong("regular:$id", 0L) else 0L, now, prefs.getLong("fired:false:$id", 0L))
          ?: AlarmSchedule.nextTrigger(definition.copy(snoozeUntilMs = 0L), java.time.Instant.ofEpochMilli(now).atZone(zone()))
              ?.toInstant()?.toEpochMilli()
    }
    val editor = prefs.edit().putLong("gen:$id", definition.generation).putLong("regular:$id", regular ?: 0L)
    if (!same) editor.remove("fired:false:$id").remove("fired:true:$id")
    editor.commit()
    var exact = true
    var rejection: Exception? = null
    for ((isSnooze, at) in listOf(false to regular, true to snooze)) {
      try {
        if (at == null) cancelOccurrence(context, id, isSnooze)
        else if (!setClock(context, fireIntent(context, id, definition.generation, at, isSnooze), maxOf(now, at))) exact = false
      } catch (e: Exception) {
        rejection = e // Still try the other occurrence.
      }
    }
    rejection?.let { throw it }
    prefs.edit().putBoolean("exact:$id", exact).apply()
    return listOfNotNull(regular, snooze).minOrNull()
  }

  /** After a regular ring: books the occurrence that follows [firedAtMs]. */
  fun bookFollowing(context: Context, definition: AlarmDefinition, firedAtMs: Long): Long? {
    val next = AlarmSchedule.followingTrigger(definition, firedAtMs, zone())?.toInstant()?.toEpochMilli() ?: return null
    bookings(context).edit().putLong("regular:${definition.id}", next).commit()
    setClock(context, fireIntent(context, definition.id, definition.generation, next, false), next)
    return next
  }

  fun bookSnooze(context: Context, definition: AlarmDefinition, untilMs: Long) {
    try {
      setClock(context, fireIntent(context, definition.id, definition.generation, untilMs, true), untilMs)
    } catch (_: Exception) {
      // Keep the stored snooze for the next recovery pass and let the service release audio.
      recordEvent(context, AlarmEvent(definition.id, "booking_failed", System.currentTimeMillis(), definition.generation))
    }
  }

  /** A one-off ring [seconds] from now that touches no saved alarm. */
  fun bookTest(context: Context, seconds: Int, soundUri: String? = null): Long {
    val at = System.currentTimeMillis() + seconds.coerceIn(5, 600) * 1000L
    val intent = fireIntent(context, TEST_ALARM_ID, 0L, at, false).apply {
      putExtra(EXTRA_IS_TEST, true)
      val cleanUri = AlertPreferencesContract.sanitizeToneUri(soundUri)
      if (cleanUri != null && cleanUri != AlertPreferencesContract.TONE_SILENT) {
        putExtra(EXTRA_SOUND_URI, cleanUri)
      }
    }
    setClock(context, intent, at)
    return at
  }

  fun cancelBookings(context: Context, alarmId: String) {
    cancelOccurrence(context, alarmId, false)
    cancelOccurrence(context, alarmId, true)
    bookings(context).edit().remove("regular:$alarmId").remove("gen:$alarmId").remove("exact:$alarmId")
        .remove("fired:false:$alarmId").remove("fired:true:$alarmId").apply()
  }

  fun cancelSnooze(context: Context, alarmId: String) = cancelOccurrence(context, alarmId, true)

  private fun cancelOccurrence(context: Context, alarmId: String, snooze: Boolean) {
    val pending = PendingIntent.getBroadcast(
        context,
        REQUEST_CODE,
        baseIntent(context, alarmId, snooze),
        PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE)
    if (pending != null) {
      alarmManager(context).cancel(pending)
      pending.cancel()
    }
  }

  /** Boot, package replace, time or zone change, exact-alarm permission change. */
  fun restoreAll(context: Context) {
    synchronized(LOCK) {
      val reg = registry(context)
      val now = System.currentTimeMillis()
      for (definition in reg.all()) {
        try {
          val nextTrigger = book(context, definition)
          val isCurrentlyRinging =
              LafinaAlarmService.ringing?.alarmId == definition.id ||
                  LafinaAlarmService.fallbackRinging?.alarmId == definition.id
          if (nextTrigger == null &&
              !isCurrentlyRinging &&
              !definition.isRepeating &&
              definition.enabled &&
              definition.oneShotDate != null &&
              definition.snoozeUntilMs <= now) {
            reg.put(definition.copy(enabled = false, snoozeUntilMs = 0L))
            recordEvent(
                context,
                AlarmEvent(definition.id, AlarmEvent.ONE_SHOT_DONE, now, definition.generation))
          }
        } catch (_: Exception) {
          // One bad booking must not stop the others.
        }
      }
    }
  }

  fun canScheduleExact(context: Context): Boolean =
      Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager(context).canScheduleExactAlarms()

  private fun alarmManager(context: Context) = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager

  private fun baseIntent(context: Context, alarmId: String, snooze: Boolean): Intent =
      Intent(context, AlarmFireReceiver::class.java).apply {
        action = ACTION_FIRE
        data = Uri.parse("lafina-alarm://${if (snooze) "snooze" else "fire"}/${Uri.encode(alarmId)}")
      }

  private fun fireIntent(context: Context, alarmId: String, generation: Long, triggerAt: Long, snooze: Boolean): Intent =
      baseIntent(context, alarmId, snooze).apply {
        putExtra(EXTRA_ALARM_ID, alarmId)
        putExtra(EXTRA_GENERATION, generation)
        putExtra(EXTRA_TRIGGER_AT, triggerAt)
        putExtra(EXTRA_IS_SNOOZE, snooze)
      }

  private fun setClock(context: Context, intent: Intent, triggerAtMs: Long): Boolean {
    val operation = PendingIntent.getBroadcast(
        context, REQUEST_CODE, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    return scheduleWakeup(context, triggerAtMs, operation) {
      PendingIntent.getActivity(
          context,
          REQUEST_CODE,
          Intent(context, MainActivity::class.java).apply {
            putExtra(EXTRA_OPEN_ALARMS, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
          },
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
  }

  fun scheduleWakeup(context: Context, at: Long, operation: PendingIntent, show: (() -> PendingIntent)?): Boolean {
    val manager = alarmManager(context)
    return AlarmSchedule.bookWakeup(
        canScheduleExact(context),
        show?.let { intent -> { manager.setAlarmClock(AlarmManager.AlarmClockInfo(at, intent()), operation) } },
        { manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, operation) },
        { manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, operation) })
  }

  // ---- Events for JS (native never writes lafina.db, ADR-016) ----

  fun recordEvent(context: Context, event: AlarmEvent) {
    synchronized(LOCK) {
      val prefs = context.getSharedPreferences(EVENTS_PREFS, Context.MODE_PRIVATE)
      prefs.edit().putString(KEY_EVENTS, AlarmEvent.append(prefs.getString(KEY_EVENTS, null), event)).commit()
    }
  }

  fun drainEvents(context: Context): List<AlarmEvent> {
    synchronized(LOCK) {
      val prefs = context.getSharedPreferences(EVENTS_PREFS, Context.MODE_PRIVATE)
      val raw = prefs.getString(KEY_EVENTS, null) ?: return emptyList()
      prefs.edit().remove(KEY_EVENTS).commit()
      return raw.lines().mapNotNull { AlarmEvent.decode(it) }
    }
  }
}
