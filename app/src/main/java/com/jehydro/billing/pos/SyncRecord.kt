package com.jehydro.billing.pos

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "sync_queue")
data class SyncRecord(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val entity: String,
    val localId: String,
    val operation: String,
    val deviceId: String,
    val payloadJson: String,
    val attempts: Int = 0,
    val lastAttemptAt: Long? = null
)
