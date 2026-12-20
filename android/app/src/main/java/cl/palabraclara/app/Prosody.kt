package cl.palabraclara.app

import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.sqrt

/**
 * Entonación de la voz (v4.5): estima si la frase terminó como PREGUNTA (la voz sube al final)
 * o como EXCLAMACIÓN (más fuerte y más aguda que lo habitual en quien habla).
 *
 * Trabaja con el mismo audio que recibe el reconocimiento (16 kHz, mono, PCM 16 bits), ya sin eco,
 * así que solo analiza la voz de quien usa este teléfono. Es una estimación: el reconocimiento
 * de Google no informa la entonación, por eso se mide aquí el tono (frecuencia fundamental) y el volumen.
 */
class Prosody {
    private companion object {
        const val RATE = 16000
        const val HOP = 320            // 20 ms
        const val WIN = 640            // 40 ms
        const val MIN_LAG = RATE / 400 // tono máximo 400 Hz
        const val MAX_LAG = RATE / 70  // tono mínimo 70 Hz
        const val KEEP = 200           // 4 s de cuadros
        const val SEMI_Q = 2.0         // subida final (semitonos) para considerarla pregunta
        const val EXCL_DB = 5.0        // dB sobre lo habitual
        const val EXCL_SEMI = 2.0      // semitonos sobre lo habitual
    }

    private val buf = FloatArray(WIN)
    private var fill = 0

    // Cuadros recientes: tono en semitonos (NaN si no hay voz) y volumen en dB
    private val semi = DoubleArray(KEEP) { Double.NaN }
    private val db = DoubleArray(KEEP)
    private var head = 0
    private var count = 0

    private var noiseDb = -60.0
    private var baseSemi = Double.NaN   // tono habitual de quien habla
    private var baseDb = Double.NaN     // volumen habitual

    @Synchronized fun reset() {
        fill = 0; head = 0; count = 0
        java.util.Arrays.fill(semi, Double.NaN)
    }

    /** Audio PCM 16 bits little-endian a 16 kHz. */
    @Synchronized fun feed(b: ByteArray) {
        var i = 0
        while (i + 1 < b.size) {
            buf[fill++] = ((b[i + 1].toInt() shl 8) or (b[i].toInt() and 0xff)).toShort() / 32768f
            i += 2
            if (fill == WIN) {
                frame()
                System.arraycopy(buf, HOP, buf, 0, WIN - HOP)
                fill = WIN - HOP
            }
        }
    }

    private fun frame() {
        var e = 0.0
        for (x in buf) e += (x * x).toDouble()
        val rms = sqrt(e / WIN)
        val d = 20 * log10(rms + 1e-9)
        // Piso de ruido: baja rápido, sube lento
        noiseDb = if (d < noiseDb) d else noiseDb + 0.02 * (d - noiseDb)
        var s = Double.NaN
        if (d > noiseDb + 10 && d > -50) {
            // Autocorrelación normalizada para encontrar el período de la voz
            var best = 0.0
            var bestLag = 0
            for (lag in MIN_LAG..MAX_LAG) {
                var num = 0.0; var e1 = 0.0; var e2 = 0.0
                var k = 0
                val n = WIN - lag
                while (k < n) {
                    val a = buf[k]; val c = buf[k + lag]
                    num += (a * c).toDouble(); e1 += (a * a).toDouble(); e2 += (c * c).toDouble()
                    k += 2                                  // cada 2 muestras: suficiente y más liviano
                }
                val r = num / (sqrt(e1 * e2) + 1e-12)
                if (r > best) { best = r; bestLag = lag }
            }
            if (best > 0.55 && bestLag > 0) s = 12.0 * ln(RATE.toDouble() / bestLag / 100.0) / ln(2.0)
        }
        semi[head] = s
        db[head] = d
        head = (head + 1) % KEEP
        if (count < KEEP) count++
    }

    /**
     * Se llama cuando llega una frase terminada. Devuelve "q" (pregunta), "e" (exclamación) o "".
     * Mira los últimos segundos con voz.
     */
    @Synchronized fun classify(): String {
        val vs = ArrayList<Double>()
        val vd = ArrayList<Double>()
        for (j in 0 until count) {
            val idx = (head - count + j + KEEP) % KEEP
            if (!semi[idx].isNaN()) { vs += semi[idx]; vd += db[idx] }
        }
        if (vs.size < 12) return ""                         // menos de ~0,25 s de voz: no se puede estimar
        val tailN = maxOf(5, vs.size / 5)
        val body = median(vs.subList(0, vs.size - tailN))
        val tail = median(vs.subList(vs.size - tailN, vs.size))
        val uttSemi = median(vs)
        val uttDb = median(vd)
        val rise = tail - body
        val result = when {
            rise >= SEMI_Q -> "q"
            !baseSemi.isNaN() && uttDb >= baseDb + EXCL_DB && uttSemi >= baseSemi + EXCL_SEMI -> "e"
            else -> ""
        }
        // Lo habitual de quien habla se actualiza con frases normales
        if (result == "") {
            baseSemi = if (baseSemi.isNaN()) uttSemi else baseSemi + 0.2 * (uttSemi - baseSemi)
            baseDb = if (baseDb.isNaN()) uttDb else baseDb + 0.2 * (uttDb - baseDb)
        }
        // La frase ya se analizó: se olvida para no mezclarla con la siguiente
        java.util.Arrays.fill(semi, Double.NaN)
        count = 0
        return result
    }

    private fun median(l: List<Double>): Double {
        if (l.isEmpty()) return 0.0
        val s = l.sorted()
        return if (s.size % 2 == 1) s[s.size / 2] else (s[s.size / 2 - 1] + s[s.size / 2]) / 2
    }
}
