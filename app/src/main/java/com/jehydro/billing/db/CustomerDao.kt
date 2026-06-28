package com.jehydro.billing.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction

@Dao
interface CustomerDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertAll(customers: List<CustomerEntity>)

    @Query("DELETE FROM customers")
    suspend fun deleteAll()

    @Transaction
    suspend fun replaceAll(customers: List<CustomerEntity>) {
        deleteAll()
        if (customers.isNotEmpty()) insertAll(customers)
    }

    @Query("SELECT * FROM customers ORDER BY lastName COLLATE NOCASE, firstName COLLATE NOCASE, customerName COLLATE NOCASE")
    suspend fun getAll(): List<CustomerEntity>

    @Query("SELECT * FROM customers WHERE meterDigits = :meterNoDigits LIMIT 1")
    suspend fun getByMeterDigits(meterNoDigits: String): CustomerEntity?
}
