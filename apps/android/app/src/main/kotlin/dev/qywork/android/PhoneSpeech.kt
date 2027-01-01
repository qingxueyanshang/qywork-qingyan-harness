package dev.qywork.android

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.AudioRouting
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import androidx.annotation.RequiresApi
import java.io.IOException
import java.util.Locale
import kotlin.concurrent.thread

/** 只使用设备已安装的中文识别与语音。录音只写入当前识别进程的管道。 */
internal class PhoneSpeech(private val context: Context) {
    private val handler = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private var focus: AudioFocusRequest? = null
    private var synthesis: TextToSpeech? = null
    private var probe: SpeechRecognizer? = null
    private var recognizer: SpeechRecognizer? = null
    private var input: Microphone? = null
    private var offline = false
    private var spoken = false
    private var checking = false
    private val waiting = mutableListOf<(Boolean, Boolean) -> Unit>()

    fun probe(complete: (Boolean, Boolean) -> Unit) {
        if (Build.VERSION.SDK_INT < 33 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            complete(false, false)
            return
        }
        if (checking) {
            waiting.add(complete)
            return
        }
        if (offline) {
            complete(true, spoken)
            return
        }
        checking = true
        waiting.add(complete)
        checkLanguage()
    }

    private fun finishCheck() {
        checking = false
        probe?.destroy()
        probe = null
        val callbacks = waiting.toList()
        waiting.clear()
        callbacks.forEach { it(offline, offline && spoken) }
    }

    @RequiresApi(33)
    private fun checkLanguage() {
        try {
            val test = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
            probe = test
            test.checkRecognitionSupport(recognitionIntent(), context.mainExecutor, object : RecognitionSupportCallback {
                override fun onError(error: Int) {
                    if (probe === test) finishCheck()
                }

                override fun onSupportResult(recognitionSupport: RecognitionSupport) {
                    if (probe !== test) return
                    offline = recognitionSupport.installedOnDeviceLanguages.any {
                        val locale = Locale.forLanguageTag(it.replace('_', '-'))
                        locale.language == "zh" && (locale.country.isEmpty() || locale.country == "CN")
                    }
                    if (!offline) return finishCheck()
                    synthesis = TextToSpeech(context) { result ->
                        handler.post {
                            if (probe !== test) return@post
                            val engine = synthesis
                            spoken = engine != null && result == TextToSpeech.SUCCESS && runCatching {
                                val voice = engine.voices?.firstOrNull {
                                    it.locale.language == "zh" && it.locale.country == "CN" && !it.isNetworkConnectionRequired &&
                                        TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features.orEmpty()
                                } ?: return@runCatching false
                                engine.setVoice(voice) == TextToSpeech.SUCCESS &&
                                    engine.setAudioAttributes(attributes) == TextToSpeech.SUCCESS
                            }.getOrDefault(false)
                            finishCheck()
                        }
                    }
                }
            })
        } catch (_: RuntimeException) {
            finishCheck()
        }
    }

    fun acquire(onLoss: () -> Unit): Boolean {
        if (focus != null) return true
        lateinit var request: AudioFocusRequest
        request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes)
            .setOnAudioFocusChangeListener({ if (it < 0 && focus === request) onLoss() }, handler)
            .build()
        if (manager.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
        focus = request
        return true
    }

    private fun recognitionIntent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN")
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)

    @RequiresApi(33)
    fun start(onVoice: () -> Unit, onText: (String, Boolean) -> Unit, onFailure: (String) -> Unit) {
        cancelInput()
        try {
            val engine = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
            recognizer = engine
            val mic = Microphone(context) {
                handler.post { if (recognizer === engine) onFailure("音频输入已中断") }
            }
            input = mic
            engine.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = Unit
                override fun onBeginningOfSpeech() { if (recognizer === engine) onVoice() }
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() { if (recognizer === engine) stopInput() }
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
                override fun onPartialResults(results: Bundle?) = deliver(results, false)
                override fun onResults(results: Bundle?) = deliver(results, true)
                private fun deliver(results: Bundle?, final: Boolean) {
                    if (recognizer !== engine) return
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                    onText(text, final)
                }
                override fun onError(error: Int) {
                    if (recognizer !== engine) return
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> onText("", true)
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> onFailure("麦克风不可用")
                        else -> onFailure("本机语音识别已中断")
                    }
                }
            })
            val intent = recognitionIntent().putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, mic.source)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, RATE)
            engine.startListening(intent)
            mic.start()
        } catch (_: Exception) {
            cancelInput()
            onFailure("无法启动本机语音识别")
        }
    }

    private fun stopInput() {
        input?.close()
        input = null
    }

    fun finishInput() {
        stopInput()
        recognizer?.stopListening()
    }

    fun cancelInput() {
        val previous = recognizer
        recognizer = null
        stopInput()
        previous?.cancel()
        previous?.destroy()
    }

    fun speak(id: String, text: String): Boolean {
        val engine = synthesis ?: return false
        stopSpeaking()
        return text.chunked(TextToSpeech.getMaxSpeechInputLength()).all {
            engine.speak(it, TextToSpeech.QUEUE_ADD, null, id) == TextToSpeech.SUCCESS
        }
    }

    fun stopSpeaking() { synthesis?.stop() }

    fun release() {
        cancelInput()
        stopSpeaking()
        focus?.let { manager.abandonAudioFocusRequest(it) }
        focus = null
    }

    fun close() {
        release()
        probe?.destroy()
        probe = null
        waiting.clear()
        synthesis?.shutdown()
        synthesis = null
    }

    @RequiresApi(33)
    private class Microphone(private val context: Context, private val failure: () -> Unit) {
        private val recorder: AudioRecord
        private var echo: AcousticEchoCanceler? = null
        private var route: Int? = null
        private val routing = AudioRouting.OnRoutingChangedListener {
            val current = it.routedDevice?.id
            if (route != null && current != route) failure()
            route = current
        }
        // 系统隐私开关或通话占用可能只将录音置为静音，权限检查仍然通过。
        private val recording = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                if (!closed && configs.any { it.clientAudioSessionId == recorder.audioSessionId && it.isClientSilenced }) {
                    failure()
                }
            }
        }
        private val pipe: Array<ParcelFileDescriptor>
        val source get() = pipe[0]
        @Volatile private var closed = false

        init {
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                throw SecurityException()
            }
            val size = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(size > 0)
            recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, size * 2)
            try {
                check(recorder.state == AudioRecord.STATE_INITIALIZED)
                pipe = ParcelFileDescriptor.createPipe()
            } catch (error: Exception) {
                recorder.release()
                throw error
            }
        }

        fun start() {
            if (AcousticEchoCanceler.isAvailable()) {
                echo = AcousticEchoCanceler.create(recorder.audioSessionId)
                echo?.enabled = true
            }
            recorder.addOnRoutingChangedListener(routing, Handler(Looper.getMainLooper()))
            recorder.registerAudioRecordingCallback(context.mainExecutor, recording)
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                throw SecurityException()
            }
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            check(recorder.activeRecordingConfiguration?.isClientSilenced != true)
            route = recorder.routedDevice?.id
            thread(name = "qy-voice-input", isDaemon = true) {
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]).use { sink ->
                        val bytes = ByteArray(640)
                        while (!closed) {
                            val count = recorder.read(bytes, 0, bytes.size)
                            if (closed) break
                            if (count <= 0 || context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                                PackageManager.PERMISSION_GRANTED) throw IOException()
                            sink.write(bytes, 0, count)
                        }
                    }
                } catch (_: Exception) {
                    if (!closed) failure()
                }
            }
        }

        fun close() {
            if (closed) return
            closed = true
            recorder.removeOnRoutingChangedListener(routing)
            runCatching { recorder.unregisterAudioRecordingCallback(recording) }
            runCatching { recorder.stop() }
            echo?.release()
            recorder.release()
            pipe.forEach { runCatching { it.close() } }
        }
    }

    private companion object { const val RATE = 16_000 }
}
