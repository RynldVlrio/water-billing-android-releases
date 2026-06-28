package com.jehydro.billing.db

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

// One row per account — stores the most recent meter reading.
// prevRdg here is the value to show in "Previous Reading" for the next billing cycle.
@Entity(tableName = "cached_readings", indices = [Index(value = ["accountNo"], unique = true)])
data class CachedReadingEntity(
    @PrimaryKey val accountNo: String,
    val meterNo: String,
    val prevRdg: Double,      // = last PresRdg; becomes PrevRdg for next billing
    val billingMonth: String,
    val readingDate: String,
    val readingId: String,
    val cachedAt: Long = System.currentTimeMillis()
)
