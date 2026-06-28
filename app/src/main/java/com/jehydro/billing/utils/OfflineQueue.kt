package com.jehydro.billing.utils

import android.content.Context
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import com.jehydro.billing.net.Repository
import kotlinx.coroutines.runBlocking

object OfflineQueue {

    private const val FNAME = "offline_queue.json"
    private lateinit var ctx: Context
    private val gson = Gson()

    fun init(context: Context) {
        ctx = context.applicationContext
        val file = File(ctx.filesDir, FNAME)
        if (!file.exists()) file.writeText("[]")
    }

    fun queue(map: Map<String, Any?>) {
        val file = File(ctx.filesDir, FNAME)
        val type = object : TypeToken<MutableList<Map<String, Any?>>>() {}.type
        val arr: MutableList<Map<String, Any?>> = try {
            gson.fromJson(file.readText(), type)
        } catch (e: Exception) {
            mutableListOf()
        }
        arr.add(map)
        file.writeText(gson.toJson(arr))
    }

    fun syncQueued(baseUrl: String) {
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val file = File(ctx.filesDir, FNAME)
                if (!file.exists()) return@launch

                val type = object : TypeToken<MutableList<Map<String, Any?>>>() {}.type
                val arr: MutableList<Map<String, Any?>> = try {
                    gson.fromJson(file.readText(), type)
                } catch (e: Exception) {
                    mutableListOf()
                }

                val repo = Repository(baseUrl)
                val iterator = arr.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    val success = runBlocking { repo.postRow(item) }
                    if (success) iterator.remove()
                }

                file.writeText(gson.toJson(arr))
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }
}
