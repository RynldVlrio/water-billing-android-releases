package com.jehydro.billing.db

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "readings")
data class ReadingEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val accountNo: String,
    val meterNo: String,
    val customer: String,
    val prevRdg: Double,
    val presRdg: Double,
    val consumption: Double,
    val billingMonth: String,
    val readingDate: String,
    val readerId: String,
    val deviceId: String,
    val readingId: String = "",
    val syncStatus: String = "PENDING",
    val createdAt: Long = System.currentTimeMillis()
)
