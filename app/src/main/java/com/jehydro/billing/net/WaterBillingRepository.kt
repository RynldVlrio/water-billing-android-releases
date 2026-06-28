package com.jehydro.billing.net

import android.content.Context
import android.util.Log
import com.jehydro.billing.AppConfig
import com.jehydro.billing.db.BillingEntity
import com.jehydro.billing.db.CachedReadingEntity
import com.jehydro.billing.db.ReadingEntity
import com.jehydro.billing.db.WaterBillingDatabase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class WaterBillingRepository(context: Context) {

    private val repo = Repository(AppConfig.BASE_URL)
    private val db = WaterBillingDatabase.getInstance(context)

    data class PreviousReading(val prevRdg: Double, val isFromCache: Boolean)

    // Try API first; on any failure fall back to Room cache.
    // The API's PrevRdg field = last PresRdg, ready to be used as next PrevRdg.
    suspend fun getPreviousReading(accountNo: String): PreviousReading = withContext(Dispatchers.IO) {
        try {
            val res = repo.getLatestReading(accountNo)
            val isOk = res?.get("ok").let {
                (it is Boolean && it) || (it is String && it.equals("true", ignoreCase = true))
            }
            if (isOk && res != null) {
                val prevAny = res["PrevRdg"]
                val prevDouble = when (prevAny) {
                    is Number -> prevAny.toDouble()
                    is String -> prevAny.trim().toDoubleOrNull() ?: 0.0
                    else -> 0.0
                }
                // Update the per-account cache entry
                db.cachedReadingDao().insertOrUpdate(
                    CachedReadingEntity(
                        accountNo = accountNo,
                        meterNo = res["MeterNo"]?.toString() ?: "",
                        prevRdg = prevDouble,
                        billingMonth = res["BillingMonth"]?.toString() ?: "",
                        readingDate = res["ReadingDate"]?.toString() ?: "",
                        readingId = res["ReadingID"]?.toString() ?: ""
                    )
                )
                PreviousReading(prevDouble, false)
            } else {
                val cached = db.cachedReadingDao().getByAccountNo(accountNo)
                PreviousReading(cached?.prevRdg ?: 0.0, true)
            }
        } catch (e: Exception) {
            Log.w("WaterBillingRepository", "getPreviousReading offline fallback for $accountNo", e)
            val cached = db.cachedReadingDao().getByAccountNo(accountNo)
            PreviousReading(cached?.prevRdg ?: 0.0, true)
        }
    }

    suspend fun saveReadingToRoom(
        accountNo: String,
        meterNo: String,
        customer: String,
        prevRdg: Double,
        presRdg: Double,
        consumption: Double,
        billingMonth: String,
        readingDate: String,
        readerId: String,
        deviceId: String
    ): Long = withContext(Dispatchers.IO) {
        db.readingDao().insert(
            ReadingEntity(
                accountNo = accountNo,
                meterNo = meterNo,
                customer = customer,
                prevRdg = prevRdg,
                presRdg = presRdg,
                consumption = consumption,
                billingMonth = billingMonth,
                readingDate = readingDate,
                readerId = readerId,
                deviceId = deviceId
            )
        )
    }

    suspend fun saveBillToRoom(
        accountNo: String,
        meterNo: String,
        customer: String,
        address: String,
        type: String,
        billingMonth: String,
        prevRdg: Double,
        presRdg: Double,
        consumption: Double,
        currentAmount: Double,
        arrears: Double,
        surcharges: Double,
        installment: Double,
        advances: Double,
        discounts: Double,
        totalAmountDue: Double,
        dueDate: String,
        generatedBy: String,
        readerId: String,
        deviceId: String,
        readingId: String,
        localReadingId: Long? = null,
        promoApplied: String = "",
        promoDiscount: Double = 0.0
    ): Long = withContext(Dispatchers.IO) {
        db.billingDao().insert(
            BillingEntity(
                accountNo = accountNo,
                meterNo = meterNo,
                customer = customer,
                address = address,
                type = type,
                billingMonth = billingMonth,
                prevRdg = prevRdg,
                presRdg = presRdg,
                consumption = consumption,
                currentAmount = currentAmount,
                arrears = arrears,
                surcharges = surcharges,
                installment = installment,
                advances = advances,
                discounts = discounts,
                totalAmountDue = totalAmountDue,
                dueDate = dueDate,
                generatedBy = generatedBy,
                readerId = readerId,
                deviceId = deviceId,
                readingId = readingId,
                localReadingId = localReadingId,
                promoApplied = promoApplied,
                promoDiscount = promoDiscount
            )
        )
    }

    suspend fun syncAllLatestReadings() = withContext(Dispatchers.IO) {
        try {
            val rawList = repo.getAllLatestReadings()
            if (rawList.isEmpty()) return@withContext
            val entities = rawList.mapNotNull { map ->
                val accountNo = map["AccountNo"]?.toString()?.trim() ?: return@mapNotNull null
                if (accountNo.isBlank()) return@mapNotNull null
                fun dbl(key: String): Double {
                    val v = map[key] ?: return 0.0
                    return when (v) {
                        is Number -> v.toDouble()
                        is String -> v.trim().toDoubleOrNull() ?: 0.0
                        else -> 0.0
                    }
                }
                CachedReadingEntity(
                    accountNo = accountNo,
                    meterNo = map["MeterNo"]?.toString() ?: "",
                    prevRdg = dbl("PresRdg"),   // PresRdg from bulk = prev reading for next billing
                    billingMonth = map["BillingMonth"]?.toString() ?: "",
                    readingDate = map["ReadingDate"]?.toString() ?: "",
                    readingId = map["ReadingID"]?.toString() ?: ""
                )
            }
            if (entities.isNotEmpty()) db.cachedReadingDao().insertAll(entities)
        } catch (e: Exception) {
            Log.e("WaterBillingRepository", "syncAllLatestReadings error", e)
        }
    }
}
