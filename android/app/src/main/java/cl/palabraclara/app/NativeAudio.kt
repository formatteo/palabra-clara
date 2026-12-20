package cl.palabraclara.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import org.json.JSONObject
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit

/**
 * Reconocimiento de voz de Google alimentado con audio propio (Android 13 o superior).
 * Desde la versión 4.0 el audio llega desde la llamada nativa (NativeRtc), ya sin eco.
 * Se conserva la captura anterior (AudioRecord) por si la llamada nativa no está disponible.
 *
 * Captura anterior: capta el micrófono UNA sola vez (16 kHz, mono, PCM 16 bits) y entrega el mismo audio a:
 *  1) la página (llamada WebRTC), mediante mensajes {"t":"pcm","d":base64};
 *  2) el reconocimiento de voz de Google, mediante EXTRA_AUDIO_SOURCE (Android 13 o superior).
 * Así el reconocimiento no compite con la llamada por el micrófono.
 */
class NativeAudio(private val ctx: Context, private val emit: (String) -> Unit) {

    @Volatile var muted = false

    private val main = Handler(Looper.getMainLooper())
    private val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    // --- Captura ---
    private var record: AudioRecord? = null
    private var aec: AcousticEchoCanceler? = null
    private var ns: NoiseSuppressor? = null
    @Volatile private var running = false
    private var captureThread: Thread? = null
    private var writerThread: Thread? = null
    @Volatile private var writerOn = false
    // Audio pendiente para el reconocimiento (hasta ~3 s). Se conserva mientras el reconocimiento
    // se reinicia, para no perder las palabras dichas en ese intervalo.
    private val queue = LinkedBlockingDeque<ByteArray>(150)
    @Volatile private var asrOn = false
    private var lastPartial = ""

    // --- Reconocimiento ---
    private var recognizer: SpeechRecognizer? = null
    private var onDevice = false
    // v4.4: puntuación automática (puntos, comas, signos) y sin ocultar palabras. Si el reconocedor
    // no acepta el formato para el idioma, se vuelve a intentar sin él.
    private var useFormatting = true
    private var formatTriedCloud = false
    // v4.5: entonación (pregunta / exclamación) medida en el mismo audio que va al reconocimiento
    private val prosody = Prosody()
    private var onDeviceFailed = false
    private var wantAsr = false
    private var sessionActive = false
    private var errorsInRow = 0
    private var lang = "es-CL"
    @Volatile private var pipeOut: OutputStream? = null
    private var pipeRead: ParcelFileDescriptor? = null
    private val restart = Runnable { if (wantAsr && !sessionActive) startSession() }

    // v4.7: vigilancia del reconocimiento. Si usted habla y Google no responde, o el envío de audio
    // queda bloqueado, se reinicia solo (antes quedaba «pegado» hasta que ocurría un error).
    @Volatile private var writeStartedAt = 0L          // > 0 mientras se escribe audio al reconocimiento
    @Volatile private var writerGen = 0
    private var lastAsrOut = 0L                         // última respuesta del reconocimiento (main)
    private var framesAtLastOut = 0L
    private var seq = 0                                 // número de frase final (evita duplicados en quien lee)
    /** Envío directo de subtítulos por la llamada nativa (no depende de la página). */
    @Volatile var capSink: ((String) -> Unit)? = null
    private val watchdog = object : Runnable {
        override fun run() {
            if (!wantAsr) return
            val now = android.os.SystemClock.elapsedRealtime()
            val ws = writeStartedAt
            val voice = prosody.activeFrames - framesAtLastOut          // cuadros de 20 ms con voz desde la última respuesta
            val reason = when {
                ws > 0 && now - ws > 2500 -> "envio-bloqueado"
                sessionActive && lastAsrOut > 0 && now - lastAsrOut > 10000 && voice > 200 -> "sin-respuesta"
                else -> null
            }
            if (reason != null) hardRestart(reason)
            main.postDelayed(this, 1000)
        }
    }

    private fun markAsrOut() {
        lastAsrOut = android.os.SystemClock.elapsedRealtime()
        framesAtLastOut = prosody.activeFrames
    }

    private fun hardRestart(reason: String) {
        emit(JSONObject().put("t", "state").put("s", "info").put("detail", "reinicio-" + reason).toString())
        flushPartial()
        try { recognizer?.cancel() } catch (_: Exception) {}
        try { recognizer?.destroy() } catch (_: Exception) {}
        recognizer = null
        endSession()
        if (writeStartedAt > 0) {                           // escritor bloqueado: se reemplaza por uno nuevo
            writeStartedAt = 0
            writerGen++
            writerOn = false
            ensureWriter()
        }
        markAsrOut()
        scheduleRestart(200)
    }

    // ===================== Micrófono =====================

    @SuppressLint("MissingPermission")
    fun startMic(): Boolean {
        if (running) return true
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return false
        val rate = 16000
        val min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) return false
        val rec = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, 6400) * 2
            )
        } catch (e: Exception) {
            return false
        }
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release(); return false
        }
        try { am.mode = AudioManager.MODE_IN_COMMUNICATION } catch (_: Exception) {}
        routeOutput(true)
        if (AcousticEchoCanceler.isAvailable()) aec = AcousticEchoCanceler.create(rec.audioSessionId)?.also { it.enabled = true }
        if (NoiseSuppressor.isAvailable()) ns = NoiseSuppressor.create(rec.audioSessionId)?.also { it.enabled = true }
        record = rec
        running = true
        rec.startRecording()
        captureThread = Thread({ captureLoop(rec) }, "palabra-mic").also { it.start() }
        ensureWriter()
        return true
    }

    fun stopMic() {
        if (!running && record == null) return
        running = false
        try { record?.stop() } catch (_: Exception) {}
        try { captureThread?.join(500) } catch (_: InterruptedException) {}
        record?.release(); record = null
        aec?.release(); aec = null
        ns?.release(); ns = null
        queue.clear()
        routeOutput(false)
        try { am.mode = AudioManager.MODE_NORMAL } catch (_: Exception) {}
    }

    /** Llamada nativa: modo «llamada» del teléfono (activa la cancelación de eco) y parlante. */
    fun beginCallAudio() {
        try { am.mode = AudioManager.MODE_IN_COMMUNICATION } catch (_: Exception) {}
        routeOutput(true)
    }

    fun endCallAudio() {
        routeOutput(false)
        try { am.mode = AudioManager.MODE_NORMAL } catch (_: Exception) {}
    }

    /** true si el reconocimiento espera audio (para no convertir audio que no se usará). */
    fun wantsAudio(): Boolean = asrOn && !muted

    /** Audio de 16 kHz mono PCM 16 bits para el reconocimiento. Si la cola se llena, se descarta lo más antiguo. */
    fun feedAsr(b: ByteArray) {
        if (!asrOn || muted) return
        try { prosody.feed(b) } catch (_: Throwable) {}
        if (!queue.offerLast(b)) { queue.pollFirst(); queue.offerLast(b) }
    }

    private fun ensureWriter() {
        if (writerOn) return
        writerOn = true
        val gen = writerGen
        writerThread = Thread({ writerLoop(gen) }, "palabra-asr").also { it.start() }
    }

    /** Prueba de salida: "media" = modo normal de Android (multimedia); "call" = modo llamada. */
    @Suppress("DEPRECATION")
    fun setAudioMode(media: Boolean) {
        try {
            if (media) {
                if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice() else am.isSpeakerphoneOn = false
                am.mode = AudioManager.MODE_NORMAL
            } else {
                am.mode = AudioManager.MODE_IN_COMMUNICATION
                routeOutput(true)
            }
        } catch (_: Exception) {}
    }

    /** Altavoz (true) o auricular (false); también lo usa quien lee en la app. */
    fun setSpeaker(on: Boolean) {
        speaker = on
        routeOutput(true)
    }

    @Volatile private var speaker = true

    /** Audífonos si están conectados; si no, altavoz o auricular según la preferencia. */
    @Suppress("DEPRECATION")
    private fun routeOutput(on: Boolean) {
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                if (!on) { am.clearCommunicationDevice(); return }
                val devices = am.availableCommunicationDevices
                val headset = devices.firstOrNull {
                    it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET
                }
                val wanted = if (speaker) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
                val target = headset ?: devices.firstOrNull { it.type == wanted }
                if (target != null) am.setCommunicationDevice(target)
            } else {
                am.isSpeakerphoneOn = on && speaker && !am.isWiredHeadsetOn && !am.isBluetoothScoOn
            }
        } catch (_: Exception) {}
    }

    private fun captureLoop(rec: AudioRecord) {
        val frame = ShortArray(320)              // 20 ms a 16 kHz
        val bytes = ByteArray(640)
        val silence = ByteArray(640)
        while (running) {
            val n = rec.read(frame, 0, frame.size)
            if (n <= 0) {
                if (n < 0) try { Thread.sleep(10) } catch (_: InterruptedException) {}
                continue
            }
            for (i in 0 until n) {
                val v = frame[i].toInt()
                bytes[2 * i] = (v and 0xff).toByte()
                bytes[2 * i + 1] = ((v shr 8) and 0xff).toByte()
            }
            val len = n * 2
            val out = if (muted) silence else bytes
            emit("{\"t\":\"pcm\",\"d\":\"" + Base64.encodeToString(out, 0, len, Base64.NO_WRAP) + "\"}")
            feedAsr(bytes.copyOf(len))
        }
    }

    private fun writerLoop(gen: Int) {
        while (writerOn && gen == writerGen) {
            val out = pipeOut
            if (out == null) {                                  // reconocimiento reiniciándose: el audio espera en la cola
                try { Thread.sleep(20) } catch (_: InterruptedException) {}
                continue
            }
            val b = try { queue.pollFirst(200, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) { null } ?: continue
            try {
                writeStartedAt = android.os.SystemClock.elapsedRealtime()
                out.write(b)
                writeStartedAt = 0
            } catch (_: IOException) {
                writeStartedAt = 0
                if (pipeOut === out) pipeOut = null
                queue.offerFirst(b)                             // se entrega a la siguiente sesión
            }
        }
    }

    // ===================== Reconocimiento de voz =====================

    fun startAsr(language: String) {
        lang = language.ifBlank { "es-CL" }
        wantAsr = true
        asrOn = true
        ensureWriter()
        if (Build.VERSION.SDK_INT < 33) emitState("unsupported", null)
        if (!sessionActive) startSession()
        markAsrOut()
        main.removeCallbacks(watchdog)
        main.postDelayed(watchdog, 1000)
    }

    fun stopAsr() {
        wantAsr = false
        asrOn = false
        lastPartial = ""
        prosody.reset()
        main.removeCallbacks(restart)
        main.removeCallbacks(watchdog)
        try { recognizer?.cancel() } catch (_: Exception) {}
        try { recognizer?.destroy() } catch (_: Exception) {}
        recognizer = null
        sessionActive = false
        closePipe()
        queue.clear()
    }

    fun release() {
        stopAsr()
        stopMic()
        writerOn = false
        try { writerThread?.join(500) } catch (_: InterruptedException) {}
        writerThread = null
    }

    private fun createRecognizer(): SpeechRecognizer? {
        if (Build.VERSION.SDK_INT >= 31 && !onDeviceFailed && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)) {
            onDevice = true
            return SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)
        }
        if (SpeechRecognizer.isRecognitionAvailable(ctx)) {
            onDevice = false
            return SpeechRecognizer.createSpeechRecognizer(ctx)
        }
        return null
    }

    private fun startSession() {
        if (!wantAsr) return
        val rec = recognizer ?: createRecognizer()?.also {
            recognizer = it
            it.setRecognitionListener(listener)
        }
        if (rec == null) {
            emitState("error", "sin-reconocedor"); return
        }
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.packageName)
            if (Build.VERSION.SDK_INT >= 33) {
                val pipe = ParcelFileDescriptor.createPipe()
                pipeRead = pipe[0]
                pipeOut = ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe[0])
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, 16000)
                putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
                // No ocultar con asteriscos las palabras que Google considera ofensivas (por defecto las oculta)
                putExtra(RecognizerIntent.EXTRA_MASK_OFFENSIVE_WORDS, false)
                if (useFormatting) {
                    // Puntuación y mayúsculas; prioriza la calidad de la puntuación
                    putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
                    // Sin punto provisorio al final del texto que se está diciendo (evita que aparezca y desaparezca)
                    putExtra(RecognizerIntent.EXTRA_HIDE_PARTIAL_TRAILING_PUNCTUATION, true)
                }
            }
        }
        try {
            sessionActive = true
            rec.startListening(intent)
        } catch (e: Exception) {
            sessionActive = false
            closePipe()
            emitState("error", "inicio")
            scheduleRestart(1500)
        }
    }

    private fun endSession() {
        sessionActive = false
        closePipe()
    }

    private fun closePipe() {
        val o = pipeOut
        pipeOut = null
        try { o?.close() } catch (_: IOException) {}
        try { pipeRead?.close() } catch (_: IOException) {}
        pipeRead = null
    }

    private fun scheduleRestart(delay: Long) {
        main.removeCallbacks(restart)
        if (wantAsr) main.postDelayed(restart, delay)
    }

    private fun switchToCloudRecognizer() {
        onDeviceFailed = true
        // El servicio de Google en internet puede aceptar la puntuación aunque el del teléfono no: se prueba una vez
        if (!formatTriedCloud) { formatTriedCloud = true; useFormatting = true }
        try { recognizer?.destroy() } catch (_: Exception) {}
        recognizer = null
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) { markAsrOut(); emitState("listening", null) }
        override fun onBeginningOfSpeech() { markAsrOut(); emitState("speech", null) }
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onError(error: Int) {
            flushPartial()
            endSession()
            emitState("error", errorName(error))
            errorsInRow++
            // Idioma no admitido con formato: primero se intenta sin puntuación automática
            if (useFormatting && (error == 12 || error == 13)) {
                useFormatting = false
                emit(JSONObject().put("t", "state").put("s", "info").put("detail", "sin-puntuacion-automatica").toString())
            }
            // Si el reconocimiento en el teléfono no tiene el idioma o falla seguido, usar el servicio de Google
            else if (onDevice && (error == 12 || error == 13 || error == 14 || errorsInRow >= 3)) {
                switchToCloudRecognizer()
                errorsInRow = 0
            }
            val delay = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> 150L
                SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> 800L
                else -> 1000L
            }
            scheduleRestart(delay)
        }

        override fun onResults(results: Bundle?) {
            emitText("final", results)
            endSession()
            scheduleRestart(100)
        }

        override fun onPartialResults(partialResults: Bundle?) { emitText("partial", partialResults) }

        // Android 13+: sesión segmentada (continua mientras el audio siga abierto)
        override fun onSegmentResults(segmentResults: Bundle) { emitText("final", segmentResults) }

        override fun onEndOfSegmentedSession() {
            flushPartial()
            endSession()
            scheduleRestart(100)
        }
    }

    private fun emitText(kind: String, b: Bundle?) {
        val list = b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return
        val text = list.firstOrNull()?.trim().orEmpty()
        if (kind == "final") lastPartial = "" else if (text.isNotEmpty()) lastPartial = text
        if (text.isEmpty()) return
        errorsInRow = 0
        markAsrOut()
        val o = JSONObject().put("t", "asr").put("kind", kind).put("text", text)
        if (kind == "final") { putTone(o); o.put("seq", ++seq) }
        emit(o.toString())
        sendCap(o)
    }

    /** Copia del subtítulo directo a quien lee por la llamada nativa (texto sin puntuar: lo puntúa su página). */
    private fun sendCap(o: JSONObject) {
        val sink = capSink ?: return
        try {
            val c = JSONObject().put("t", if (o.optString("kind") == "final") "final" else "interim").put("text", o.optString("text").take(500))
            if (o.has("seq")) c.put("seq", o.getInt("seq"))
            if (o.has("tone")) c.put("tone", o.optString("tone"))
            sink(c.toString())
        } catch (_: Exception) {}
    }

    /** La sesión terminó sin texto final: lo último reconocido se entrega como final para no perderlo. */
    private fun flushPartial() {
        val t = lastPartial
        lastPartial = ""
        if (t.isNotEmpty()) {
            val o = putTone(JSONObject().put("t", "asr").put("kind", "final").put("text", t).put("flush", true)).put("seq", ++seq)
            emit(o.toString())
            sendCap(o)
        }
    }

    private fun putTone(o: JSONObject): JSONObject {
        try {
            val r = prosody.classify()
            o.put("tone", r.tone).put("toneInfo", r.info)
        } catch (t: Throwable) {
            o.put("tone", "").put("toneInfo", "error " + t.javaClass.simpleName)
        }
        return o
    }

    private fun emitState(s: String, err: String?) {
        val engine = when {
            recognizer == null -> ""
            onDevice -> "en el teléfono"
            else -> "servicio de Google"
        }
        val o = JSONObject().put("t", "state").put("s", s).put("engine", engine).put("api", Build.VERSION.SDK_INT)
        if (err != null) o.put("err", err)
        emit(o.toString())
    }

    private fun errorName(e: Int): String = when (e) {
        SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "red-lenta"
        SpeechRecognizer.ERROR_NETWORK -> "red"
        SpeechRecognizer.ERROR_AUDIO -> "audio"
        SpeechRecognizer.ERROR_SERVER -> "servidor"
        SpeechRecognizer.ERROR_CLIENT -> "cliente"
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
        SpeechRecognizer.ERROR_NO_MATCH -> "sin-coincidencia"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "ocupado"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permisos"
        10 -> "demasiadas-solicitudes"
        11 -> "servidor-desconectado"
        12 -> "idioma-no-soportado"
        13 -> "idioma-no-disponible"
        14 -> "no-verifica-soporte"
        else -> "error-$e"
    }
}
