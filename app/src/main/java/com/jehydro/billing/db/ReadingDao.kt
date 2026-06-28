package com.jehydro.billing.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface ReadingDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(reading: ReadingEntity): Long

    @Query("SELECT * FROM readings WHERE syncStatus = 'PENDING'")
    suspend fun getPending(): List<ReadingEntity>

    @Query("UPDATE readings SET syncStatus = 'SYNCED', readingId = :readingId WHERE id = :localId")
    suspend fun markSynced(localId: Long, readingId: String)
}
