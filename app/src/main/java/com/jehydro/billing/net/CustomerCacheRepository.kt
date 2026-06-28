package com.jehydro.billing.net

import android.content.Context
import android.util.Log
import com.google.gson.Gson
import com.jehydro.billing.db.CustomerEntity
import com.jehydro.billing.db.WaterBillingDatabase
import com.jehydro.billing.models.SheetRow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class CustomerCacheRepository(context: Context) {

    private val db = WaterBillingDatabase.getInstance(context)
    private val gson = Gson()

    suspend fun replaceCache(rows: List<SheetRow>) = withContext(Dispatchers.IO) {
        db.customerDao().replaceAll(rows.mapIndexed { index, row -> row.toEntity(index) })
    }

    suspend fun getCachedCustomers(): List<SheetRow> = withContext(Dispatchers.IO) {
        db.customerDao().getAll().mapNotNull { it.toSheetRowOrNull() }
    }

    suspend fun getCachedCustomerByMeterNo(meterNo: String): SheetRow? = withContext(Dispatchers.IO) {
        val digits = meterNo.replace("[^0-9]".toRegex(), "")
        if (digits.isBlank()) return@withContext null
        db.customerDao().getByMeterDigits(digits)?.toSheetRowOrNull()
    }

    private fun SheetRow.toEntity(index: Int): CustomerEntity {
        val account = AccountNo.orEmpty().trim()
        val meter = MeterNo.orEmpty().trim()
        val key = when {
            account.isNotBlank() -> "acct:$account"
            meter.isNotBlank() -> "meter:$meter"
            else -> "row:$index:${CustomerName.orEmpty()}:${Customer.orEmpty()}"
        }

        return CustomerEntity(
            cacheKey = key,
            accountNo = account,
            meterNo = meter,
            meterDigits = meter.replace("[^0-9]".toRegex(), ""),
            customerName = CustomerName.orEmpty().ifBlank { Customer.orEmpty() },
            lastName = LastName.orEmpty(),
            firstName = FirstName.orEmpty(),
            address = Address.orEmpty(),
            payloadJson = gson.toJson(this)
        )
    }

    private fun CustomerEntity.toSheetRowOrNull(): SheetRow? {
        return try {
            gson.fromJson(payloadJson, SheetRow::class.java)
        } catch (e: Exception) {
            Log.w("CustomerCacheRepository", "Skipping corrupt cached customer $cacheKey", e)
            null
        }
    }
}
