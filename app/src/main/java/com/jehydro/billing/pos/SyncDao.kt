package com.jehydro.billing.pos

import androidx.room.*

@Dao
interface SyncDao {
    @Insert
    suspend fun insert(record: SyncRecord): Long

    @Query("SELECT * FROM sync_queue ORDER BY id ASC LIMIT :limit")
    suspend fun getPending(limit: Int = 50): List<SyncRecord>

    @Delete
    suspend fun delete(record: SyncRecord)

    @Query("UPDATE sync_queue SET attempts = attempts + 1, lastAttemptAt = :ts WHERE id = :id")
    suspend fun markAttempt(id: Long, ts: Long)
}
