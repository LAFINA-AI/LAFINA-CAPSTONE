package com.lafina.capstone

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.WindowManager
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/**
 * Live voice conversation with an ElevenAgents agent over its documented
 * WebSocket protocol (`wss://api.elevenlabs.io/v1/convai/conversation`).
 *
 * One session at a time, started only by an explicit tap in the app (the JS
 * controller passes a signed URL minted by LAFINA's server). While it runs the
 * session owns the shared microphone lease, audio focus and the
 * communication audio route; [teardown] releases all of them exactly once.
 *
 * Audio: 16 kHz mono PCM. Capture uses the VOICE_COMMUNICATION source with the
 * platform echo canceller so LAFINA's own voice is not heard as the student
 * interrupting; playback uses USAGE_VOICE_COMMUNICATION so the canceller has
 * its reference. Turn taking and interruption detection happen at ElevenLabs;
 * this bridge flushes queued audio the moment an `interruption` arrives.
 *
 * Nothing here runs at app start: the HTTP client is created on first use, and
 * the offline speech, reminders and TTS modules do not depend on this module.
 *
 * Reconnect (ADR-046): when an established socket drops for a recoverable
 * reason, the session is *parked* instead of torn down. The microphone lease,
 * audio focus, route, recorder and player stay; captured audio is dropped
 * (never buffered or sent) and playback is flushed. JS then calls [reconnect]
 * with a new signed URL, which swaps in a new socket, or [end]. A parked
 * session is torn down by itself after [VoiceConversationRules.RECONNECT_HOLD_MS].
 * Each socket has an epoch, so callbacks from a replaced socket are ignored.
 */
class LafinaVoiceConversationModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), LifecycleEventListener {

  init {
    LafinaMicrophoneLease.configure(reactContext)
    reactContext.addLifecycleEventListener(this)
  }

  override fun getName(): String = "LafinaVoiceConversation"

  @Volatile private var httpInitialized = false
  private val http: OkHttpClient by lazy {
    httpInitialized = true
    OkHttpClient.Builder()
      .connectTimeout(10, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .writeTimeout(10, TimeUnit.SECONDS)
      // A dead connection (Wi-Fi gone, tunnel) is noticed within ~10 s, so
      // the call can reconnect instead of talking into nothing.
      .pingInterval(5, TimeUnit.SECONDS)
      .followRedirects(false)
      .build()
  }

  /** Teardown and audio setup run here, never on the JS or socket threads. */
  private val worker = Executors.newSingleThreadExecutor { task -> Thread(task, WORKER_THREAD) }
  private val sessionLock = Any()
  /** Runs the parked-session hold timeout. */
  private val mainHandler = Handler(Looper.getMainLooper())
  @Volatile private var session: Session? = null
  @Volatile private var keepScreenOnActivity: WeakReference<Activity>? = null

  private fun runOnWorker(block: () -> Unit): Boolean {
    if (worker.isShutdown) return false
    return try {
      worker.execute(block)
      true
    } catch (_: RejectedExecutionException) {
      false
    }
  }

  private inner class Session(val key: String, val ticket: MicrophoneLeaseRegistry.Ticket) {
    val ended = AtomicBoolean(false)
    val releasedLatch = CountDownLatch(1)
    val socketLock = Any()
    @Volatile var socket: WebSocket? = null
    val startPromise = AtomicReference<Promise?>(null)
    @Volatile var muted = false
    @Volatile var suppressAgentAudio = false
    /** Set when the student sends a typed user_message; prevents a trailing interruption from muting the typed reply. */
    @Volatile var awaitingTypedReply = false
    var appOwnedAudio = false
    @Volatile var speaking = false
    @Volatile var recorder: AudioRecord? = null
    var echoCanceler: AcousticEchoCanceler? = null
    var noiseSuppressor: NoiseSuppressor? = null
    @Volatile var captureThread: Thread? = null
    @Volatile var captureRunning = false
    val trackLock = Any()
    @Volatile var track: AudioTrack? = null
    val queue = PlaybackQueue()
    @Volatile var playThread: Thread? = null
    val framesWritten = AtomicLong(0L)
    @Volatile var lastOutputLevelAt = 0L
    var focusRequest: AudioFocusRequest? = null
    var previousMode = AudioManager.MODE_NORMAL
    var previousSpeakerphone = false
    @Volatile var bluetoothScoStarted = false
    var audioDeviceCallback: AudioDeviceCallback? = null
    var boundActivity: WeakReference<Activity>? = null
    @Volatile var audioPrepared = false
    var openedAt = 0L
    /** Bumped for every new or abandoned socket; older callbacks are ignored. */
    val socketEpoch = AtomicInteger(0)
    /** The socket dropped (or is being replaced): audio is dropped, not sent. */
    @Volatile var socketLost = false
    /** The epoch whose close was already handled (onClosing and onClosed both fire). */
    @Volatile var closedEpoch = -1
    /** A [reconnect] waiting for its socket to open. */
    val reconnectPromise = AtomicReference<Promise?>(null)
    @Volatile var holdTask: Runnable? = null
  }

  private fun audioManager() = reactContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private fun emit(key: String, kind: String, fill: (WritableMap.() -> Unit)? = null) {
    try {
      val map = Arguments.createMap()
      map.putString("sessionKey", key)
      map.putString("kind", kind)
      fill?.invoke(map)
      reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(EVENT, map)
    } catch (e: Exception) {
      Log.w(TAG, "Event $kind could not be delivered", e)
    }
  }

  private fun current(key: String): Session? = session?.takeIf { it.key == key && !it.ended.get() }

  @ReactMethod
  fun supportsAppOwnedAudio(promise: Promise) {
    promise.resolve(true)
  }

  @ReactMethod
  fun start(options: ReadableMap, promise: Promise) {
    val key = if (options.hasKey("sessionKey")) options.getString("sessionKey") else null
    val url = if (options.hasKey("url")) options.getString("url") else null
    val initiation = if (options.hasKey("initiation")) options.getString("initiation") else null
    if (key.isNullOrBlank() || url.isNullOrBlank() || initiation.isNullOrBlank()) {
      promise.reject("BAD_ARGUMENTS", "A session key, address and start message are required.")
      return
    }
    val existing = synchronized(sessionLock) { session }
    if (existing != null) {
      if (!existing.ended.get()) {
        promise.reject("SESSION_BUSY", "A voice conversation is already running.")
        return
      }
      // Previous session is already tearing down on the worker thread; wait for release to complete.
      try {
        existing.releasedLatch.await(2, TimeUnit.SECONDS)
      } catch (_: Exception) {
      }
      if (synchronized(sessionLock) { session } != null) {
        promise.reject("SESSION_BUSY", "A voice conversation is still closing.")
        return
      }
    }
    if (ContextCompat.checkSelfPermission(reactContext, Manifest.permission.RECORD_AUDIO) !=
        PackageManager.PERMISSION_GRANTED) {
      promise.reject("PERMISSION_DENIED", "Microphone permission is required.")
      return
    }
    val allowLocal = BuildConfig.API_BASE_URL_OVERRIDE.isNotEmpty() &&
      options.hasKey("allowLocalTestServer") && options.getBoolean("allowLocalTestServer")
    // Never log the URL: it carries a conversation signature.
    if (!VoiceConversationRules.isAllowedSocketUrl(url, allowLocal)) {
      promise.reject("BAD_URL", "The conversation address is not an ElevenLabs conversation.")
      return
    }
    if (initiation.length > VoiceConversationRules.MAX_INITIATION_CHARS) {
      promise.reject("BAD_ARGUMENTS", "The start message is too large.")
      return
    }
    val ticket = LafinaMicrophoneLease.tryAcquire(MicrophoneLeaseRegistry.Holder.VOICE_CONVERSATION)
    if (ticket == null) {
      promise.reject(LafinaMicrophoneLease.BUSY_CODE, LafinaMicrophoneLease.busyMessage())
      return
    }
    val created = Session(key, ticket)
    created.appOwnedAudio = options.hasKey("appOwnedAudio") && options.getBoolean("appOwnedAudio")
    // A reminder call: the app already read the reminder aloud, so the agent's
    // fixed opening line ("Hi, I'm listening…") is dropped. Its audio plays
    // again from the student's first words (spoken or typed).
    created.suppressAgentAudio =
      options.hasKey("suppressOpeningAudio") && options.getBoolean("suppressOpeningAudio")
    // A call that reconnected on a new session keeps the student's mute:
    // the microphone does not open at all.
    created.muted = options.hasKey("startMuted") && options.getBoolean("startMuted")
    created.startPromise.set(promise)
    val installed = synchronized(sessionLock) {
      if (session != null) {
        false
      } else {
        session = created
        true
      }
    }
    if (!installed) {
      created.startPromise.set(null)
      LafinaMicrophoneLease.release(ticket)
      promise.reject("SESSION_BUSY", "A voice conversation is already running.")
      return
    }
    try {
      val initialEpoch = created.socketEpoch.get()
      val ws = http.newWebSocket(
        Request.Builder().url(url).build(),
        Listener(created, initiation, initialEpoch),
      )
      synchronized(created.socketLock) {
        if (created.ended.get() || created.socketEpoch.get() != initialEpoch) {
          ws.cancel()
        } else {
          created.socket = ws
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "Conversation socket could not be created (${e.javaClass.simpleName})")
      teardown(created, "connect_failed", 1001)
    }
  }

  private inner class Listener(val owner: Session, val initiation: String, val epoch: Int) : WebSocketListener() {
    private fun stale() = owner.ended.get() || owner.socketEpoch.get() != epoch

    override fun onOpen(webSocket: WebSocket, response: Response) {
      val reconnect = synchronized(owner.socketLock) {
        if (stale()) {
          webSocket.cancel()
          return
        }
        owner.socket = webSocket
        owner.openedAt = SystemClock.elapsedRealtime()
        val pendingReconnect = owner.reconnectPromise.getAndSet(null)
        if (pendingReconnect != null) {
          owner.socketLost = false
          cancelHold(owner)
        } else {
          owner.socketLost = false
        }
        pendingReconnect
      }
      webSocket.send(initiation)
      if (reconnect != null) {
        // A reconnect: the audio never stopped. Sending resumes only now, so
        // the start message is always the first frame on the new socket.
        Log.i(TAG, "Conversation socket reconnected")
        reconnect.resolve(true)
        emit(owner.key, "open")
        emit(owner.key, "mic") { putBoolean("capturing", owner.captureRunning) }
        return
      }
      val submitted = runOnWorker {
        if (owner.ended.get()) return@runOnWorker
        try {
          prepareAudio(owner)
          if (owner.ended.get()) return@runOnWorker
          startCapture(owner)
          if (owner.ended.get()) return@runOnWorker
          startPlayback(owner)
        } catch (e: Exception) {
          Log.w(TAG, "Conversation audio could not start (${e.javaClass.simpleName})")
          val focus = e is AudioFocusDeniedException
          owner.startPromise.getAndSet(null)?.reject(
            if (focus) "AUDIO_FOCUS_DENIED" else "AUDIO_START_FAILED",
            "Conversation audio could not start.",
          )
          emit(owner.key, "error") {
            putString("code", if (focus) "AUDIO_FOCUS_DENIED" else "AUDIO_START_FAILED")
            putString(
              "message",
              if (focus) "Another app or a call is using audio right now." else "The microphone or speaker could not start.",
            )
          }
          teardown(owner, "audio_failed", 1000)
          return@runOnWorker
        }
        owner.startPromise.getAndSet(null)?.resolve(true)
        emit(owner.key, "open")
      }
      if (!submitted) {
        owner.startPromise.getAndSet(null)?.reject("ENDED", "The conversation module is shutting down.")
        teardown(owner, "invalidated", 1001)
      }
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
      if (stale() || text.length > VoiceConversationRules.MAX_INBOUND_FRAME_CHARS) return
      val message = try {
        JSONObject(text)
      } catch (_: Exception) {
        return
      }
      when (message.optString("type")) {
        "ping" -> {
          val eventId = message.optJSONObject("ping_event")?.optLong("event_id", -1L) ?: -1L
          if (eventId >= 0) webSocket.send(VoiceConversationRules.pongMessage(eventId))
          return
        }
        "vad_score" -> return
        "audio" -> {
          if (!VoiceConversationRules.allowProviderAudio(owner.appOwnedAudio, owner.suppressAgentAudio)) return
          val encoded = message.optJSONObject("audio_event")?.optString("audio_base_64").orEmpty()
          val pcm = VoiceConversationRules.decodeAudio(encoded) ?: return
          owner.queue.offer(pcm)
          return
        }
        "interruption" -> {
          // JS hears about the interruption before the silence it causes, so
          // its interruption-to-silence timing starts at the right moment.
          if (text.length <= VoiceConversationRules.MAX_FORWARDED_FRAME_CHARS) {
            emit(owner.key, "message") { putString("data", text) }
          }
          flushPlayback(owner)
          // If the interruption was triggered by a typed user_message, flush the
          // old answer but do not suppress the upcoming reply (typed turns never
          // emit user_transcript to clear suppression).
          if (owner.awaitingTypedReply) {
            owner.awaitingTypedReply = false
          } else {
            // Discard late audio from the interrupted answer until the next
            // finalized student turn, matching Stop's suppression behavior.
            owner.suppressAgentAudio = true
          }
          return
        }
        "user_transcript" -> {
          owner.awaitingTypedReply = false
          owner.suppressAgentAudio = false
        }
        "agent_response" -> {
          owner.awaitingTypedReply = false
        }
        "conversation_initiation_metadata" -> {
          val meta = message.optJSONObject("conversation_initiation_metadata_event")
          val output = VoiceConversationRules.sampleRateOf(meta?.optString("agent_output_audio_format"))
          val input = VoiceConversationRules.sampleRateOf(meta?.optString("user_input_audio_format"))
          if (output != VoiceConversationRules.SAMPLE_RATE || input != VoiceConversationRules.SAMPLE_RATE) {
            emit(owner.key, "error") {
              putString("code", "UNSUPPORTED_AUDIO_FORMAT")
              putString("message", "The voice agent must use pcm_16000 audio in both directions.")
            }
            teardown(owner, "unsupported_format", 1000)
            return
          }
        }
      }
      if (text.length <= VoiceConversationRules.MAX_FORWARDED_FRAME_CHARS) {
        emit(owner.key, "message") { putString("data", text) }
      }
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      if (stale()) return
      webSocket.close(1000, null)
      remoteEnded(owner, code, reason, epoch)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
      if (stale()) return
      remoteEnded(owner, code, reason, epoch)
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      val status = response?.code ?: 0
      val start: Promise?
      val reconnect: Promise?
      synchronized(owner.socketLock) {
        if (stale() || owner.closedEpoch == epoch) return
        owner.closedEpoch = epoch
        start = owner.startPromise.getAndSet(null)
        reconnect = owner.reconnectPromise.getAndSet(null)
        if (reconnect != null) {
          owner.socket = null
        }
      }
      Log.w(TAG, "Conversation socket failed (${t.javaClass.simpleName}, message=${t.message}, HTTP $status)")
      if (start != null) {
        start.reject(if (status == 401 || status == 403) "REJECTED" else "CONNECT_FAILED", "The conversation could not connect.")
        teardown(owner, "network", 1001)
      } else if (reconnect != null) {
        // A reconnect that did not open: still parked, JS tries again.
        reconnect.reject(if (status == 401 || status == 403) "REJECTED" else "CONNECT_FAILED", "The conversation could not reconnect.")
      } else if (owner.audioPrepared) {
        park(owner)
        emit(owner.key, "closed") {
          putInt("code", 1006)
          putString("reason", "network")
          putBoolean("recoverable", true)
        }
      } else {
        emit(owner.key, "closed") {
          putInt("code", 1006)
          putString("reason", "network")
        }
        teardown(owner, "network", 1001)
      }
    }
  }

  private fun remoteEnded(owner: Session, code: Int, reason: String, epoch: Int) {
    val start: Promise?
    val reconnect: Promise?
    synchronized(owner.socketLock) {
      if (owner.ended.get() || owner.socketEpoch.get() != epoch || owner.closedEpoch == epoch) return
      owner.closedEpoch = epoch
      start = owner.startPromise.getAndSet(null)
      reconnect = owner.reconnectPromise.getAndSet(null)
      if (reconnect != null) {
        owner.socket = null
      }
    }
    Log.i(TAG, "Conversation closed by remote: code=$code, reason=$reason")
    if (start != null) {
      start.reject("CONNECT_FAILED", "The conversation closed before it started.")
    } else if (reconnect != null) {
      reconnect.reject("CONNECT_FAILED", "The conversation closed before it reconnected.")
      return
    } else if (owner.audioPrepared && VoiceConversationRules.isRecoverableClose(code, reason)) {
      park(owner)
      emit(owner.key, "closed") {
        putInt("code", code)
        putString("reason", reason.take(200))
        putBoolean("recoverable", true)
      }
      return
    }
    emit(owner.key, "closed") {
      putInt("code", code)
      // ElevenLabs close reasons are short status text, never credentials.
      putString("reason", reason.take(200))
    }
    teardown(owner, "remote_closed", 1000)
  }

  /**
   * Keeps the session's audio while it has no socket: the old socket is
   * abandoned (its callbacks are ignored from now on), what was playing is
   * flushed, and captured audio is dropped until a new socket opens.
   */
  private fun park(owner: Session) {
    val old = synchronized(owner.socketLock) {
      if (owner.ended.get()) return
      owner.socketLost = true
      owner.socketEpoch.incrementAndGet()
      val prev = owner.socket
      owner.socket = null
      if (owner.holdTask == null) {
        val task = Runnable {
          synchronized(owner.socketLock) {
            owner.holdTask = null
          }
          if (owner.socketLost && !owner.ended.get()) {
            Log.i(TAG, "Conversation was not reconnected in time; ending")
            teardown(owner, "reconnect_timeout", 1001)
          }
        }
        owner.holdTask = task
        mainHandler.postDelayed(task, VoiceConversationRules.RECONNECT_HOLD_MS)
      }
      prev
    }
    try {
      old?.cancel()
    } catch (_: Exception) {
    }
    flushPlayback(owner)
  }

  private fun cancelHold(owner: Session) {
    val task = synchronized(owner.socketLock) {
      val prev = owner.holdTask
      owner.holdTask = null
      prev
    }
    task?.let { mainHandler.removeCallbacks(it) }
  }

  /**
   * Opens a new socket for a parked (or still connected) session, keeping its
   * microphone, speaker and route. Resolves once the new socket is open and
   * the start message was sent; rejects with NOT_ACTIVE when the session is
   * gone, so JS starts a new one.
   */
  @ReactMethod
  fun reconnect(options: ReadableMap, promise: Promise) {
    val key = if (options.hasKey("sessionKey")) options.getString("sessionKey") else null
    val url = if (options.hasKey("url")) options.getString("url") else null
    val initiation = if (options.hasKey("initiation")) options.getString("initiation") else null
    if (key.isNullOrBlank() || url.isNullOrBlank() || initiation.isNullOrBlank()) {
      promise.reject("BAD_ARGUMENTS", "A session key, address and start message are required.")
      return
    }
    val owner = current(key)
    if (owner == null || !owner.audioPrepared || owner.startPromise.get() != null) {
      promise.reject("NOT_ACTIVE", "There is no conversation to reconnect.")
      return
    }
    val allowLocal = BuildConfig.API_BASE_URL_OVERRIDE.isNotEmpty() &&
      options.hasKey("allowLocalTestServer") && options.getBoolean("allowLocalTestServer")
    // Never log the URL: it carries a conversation signature.
    if (!VoiceConversationRules.isAllowedSocketUrl(url, allowLocal)) {
      promise.reject("BAD_URL", "The conversation address is not an ElevenLabs conversation.")
      return
    }
    if (initiation.length > VoiceConversationRules.MAX_INITIATION_CHARS) {
      promise.reject("BAD_ARGUMENTS", "The start message is too large.")
      return
    }
    // Not parked yet (JS saw the network go first): park now.
    if (!owner.socketLost) park(owner)
    val epoch: Int
    val replaced: Promise?
    val previousSocket: WebSocket?
    synchronized(owner.socketLock) {
      if (owner.ended.get()) {
        promise.reject("NOT_ACTIVE", "There is no conversation to reconnect.")
        return
      }
      replaced = owner.reconnectPromise.getAndSet(promise)
      epoch = owner.socketEpoch.incrementAndGet()
      previousSocket = owner.socket
      owner.socket = null
      owner.awaitingTypedReply = false
      // The reconnect's opening line (or its silence) applies from now on.
      owner.suppressAgentAudio =
        options.hasKey("suppressOpeningAudio") && options.getBoolean("suppressOpeningAudio")
    }
    replaced?.reject("REPLACED", "A newer reconnect replaced this one.")
    try {
      previousSocket?.cancel()
    } catch (_: Exception) {
    }
    try {
      val ws = http.newWebSocket(
        Request.Builder().url(url).build(),
        Listener(owner, initiation, epoch),
      )
      synchronized(owner.socketLock) {
        if (owner.ended.get() || owner.socketEpoch.get() != epoch) {
          ws.cancel()
        } else {
          owner.socket = ws
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "Conversation socket could not be recreated (${e.javaClass.simpleName})")
      if (owner.reconnectPromise.compareAndSet(promise, null)) {
        promise.reject("CONNECT_FAILED", "The conversation could not reconnect.")
      }
    }
  }

  /** Closes the socket but keeps the audio, for a reconnect JS starts itself. */
  @ReactMethod
  fun detach(key: String, promise: Promise) {
    val owner = current(key)
    if (owner == null || !owner.audioPrepared || owner.startPromise.get() != null) {
      promise.resolve(false)
      return
    }
    if (!owner.socketLost) park(owner)
    promise.resolve(true)
  }

  private fun prepareAudio(owner: Session) {
    val manager = audioManager()
    val currentMode = manager.mode
    owner.previousMode = if (currentMode == AudioManager.MODE_IN_COMMUNICATION || currentMode == AudioManager.MODE_IN_CALL) {
      AudioManager.MODE_NORMAL
    } else {
      currentMode
    }
    @Suppress("DEPRECATION")
    owner.previousSpeakerphone = manager.isSpeakerphoneOn
    val attributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
      .setAudioAttributes(attributes)
      .setOnAudioFocusChangeListener { change ->
        // A call, an alarm or another app took the audio: end, and let the
        // student restart when it is safe. Never resume by itself.
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
          emit(owner.key, "audio_focus_lost")
          teardown(owner, "audio_focus_lost", 1000)
        }
      }
      .build()
    owner.focusRequest = request
    var focusResult = manager.requestAudioFocus(request)
    if (focusResult != AudioManager.AUDIOFOCUS_REQUEST_GRANTED && !owner.ended.get()) {
      // Opening-line TTS or ringtone may still be abandoning audio focus; retry once briefly.
      try {
        Thread.sleep(250)
      } catch (_: InterruptedException) {
      }
      if (!owner.ended.get()) {
        focusResult = manager.requestAudioFocus(request)
      }
    }
    if (focusResult != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      // For example during a phone call: do not talk over it.
      owner.focusRequest = null
      throw AudioFocusDeniedException()
    }
    owner.audioPrepared = true
    manager.mode = AudioManager.MODE_IN_COMMUNICATION
    routeAudio(owner, manager)
    val deviceCallback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
        if (!owner.ended.get() && owner.audioPrepared) routeAudio(owner, audioManager())
      }
      override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
        if (!owner.ended.get() && owner.audioPrepared) routeAudio(owner, audioManager())
      }
    }
    owner.audioDeviceCallback = deviceCallback
    try {
      manager.registerAudioDeviceCallback(deviceCallback, mainHandler)
    } catch (_: Exception) {
    }
    val activity = reactContext.currentActivity
    owner.boundActivity = WeakReference(activity)
    activity?.runOnUiThread {
      activity.volumeControlStream = AudioManager.STREAM_VOICE_CALL
    }
  }

  /** Headset or Bluetooth when connected, otherwise the loudspeaker (not the earpiece). */
  private fun routeAudio(owner: Session, manager: AudioManager) {
    val headsets = setOf(
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val devices = manager.availableCommunicationDevices
      val headset = devices.firstOrNull { it.type in headsets }
      val speaker = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
      var routed = false
      if (headset != null) {
        routed = try {
          manager.setCommunicationDevice(headset)
        } catch (e: Exception) {
          Log.w(TAG, "setCommunicationDevice(headset) failed (${e.javaClass.simpleName})")
          false
        }
      }
      if (!routed && speaker != null) {
        try {
          manager.setCommunicationDevice(speaker)
        } catch (e: Exception) {
          Log.w(TAG, "setCommunicationDevice(speaker) failed (${e.javaClass.simpleName})")
        }
      }
    } else {
      val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      val hasBtSco = outputs.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
      val hasWiredOrUsb = outputs.any {
        it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
          it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
          it.type == AudioDeviceInfo.TYPE_USB_HEADSET
      }
      @Suppress("DEPRECATION")
      if (hasBtSco && !hasWiredOrUsb) {
        try {
          manager.startBluetoothSco()
          manager.isBluetoothScoOn = true
          owner.bluetoothScoStarted = true
          manager.isSpeakerphoneOn = false
        } catch (_: Exception) {
          manager.isSpeakerphoneOn = true
        }
      } else {
        if (owner.bluetoothScoStarted) {
          try {
            manager.isBluetoothScoOn = false
            manager.stopBluetoothSco()
          } catch (_: Exception) {
          }
          owner.bluetoothScoStarted = false
        }
        manager.isSpeakerphoneOn = !hasWiredOrUsb
      }
    }
  }

  private fun startCapture(owner: Session) {
    if (owner.ended.get() || owner.muted || owner.captureRunning) return
    if (ContextCompat.checkSelfPermission(reactContext, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      throw SecurityException("Microphone permission was revoked")
    }
    val minBuffer = AudioRecord.getMinBufferSize(
      VoiceConversationRules.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
    )
    val recorder = AudioRecord(
      MediaRecorder.AudioSource.VOICE_COMMUNICATION,
      VoiceConversationRules.SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      maxOf(minBuffer, VoiceConversationRules.CAPTURE_FRAME_BYTES * 4),
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
      recorder.release()
      throw IllegalStateException("AudioRecord did not initialize")
    }
    var aec: AcousticEchoCanceler? = null
    var ns: NoiseSuppressor? = null
    try {
      if (AcousticEchoCanceler.isAvailable()) {
        aec = AcousticEchoCanceler.create(recorder.audioSessionId)?.apply { enabled = true }
      }
      if (NoiseSuppressor.isAvailable()) {
        ns = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
      }
      recorder.startRecording()
    } catch (e: Exception) {
      try { ns?.release() } catch (_: Exception) {}
      try { aec?.release() } catch (_: Exception) {}
      try { recorder.release() } catch (_: Exception) {}
      throw e
    }
    owner.echoCanceler = aec
    owner.noiseSuppressor = ns
    owner.recorder = recorder
    owner.captureRunning = true
    emit(owner.key, "mic") { putBoolean("capturing", true) }
    val thread = Thread({
      val buffer = ByteArray(VoiceConversationRules.CAPTURE_FRAME_BYTES)
      var lastLevelAt = 0L
      var zeroReads = 0
      while (owner.captureRunning && !owner.ended.get()) {
        val read = try {
          recorder.read(buffer, 0, buffer.size)
        } catch (_: Exception) {
          -1
        }
        if (read < 0) {
          if (owner.captureRunning && !owner.ended.get()) {
            emit(owner.key, "error") {
              putString("code", "MIC_FAILED")
              putString("message", "The microphone stopped working.")
            }
            teardown(owner, "mic_failed", 1000)
          }
          break
        }
        if (read == 0) {
          zeroReads += 1
          if (zeroReads >= 100) {
            if (owner.captureRunning && !owner.ended.get()) {
              emit(owner.key, "error") {
                putString("code", "MIC_FAILED")
                putString("message", "The microphone stopped delivering audio.")
              }
              teardown(owner, "mic_failed", 1000)
            }
            break
          }
          try {
            Thread.sleep(10)
          } catch (_: InterruptedException) {
            break
          }
          continue
        }
        zeroReads = 0
        if (owner.muted) continue
        // Parked for a reconnect: audio is read (the recorder stays warm) but
        // dropped. Nothing is buffered or sent until the new socket is open.
        val socket = owner.socket
        if (socket == null || owner.socketLost) continue
        // Bounded: when the network falls behind, audio is dropped, not hoarded.
        if (socket.queueSize() < VoiceConversationRules.MAX_SOCKET_BACKLOG_BYTES) {
          socket.send(VoiceConversationRules.audioChunkMessage(buffer, read))
        }
        val now = SystemClock.elapsedRealtime()
        if (now - lastLevelAt >= 200) {
          lastLevelAt = now
          val level = VoiceConversationRules.calculateRms(buffer, 0, read)
          emit(owner.key, "level") { putDouble("level", level) }
        }
      }
    }, "lafina-voice-capture")
    owner.captureThread = thread
    thread.start()
  }

  /** Stops and releases capture; blocks until the read loop has left. */
  private fun stopCapture(owner: Session) {
    owner.captureRunning = false
    val recorder = owner.recorder
    owner.recorder = null
    try {
      recorder?.stop()
    } catch (_: Exception) {
    }
    owner.captureThread?.let {
      try {
        it.join(1000)
      } catch (_: InterruptedException) {
      }
    }
    owner.captureThread = null
    try {
      owner.echoCanceler?.release()
    } catch (_: Exception) {
    }
    try {
      owner.noiseSuppressor?.release()
    } catch (_: Exception) {
    }
    owner.echoCanceler = null
    owner.noiseSuppressor = null
    try {
      recorder?.release()
    } catch (_: Exception) {
    }
    if (recorder != null) emit(owner.key, "mic") { putBoolean("capturing", false) }
  }

  private fun createVoiceAudioTrack(): AudioTrack {
    val attributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val format = AudioFormat.Builder()
      .setSampleRate(VoiceConversationRules.SAMPLE_RATE)
      .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .build()
    val minBuffer = AudioTrack.getMinBufferSize(
      VoiceConversationRules.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT
    )
    val track = AudioTrack.Builder()
      .setAudioAttributes(attributes)
      .setAudioFormat(format)
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(maxOf(minBuffer * 2, 6400))
      .build()
    if (track.state != AudioTrack.STATE_INITIALIZED) {
      try { track.release() } catch (_: Exception) {}
      throw IllegalStateException("AudioTrack did not initialize")
    }
    try {
      track.play()
    } catch (e: Exception) {
      try { track.release() } catch (_: Exception) {}
      throw e
    }
    return track
  }

  private fun rebuildTrack(owner: Session): AudioTrack? = synchronized(owner.trackLock) {
    if (owner.ended.get()) return@synchronized null
    try {
      owner.track?.release()
    } catch (_: Exception) {
    }
    owner.track = null
    owner.framesWritten.set(0L)
    try {
      val fresh = createVoiceAudioTrack()
      owner.track = fresh
      fresh
    } catch (e: Exception) {
      Log.w(TAG, "AudioTrack rebuild failed (${e.javaClass.simpleName})")
      null
    }
  }

  private fun startPlayback(owner: Session) {
    var track = createVoiceAudioTrack()
    owner.track = track
    val thread = Thread({
      var lastHeadPos = -1L
      var headStalledSince = 0L
      var rebuiltOnce = false
      while (!owner.ended.get()) {
        val item = try {
          owner.queue.take(100)
        } catch (_: InterruptedException) {
          null
        }
        if (owner.ended.get()) break
        if (item == null) {
          if (owner.speaking && owner.queue.isEmpty()) {
            val headPos = try {
              track.playbackHeadPosition.toLong() and 0xffffffffL
            } catch (_: Exception) {
              owner.framesWritten.get()
            }
            val now = SystemClock.elapsedRealtime()
            val stalled = if (headPos == lastHeadPos) {
              if (headStalledSince == 0L) headStalledSince = now
              now - headStalledSince >= 1500L
            } else {
              lastHeadPos = headPos
              headStalledSince = now
              false
            }
            if (headPos >= owner.framesWritten.get() || stalled) {
              owner.speaking = false
              lastHeadPos = -1L
              headStalledSince = 0L
              emit(owner.key, "output_level") { putDouble("level", 0.0) }
              emit(owner.key, "playback") { putBoolean("speaking", false) }
            }
          } else {
            lastHeadPos = -1L
            headStalledSince = 0L
          }
          continue
        }
        lastHeadPos = -1L
        headStalledSince = 0L
        val (generation, chunk) = item
        if (!owner.speaking) {
          owner.speaking = true
          emit(owner.key, "playback") { putBoolean("speaking", true) }
        }
        var offset = 0
        while (offset < chunk.size && generation == owner.queue.generation && !owner.ended.get()) {
          val length = minOf(SLICE_BYTES, chunk.size - offset)
          val written = try {
            track.write(chunk, offset, length, AudioTrack.WRITE_BLOCKING)
          } catch (_: Exception) {
            AudioTrack.ERROR_INVALID_OPERATION
          }
          if (written == AudioTrack.ERROR_DEAD_OBJECT && !owner.ended.get()) {
            if (!rebuiltOnce) {
              rebuiltOnce = true
              val rebuilt = rebuildTrack(owner)
              if (rebuilt != null) {
                track = rebuilt
                continue
              }
            }
            emit(owner.key, "error") {
              putString("code", "AUDIO_START_FAILED")
              putString("message", "Audio playback device became unavailable.")
            }
            teardown(owner, "audio_failed", 1000)
            break
          }
          if (written <= 0) break
          rebuiltOnce = false
          val now = SystemClock.elapsedRealtime()
          if (now - owner.lastOutputLevelAt >= 100) {
            owner.lastOutputLevelAt = now
            val outLevel = VoiceConversationRules.calculateRms(chunk, offset, written)
            emit(owner.key, "output_level") { putDouble("level", outLevel) }
          }
          offset += written
          if (generation == owner.queue.generation) {
            owner.framesWritten.addAndGet((written / 2).toLong())
          }
        }
      }
    }, "lafina-voice-playback")
    owner.playThread = thread
    thread.start()
  }

  /** Silences LAFINA at once: queued and buffered audio are dropped, never replayed. */
  private fun flushPlayback(owner: Session) {
    owner.queue.flush()
    synchronized(owner.trackLock) {
      val track = owner.track ?: return
      if (owner.ended.get()) return
      try {
        track.pause()
        track.flush()
        track.stop()
        owner.framesWritten.set(0L)
        if (!owner.ended.get()) track.play()
      } catch (_: Exception) {
      }
    }
    if (owner.speaking) {
      owner.speaking = false
      emit(owner.key, "output_level") { putDouble("level", 0.0) }
      emit(owner.key, "playback") { putBoolean("speaking", false) }
    }
  }

  @ReactMethod
  fun setMuted(key: String, muted: Boolean, promise: Promise) {
    val owner = current(key)
    if (owner == null) {
      promise.resolve(false)
      return
    }
    val submitted = runOnWorker {
      if (owner.ended.get()) {
        promise.resolve(false)
        return@runOnWorker
      }
      if (!owner.audioPrepared) {
        // Session is still connecting: store the desired mute state for startCapture().
        owner.muted = muted
        promise.resolve(true)
        return@runOnWorker
      }
      owner.muted = muted
      try {
        // Muted means the microphone is off: nothing is read, buffered or sent.
        if (muted) stopCapture(owner) else startCapture(owner)
        promise.resolve(true)
      } catch (e: Exception) {
        if (!muted) owner.muted = true
        Log.w(TAG, "Unmute failed (${e.javaClass.simpleName})")
        promise.reject("MIC_FAILED", "The microphone could not restart.")
      }
    }
    if (!submitted) promise.resolve(false)
  }

  /** Stops LAFINA's current answer; the conversation and microphone continue. */
  @ReactMethod
  fun stopResponse(key: String, promise: Promise) {
    val owner = current(key)
    if (owner == null) {
      promise.resolve(false)
      return
    }
    owner.awaitingTypedReply = false
    owner.suppressAgentAudio = true
    flushPlayback(owner)
    if (!owner.socketLost) owner.socket?.send("{\"type\":\"user_activity\"}")
    promise.resolve(true)
  }

  @ReactMethod
  fun sendMessage(key: String, json: String, promise: Promise) {
    val owner = current(key)
    if (owner == null) {
      promise.resolve(false)
      return
    }
    val type = try {
      if (json.length > MAX_CLIENT_MESSAGE_CHARS) null else JSONObject(json).optString("type")
    } catch (_: Exception) {
      null
    }
    if (type == null || type !in VoiceConversationRules.ALLOWED_CLIENT_TYPES) {
      promise.reject("BAD_MESSAGE", "That message type is not allowed.")
      return
    }
    // Nothing may reach a reconnecting socket before its start message.
    if (owner.socketLost) {
      promise.resolve(false)
      return
    }
    // A typed turn is a student turn: LAFINA's answer to it must be heard,
    // like the answer to a spoken one (which `user_transcript` unmutes).
    if (type == "user_message") {
      owner.awaitingTypedReply = true
      owner.suppressAgentAudio = false
    }
    promise.resolve(owner.socket?.send(json) == true)
  }

  @ReactMethod
  fun end(key: String, promise: Promise) {
    val owner = session?.takeIf { it.key == key }
    if (owner == null) {
      promise.resolve(false)
      return
    }
    val submitted = runOnWorker {
      teardown(owner, "client", 1000)
      promise.resolve(true)
    }
    if (!submitted) {
      teardown(owner, "client", 1000)
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun isActive(promise: Promise) {
    promise.resolve(session?.ended?.get() == false)
  }

  /**
   * Keeps the screen on while a call (online, offline or reminder) is live:
   * a screen that times out pauses the app, and pausing ends the call.
   */
  @ReactMethod
  fun setKeepScreenOn(enabled: Boolean, promise: Promise) {
    val activity = reactContext.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }
    activity.runOnUiThread {
      try {
        if (enabled) {
          keepScreenOnActivity = WeakReference(activity)
          activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          if (keepScreenOnActivity?.get() === activity) keepScreenOnActivity = null
        }
        promise.resolve(true)
      } catch (e: Exception) {
        promise.resolve(false)
      }
    }
  }

  /**
   * Releases everything the session owns, exactly once: socket, capture,
   * playback, audio focus, audio mode and route, and the microphone lease (last,
   * after the capture loop has stopped).
   */
  private fun teardown(owner: Session, reason: String, code: Int) {
    if (!owner.ended.compareAndSet(false, true)) return
    // Release joins the capture and playback threads, so it runs on the
    // worker; never on those threads themselves or the main thread.
    if (Thread.currentThread().name == WORKER_THREAD) {
      release(owner, reason, code)
    } else {
      try {
        worker.execute { release(owner, reason, code) }
      } catch (_: RejectedExecutionException) {
        release(owner, reason, code)
      }
    }
  }

  private fun release(owner: Session, reason: String, code: Int) {
    try {
      if (owner.speaking) {
        owner.speaking = false
        emit(owner.key, "output_level") { putDouble("level", 0.0) }
        emit(owner.key, "playback") { putBoolean("speaking", false) }
      }
      val start = owner.startPromise.getAndSet(null)
      cancelHold(owner)
      val reconnect: Promise?
      val socket: WebSocket?
      synchronized(owner.socketLock) {
        reconnect = owner.reconnectPromise.getAndSet(null)
        owner.socketEpoch.incrementAndGet()
        socket = owner.socket
        owner.socket = null
      }
      start?.reject("ENDED", "The conversation ended before it started.")
      reconnect?.reject("ENDED", "The conversation ended before it reconnected.")
      // A graceful close, so ElevenLabs records a hang-up as a normal close
      // (1000) and real network drops (1006) stay recognisable in its history.
      // Cancelling right after close() aborted the handshake and every hang-up
      // looked like a dropped connection. Late events are ignored (`ended`).
      val closing = try {
        socket?.close(code, null) == true
      } catch (_: Exception) {
        false
      }
      if (!closing) socket?.cancel()
      stopCapture(owner)
      owner.queue.close()
      // Unblock any WRITE_BLOCKING call in playThread before joining it.
      synchronized(owner.trackLock) {
        try {
          owner.track?.pause()
          owner.track?.flush()
          owner.track?.stop()
        } catch (_: Exception) {
        }
      }
      owner.playThread?.let {
        try {
          it.join(500)
        } catch (_: InterruptedException) {
        }
      }
      owner.playThread = null
      synchronized(owner.trackLock) {
        try {
          owner.track?.release()
        } catch (_: Exception) {
        }
        owner.track = null
      }
      if (owner.audioPrepared) {
        val manager = audioManager()
        try {
          owner.audioDeviceCallback?.let { cb ->
            try {
              manager.unregisterAudioDeviceCallback(cb)
            } catch (_: Exception) {
            }
          }
          owner.audioDeviceCallback = null
          // When another app or an incoming phone call took audio focus, avoid
          // clobbering their audio mode or speakerphone routing.
          if (reason != "audio_focus_lost") {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
              manager.clearCommunicationDevice()
            } else {
              @Suppress("DEPRECATION")
              if (owner.bluetoothScoStarted) {
                try {
                  manager.isBluetoothScoOn = false
                  manager.stopBluetoothSco()
                } catch (_: Exception) {
                }
                owner.bluetoothScoStarted = false
              }
              @Suppress("DEPRECATION")
              manager.isSpeakerphoneOn = owner.previousSpeakerphone
            }
            manager.mode = owner.previousMode
          } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
              manager.clearCommunicationDevice()
            } catch (_: Exception) {
            }
          }
          owner.focusRequest?.let { manager.abandonAudioFocusRequest(it) }
        } catch (e: Exception) {
          Log.w(TAG, "Audio route could not be restored (${e.javaClass.simpleName})")
        }
        val bound = owner.boundActivity?.get() ?: reactContext.currentActivity
        owner.boundActivity = null
        bound?.runOnUiThread {
          bound.volumeControlStream = AudioManager.USE_DEFAULT_STREAM_TYPE
        }
      }
      LafinaMicrophoneLease.release(owner.ticket)
      synchronized(sessionLock) {
        if (session === owner) session = null
      }
      emit(owner.key, "ended") { putString("reason", reason) }
    } finally {
      owner.releasedLatch.countDown()
    }
  }

  // Leaving the foreground ends the conversation: no background microphone.
  override fun onHostPause() {
    session?.let { owner ->
      emit(owner.key, "backgrounded")
      teardown(owner, "background", 1000)
    }
  }

  override fun onHostResume() {}

  override fun onHostDestroy() {
    session?.let { owner -> teardown(owner, "destroyed", 1001) }
  }

  override fun invalidate() {
    val active = session
    if (active != null) {
      teardown(active, "invalidated", 1001)
      try {
        active.releasedLatch.await(1500, TimeUnit.MILLISECONDS)
      } catch (_: Exception) {
      }
    }
    keepScreenOnActivity?.get()?.let { activity ->
      mainHandler.post {
        try {
          activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } catch (_: Exception) {
        }
      }
    }
    keepScreenOnActivity = null
    reactContext.removeLifecycleEventListener(this)
    worker.shutdown()
    if (httpInitialized) {
      try {
        http.dispatcher.executorService.shutdown()
        http.connectionPool.evictAll()
      } catch (_: Exception) {
      }
    }
    super.invalidate()
  }

  @ReactMethod
  fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {}

  @ReactMethod
  fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) {}

  companion object {
    const val EVENT = "LafinaVoiceConversationEvent"
    private const val WORKER_THREAD = "lafina-voice-worker"
    private const val TAG = "LafinaVoiceConversation"
    /** 20 ms of 16 kHz mono PCM: a flush interrupts playback within one slice. */
    private const val SLICE_BYTES = 640
    /** Accommodates JSON-escaped client_tool_result payloads (e.g., USTP handbook passages). */
    private const val MAX_CLIENT_MESSAGE_CHARS = 16_384
  }
}

private class AudioFocusDeniedException : IllegalStateException("Audio focus was not granted")
