package expo.modules.t3nativecontrols

import android.os.Process
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.ArrayDeque
import java.util.concurrent.TimeUnit

internal object T3DeviceLogNative {
  @Suppress("TooGenericExceptionCaught")
  fun readProcessLogs(maxBytes: Int): String {
    val limit = maxBytes.coerceIn(1_024, 1_024 * 1_024)
    var process: java.lang.Process? = null
    return try {
      process = ProcessBuilder("logcat", "-d", "-v", "time", "--pid=${Process.myPid()}")
        .redirectErrorStream(true)
        .start()
      val lines = ArrayDeque<String>()
      var bytes = 0
      BufferedReader(InputStreamReader(process.inputStream, Charsets.UTF_8)).use { reader ->
        while (true) {
          val line = reader.readLine()?.trimEnd() ?: break
          if (line.isEmpty()) continue
          lines.addLast(line)
          bytes += line.toByteArray(Charsets.UTF_8).size + 1
          while (bytes > limit && lines.size > 1) {
            bytes -= lines.removeFirst().toByteArray(Charsets.UTF_8).size + 1
          }
        }
      }
      process.waitFor(3L, TimeUnit.SECONDS)
      lines.joinToString("\n")
    } catch (_: Exception) {
      ""
    } finally {
      if (process?.isAlive == true) process.destroyForcibly()
    }
  }
}
