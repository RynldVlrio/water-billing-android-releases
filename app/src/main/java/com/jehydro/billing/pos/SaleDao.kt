package com.jehydro.billing.pos

import androidx.room.*

@Dao
interface SaleDao {

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(sale: SaleEntity): Long

    @Query("SELECT * FROM sales WHERE localId = :localId LIMIT 1")
    suspend fun get(localId: String): SaleEntity?

    @Query("SELECT * FROM sales WHERE serverId IS NULL ORDER BY createdAt ASC LIMIT :limit")
    suspend fun getUnsynced(limit: Int = 50): List<SaleEntity>

    @Update
    suspend fun update(sale: SaleEntity)

    @Query("DELETE FROM sales WHERE localId = :localId")
    suspend fun deleteByLocalId(localId: String)

    @Query("SELECT COUNT(*) FROM sales")
    suspend fun countAll(): Int
}
