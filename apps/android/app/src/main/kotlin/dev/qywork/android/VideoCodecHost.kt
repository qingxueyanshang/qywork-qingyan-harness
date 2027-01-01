package dev.qywork.android

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.media.MediaCodecList
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.system.Os
import android.system.OsConstants
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileDescriptor
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToLong

/** 仅供已验证的本机服务进程调用。宿主以只读描述符打开本次交接的文件。 */
class VideoCodecHost(private val directory: File) {
    fun answer(body: ByteArray): Pair<String, ByteArray> = try {
        val request = JSONObject(body.toString(Charsets.UTF_8))
        when (request.getString("op")) {
            "probe" -> {
                val available = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.any { codec ->
                    !codec.isEncoder && codec.supportedTypes.any { it.startsWith("video/") }
                }
                if (available) "200 OK" to "frame".toByteArray() else "503 Service Unavailable" to EMPTY
            }
            "timeline" -> if (canExport()) {
                "200 OK" to "timeline".toByteArray()
            } else {
                "503 Service Unavailable" to EMPTY
            }
            "frame" -> {
                val name = request.getString("file")
                val at = request.getDouble("at")
                require(FILE.matches(name) && at.isFinite() && at >= 0)
                require(OsConstants.S_ISDIR(Os.lstat(directory.path).st_mode))
                val flags = OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC
                val source = Os.open(File(directory, name).path, flags, 0)
                try {
                    require(OsConstants.S_ISREG(Os.fstat(source).st_mode))
                    "200 OK" to frame(source, at)
                } finally {
                    Os.close(source)
                }
            }
            else -> "400 Bad Request" to EMPTY
        }
    } catch (_: Exception) {
        "422 Unprocessable Entity" to EMPTY
    }

    private fun frame(input: FileDescriptor, at: Double): ByteArray {
        val reader = MediaMetadataRetriever()
        try {
            reader.setDataSource(input)
            val duration = requireNotNull(reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION))
                .toLong() * 1000L
            require(duration > 0)
            val time = presentationTime(input, (at * MICROS).roundToLong().coerceAtMost(duration - 1))
            val bitmap = requireNotNull(reader.getFrameAtTime(time, MediaMetadataRetriever.OPTION_CLOSEST))
            try {
                val result = ByteArrayOutputStream()
                DataOutputStream(result).use { stream ->
                    stream.writeDouble(time / MICROS)
                    stream.writeDouble(duration / MICROS)
                    check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream))
                }
                return result.toByteArray()
            } finally {
                bitmap.recycle()
            }
        } finally {
            reader.release()
        }
    }

    /** 取指定时刻正在显示的样本，而非最近的关键帧。解码顺序与显示顺序不同时须检查同组后续样本。 */
    private fun presentationTime(input: FileDescriptor, target: Long): Long {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(input)
            val track = (0 until extractor.trackCount).first {
                extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true
            }
            extractor.selectTrack(track)
            extractor.seekTo(target, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
            var best = extractor.sampleTime
            require(best >= 0)
            while (true) {
                val time = extractor.sampleTime
                if (time < 0 || (time > target && extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0)) break
                if (time in best..target) best = time
                if (best == target || !extractor.advance()) break
            }
            return best
        } finally {
            extractor.release()
        }
    }

    /** 由宿主套接字的工作线程查询，页面重载、离开本机应用或进程退出时不可用。 */
    private fun canExport(): Boolean {
        val view = page?.get() ?: return false
        val ready = CountDownLatch(1)
        var supported = false
        view.post {
            if (view.isAttachedToWindow && view === page?.get()) {
                view.evaluateJavascript("window.__QYWORK_TIMELINE__ === true") {
                    supported = it == "true" && view.isAttachedToWindow && view === page?.get()
                    ready.countDown()
                }
            } else {
                ready.countDown()
            }
        }
        return ready.await(2, TimeUnit.SECONDS) && supported
    }

    companion object {
        private val FILE = Regex("[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
        private val EMPTY = ByteArray(0)
        private const val MICROS = 1_000_000.0
        @Volatile private var page: WeakReference<WebView>? = null

        /** 仅在受信主框架探测导出所需的编解码器，不提供原生调用接口。 */
        @SuppressLint("RequiresFeature")
        fun attach(view: WebView, origin: String) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
            WebViewCompat.addDocumentStartJavaScript(view, PROBE, setOf(origin))
            page = WeakReference(view)
        }

        private const val PROBE = """
            if (window === top) (async () => {
              if (!window.OfflineAudioContext || !new OffscreenCanvas(2, 2).getContext('2d')) return;
              const supports = async (api, config) => {
                try { return (await api.isConfigSupported(config)).supported; }
                catch { return false; }
              };
              const audio = {codec:'mp4a.40.2', numberOfChannels:2, sampleRate:48000};
              if (!await supports(AudioDecoder, audio)) return;
              let audioBitrate;
              for (const bitrate of [192000, 128000]) {
                if (await supports(AudioEncoder, {...audio, bitrate, aac:{format:'aac'}})) {
                  audioBitrate = bitrate;
                  break;
                }
              }
              if (!audioBitrate) return;
              const select = async (width, height, framerate) => {
                // 以 720p 的 4 Mbps 为基准，按实际输出尺寸和每秒宏块数确定 AVC 级别。
                const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
                const levels = [[3600,108000,'1f'], [5120,216000,'20'], [8192,245760,'28'],
                                [8704,522240,'2a'], [22080,589824,'32'], [36864,983040,'33']];
                const level = levels.find(([size, rate]) => blocks <= size && blocks * framerate <= rate);
                if (!level) return null;
                const bitrate = Math.round(4000000 * width * height / (1280 * 720));
                for (const profile of ['64','4d','42']) {
                  const codec = 'avc1.' + profile + '00' + level[2];
                  const config = {codec, width, height, displayWidth:width, displayHeight:height,
                    framerate, bitrate, bitrateMode:'variable', alpha:'discard', avc:{format:'avc'}};
                  if (await supports(VideoEncoder, config) && await supports(VideoDecoder, {codec})) {
                    return {codec, bitrate, audioBitrate};
                  }
                }
                return null;
              };
              if (await select(1280, 720, 30)) {
                Object.defineProperty(window, '__QYWORK_TIMELINE_ENCODER__', {value:select});
                Object.defineProperty(window, '__QYWORK_TIMELINE__', {value:true});
              }
            })().catch(() => {});
        """
    }
}
