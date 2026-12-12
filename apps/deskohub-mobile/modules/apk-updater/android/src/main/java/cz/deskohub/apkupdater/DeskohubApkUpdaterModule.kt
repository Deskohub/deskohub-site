package cz.deskohub.apkupdater

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.system.Os
import androidx.core.content.ContextCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private val shaPattern = Regex("[0-9a-f]{64}")
private val apkPattern = Regex("[1-9][0-9]*\\.apk")
private val tempPattern = Regex("apk-[0-9]+\\.part")
private const val CACHE_TTL_MS = 7L * 24 * 60 * 60 * 1000
private const val INSTALL_TIMEOUT_MS = 5L * 60 * 1000
private const val MAX_REDIRECTS = 5

private fun MessageDigest.hex() = digest().joinToString("") { "%02x".format(it) }

private data class ApkIdentity(val version: Int, val sha: String, val size: Long) {
  val fileName get() = "$version.apk"

  companion object {
    fun from(version: Double, sha: String?, size: Double?): ApkIdentity {
      val hash = sha?.lowercase() ?: throw IllegalArgumentException("APK SHA-256 metadata is missing")
      val bytes = size ?: throw IllegalArgumentException("APK size metadata is missing")
      require(version in 1.0..Int.MAX_VALUE.toDouble() && version == version.toInt().toDouble())
      require(bytes in 1.0..9_007_199_254_740_991.0 && bytes == bytes.toLong().toDouble())
      require(shaPattern.matches(hash))
      return ApkIdentity(version.toInt(), hash, bytes.toLong())
    }
  }
}

private fun File.matchesApk(sha: String, size: Long): Boolean {
  if (!isFile || length() != size) return false
  val digest = MessageDigest.getInstance("SHA-256")
  inputStream().use { input ->
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    while (true) {
      val count = input.read(buffer)
      if (count < 0) break
      digest.update(buffer, 0, count)
    }
  }
  return digest.hex() == sha
}

private fun NetworkCapabilities?.isUnmetered() =
  this?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true

/** Pins each connection to the eligible network and stops when it changes. */
private class UnmeteredDownload(
  private val manager: ConnectivityManager,
  private val network: Network,
) : ConnectivityManager.NetworkCallback() {
  private val stopped = AtomicBoolean()
  @Volatile private var connection: HttpsURLConnection? = null

  private fun stop() {
    if (stopped.compareAndSet(false, true)) connection?.disconnect()
  }

  override fun onAvailable(network: Network) {
    if (network != this.network) stop()
  }

  override fun onLost(network: Network) {
    if (network == this.network) stop()
  }

  override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
    if (network == this.network && !capabilities.isUnmetered()) stop()
  }

  fun check() {
    if (
      stopped.get() || manager.activeNetwork != network ||
      !manager.getNetworkCapabilities(network).isUnmetered()
    ) {
      throw IOException("The unmetered network is no longer available")
    }
  }

  fun open(url: URL): HttpsURLConnection {
    check()
    val opened = network.openConnection(url) as HttpsURLConnection
    connection = opened
    return opened
  }
}

class DeskohubApkUpdaterModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val connectivity: ConnectivityManager
    get() = context.getSystemService(ConnectivityManager::class.java)

  private val cache: File
    get() = File(context.cacheDir, "updates")

  // Populated only after an APK passed size and digest checks. The APK cache
  // is revalidated whenever an offer is looked up, including after a return
  // from Android's install-permission settings.
  private val verified = ConcurrentHashMap<String, ApkIdentity>()
  private val cacheMutex = Mutex()

  override fun definition() = ModuleDefinition {
    Name("DeskohubApkUpdater")
    Events("DeskohubApkDownloadProgress")

    AsyncFunction("isOnUnmeteredNetwork") {
      val manager = connectivity
      manager.activeNetwork?.let {
        manager.getNetworkCapabilities(it).isUnmetered()
      } == true
    }

    AsyncFunction("getCachedApkPath") Coroutine {
        versionCode: Double,
        sha256: String?,
        sizeBytes: Double?,
      ->
      withContext(Dispatchers.IO) {
        cacheMutex.withLock {
          cached(ApkIdentity.from(versionCode, sha256, sizeBytes))?.absolutePath
        }
      }
    }

    AsyncFunction("downloadAndVerifyApk") Coroutine {
        url: String,
        versionCode: Double,
        sha256: String?,
        sizeBytes: Double?,
        unmeteredOnly: Boolean,
      ->
      withContext(Dispatchers.IO) {
        cacheMutex.withLock {
          val apk = ApkIdentity.from(versionCode, sha256, sizeBytes)
          val file = cached(apk) ?: download(URL(url), apk, unmeteredOnly)
          verified[file.name] = apk
          progress(apk, 1.0)
          file.absolutePath
        }
      }
    }

    AsyncFunction("canRequestPackageInstalls") {
      context.packageManager.canRequestPackageInstalls()
    }

    AsyncFunction("openInstallPermissionSettings") {
      context.startActivity(
        Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.fromParts("package", context.packageName, null),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      )
    }

    AsyncFunction("openInstallerApp") {
        packageName: String?,
        fallbackUrl: String?,
      ->
      val opened = packageName?.takeIf(String::isNotBlank)?.let(::launchInstaller) == true
      if (!opened) {
        val fallback = fallbackUrl ?: throw IllegalStateException("No installer fallback is available")
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(fallback))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
      }
    }

    AsyncFunction("installApk") Coroutine { path: String ->
      withContext(Dispatchers.IO) {
        cacheMutex.withLock {
          check(context.packageManager.canRequestPackageInstalls()) {
            "APK install permission is disabled"
          }
          val file = File(path).canonicalFile
          require(file.parentFile == cache.canonicalFile) { "APK must be in the update cache" }
          val apk = requireNotNull(verified[file.name]) { "APK must be verified before installation" }
          require(file.matchesApk(apk.sha, apk.size)) { "Cached APK failed size or SHA-256 verification" }
          @Suppress("DEPRECATION")
          val archive = context.packageManager.getPackageArchiveInfo(file.absolutePath, 0)
          require(
            archive?.packageName == context.packageName &&
              archive.longVersionCode == apk.version.toLong(),
          ) { "Cached APK has an unexpected application ID or version" }
          installSession(file, apk)
        }
      }
    }

  }

  private fun cached(apk: ApkIdentity): File? {
    check(cache.isDirectory || cache.mkdirs()) { "Cannot create APK cache" }
    val target = File(cache, apk.fileName)
    val expiresBefore = System.currentTimeMillis() - CACHE_TTL_MS
    cache.listFiles()?.forEach { file ->
      if (
        file != target && file.isFile &&
        (apkPattern.matches(file.name) || tempPattern.matches(file.name)) &&
        file.lastModified() < expiresBefore
      ) {
        file.delete()
        verified.remove(file.name)
      }
    }
    if (target.matchesApk(apk.sha, apk.size)) {
      verified[target.name] = apk
      target.setLastModified(System.currentTimeMillis())
      return target
    }
    verified.remove(target.name)
    target.delete()
    return null
  }

  private fun download(initialUrl: URL, apk: ApkIdentity, unmeteredOnly: Boolean): File {
    require(initialUrl.protocol == "https") { "APK downloads require HTTPS" }
    check(cache.isDirectory || cache.mkdirs()) { "Cannot create APK cache" }
    val manager = connectivity
    val policy = if (unmeteredOnly) {
      val network = manager.activeNetwork ?: throw IOException("No unmetered network")
      if (!manager.getNetworkCapabilities(network).isUnmetered()) throw IOException("No unmetered network")
      UnmeteredDownload(manager, network)
    } else null
    val temp = File.createTempFile("apk-", ".part", cache)
    try {
      if (policy != null) manager.registerDefaultNetworkCallback(policy)
      try {
        val connection = openFinal(initialUrl, policy)
        try {
          connection.connectTimeout = 15_000
          connection.readTimeout = 15_000
          connection.setRequestProperty("Accept-Encoding", "identity")
          policy?.check()
          if (connection.responseCode != HttpURLConnection.HTTP_OK) {
            throw IOException("APK download returned HTTP ${connection.responseCode}")
          }
          copyVerified(connection, temp, apk, policy)
        } finally {
          connection.disconnect()
        }
      } finally {
        if (policy != null) manager.unregisterNetworkCallback(policy)
      }
      val target = File(cache, apk.fileName)
      Os.rename(temp.absolutePath, target.absolutePath)
      return target
    } finally {
      temp.delete()
    }
  }

  private fun openFinal(initialUrl: URL, policy: UnmeteredDownload?): HttpsURLConnection {
    var url = initialUrl
    repeat(MAX_REDIRECTS + 1) { redirect ->
      require(url.protocol == "https") { "APK downloads require HTTPS" }
      val connection = policy?.open(url) ?: (url.openConnection() as HttpsURLConnection)
      connection.instanceFollowRedirects = false
      connection.connectTimeout = 15_000
      connection.readTimeout = 15_000
      connection.setRequestProperty("Accept-Encoding", "identity")
      policy?.check()
      val status = connection.responseCode
      if (status in 300..399) {
        val location = connection.getHeaderField("Location")
        connection.disconnect()
        if (redirect == MAX_REDIRECTS || location.isNullOrBlank()) {
          throw IOException("APK download exceeded the redirect limit")
        }
        url = URL(url, location)
      } else {
        return connection
      }
    }
    throw IOException("APK download exceeded the redirect limit")
  }

  private fun copyVerified(
    connection: HttpsURLConnection,
    temp: File,
    apk: ApkIdentity,
    policy: UnmeteredDownload?,
  ) {
    val digest = MessageDigest.getInstance("SHA-256")
    var written = 0L
    var lastPercent = -1
    connection.inputStream.use { input ->
      temp.outputStream().use { output ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
          policy?.check()
          val count = input.read(buffer)
          policy?.check()
          if (count < 0) break
          written += count
          if (written > apk.size) throw IOException("APK exceeds expected size")
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
          val percent = (written.toDouble() / apk.size * 100).toInt()
          if (percent > lastPercent && written < apk.size) {
            lastPercent = percent
            progress(apk, written.toDouble() / apk.size)
          }
        }
        check(written == apk.size && digest.hex() == apk.sha) {
          "APK failed size or SHA-256 verification"
        }
        output.fd.sync()
      }
    }
  }

  private fun progress(apk: ApkIdentity, fraction: Double) {
    sendEvent(
      "DeskohubApkDownloadProgress",
      mapOf("versionCode" to apk.version, "fraction" to fraction),
    )
  }

  private fun launchInstaller(packageName: String): Boolean = runCatching {
    val packageManager = context.packageManager
    if (Build.VERSION.SDK_INT >= 33) {
      packageManager.getLaunchIntentSenderForPackage(packageName)
        .sendIntent(context, 0, null, null, null)
    } else {
      @Suppress("DEPRECATION")
      val intent = packageManager.getLaunchIntentForPackage(packageName) ?: return false
      context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    true
  }.getOrDefault(false)

  private suspend fun installSession(file: File, apk: ApkIdentity) =
    kotlinx.coroutines.suspendCancellableCoroutine<Unit> { continuation ->
      val appContext = context
      val installer = appContext.packageManager.packageInstaller
      val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
        setAppPackageName(appContext.packageName)
        setSize(file.length())
        if (Build.VERSION.SDK_INT >= 31) {
          setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
      }
      val sessionId = installer.createSession(params)
      val action = "${appContext.packageName}.APK_INSTALL_STATUS.$sessionId"
      val handler = Handler(Looper.getMainLooper())
      val done = AtomicBoolean(false)
      var receiverRegistered = false
      lateinit var receiver: BroadcastReceiver
      lateinit var timeout: Runnable
      lateinit var settle: (Result<Unit>) -> Unit
      val statusIntent = PendingIntent.getBroadcast(
        appContext,
        sessionId,
        Intent(action)
          .setPackage(appContext.packageName),
        PendingIntent.FLAG_UPDATE_CURRENT or
          if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0,
      )

      val cleanup = {
        handler.removeCallbacks(timeout)
        if (receiverRegistered) {
          runCatching { appContext.unregisterReceiver(receiver) }
          receiverRegistered = false
        }
        statusIntent.cancel()
      }
      settle = { result ->
        if (done.compareAndSet(false, true)) {
          cleanup()
          continuation.resumeWith(result)
        }
      }
      timeout = Runnable {
        settle(Result.failure(IOException("Android did not finish the installation")))
        runCatching { installer.abandonSession(sessionId) }
      }

      receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
          if (
            intent.action != action ||
            intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != sessionId
          ) return
          when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
              try {
                @Suppress("DEPRECATION")
                val confirmation = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                  ?: throw IllegalStateException("Android did not supply an install confirmation")
                appContext.startActivity(confirmation.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
              } catch (error: Exception) {
                settle(Result.failure(error))
                runCatching { installer.abandonSession(sessionId) }
              }
            }
            PackageInstaller.STATUS_SUCCESS -> settle(Result.success(Unit))
            PackageInstaller.STATUS_FAILURE_ABORTED -> settle(
              Result.failure(IOException("Android cancelled the APK installation")),
            )
            else -> {
              val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
              val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
              settle(Result.failure(IOException(message ?: "Android reported install status $status")))
            }
          }
        }
      }

      continuation.invokeOnCancellation {
        if (done.compareAndSet(false, true)) {
          cleanup()
          runCatching { installer.abandonSession(sessionId) }
        }
      }

      try {
        val filter = IntentFilter(action)
        ContextCompat.registerReceiver(
          appContext,
          receiver,
          filter,
          ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        receiverRegistered = true
        handler.postDelayed(timeout, INSTALL_TIMEOUT_MS)
        installer.openSession(sessionId).use { session ->
          val digest = MessageDigest.getInstance("SHA-256")
          session.openWrite("base.apk", 0, file.length()).use { output ->
            file.inputStream().use { input ->
              val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
              while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
                output.write(buffer, 0, count)
              }
            }
            check(digest.hex() == apk.sha) { "Cached APK failed SHA-256 verification" }
            session.fsync(output)
          }
          session.commit(statusIntent.intentSender)
        }
      } catch (error: Exception) {
        settle(Result.failure(error))
        runCatching { installer.abandonSession(sessionId) }
      }
    }
}
