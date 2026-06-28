package com.jehydro.billing

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.jehydro.billing.net.Repository
import com.jehydro.billing.utils.SessionManager
import kotlinx.coroutines.launch
import java.util.UUID

class GateActivity : AppCompatActivity() {

    companion object {
        private const val PREFS = "app_control_prefs"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_LAST_OK = "last_ok_millis"
        private const val KEY_LAST_STATUS = "last_status"
        private const val KEY_GRACE_DAYS = "grace_days"
    }

    private lateinit var repo: Repository

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_gate)

        val tv = findViewById<TextView>(R.id.tvGateStatus)
        tv.text = "Checking app status…"

        repo = Repository(AppConfig.BASE_URL)

        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        val deviceId = prefs.getString(KEY_DEVICE_ID, null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString(KEY_DEVICE_ID, it).apply()
        }

        val versionCode = getAppVersionCode()

        lifecycleScope.launch {
            val control = repo.getAppControl(deviceId, versionCode)

            // If server reachable:
            if (control != null) {
                prefs.edit()
                    .putLong(KEY_LAST_OK, System.currentTimeMillis())
                    .putString(KEY_LAST_STATUS, control.status)
                    .putInt(KEY_GRACE_DAYS, control.graceDays)
                    .apply()

                // Force update if too old:
                if (versionCode < control.minSupportedVersionCode) {
                    startActivity(
                        Intent(this@GateActivity, ForceUpdateActivity::class.java)
                            .putExtra("apkUrl", control.apkUrl)
                            .putExtra("message", control.message)
                            .putExtra("latestVersionCode", control.latestVersionCode)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                    )
                    finish()
                    return@launch
                }

                // Lock if suspended/maintenance:
                if (control.status != "ACTIVE") {
                    startActivity(
                        Intent(this@GateActivity, BlockedActivity::class.java)
                            .putExtra("status", control.status)
                            .putExtra("message", control.message)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                    )
                    finish()
                    return@launch
                }

                // ✅ Route based on login session
                routeAfterGate()
                return@launch
            }

            // If server NOT reachable: apply offline grace rules
            val lastOk = prefs.getLong(KEY_LAST_OK, 0L)
            val lastStatus = prefs.getString(KEY_LAST_STATUS, "ACTIVE") ?: "ACTIVE"
            val graceDays = prefs.getInt(KEY_GRACE_DAYS, 7)

            val now = System.currentTimeMillis()
            val graceMillis = graceDays.toLong() * 24L * 60L * 60L * 1000L
            val withinGrace = lastOk > 0L && (now - lastOk) <= graceMillis

            // If last known status was NOT ACTIVE → keep blocked even offline
            if (lastStatus != "ACTIVE") {
                startActivity(
                    Intent(this@GateActivity, BlockedActivity::class.java)
                        .putExtra("status", lastStatus)
                        .putExtra("message", "This unit is not active. Connect to internet to verify.")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                )
                finish()
                return@launch
            }

            // If within grace → allow (but still go through login routing)
            if (withinGrace) {
                routeAfterGate()
                return@launch
            }

            // Beyond grace → block until online
            startActivity(
                Intent(this@GateActivity, BlockedActivity::class.java)
                    .putExtra("status", "OFFLINE")
                    .putExtra("message", "Connect to internet to verify license (grace period ended).")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            )
            finish()
        }
    }

    private fun routeAfterGate() {
        val session = SessionManager(this)
        val next = if (session.isLoggedIn() && session.isMeterReader() && session.hasCallerEmail()) {
            MainActivity::class.java
        } else {
            session.clear()
            LoginActivity::class.java
        }
        startActivity(
            Intent(this, next).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            }
        )
        finish()
    }

    @Suppress("DEPRECATION")
    private fun getAppVersionCode(): Int {
        val pi = packageManager.getPackageInfo(packageName, 0)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pi.longVersionCode.toInt()
        } else {
            pi.versionCode
        }
    }
}
