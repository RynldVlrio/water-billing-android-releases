package com.jehydro.billing.pos

import androidx.room.TypeConverter
import com.squareup.moshi.Moshi
import com.squareup.moshi.Types

object Converters {
    private val moshi = Moshi.Builder().build()
    private val listType = Types.newParameterizedType(List::class.java, Map::class.java)
    private val adapter = moshi.adapter<List<Map<String, Any?>>>(listType)

    @TypeConverter
    fun fromItemsJson(json: String?): List<Map<String, Any?>>? =
        json?.let { adapter.fromJson(it) }

    @TypeConverter
    fun toItemsJson(items: List<Map<String, Any?>>?): String? =
        items?.let { adapter.toJson(it) }
}
