package cz.deskohub.apkupdater

import java.io.File
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test

class ApkDownloadTest {
  @Test fun followsHttpsRedirectsAndVerifiesDownloadedBytes() {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverKeys = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val client = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
    val download = ApkDownload(
      open = { (it.openConnection() as HttpsURLConnection).apply { sslSocketFactory = client.sslSocketFactory() } },
      checkNetwork = {},
    )
    val body = "fixture".repeat(4096)
    val digest = MessageDigest.getInstance("SHA-256").digest(body.toByteArray())
    val apk = ApkIdentity(42, digest.joinToString("") { "%02x".format(it) }, body.length.toLong())
    val file = File.createTempFile("apk-", ".part")
    try {
      MockWebServer().use { server ->
        server.useHttps(serverKeys.sslSocketFactory(), false)
        server.start()
        server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "/release.apk"))
        server.enqueue(MockResponse().setBody(body))
        val progress = mutableListOf<Double>()
        download.copyVerified(server.url("/latest").toUrl(), file, apk) { progress.add(it) }
        assertEquals(body, file.readText())
        assertTrue(progress.isNotEmpty())
        for (path in listOf("/latest", "/release.apk")) {
          val request = server.takeRequest()
          assertEquals(path, request.path)
          assertEquals("identity", request.getHeader("Accept-Encoding"))
        }
        server.enqueue(MockResponse().setBody(body.reversed()))
        assertThrows(IllegalStateException::class.java) {
          download.copyVerified(server.url("/corrupt.apk").toUrl(), file, apk) {}
        }
      }
    } finally {
      file.delete()
    }
  }
}
