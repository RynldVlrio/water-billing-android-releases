package com.jehydro.billing.db

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "bills")
data class BillingEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val accountNo: String,
    val meterNo: String,
    val customer: String,
    val address: String,
    val type: String,
    val billingMonth: String,
    val prevRdg: Double,
    val presRdg: Double,
    val consumption: Double,
    val currentAmount: Double,
    val arrears: Double,
    val surcharges: Double,
    val installment: Double,
    val advances: Double,
    // Manual discount only — the admin-promo amount is tracked separately in
    // promoDiscount. SyncWorker sends `discounts` verbatim to addBill so the
    // server can reapply the active promo without double-counting.
    val discounts: Double,
    val totalAmountDue: Double,
    val dueDate: String,
    val generatedBy: String,
    val readerId: String,
    val deviceId: String,
    val readingId: String,
    val localReadingId: Long? = null,
    val billId: String = "",
    val syncStatus: String = "PENDING",
    val createdAt: Long = System.currentTimeMillis(),
    // Admin-promo snapshot captured at preview time so offline reprints can
    // itemize the Discounts line without a server round-trip. JSON shape
    // mirrors handleAddBill's PromoApplied column: {promoId, name, type,
    // amount, cap, computedDiscount, …}. Empty when no promo applied.
    val promoApplied: String = "",
    val promoDiscount: Double = 0.0
)
