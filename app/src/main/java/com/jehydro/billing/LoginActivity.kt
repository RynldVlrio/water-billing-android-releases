package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.Toast
import androidx.lifecycle.lifecycleScope
import com.jehydro.billing.net.Repository
import com.jehydro.billing.utils.SessionManager
import kotlinx.coroutines.launch
import java.security.MessageDigest

class LoginActivity : BaseActivity() {

    private lateinit var etUsername: EditText
    private lateinit var etPassword: EditText
    private lateinit var btnLogin: Button

    private val repo: Repository by lazy { Repository(AppConfig.BASE_URL) }
    private val loginCache by lazy { getSharedPreferences("mobile_login_cache", MODE_PRIVATE) }

    override fun requiresLogin(): Boolean = false // IMPORTANT: login screen should not redirect to itself

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // If already logged in as an allowed mobile user, go straight to Main.
        val session = SessionManager(this)
        if (session.isLoggedIn()) {
            if (isMobileRoleAllowed(session.getRole()) && session.hasCallerEmail()) {
                goToMain()
                return
            }
            session.clear()
        }

        setContentView(R.layout.activity_login)

        etUsername = findViewById(R.id.etUsername)
        etPassword = findViewById(R.id.etPassword)
        btnLogin = findViewById(R.id.btnLogin)

        btnLogin.setOnClickListener {
            val u = etUsername.text.toString().trim()
            val p = etPassword.text.toString().trim()

            if (u.isBlank() || p.isBlank()) {
                Toast.makeText(this, "Enter email and password", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            btnLogin.isEnabled = false
            btnLogin.text = "Signing in..."
            lifecycleScope.launch {
                try {
                    val res = repo.login(u, p)
                    if (res == null) {
                        if (tryOfflineCachedLogin(session, u, p)) {
                            Toast.makeText(this@LoginActivity, "Signed in offline", Toast.LENGTH_SHORT).show()
                            goToMain()
                        } else {
                            Toast.makeText(
                                this@LoginActivity,
                                "Cannot verify login offline. Connect once with this account.",
                                Toast.LENGTH_LONG
                            ).show()
                        }
                        return@launch
                    }

                    val ok = res["ok"].isTruthy() || res["success"].isTruthy()
                    if (!ok) {
                        Toast.makeText(
                            this@LoginActivity,
                            res["error"]?.toString() ?: "Invalid email or password",
                            Toast.LENGTH_SHORT
                        ).show()
                        return@launch
                    }

                    val rawRole = (
                        res["accessibility"] ?: res["Accessibility"] ?: res["role"] ?: ""
                    ).toString()
                    val role = normalizeMobileRole(rawRole)
                    if (!isMobileRoleAllowed(role)) {
                        Toast.makeText(
                            this@LoginActivity,
                            "This account is not allowed to use the mobile meter reading app.",
                            Toast.LENGTH_LONG
                        ).show()
                        return@launch
                    }

                    val fullName = buildFullName(res).ifBlank { u }
                    cacheSuccessfulLogin(u, p, fullName, role)
                    session.saveSession(fullName, role, u)
                    Toast.makeText(this@LoginActivity, "Welcome, $fullName", Toast.LENGTH_SHORT).show()
                    goToMain()
                } finally {
                    btnLogin.isEnabled = true
                    btnLogin.text = "Sign In"
                }
            }
        }
    }

    private fun Any?.isTruthy(): Boolean {
        return when (this) {
            is Boolean -> this
            is String -> equals("true", ignoreCase = true)
            is Number -> toInt() != 0
            else -> false
        }
    }

    private fun normalizeMobileRole(role: String): String {
        val compact = role.trim().uppercase().replace("-", " ").replace("_", " ")
            .replace("\\s+".toRegex(), " ")
        return when (compact) {
            "ADMIN", "ADMINISTRATOR" -> "ADMIN"
            "METER READER", "METERREADER", "READER", "BILLER" -> "METER_READER"
            else -> compact.replace(" ", "_")
        }
    }

    private fun isMobileRoleAllowed(role: String): Boolean {
        return role == "METER_READER"
    }

    private fun buildFullName(res: Map<String, Any?>): String {
        res["name"]?.toString()?.trim()?.takeIf { it.isNotBlank() }?.let { return it }
        res["fullName"]?.toString()?.trim()?.takeIf { it.isNotBlank() }?.let { return it }
        res["FullName"]?.toString()?.trim()?.takeIf { it.isNotBlank() }?.let { return it }

        val first = firstText(res["firstName"], res["FirstName"], res["Firstname"])
        val mi = firstText(res["middleInitial"], res["MiddleInitial"])
        return listOf(first, mi).filter { it.isNotBlank() }.joinToString(" ")
    }

    private fun firstText(vararg values: Any?): String {
        return values.firstOrNull {
            it != null && it.toString().trim().isNotBlank() && !it.toString().equals("null", ignoreCase = true)
        }?.toString()?.trim().orEmpty()
    }

    private fun cacheSuccessfulLogin(email: String, password: String, fullName: String, role: String) {
        loginCache.edit()
            .putString("email", email.trim().lowercase())
            .putString("password_hash", sha256(password))
            .putString("full_name", fullName)
            .putString("role", role)
            .apply()
    }

    private fun tryOfflineCachedLogin(session: SessionManager, email: String, password: String): Boolean {
        val cachedEmail = loginCache.getString("email", "") ?: ""
        val cachedHash = loginCache.getString("password_hash", "") ?: ""
        val fullName = loginCache.getString("full_name", "") ?: ""
        val role = loginCache.getString("role", "") ?: ""

        if (!cachedEmail.equals(email.trim(), ignoreCase = true)) return false
        if (cachedHash != sha256(password)) return false
        if (!isMobileRoleAllowed(role)) return false

        session.saveSession(fullName.ifBlank { email }, role, email)
        return true
    }

    private fun sha256(input: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun goToMain() {
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            }
        )
        finish()
    }
}
