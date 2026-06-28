package com.jehydro.billing

import android.os.Bundle
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

class BlockedActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_blocked)

        val status = intent.getStringExtra("status") ?: "SUSPENDED"
        val message = intent.getStringExtra("message") ?: "Access disabled."

        findViewById<TextView>(R.id.tvBlockedTitle).text = "Status: $status"
        findViewById<TextView>(R.id.tvBlockedMessage).text = message
    }

    override fun onBackPressed() {
        // prevent back
    }
}
