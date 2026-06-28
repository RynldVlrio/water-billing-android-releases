package com.jehydro.billing.pos

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.jehydro.billing.AppConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.*

class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    private val client = OkHttpClient()
    private val db = AppDatabase.getInstance(context.applicationContext)

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val pending = db.syncDao().getPending(50)
            if (pending.isEmpty()) return@withContext Result.success()

            // Build batch JSONArray
            val batchArray = JSONArray()
            for (rec in pending) {
                // payloadJson is already a JSON string; try to parse it into an object
                val payloadObj = try {
                    JSONObject(rec.payloadJson)
                } catch (e: Exception) {
                    // if not JSON, put as raw string
                    JSONObject().put("rawPayload", rec.payloadJson)
                }

                val item = JSONObject()
                item.put("entity", rec.entity)
                item.put("operation", rec.operation)
                item.put("localId", rec.localId)
                item.put("deviceId", rec.deviceId)
                item.put("payload", payloadObj)
                batchArray.put(item)
            }

            val url = "${AppConfig.BASE_URL}?op=postSalesBatch"
            val reqBody = RequestBody.create("application/json".toMediaTypeOrNull(), batchArray.toString())
            val request = Request.Builder()
                .url(url)
                .post(reqBody)
                .build()

            val resp = client.newCall(request).execute()
            val bodyStr = resp.body?.string()

            if (!resp.isSuccessful || bodyStr == null) {
                // mark attempts
                val ts = System.currentTimeMillis()
                for (rec in pending) db.syncDao().markAttempt(rec.id, ts)
                return@withContext Result.retry()
            }

            // Parse server response
            val resObj = JSONObject(bodyStr)
            val results = resObj.optJSONArray("results") ?: JSONArray()

            // Map localId -> serverId for successful items
            val successLocalIds = mutableListOf<String>()
            val localIdToServerId = mutableMapOf<String, String>()

            for (i in 0 until results.length()) {
                val r = results.optJSONObject(i) ?: continue
                val localId = r.optString("localId", null)
                val success = r.optBoolean("success", false)
                val serverId = r.optString("serverId", null)
                if (localId != null && success) {
                    successLocalIds.add(localId)
                    if (serverId != null && serverId.isNotEmpty()) {
                        localIdToServerId[localId] = serverId
                    }
                }
            }

            // Update local sales with serverId then remove corresponding sync records
            for (localId in successLocalIds) {
                try {
                    val sale = db.saleDao().get(localId)
                    if (sale != null) {
                        val updated = sale.copy(serverId = localIdToServerId[localId] ?: sale.serverId)
                        db.saleDao().update(updated)
                    }
                } catch (e: Exception) {
                    // ignore per-row failure
                }
                // delete sync queue record(s) for this localId
                // get pending records again and delete matching ones
                val pendingNow = db.syncDao().getPending(500)
                for (rec in pendingNow) {
                    if (rec.localId == localId) {
                        db.syncDao().delete(rec)
                    }
                }
            }

            return@withContext Result.success()
        } catch (ex: Exception) {
            ex.printStackTrace()
            // mark attempt counts
            val ts = System.currentTimeMillis()
            try {
                val pending = db.syncDao().getPending(50)
                for (rec in pending) db.syncDao().markAttempt(rec.id, ts)
            } catch (_: Exception) { }
            return@withContext Result.retry()
        }
    }
}
