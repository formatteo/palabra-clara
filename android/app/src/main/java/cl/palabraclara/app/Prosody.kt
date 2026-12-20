package cl.palabraclara.app

import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Entonación de la voz (v4.6): estima si cada frase terminó como PREGUNTA o EXCLAMACIÓN.
 *
 * El reconocimiento de Google no informa la entonación, por eso se mide aquí, en el mismo audio que
 * recibe el reconocimiento (16 kHz, mono, PCM 16 bits, ya sin eco): solo la voz de quien usa el teléfono.
 *
 *  - La voz se divide en frases propias (se cierran tras 300 ms sin voz).
 *  - Por cada frase se mide el tono (frecuencia fundamental) cada 20 ms.
 *  - PREGUNTA: la voz sube al final desde el punto más grave de los últimos 700 ms, o termina por sobre
 *    la parte grave de la frase, o no cae respecto de su tono medio (las afirmaciones terminan abajo).
 *  - EXCLAMACIÓN: tono medio claramente más agudo que lo habitual en quien habla, o picos más agudos
 *    y más volumen. Lo habitual se aprende de las frases normales de la misma llamada.
 *
 * Copia exacta del modelo probado en el computador con voz sintética en español (prosodia/p46.py).
 */
class Prosody {
    private companion object {
        const val RATE = 16000
        const val HOP = 320                // 20 ms
        const val WIN = 640                // 40 ms
        const val MIN_LAG = RATE / 400     // tono máximo 400 Hz
        const val MAX_LAG = RATE / 70      // tono mínimo 70 Hz
        const val CLOSE_HOPS = 15          // 300 ms sin voz cierran la frase
        const val FINAL_HOPS = 35          // zona final: últimos 700 ms con voz
        // v4.9: ajustado con la voz real de quien habla (registro del 20-12-2026). Sus preguntas reales subieron
        // +6 a +11 semitonos y terminaron +6,7 a +8,2 sobre su tono medio; las afirmaciones marcadas por error
        // como pregunta terminaron entre -0,4 y +1,1. Ahora se exigen las DOS condiciones.
        const val Q_RISE = 3.0             // subida desde el valle de los últimos 700 ms hasta el final
        const val Q_MED = 4.0              // el final debe quedar claramente sobre el tono medio de la frase
        const val E_MED = 2.5              // semitonos sobre el tono habitual
    }

    class Result(val tone: String, val info: String)
    private class Ended(val endHop: Long, val tone: String, val info: String)

    private val buf = FloatArray(WIN)
    private var fill = 0
    private var hop = 0L
    private var noiseDb = -60.0
    /** Cuadros de 20 ms con voz desde el inicio (lo usa la vigilancia del reconocimiento). */
    @Volatile var activeFrames = 0L

    // Frase en curso: tono (semitonos respecto de 100 Hz, NaN sin tono) y volumen (dB) de cada cuadro con voz
    private val phSemi = ArrayList<Double>()
    private val phDb = ArrayList<Double>()
    private var silent = 0
    private val ended = ArrayList<Ended>()

    // Lo habitual de quien habla
    private var nBase = 0
    private var baseSemi = 0.0
    private var baseP90 = 0.0
    private var baseDb = 0.0

    @Synchronized fun reset() {
        fill = 0; phSemi.clear(); phDb.clear(); silent = 0; ended.clear()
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
        hop++
        var e = 0.0
        for (x in buf) e += x.toDouble() * x
        val d = 20 * log10(sqrt(e / WIN) + 1e-9)
        // Piso de ruido: baja de inmediato, sube muy lento (así no «aprende» la voz como ruido)
        noiseDb = if (d < noiseDb) d else noiseDb + 0.002 * (d - noiseDb)
        val active = d > noiseDb + 8 && d > -55
        if (active) {
            var s = Double.NaN
            var best = 0.0
            var bestLag = 0
            for (lag in MIN_LAG..MAX_LAG) {
                var num = 0.0; var e1 = 0.0; var e2 = 0.0
                var k = 0
                val n = WIN - lag
                while (k < n) {
                    val a = buf[k].toDouble(); val c = buf[k + lag].toDouble()
                    num += a * c; e1 += a * a; e2 += c * c
                    k += 2
                }
                val r = num / (sqrt(e1 * e2) + 1e-12)
                if (r > best) { best = r; bestLag = lag }
            }
            if (best > 0.55 && bestLag > 0) s = 12.0 * ln(RATE.toDouble() / bestLag / 100.0) / ln(2.0)
            phSemi += s; phDb += d; silent = 0
            activeFrames++
            if (phSemi.size > 600) {                       // frase muy larga: se guardan los últimos 8 s
                phSemi.subList(0, 200).clear(); phDb.subList(0, 200).clear()
            }
        } else if (phSemi.isNotEmpty()) {
            silent++
            if (silent >= CLOSE_HOPS) close()
        }
    }

    private fun close() {
        val end = hop - silent
        val r = analyze()
        phSemi.clear(); phDb.clear(); silent = 0
        if (r != null) {
            ended += Ended(end, r.tone, r.info)
            if (ended.size > 10) ended.removeAt(0)
        }
    }

    private fun analyze(): Result? {
        val idx = ArrayList<Int>()
        for (i in phSemi.indices) if (!phSemi[i].isNaN()) idx += i
        if (idx.size < 10) return null
        val m = median(idx.map { phSemi[it] })
        val keepIdx = ArrayList<Int>()
        val sv = ArrayList<Double>()
        for (i in idx) if (abs(phSemi[i] - m) <= 9) { keepIdx += i; sv += phSemi[i] }   // fuera saltos de octava
        if (sv.size < 10) return null
        val sm = DoubleArray(sv.size) { k -> median(sv.subList(maxOf(0, k - 1), minOf(sv.size, k + 2))) }
        val last = keepIdx.last()
        val zone = keepIdx.indices.filter { keepIdx[it] >= last - FINAL_HOPS }
        val endS = median(sm.takeLast(3))
        val pre = if (zone.size > 3) zone.dropLast(3).map { sm[it] } else emptyList()
        val valley = pre.minOrNull() ?: endS
        val rise = endS - valley
        val vdb = median(idx.map { phDb[it] })
        val p10 = pct(sv, 10.0)
        val p90 = pct(sv, 90.0)
        val endMed = endS - m
        val endP10 = endS - p10
        var tone = ""
        if (rise >= Q_RISE && endMed >= Q_MED) tone = "q"
        else if (nBase >= 3 && (m >= baseSemi + E_MED || (p90 >= baseP90 + 3 && vdb >= baseDb + 3))) tone = "e"
        if (tone != "q") {                       // también se ajusta (lento) con exclamaciones: no se queda pegado
            val w = if (nBase == 0) 1.0 else if (tone == "") 0.25 else 0.08
            baseSemi += w * (m - baseSemi); baseP90 += w * (p90 - baseP90); baseDb += w * (vdb - baseDb); nBase++
        }
        val hz = 100.0 * 2.0.pow(m / 12)
        val info = "voz ${sv.size} · sube ${f(rise)} · fin/medio ${f(endMed)} · fin/grave ${f(endP10)} st · tono ${hz.toInt()} Hz · vol ${vdb.toInt()} dB"
        return Result(tone, info)
    }

    /** Llega un texto final: entonación de la frase que terminó más recientemente. */
    @Synchronized fun classify(): Result {
        if (phSemi.isNotEmpty() && silent >= 6) close()
        if (ended.isEmpty()) return Result("", "sin frase terminada")
        val e = ended.last()
        ended.clear()
        return Result(e.tone, e.info + " · atraso " + String.format(java.util.Locale.US, "%.1f", (hop - e.endHop) * 0.02) + " s")
    }

    private fun f(x: Double) = (if (x >= 0) "+" else "") + String.format(java.util.Locale.US, "%.1f", x)

    private fun median(l: List<Double>): Double {
        if (l.isEmpty()) return 0.0
        val s = l.sorted()
        val n = s.size
        return if (n % 2 == 1) s[n / 2] else (s[n / 2 - 1] + s[n / 2]) / 2
    }

    private fun pct(l: List<Double>, q: Double): Double {
        val s = l.sorted()
        val k = (s.size - 1) * q / 100.0
        val fl = k.toInt()
        val c = minOf(fl + 1, s.size - 1)
        return s[fl] + (s[c] - s[fl]) * (k - fl)
    }
}
