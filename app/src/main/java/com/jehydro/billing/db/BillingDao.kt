package com.jehydro.billing.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface BillingDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(bill: BillingEntity): Long

    @Query("SELECT * FROM bills WHERE syncStatus = 'PENDING'")
    suspend fun getPending(): List<BillingEntity>

    @Query("UPDATE bills SET syncStatus = 'SYNCED', billId = :billId WHERE id = :localId")
    suspend fun markSynced(localId: Long, billId: String)

    @Query("UPDATE bills SET readingId = :readingId WHERE localReadingId = :localReadingId AND (readingId = '' OR readingId IS NULL)")
    suspend fun attachServerReadingId(localReadingId: Long, readingId: String)
}
