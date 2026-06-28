package com.jehydro.billing.utils

import android.content.Context

class SessionManager(context: Context) {

    private val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun saveSession(fullName: String, role: String, email: String = "") {
        sp.edit()
            .putString(KEY_FULL_NAME, fullName.trim())
            .putString(KEY_ROLE, role.trim().uppercase())
            .putString(KEY_EMAIL, email.trim().lowercase())
            .putBoolean(KEY_LOGGED_IN, true)
            .putLong(KEY_LAST_ACTIVE, System.currentTimeMillis())
            .apply()
    }

    fun updateLastActive() {
        if (!sp.getBoolean(KEY_LOGGED_IN, false)) return
        sp.edit().putLong(KEY_LAST_ACTIVE, System.currentTimeMillis()).apply()
    }

    /**
     * Returns false if:
     * - not logged in, OR
     * - idle timeout exceeded (auto-logout)
     */
    fun isLoggedIn(): Boolean {
        val loggedIn = sp.getBoolean(KEY_LOGGED_IN, false)
        if (!loggedIn) return false

        val last = sp.getLong(KEY_LAST_ACTIVE, 0L)
        if (last <= 0L) return true

        val now = System.currentTimeMillis()
        val idle = now - last

        return if (idle > SESSION_TIMEOUT_MS) {
            clear() // auto logout
            false
        } else {
            true
        }
    }

    fun getFullName(): String = sp.getString(KEY_FULL_NAME, "")?.trim().orEmpty()
    fun getRole(): String = sp.getString(KEY_ROLE, "")?.trim().orEmpty()
    fun getEmail(): String = sp.getString(KEY_EMAIL, "")?.trim().orEmpty()
    fun isMeterReader(): Boolean = getRole().equals("METER_READER", ignoreCase = true)
    fun hasCallerEmail(): Boolean = getEmail().isNotBlank()

    fun clear() {
        sp.edit().clear().apply()
    }

    companion object {
        const val PREFS = "session_prefs"
        const val KEY_FULL_NAME = "SESSION_FULL_NAME"
        const val KEY_ROLE = "SESSION_ROLE"
        const val KEY_EMAIL = "SESSION_EMAIL"
        const val KEY_LOGGED_IN = "SESSION_LOGGED_IN"
        const val KEY_LAST_ACTIVE = "SESSION_LAST_ACTIVE"

        // Change this anytime:
        const val SESSION_TIMEOUT_MS = 15 * 60 * 1000L // 15 minutes
    }
}
