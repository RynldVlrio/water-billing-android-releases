package com.jehydro.billing.db

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "customers",
    indices = [
        Index(value = ["accountNo"]),
        Index(value = ["meterNo"]),
        Index(value = ["meterDigits"]),
        Index(value = ["address"])
    ]
)
data class CustomerEntity(
    @PrimaryKey val cacheKey: String,
    val accountNo: String,
    val meterNo: String,
    val meterDigits: String,
    val customerName: String,
    val lastName: String,
    val firstName: String,
    val address: String,
    val payloadJson: String,
    val cachedAt: Long = System.currentTimeMillis()
)
