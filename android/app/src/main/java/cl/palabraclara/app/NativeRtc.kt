package cl.palabraclara.app

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.FrameLayout
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Llamada nativa (como WhatsApp): audio y video con WebRTC de Android.
 *  - El audio usa el modo «llamada» del teléfono, con cancelación de eco y supresión de ruido.
 *    Así la voz de la otra persona que sale por el parlante no vuelve a entrar al micrófono,
 *    y ambos pueden hablar al mismo tiempo.
 *  - El MISMO audio del micrófono (ya sin eco) se entrega al reconocimiento de voz de Google:
 *    solo se transcribe la voz de quien usa este teléfono.
 *  - La negociación (oferta, respuesta y candidatos) viaja por el canal de datos ya autenticado
 *    con la clave; la página la reenvía. Aquí no hay servidor propio.
 */
class NativeRtc(
    private val act: Activity,
    private val layer: FrameLayout,
    private val audio: NativeAudio,
    private val emit: (String) -> Unit
) {
    companion object {
        @Volatile private var libReady = false
        private val STUN = listOf("stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302")
    }

    private val main = Handler(Looper.getMainLooper())
    private val exec = Executors.newSingleThreadScheduledExecutor()

    private var egl: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var adm: JavaAudioDeviceModule? = null
    private var hwAec = false
    private var hwNs = false

    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var capturer: CameraVideoCapturer? = null
    private var camHelper: SurfaceTextureHelper? = null
    private var front = true
    @Volatile private var started = false

    private var pc: PeerConnection? = null
    @Volatile private var pcId = 0
    private var remoteSet = false
    private val pendingCands = mutableListOf<IceCandidate>()
    private var remoteVideo: VideoTrack? = null
    // v4.7: canal de subtítulos dentro de la llamada nativa (lo crea quien lee). Los subtítulos llegan
    // aunque Android pause la página de la app en segundo plano.
    @Volatile private var capDc: DataChannel? = null
    @Volatile var capSent = 0

    private var localView: VideoView? = null
    private var remoteView: VideoView? = null

    // Conversión del audio grabado (normalmente 48 kHz) a 16 kHz mono para el reconocimiento
    private var rsAcc = 0.0
    private var rsSum = 0.0
    private var rsN = 0
    private var rsOut = ByteArray(0)

    // ===================== Inicio =====================

    /** Carga la biblioteca WebRTC. false si este teléfono no la puede usar. */
    fun available(): Boolean = try {
        exec.submit(java.util.concurrent.Callable { ensureFactory() }).get(8, TimeUnit.SECONDS)
    } catch (_: Throwable) { false }

    private fun ensureFactory(): Boolean {
        if (factory != null) return true
        return try {
            if (!libReady) {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(act.applicationContext).createInitializationOptions()
                )
                libReady = true
            }
            val e = EglBase.create()
            hwAec = JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported()
            hwNs = JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported()
            val a = JavaAudioDeviceModule.builder(act.applicationContext)
                .setUseHardwareAcousticEchoCanceler(hwAec)
                .setUseHardwareNoiseSuppressor(hwNs)
                .setSamplesReadyCallback { s -> onSamples(s) }
                .createAudioDeviceModule()
            val f = PeerConnectionFactory.builder()
                .setOptions(PeerConnectionFactory.Options())
                .setAudioDeviceModule(a)
                .setVideoEncoderFactory(DefaultVideoEncoderFactory(e.eglBaseContext, true, true))
                .setVideoDecoderFactory(DefaultVideoDecoderFactory(e.eglBaseContext))
                .createPeerConnectionFactory()
            egl = e; adm = a; factory = f
            true
        } catch (t: Throwable) {
            emitErr("biblioteca: " + (t.message ?: t.javaClass.simpleName))
            false
        }
    }

    /** Abre cámara y micrófono para la llamada. Devuelve false si falta un permiso o algo falla. */
    fun start(): Boolean {
        if (act.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return false
        if (act.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return false
        val ok = try { exec.submit(java.util.concurrent.Callable { startInternal() }).get(10, TimeUnit.SECONDS) } catch (_: Throwable) { false }
        if (ok) main.post { audio.beginCallAudio() }
        return ok
    }

    private fun startInternal(): Boolean {
        if (started) return true
        if (!ensureFactory()) return false
        val f = factory ?: return false
        val e = egl ?: return false
        try {
            ensureViews(e)
            audioSource = f.createAudioSource(MediaConstraints())
            audioTrack = f.createAudioTrack("pc-audio", audioSource)
            adm?.setMicrophoneMute(false)
            audio.muted = false

            val en = Camera2Enumerator(act)
            val names = en.deviceNames
            val name = names.firstOrNull { en.isFrontFacing(it) } ?: names.firstOrNull()
            if (name != null) {
                front = en.isFrontFacing(name)
                val cap = en.createCapturer(name, camEvents)
                val helper = SurfaceTextureHelper.create("palabra-cam", e.eglBaseContext)
                val vs = f.createVideoSource(false)
                cap.initialize(helper, act.applicationContext, vs.capturerObserver)
                cap.startCapture(640, 480, 24)
                capturer = cap; camHelper = helper; videoSource = vs
                val vt = f.createVideoTrack("pc-video", vs)
                videoTrack = vt
                main.post { localView?.let { it.setMirror(front); vt.addSink(it) } }
            } else {
                emitJson(JSONObject().put("k", "cam").put("s", "sin cámara"))
            }
            started = true
            emitJson(JSONObject().put("k", "ready").put("aec", hwAec).put("ns", hwNs))
            return true
        } catch (t: Throwable) {
            emitErr("inicio: " + (t.message ?: t.javaClass.simpleName))
            stopInternal()
            return false
        }
    }

    private fun ensureViews(e: EglBase) {
        val done = java.util.concurrent.CountDownLatch(1)
        main.post {
            try {
                if (remoteView == null) {
                    val r = VideoView(act, "remoto") { w, h -> emitJson(JSONObject().put("k", "rsize").put("w", w).put("h", h)) }
                    r.init(e.eglBaseContext)
                    r.visibility = View.GONE
                    layer.addView(r, FrameLayout.LayoutParams(1, 1))
                    remoteView = r
                }
                if (localView == null) {
                    val l = VideoView(act, "propio") { w, h -> emitJson(JSONObject().put("k", "cam").put("s", "cámara ${w}×${h}")) }
                    l.init(e.eglBaseContext)
                    l.visibility = View.GONE
                    layer.addView(l, FrameLayout.LayoutParams(1, 1))     // agregada después: queda encima
                    localView = l
                }
            } finally { done.countDown() }
        }
        done.await(3, TimeUnit.SECONDS)
    }

    private val camEvents = object : CameraVideoCapturer.CameraEventsHandler {
        override fun onCameraError(err: String?) { emitJson(JSONObject().put("k", "cam").put("s", "error de cámara: " + (err ?: "?"))) }
        override fun onCameraDisconnected() { emitJson(JSONObject().put("k", "cam").put("s", "cámara desconectada")) }
        override fun onCameraFreezed(err: String?) { emitJson(JSONObject().put("k", "cam").put("s", "cámara detenida")) }
        override fun onCameraOpening(name: String?) {}
        override fun onFirstFrameAvailable() {}
        override fun onCameraClosed() {}
    }

    // ===================== Negociación =====================

    /** Llega la oferta de la otra persona: se crea la conexión y se responde. Devuelve el número de conexión. */
    fun offer(sdp: String): Int {
        val id = ++pcId
        exec.execute { handleOffer(id, sdp) }
        return id
    }

    private fun handleOffer(id: Int, sdp: String) {
        if (id != pcId) return
        if (!started && !startInternal()) { emitErr("sin cámara o micrófono"); return }
        val f = factory ?: return
        closePcInternal()
        val servers = STUN.map { PeerConnection.IceServer.builder(it).createIceServer() }
        val cfg = PeerConnection.RTCConfiguration(servers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val p = f.createPeerConnection(cfg, Observer(id))
        if (p == null) { emitErr("no se pudo crear la conexión"); return }
        pc = p; remoteSet = false; pendingCands.clear()
        audioTrack?.let { p.addTrack(it, listOf("palabra")) }
        videoTrack?.let { p.addTrack(it, listOf("palabra")) }
        p.setRemoteDescription(Sdp(id, "oferta") {
            exec.execute {
                if (id != pcId || pc !== p) return@execute
                remoteSet = true
                for (c in pendingCands) p.addIceCandidate(c)
                pendingCands.clear()
                p.createAnswer(Sdp(id, "respuesta", onCreate = { answer ->
                    exec.execute {
                        if (id != pcId || pc !== p) return@execute
                        p.setLocalDescription(Sdp(id, "respuesta local") {
                            emitJson(JSONObject().put("k", "answer").put("id", id).put("sdp", answer.description))
                        }, answer)
                    }
                }), MediaConstraints())
            }
        }, SessionDescription(SessionDescription.Type.OFFER, sdp))
        scheduleStats(id)
    }

    fun candidate(json: String) {
        exec.execute {
            val p = pc ?: return@execute
            try {
                val o = JSONObject(json)
                val cand = o.optString("candidate", "")
                if (cand.isEmpty()) return@execute
                val mid = if (o.isNull("sdpMid")) "" else o.optString("sdpMid", "")
                val c = IceCandidate(mid, o.optInt("sdpMLineIndex", 0), cand)
                if (remoteSet) p.addIceCandidate(c) else pendingCands += c
            } catch (_: Exception) {}
        }
    }

    /** Cierra solo la conexión con la otra persona (la cámara sigue lista para cuando vuelva). */
    fun close() { exec.execute { closePcInternal() } }

    private fun closePcInternal() {
        val p = pc ?: return
        pc = null
        val dc = capDc
        capDc = null
        if (dc != null) { try { dc.unregisterObserver(); dc.close(); dc.dispose() } catch (_: Throwable) {} }
        remoteSet = false
        pendingCands.clear()
        val rv = remoteVideo
        remoteVideo = null
        val view = remoteView
        if (rv != null && view != null) { try { rv.removeSink(view) } catch (_: Throwable) {} }
        main.post { view?.clear() }
        try { p.close() } catch (_: Throwable) {}
        try { p.dispose() } catch (_: Throwable) {}
    }

    /** Termina la llamada: suelta cámara y micrófono. */
    fun stop() {
        try { exec.submit(Runnable { stopInternal() }).get(5, TimeUnit.SECONDS) } catch (_: Throwable) {}
        main.post {
            audio.endCallAudio()
            localView?.visibility = View.GONE
            remoteView?.visibility = View.GONE
        }
    }

    private fun stopInternal() {
        pcId++
        closePcInternal()
        val vt = videoTrack
        val lv = localView
        if (vt != null && lv != null) { try { vt.removeSink(lv) } catch (_: Throwable) {} }
        main.post { lv?.clear() }
        try { capturer?.stopCapture() } catch (_: Throwable) {}
        try { capturer?.dispose() } catch (_: Throwable) {}
        capturer = null
        try { videoTrack?.dispose() } catch (_: Throwable) {}
        videoTrack = null
        try { videoSource?.dispose() } catch (_: Throwable) {}
        videoSource = null
        try { camHelper?.dispose() } catch (_: Throwable) {}
        camHelper = null
        try { audioTrack?.dispose() } catch (_: Throwable) {}
        audioTrack = null
        try { audioSource?.dispose() } catch (_: Throwable) {}
        audioSource = null
        started = false
    }

    fun release() {
        stop()
        try {
            exec.submit(Runnable {
                try { factory?.dispose() } catch (_: Throwable) {}
                factory = null
                try { adm?.release() } catch (_: Throwable) {}
                adm = null
            }).get(5, TimeUnit.SECONDS)
        } catch (_: Throwable) {}
        main.post {
            localView?.release(); remoteView?.release()
            localView?.let { layer.removeView(it) }; remoteView?.let { layer.removeView(it) }
            localView = null; remoteView = null
            try { egl?.release() } catch (_: Throwable) {}
            egl = null
        }
        exec.shutdown()
    }

    // ===================== Controles =====================

    fun setMuted(m: Boolean) {
        audio.muted = m
        exec.execute { adm?.setMicrophoneMute(m) }       // envía silencio a la llamada y al reconocimiento
    }

    fun switchCamera() {
        exec.execute {
            val cap = capturer ?: return@execute
            // v4.10: se elige directamente una cámara del lado contrario. Antes se pasaba a la «siguiente» de la
            // lista; en teléfonos con varias cámaras frontales (o lógicas) eso podía volver a una frontal.
            val en = Camera2Enumerator(act)
            val names = en.deviceNames
            val target = names.firstOrNull { if (front) en.isBackFacing(it) else en.isFrontFacing(it) }
            emitJson(JSONObject().put("k", "camlist").put("s", names.joinToString(" ") { it + (if (en.isFrontFacing(it)) "(frontal)" else if (en.isBackFacing(it)) "(trasera)" else "(otra)") }))
            if (target == null) {
                emitJson(JSONObject().put("k", "cam").put("s", "no hay cámara " + (if (front) "trasera" else "frontal")))
                return@execute
            }
            cap.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
                override fun onCameraSwitchDone(isFront: Boolean) {
                    front = isFront
                    main.post { localView?.setMirror(isFront) }
                    emitJson(JSONObject().put("k", "cam").put("s", if (isFront) "cámara frontal" else "cámara trasera"))
                }
                override fun onCameraSwitchError(err: String?) {
                    emitJson(JSONObject().put("k", "cam").put("s", "no se pudo cambiar la cámara: " + (err ?: "?")))
                }
            }, target)
        }
    }

    /** Posición de los videos, informada por la página en píxeles CSS. */
    fun layout(json: String) {
        main.post {
            try {
                val o = JSONObject(json)
                val show = o.optBoolean("show", false)
                val vw = o.optDouble("vw", 0.0)
                val scale = if (vw > 0 && layer.width > 0) layer.width / vw else act.resources.displayMetrics.density.toDouble()
                place(remoteView, if (show) o.optJSONArray("r") else null, scale)
                place(localView, if (show) o.optJSONArray("l") else null, scale)
            } catch (_: Exception) {}
        }
    }

    private fun place(v: VideoView?, r: org.json.JSONArray?, scale: Double) {
        v ?: return
        if (r == null || r.length() < 4 || r.optDouble(2) <= 0 || r.optDouble(3) <= 0) { v.visibility = View.GONE; return }
        val lp = FrameLayout.LayoutParams((r.optDouble(2) * scale).toInt(), (r.optDouble(3) * scale).toInt())
        lp.leftMargin = (r.optDouble(0) * scale).toInt()
        lp.topMargin = (r.optDouble(1) * scale).toInt()
        v.layoutParams = lp
        v.visibility = View.VISIBLE
    }

    /** Envía un subtítulo (JSON) a quien lee por el canal nativo, si está abierto. */
    fun sendCaption(json: String) {
        val dc = capDc ?: return
        try {
            if (dc.state() != DataChannel.State.OPEN) return
            val bytes = json.toByteArray(Charsets.UTF_8)
            if (bytes.size > 4000) return
            if (dc.send(DataChannel.Buffer(java.nio.ByteBuffer.wrap(bytes), false))) capSent++
        } catch (_: Throwable) {}
    }

    // ===================== Estadísticas (audio recibido) =====================

    private fun scheduleStats(id: Int) {
        exec.schedule(Runnable {
            val p = pc
            if (id != pcId || p == null) return@Runnable
            p.getStats { report ->
                var lvl = -1.0
                var bytes = -1L
                for (s in report.statsMap.values) {
                    if (s.type != "inbound-rtp") continue
                    val m = s.members
                    if (m["kind"] != "audio") continue
                    (m["audioLevel"] as? Number)?.let { lvl = it.toDouble() }
                    (m["bytesReceived"] as? Number)?.let { bytes = it.toLong() }
                }
                emitJson(JSONObject().put("k", "stats").put("id", id).put("lvl", lvl).put("bytes", bytes))
            }
            scheduleStats(id)
        }, 1500, TimeUnit.MILLISECONDS)
    }

    // ===================== Audio para el reconocimiento =====================

    private fun onSamples(s: JavaAudioDeviceModule.AudioSamples) {
        if (!audio.wantsAudio()) return
        val data = s.data
        val ch = maxOf(1, s.channelCount)
        val rate = s.sampleRate
        if (rate <= 0) return
        val frames = data.size / (2 * ch)
        val step = rate / 16000.0
        val maxOut = (frames / step).toInt() + 2
        if (rsOut.size < maxOut * 2) rsOut = ByteArray(maxOut * 2)
        var n = 0
        for (i in 0 until frames) {
            var v = 0
            for (c in 0 until ch) {
                val o = (i * ch + c) * 2
                v += ((data[o + 1].toInt() shl 8) or (data[o].toInt() and 0xff)).toShort().toInt()
            }
            rsSum += v.toDouble() / ch
            rsN++
            rsAcc += 1.0
            if (rsAcc >= step) {
                rsAcc -= step
                val out = (rsSum / rsN).toInt().coerceIn(-32768, 32767)
                rsSum = 0.0; rsN = 0
                if (n * 2 + 1 < rsOut.size) {
                    rsOut[n * 2] = (out and 0xff).toByte()
                    rsOut[n * 2 + 1] = ((out shr 8) and 0xff).toByte()
                    n++
                }
            }
        }
        if (n > 0) audio.feedAsr(rsOut.copyOf(n * 2))
    }

    // ===================== Eventos para la página =====================

    private fun emitJson(o: JSONObject) { emit(o.put("t", "rtc").toString()) }
    private fun emitErr(msg: String) { emitJson(JSONObject().put("k", "err").put("s", msg)) }

    private inner class Sdp(
        private val id: Int,
        private val what: String,
        private val onCreate: ((SessionDescription) -> Unit)? = null,
        private val onSet: (() -> Unit)? = null
    ) : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) { onCreate?.invoke(sdp) }
        override fun onSetSuccess() { onSet?.invoke() }
        override fun onCreateFailure(error: String?) { if (id == pcId) emitErr("$what: " + (error ?: "?")) }
        override fun onSetFailure(error: String?) { if (id == pcId) emitErr("$what: " + (error ?: "?")) }
    }

    private inner class Observer(private val id: Int) : PeerConnection.Observer {
        override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) {
            if (id == pcId) emitJson(JSONObject().put("k", "ice").put("id", id).put("s", (s?.name ?: "?").lowercase()))
        }
        override fun onConnectionChange(s: PeerConnection.PeerConnectionState?) {
            if (id == pcId) emitJson(JSONObject().put("k", "conn").put("id", id).put("s", (s?.name ?: "?").lowercase()))
        }
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) {}
        override fun onIceCandidate(c: IceCandidate?) {
            if (c == null || id != pcId) return
            val o = JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid ?: JSONObject.NULL).put("sdpMLineIndex", c.sdpMLineIndex)
            emitJson(JSONObject().put("k", "cand").put("id", id).put("c", o))
        }
        override fun onIceCandidatesRemoved(cs: Array<out IceCandidate>?) {}
        override fun onAddStream(s: MediaStream?) {}
        override fun onRemoveStream(s: MediaStream?) {}
        override fun onDataChannel(dc: DataChannel?) {
            if (dc == null || id != pcId || dc.label() != "subtitulos") return
            capDc = dc
            dc.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previous: Long) {}
                override fun onStateChange() {
                    emitJson(JSONObject().put("k", "capdc").put("id", id).put("s", dc.state().name.lowercase()))
                }
                override fun onMessage(buffer: DataChannel.Buffer?) {}      // quien lee no envía nada por aquí
            })
        }
        override fun onRenegotiationNeeded() {}
        override fun onTrack(t: RtpTransceiver?) {
            val track = t?.receiver?.track() ?: return
            exec.execute {
                if (id != pcId) return@execute
                if (track is VideoTrack) {
                    remoteVideo = track
                    val view = remoteView
                    if (view != null) track.addSink(view)
                }
                emitJson(JSONObject().put("k", "track").put("id", id).put("kind", track.kind()))
            }
        }
    }
}
