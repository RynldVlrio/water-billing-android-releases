package com.jehydro.billing.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface CachedReadingDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertAll(readings: List<CachedReadingEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertOrUpdate(reading: CachedReadingEntity)

    @Query("SELECT * FROM cached_readings WHERE accountNo = :accountNo LIMIT 1")
    suspend fun getByAccountNo(accountNo: String): CachedReadingEntity?
}
