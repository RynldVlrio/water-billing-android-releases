package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions

/**
 * ScanQRActivity — launches ZXing scanner and returns a cleaned numeric MeterNo to ReadingActivity.
 * Uses a custom capture activity (portrait + custom layout) to show a centered square viewfinder.
 */
class ScanQRActivity : BaseActivity() {

    private val barcodeLauncher = registerForActivityResult(ScanContract()) { result: ScanIntentResult? ->
        val scannedText: String? = result?.contents

        if (!scannedText.isNullOrEmpty()) {
            val cleaned = normalizeScannedText(scannedText)
            // debug: show short toast (optional)
            android.widget.Toast.makeText(this, "Scanned: $cleaned", android.widget.Toast.LENGTH_SHORT).show()

            val intent = Intent(this, ReadingActivity::class.java)
            intent.putExtra("METER_NO", cleaned)
            startActivity(intent)
            finish()
        } else {
            // cancelled
            finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val options = ScanOptions().apply {
            setPrompt("Scan Meter QR Code")
            setBeepEnabled(true)
            setBarcodeImageEnabled(true)
            setOrientationLocked(true)
            // Use our custom capture activity (portrait + custom layout)
            captureActivity = CustomCaptureActivity::class.java
        }

        barcodeLauncher.launch(options)
    }

    private fun normalizeScannedText(raw: String): String {
        // Most of your MeterNo values are numeric strings (e.g., "25209058").
        // Normalize by trimming whitespace/newlines and removing non-digit characters.
        val trimmed = raw.trim()
            .replace("\uFEFF", "")        // BOM
            .replace("\\s".toRegex(), "") // whitespace/newlines
            .trim('"', '\'')              // surrounding quotes

        // If JSON, try to extract numeric meter. If plain digits, keep them.
        return try {
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                val json = org.json.JSONObject(trimmed)
                // try a few possible keys
                val candidate = when {
                    json.has("meterNo") -> json.optString("meterNo")
                    json.has("MeterNo") -> json.optString("MeterNo")
                    json.has("meter") -> json.optString("meter")
                    else -> trimmed
                }
                // remove non-digits
                candidate.replace("[^0-9]".toRegex(), "")
            } else {
                trimmed.replace("[^0-9]".toRegex(), "")
            }
        } catch (e: Exception) {
            // fallback: numeric characters only
            trimmed.replace("[^0-9]".toRegex(), "")
        }
    }
}
