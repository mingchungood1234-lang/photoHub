package com.photohub.compressor.background

import android.app.Notification
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import androidx.core.app.NotificationCompat
import com.photohub.compressor.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Android 14+ (API 34+) User-Initiated Data Transfer JobService for multi-hour bulk backups
 * without consuming the Android 15+ 6-hour/24h `dataSync` foreground-service quota.
 */
class UserInitiatedUploadJobService : JobService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var activeJob: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val context = applicationContext
        val bgManager = BackgroundBackupManager.getInstance(context)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            runCatching {
                setNotification(
                    params,
                    NOTIFICATION_ID,
                    buildTransferNotification(context, "Backing up photos & videos…"),
                    JobService.JOB_END_NOTIFICATION_POLICY_DETACH
                )
            }
        }

        activeJob?.cancel()
        activeJob = serviceScope.launch {
            var shouldReschedule = false
            try {
                bgManager.triggerSilentAutoUpload(isMovingToBackground = false)
            } catch (_: Exception) {
                shouldReschedule = true
            } finally {
                jobFinished(params, shouldReschedule)
            }
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        activeJob?.cancel()
        activeJob = null
        return true
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        activeJob?.cancel()
        activeJob = null
        stopSelf(startId)
    }

    override fun onDestroy() {
        activeJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    companion object {
        const val JOB_ID = 44071
        private const val NOTIFICATION_ID = 44072

        private fun buildTransferNotification(context: Context, subtitle: String): Notification {
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                JOB_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            return NotificationCompat.Builder(context, BackgroundBackupManager.CHANNEL_UPLOAD_PROGRESS)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle("photoHub Backup")
                .setContentText(subtitle)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(pendingIntent)
                .build()
        }

        /**
         * Schedules a user-initiated data transfer job on Android 14+ (API 34+).
         * Returns true if scheduled, false on older API levels or if permission/policy blocks it.
         */
        fun scheduleIfSupported(
            context: Context,
            estimatedUploadBytes: Long,
            wifiOnly: Boolean
        ): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return false
            val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
                ?: return false
            val netReqBuilder = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            if (wifiOnly) {
                netReqBuilder.addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            }
            val info = JobInfo.Builder(
                JOB_ID,
                ComponentName(context, UserInitiatedUploadJobService::class.java)
            )
                .setUserInitiated(true)
                .setRequiredNetwork(netReqBuilder.build())
                .setEstimatedNetworkBytes(
                    JobInfo.NETWORK_BYTES_UNKNOWN.toLong(),
                    estimatedUploadBytes.coerceAtLeast(1024L * 1024L)
                )
                .build()
            return runCatching {
                scheduler.schedule(info) == JobScheduler.RESULT_SUCCESS
            }.getOrDefault(false)
        }
    }
}
