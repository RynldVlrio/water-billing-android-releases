package com.jehydro.billing.pos

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "sales")
data class SaleEntity(
    @PrimaryKey val localId: String,
    val serverId: String? = null,
    val deviceId: String,
    val customerLocalId: String? = null,
    val date: Long = System.currentTimeMillis(),
    val itemsJson: String,
    val subtotal: Double,
    val tax: Double = 0.0,
    val discount: Double = 0.0,
    val total: Double,
    val paymentMethod: String,
    val paidAmount: Double = 0.0,
    val changeAmount: Double = 0.0,
    val status: String = "completed",
    val printed: Boolean = false,
    val createdAt: Long = System.currentTimeMillis(),
    val updatedAt: Long = System.currentTimeMillis()
)
