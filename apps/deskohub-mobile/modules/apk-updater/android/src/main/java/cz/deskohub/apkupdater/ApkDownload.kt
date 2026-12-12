package cz.deskohub.apkupdater

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

private const val MAX_REDIRECTS = 5

internal class ApkDownload(
  private val open: (URL) -> HttpsURLConnection,
  private val checkNetwork: () -> Unit,
) {
  fun copyVerified(initialUrl: URL, temp: File, apk: ApkIdentity, progress: (Double) -> Unit) {
    var url = initialUrl
    repeat(MAX_REDIRECTS + 1) { redirect ->
      require(url.protocol == "https") { "APK downloads require HTTPS" }
      val connection = open(url)
      try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.setRequestProperty("Accept-Encoding", "identity")
        checkNetwork()
        when (val status = connection.responseCode) {
          HttpURLConnection.HTTP_OK -> return copyBody(connection, temp, apk, progress)
          in 300..399 -> {
            val location = connection.getHeaderField("Location")
            if (redirect == MAX_REDIRECTS || location.isNullOrBlank()) {
              throw IOException("APK download exceeded the redirect limit")
            }
            url = URL(url, location)
          }
          else -> throw IOException("APK download returned HTTP $status")
        }
      } finally {
        connection.disconnect()
      }
    }
  }

  private fun copyBody(
    connection: HttpsURLConnection,
    temp: File,
    apk: ApkIdentity,
    progress: (Double) -> Unit,
  ) {
    val digest = MessageDigest.getInstance("SHA-256")
    var written = 0L
    var lastPercent = -1
    connection.inputStream.use { input ->
      temp.outputStream().use { output ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
          checkNetwork()
          val count = input.read(buffer)
          checkNetwork()
          if (count < 0) break
          written += count
          if (written > apk.size) throw IOException("APK exceeds expected size")
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
          val percent = (written.toDouble() / apk.size * 100).toInt()
          if (percent > lastPercent && written < apk.size) {
            lastPercent = percent
            progress(written.toDouble() / apk.size)
          }
        }
        check(written == apk.size && digest.hex() == apk.sha) {
          "APK failed size or SHA-256 verification"
        }
        output.fd.sync()
      }
    }
  }
}
