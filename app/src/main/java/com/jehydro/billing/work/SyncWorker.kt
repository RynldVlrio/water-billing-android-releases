package com.jehydro.billing.work

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.jehydro.billing.AppConfig
import com.jehydro.billing.db.WaterBillingDatabase
import com.jehydro.billing.net.CustomerCacheRepository
import com.jehydro.billing.net.Repository
import com.jehydro.billing.net.WaterBillingRepository
import com.jehydro.billing.utils.SessionManager
import java.io.File
import java.util.concurrent.TimeUnit

class SyncWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val baseUrl = inputData.getString("BASE_URL") ?: AppConfig.BASE_URL
        val repo = Repository(baseUrl)
        val db = WaterBillingDatabase.getInstance(applicationContext)
        val callerEmail = SessionManager(applicationContext).getEmail()
        var anyFailed = false

        // 1. Sync PENDING readings to API
        val pendingReadings = db.readingDao().getPending()
        for (reading in pendingReadings) {
            val body = mapOf(
                "action" to "addReading",
                "ReaderID" to reading.readerId,
                "AccountNo" to reading.accountNo,
                "Customer" to reading.customer,
                "MeterNo" to reading.meterNo,
                "PrevRdg" to reading.prevRdg,
                "PresRdg" to reading.presRdg,
                "ReadingDate" to reading.readingDate,
                "Consumption" to reading.consumption,
                "BillingMonth" to reading.billingMonth,
                "DeviceID" to reading.deviceId,
                "CallerEmail" to callerEmail
            )
            try {
                val response = repo.postRowWithResponse(body)
                val isOk = response?.get("ok").let {
                    (it is Boolean && it) || (it is String && it.equals("true", ignoreCase = true))
                }
                if (isOk) {
                    val rid = response?.get("ReadingID")?.toString()?.trim() ?: ""
                    if (rid.isNotBlank()) {
                        db.readingDao().markSynced(reading.id, rid)
                        db.billingDao().attachServerReadingId(reading.id, rid)
                    } else {
                        anyFailed = true
                    }
                } else if (isDuplicateResponse(response)) {
                    val existingRid = response?.get("ExistingReadingID")?.toString()?.trim()
                        ?: response?.get("ReadingID")?.toString()?.trim()
                        ?: ""
                    if (existingRid.isNotBlank()) {
                        db.readingDao().markSynced(reading.id, existingRid)
                        db.billingDao().attachServerReadingId(reading.id, existingRid)
                    } else {
                        anyFailed = true
                    }
                } else {
                    anyFailed = true
                }
            } catch (e: Exception) {
                anyFailed = true
            }
        }

        // 2. Sync PENDING bills to API
        val pendingBills = db.billingDao().getPending()
        for (bill in pendingBills) {
            val serverReadingId = bill.readingId.trim()
            if (serverReadingId.isBlank()) {
                anyFailed = true
                continue
            }

            // Arrears + Surcharges + Advances are all server-authoritative on
            // addBill; submit 0.0 for all three so the audit columns don't
            // carry forward stale offline estimates. TotalAmountDue is omitted
            // for the same reason — the server derives it from its own
            // Arrears + Surcharges + Installment - Advances.
            val body = mapOf(
                "op" to "addBill",
                "BillingMonth" to bill.billingMonth,
                "AccountNo" to bill.accountNo,
                "Customer" to bill.customer,
                "Address" to bill.address,
                "MeterNo" to bill.meterNo,
                "Type" to bill.type,
                "PrevRdg" to bill.prevRdg,
                "PresRdg" to bill.presRdg,
                "Consumption" to bill.consumption,
                "CurrentAmount" to bill.currentAmount,
                "Arrears" to 0.0,
                "Surcharges" to 0.0,
                "Installment" to bill.installment,
                "Advances" to 0.0,
                "Discounts" to bill.discounts,
                "DueDate" to bill.dueDate,
                "GeneratedBy" to bill.generatedBy,
                "Reader" to bill.readerId,
                "ReaderID" to bill.readerId,
                "DeviceID" to bill.deviceId,
                "ReadingID" to serverReadingId,
                "CallerEmail" to callerEmail
            )
            try {
                val response = repo.postRowWithResponse(body)
                val isOk = response?.get("ok").let {
                    (it is Boolean && it) || (it is String && it.equals("true", ignoreCase = true))
                }
                if (isOk) {
                    val bid = response?.get("BillID")?.toString()?.trim() ?: ""
                    if (bid.isNotBlank()) {
                        db.billingDao().markSynced(bill.id, bid)
                    } else {
                        anyFailed = true
                    }
                } else if (isDuplicateResponse(response)) {
                    val existingBid = response?.get("ExistingBillID")?.toString()?.trim()
                        ?: response?.get("BillID")?.toString()?.trim()
                        ?: ""
                    db.billingDao().markSynced(bill.id, existingBid)
                } else {
                    anyFailed = true
                }
            } catch (e: Exception) {
                anyFailed = true
            }
        }

        // 3. Replay legacy JSON offline queue
        val file = File(applicationContext.filesDir, "offline_queue.json")
        if (file.exists()) {
            val type = object : TypeToken<MutableList<Map<String, Any?>>>() {}.type
            val arr: MutableList<Map<String, Any?>> = try {
                Gson().fromJson(file.readText(), type)
            } catch (e: Exception) {
                mutableListOf()
            }
            val iter = arr.iterator()
            while (iter.hasNext()) {
                val ok = try { repo.postRow(iter.next()) } catch (_: Exception) { false }
                if (ok) iter.remove() else anyFailed = true
            }
            file.writeText(Gson().toJson(arr))
        }

        // 4. Refresh bulk readings cache (non-fatal)
        try {
            WaterBillingRepository(applicationContext).syncAllLatestReadings()
        } catch (_: Exception) { }

        // 5. Refresh customer cache for offline customer list/details.
        try {
            val customers = repo.getAll()
            if (customers.isNotEmpty()) {
                CustomerCacheRepository(applicationContext).replaceCache(customers)
            }
        } catch (_: Exception) { }

        return if (anyFailed) Result.retry() else Result.success()
    }

    private fun isDuplicateResponse(response: Map<String, Any?>?): Boolean {
        if (response == null) return false
        val duplicate = response["duplicate"]
        if (duplicate is Boolean && duplicate) return true
        if (duplicate is String && duplicate.equals("true", ignoreCase = true)) return true
        val error = response["error"]?.toString().orEmpty()
        return error.contains("already exists", ignoreCase = true)
    }

    companion object {
        private const val PERIODIC_WORK_NAME = "water_billing_periodic_sync"
        private const val ONE_TIME_WORK_NAME = "water_billing_sync_now"

        fun schedulePeriodicSync(context: Context) {
            val data = Data.Builder().putString("BASE_URL", AppConfig.BASE_URL).build()
            val req = PeriodicWorkRequestBuilder<SyncWorker>(1, TimeUnit.HOURS)
                .setInputData(data)
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                )
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, req
            )
        }

        fun scheduleOnceNow(context: Context) {
            val data = Data.Builder().putString("BASE_URL", AppConfig.BASE_URL).build()
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setInputData(data)
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                )
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                ONE_TIME_WORK_NAME, ExistingWorkPolicy.REPLACE, req
            )
        }
    }
}
