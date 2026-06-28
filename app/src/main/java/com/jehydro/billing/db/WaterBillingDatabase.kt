package com.jehydro.billing.db

import android.content.Context
import androidx.room.Database
import androidx.room.migration.Migration
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [ReadingEntity::class, BillingEntity::class, CachedReadingEntity::class, CustomerEntity::class],
    version = 3,
    exportSchema = false
)
abstract class WaterBillingDatabase : RoomDatabase() {
    abstract fun readingDao(): ReadingDao
    abstract fun billingDao(): BillingDao
    abstract fun cachedReadingDao(): CachedReadingDao
    abstract fun customerDao(): CustomerDao

    companion object {
        @Volatile
        private var INSTANCE: WaterBillingDatabase? = null

        private val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE bills ADD COLUMN localReadingId INTEGER")
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS customers (
                        cacheKey TEXT NOT NULL PRIMARY KEY,
                        accountNo TEXT NOT NULL,
                        meterNo TEXT NOT NULL,
                        meterDigits TEXT NOT NULL,
                        customerName TEXT NOT NULL,
                        lastName TEXT NOT NULL,
                        firstName TEXT NOT NULL,
                        address TEXT NOT NULL,
                        payloadJson TEXT NOT NULL,
                        cachedAt INTEGER NOT NULL
                    )
                    """.trimIndent()
                )
                db.execSQL("CREATE INDEX IF NOT EXISTS index_customers_accountNo ON customers(accountNo)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_customers_meterNo ON customers(meterNo)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_customers_meterDigits ON customers(meterDigits)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_customers_address ON customers(address)")
            }
        }

        private val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // Admin-promo audit columns mirror the server's PromoApplied
                // (JSON snapshot) and PromoDiscount (peso amount) columns on
                // the Billing sheet. Defaults keep pre-existing offline rows
                // valid — they simply have no promo associated.
                db.execSQL("ALTER TABLE bills ADD COLUMN promoApplied TEXT NOT NULL DEFAULT ''")
                db.execSQL("ALTER TABLE bills ADD COLUMN promoDiscount REAL NOT NULL DEFAULT 0.0")
            }
        }

        fun getInstance(context: Context): WaterBillingDatabase =
            INSTANCE ?: synchronized(this) {
                INSTANCE ?: Room.databaseBuilder(
                    context.applicationContext,
                    WaterBillingDatabase::class.java,
                    "water_billing_db"
                )
                    .addMigrations(MIGRATION_1_2, MIGRATION_2_3)
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { INSTANCE = it }
            }
    }
}
