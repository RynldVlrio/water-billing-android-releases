package com.jehydro.billing.utils

import android.content.Context
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.jehydro.billing.work.SyncWorker

object WorkManagerHelper {

    private const val WORK_NAME = "sync_offline_queue"

    /**
     * Schedule a one-time work request to sync offline queue.
     * @param context Application context
     * @param baseUrl Base URL of your server API
     */
    fun scheduleSync(context: Context, baseUrl: String) {
        // Pass the baseUrl to the Worker
        val input = Data.Builder()
            .putString("BASE_URL", baseUrl)
            .build()

        // Create a one-time work request for SyncWorker
        val workRequest = OneTimeWorkRequestBuilder<SyncWorker>()
            .setInputData(input)
            .build()

        // Enqueue unique work to avoid duplicates
        WorkManager.getInstance(context)
            .enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, workRequest)
    }
}
