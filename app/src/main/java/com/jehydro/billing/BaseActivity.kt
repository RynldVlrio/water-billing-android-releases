package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import android.view.MotionEvent
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import com.jehydro.billing.utils.SessionManager

/**
 * BaseActivity:
 * - Applies saved theme BEFORE UI is shown (prevents random dark mode).
 * - Enforces auto-logout after inactivity.
 * - Updates last active time on user touch.
 */
open class BaseActivity : AppCompatActivity() {

    private fun applySavedTheme() {
        val prefs = getSharedPreferences("theme_prefs", MODE_PRIVATE)
        val isDark = prefs.getBoolean("dark_mode", false)

        AppCompatDelegate.setDefaultNightMode(
            if (isDark) AppCompatDelegate.MODE_NIGHT_YES
            else AppCompatDelegate.MODE_NIGHT_NO
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // IMPORTANT: set theme mode BEFORE super.onCreate / setContentView of child
        applySavedTheme()
        super.onCreate(savedInstanceState)

        // If this screen requires login, enforce it here.
        // (LoginActivity can opt-out by overriding requiresLogin())
        if (requiresLogin()) {
            val session = SessionManager(this)
            if (!session.isLoggedIn() || !session.isMeterReader() || !session.hasCallerEmail()) {
                session.clear()
                redirectToLogin()
                return
            }
            session.updateLastActive()
        }
    }

    override fun onResume() {
        super.onResume()
        if (requiresLogin()) {
            val session = SessionManager(this)
            if (!session.isLoggedIn() || !session.isMeterReader() || !session.hasCallerEmail()) {
                session.clear()
                redirectToLogin()
                return
            }
            session.updateLastActive()
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (requiresLogin()) {
            try {
                SessionManager(this).updateLastActive()
            } catch (_: Exception) {}
        }
        return super.dispatchTouchEvent(ev)
    }

    open fun requiresLogin(): Boolean = true

    private fun redirectToLogin() {
        val i = Intent(this, LoginActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        }
        startActivity(i)
        finish()
    }
}
