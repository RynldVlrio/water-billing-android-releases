package com.jehydro.billing.utils

import android.content.Context
import java.io.File

object FileUtil {
    fun saveText(context: Context, filename: String, content: String): String {
        val dir = context.getExternalFilesDir(null) ?: context.filesDir
        val f = File(dir, filename)
        f.writeText(content)
        return f.absolutePath
    }
}
