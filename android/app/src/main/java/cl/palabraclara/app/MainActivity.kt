package cl.palabraclara.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Palabra Clara (Android). Muestra la misma app web, incluida dentro del APK, y le agrega
 * un micrófono nativo compartido entre la llamada y el reconocimiento de voz de Google.
 */
class MainActivity : Activity() {

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val START_URL = "https://$ASSET_HOST/assets/web/index.html"
        private const val REQ_START = 1
        private const val REQ_WEB = 2
    }

    private val main = Handler(Looper.getMainLooper())
    private lateinit var web: WebView
    private lateinit var audio: NativeAudio
    private lateinit var videoLayer: FrameLayout
    private var rtc: NativeRtc? = null
    private var port: WebMessagePortCompat? = null
    private var pendingRequest: PermissionRequest? = null

    private val assetLoader by lazy {
        WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        audio = NativeAudio(this) { json -> sendToPage(json) }

        web = WebView(this)
        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        root.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        // Capa de videos de la llamada nativa, sobre la página (no recibe toques)
        videoLayer = FrameLayout(this)
        root.addView(videoLayer, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(root)
        applyInsets(root)

        WebView.setWebContentsDebuggingEnabled(false)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
        }
        web.setBackgroundColor(Color.BLACK)
        // Mantener la prioridad del proceso de la página aunque la app no esté visible
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        web.addJavascriptInterface(Bridge(), "PalabraNative")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == ASSET_HOST) return false
                // Cualquier otro enlace se abre fuera de la app
                try { startActivity(Intent(Intent.ACTION_VIEW, url)) } catch (_: Exception) {}
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                setupPort()
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread { handleWebPermission(request) }
            }
        }

        // Pedir cámara y micrófono al abrir
        val wanted = mutableListOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) wanted += Manifest.permission.POST_NOTIFICATIONS
        val missing = wanted
            .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) requestPermissions(missing.toTypedArray(), REQ_START)

        web.loadUrl(urlFor(intent))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val sala = salaFrom(intent)
        if (sala != null) {
            rtc?.stop()
            audio.release()
            web.loadUrl(urlFor(intent))
        }
    }

    private fun salaFrom(i: Intent?): String? {
        val data: Uri = i?.data ?: return null
        if (data.scheme != "palabraclara") return null
        val code = data.getQueryParameter("c")?.uppercase()?.filter { it.isLetterOrDigit() }?.take(6)
        return if (code.isNullOrEmpty()) null else code
    }

    private fun urlFor(i: Intent?): String {
        val sala = salaFrom(i)
        return if (sala != null) "$START_URL?sala=$sala" else START_URL
    }

    @Suppress("DEPRECATION")
    private fun applyInsets(root: FrameLayout) {
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                v.setPadding(b.left, b.top, b.right, b.bottom)
            } else {
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
    }

    // Canal de mensajes con la página (audio y subtítulos)
    private fun setupPort() {
        port?.close()
        port = null
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.CREATE_WEB_MESSAGE_CHANNEL) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.POST_WEB_MESSAGE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_POST_MESSAGE)
        ) return
        val channel = WebViewCompat.createWebMessageChannel(web)
        port = channel[0]
        WebViewCompat.postWebMessage(web, WebMessageCompat("palabra-port", arrayOf(channel[1])), Uri.parse("https://$ASSET_HOST"))
        main.removeCallbacks(pinger)
        lastPong = 0
        main.postDelayed(pinger, 2000)
    }

    private fun sendToPage(json: String) {
        main.post {
            try { port?.postMessage(WebMessageCompat(json)) } catch (_: Exception) {}
        }
    }

    private fun handleWebPermission(request: PermissionRequest) {
        if (request.origin.host != ASSET_HOST) { request.deny(); return }
        val needed = mutableListOf<String>()
        for (r in request.resources) {
            if (r == PermissionRequest.RESOURCE_VIDEO_CAPTURE) needed += Manifest.permission.CAMERA
            if (r == PermissionRequest.RESOURCE_AUDIO_CAPTURE) needed += Manifest.permission.RECORD_AUDIO
        }
        val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) {
            request.grant(request.resources)
        } else {
            pendingRequest?.deny()
            pendingRequest = request
            requestPermissions(missing.toTypedArray(), REQ_WEB)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_WEB) {
            val req = pendingRequest ?: return
            pendingRequest = null
            if (grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED }) req.grant(req.resources) else req.deny()
        }
    }

    // v4.7: detector de página detenida. La app envía una señal cada 2 s y la página responde.
    // Si Android pausa la página en segundo plano, al volver se informa cuánto tiempo estuvo detenida.
    private var pingN = 0
    @Volatile private var lastPong = 0L
    @Volatile private var capAtPong = 0
    private val pinger = object : Runnable {
        override fun run() {
            sendToPage("{\"t\":\"ping\",\"n\":" + (++pingN) + "}")
            main.postDelayed(this, 2000)
        }
    }

    private fun onPong() {
        val now = android.os.SystemClock.elapsedRealtime()
        val sent = rtc?.capSent ?: 0
        val prev = lastPong
        if (prev > 0 && now - prev > 6000) {
            sendToPage("{\"t\":\"gap\",\"s\":" + ((now - prev) / 1000) + ",\"sent\":" + (sent - capAtPong) + "}")
        }
        lastPong = now
        capAtPong = sent
    }

    // Registro de conexión: avisar a la página cuando la app pasa a segundo plano o vuelve
    override fun onPause() {
        super.onPause()
        sendToPage("{\"t\":\"life\",\"s\":\"pause\"}")
    }

    override fun onResume() {
        super.onResume()
        sendToPage("{\"t\":\"life\",\"s\":\"resume\"}")
    }

    @Deprecated("Navegación hacia atrás dentro de la página")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        main.removeCallbacks(pinger)
        CallService.stop(this)
        rtc?.release()
        rtc = null
        audio.release()
        port?.close()
        web.destroy()
        super.onDestroy()
    }

    @Synchronized private fun rtcEngine(): NativeRtc =
        rtc ?: NativeRtc(this, videoLayer, audio) { json -> sendToPage(json) }.also { r ->
            rtc = r
            audio.capSink = { json -> r.sendCaption(json) }       // subtítulos directos a quien lee
        }

    /** Funciones que la página puede llamar (window.PalabraNative). */
    inner class Bridge {
        @JavascriptInterface fun pong(@Suppress("UNUSED_PARAMETER") n: Int) { onPong() }
        // Llamada nativa con cancelación de eco (versión 4.0)
        @JavascriptInterface fun rtcAvailable(): Boolean = rtcEngine().available()
        @JavascriptInterface fun rtcStart(): Boolean = rtcEngine().start()
        @JavascriptInterface fun rtcOffer(sdp: String): Int = if (sdp.length > 60000) -1 else rtcEngine().offer(sdp)
        @JavascriptInterface fun rtcCandidate(json: String) { if (json.length < 4000) rtc?.candidate(json) }
        @JavascriptInterface fun rtcClose() { rtc?.close() }
        @JavascriptInterface fun rtcStop() { rtc?.stop() }
        @JavascriptInterface fun rtcMute(m: Boolean) { rtc?.setMuted(m) }
        @JavascriptInterface fun rtcSwitchCamera() { rtc?.switchCamera() }
        @JavascriptInterface fun rtcLayout(json: String) { if (json.length < 2000) rtc?.layout(json) }

        @JavascriptInterface fun startMic(): Boolean = audio.startMic()
        @JavascriptInterface fun stopMic() { audio.stopMic() }
        @JavascriptInterface fun startAsr(lang: String) { main.post { audio.startAsr(lang) } }
        @JavascriptInterface fun stopAsr() { main.post { audio.stopAsr() } }
        @JavascriptInterface fun setMuted(m: Boolean) { audio.muted = m }
        @JavascriptInterface fun setSpeaker(on: Boolean) { main.post { audio.setSpeaker(on) } }
        @JavascriptInterface fun setAudioMode(mode: String) { main.post { audio.setAudioMode(mode == "media") } }
        @JavascriptInterface fun startCallService(): Boolean = CallService.start(this@MainActivity)
        @JavascriptInterface fun stopCallService() { CallService.stop(this@MainActivity) }
        @JavascriptInterface fun share(text: String) {
            main.post {
                val send = Intent(Intent.ACTION_SEND).apply { type = "text/plain"; putExtra(Intent.EXTRA_TEXT, text.take(8000)) }
                try { startActivity(Intent.createChooser(send, "Compartir enlace")) } catch (_: Exception) {}
            }
        }
    }
}
