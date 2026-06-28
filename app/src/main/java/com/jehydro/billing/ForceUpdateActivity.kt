package com.jehydro.billing

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

class ForceUpdateActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_force_update)

        val apkUrl = intent.getStringExtra("apkUrl") ?: ""
        val message = intent.getStringExtra("message") ?: "Update required."

        findViewById<TextView>(R.id.tvUpdateMessage).text =
            if (message.isNotBlank()) message else "This version is no longer supported. Please update."

        findViewById<Button>(R.id.btnDownloadUpdate).setOnClickListener {
            if (apkUrl.isNotBlank()) {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(apkUrl)))
            }
        }
    }

    override fun onBackPressed() {
        // prevent back
    }
}
