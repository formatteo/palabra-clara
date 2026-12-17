package cl.palabraclara.app

import android.content.Context
import android.graphics.SurfaceTexture
import android.view.TextureView
import org.webrtc.EglBase
import org.webrtc.EglRenderer
import org.webrtc.GlRectDrawer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Muestra un video de la llamada nativa. Es un TextureView (se dibuja como cualquier vista),
 * así se puede superponer la imagen propia sobre la de la otra persona sin problemas de capas.
 * La imagen llena el recuadro recortando los bordes (igual que object-fit: cover en la página).
 */
class VideoView(context: Context, name: String, private val onSize: (Int, Int) -> Unit) :
    TextureView(context), VideoSink, TextureView.SurfaceTextureListener {

    private val renderer = EglRenderer(name)
    @Volatile private var frameW = 0
    @Volatile private var frameH = 0
    private var ready = false

    init { surfaceTextureListener = this }

    fun init(egl: EglBase.Context) {
        if (ready) return
        renderer.init(egl, EglBase.CONFIG_PLAIN, GlRectDrawer())
        ready = true
        if (isAvailable) surfaceTexture?.let { renderer.createEglSurface(it) }
    }

    fun setMirror(m: Boolean) = renderer.setMirror(m)

    fun clear() { if (ready) renderer.clearImage() }

    override fun onFrame(frame: VideoFrame) {
        if (!ready) return
        renderer.onFrame(frame)
        val w = frame.rotatedWidth
        val h = frame.rotatedHeight
        if (w != frameW || h != frameH) {
            frameW = w; frameH = h
            onSize(w, h)
        }
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        if (ready && bottom > top && right > left) renderer.setLayoutAspectRatio((right - left).toFloat() / (bottom - top))
    }

    override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
        if (ready) renderer.createEglSurface(st)
    }

    override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
        if (!ready) return true
        val done = CountDownLatch(1)
        renderer.releaseEglSurface { done.countDown() }
        try { done.await(1, TimeUnit.SECONDS) } catch (_: InterruptedException) {}
        return true
    }

    override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {}
    override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}

    fun release() {
        if (!ready) return
        ready = false
        renderer.release()
    }
}
