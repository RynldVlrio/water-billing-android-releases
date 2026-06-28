package com.jehydro.billing

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.text.Editable
import android.text.InputFilter
import android.text.TextWatcher
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.google.gson.Gson
import com.jehydro.billing.databinding.ActivityReadingBinding
import com.jehydro.billing.models.SheetRow
import com.jehydro.billing.net.CustomerCacheRepository
import com.jehydro.billing.net.Repository
import com.jehydro.billing.net.WaterBillingRepository
import com.jehydro.billing.utils.SessionManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Calendar
import java.util.Locale

class ReadingActivity : BaseActivity() {

    private lateinit var binding: ActivityReadingBinding

    private val repo: Repository by lazy { Repository(AppConfig.BASE_URL) }
    private val waterBillingRepo: WaterBillingRepository by lazy { WaterBillingRepository(this) }
    private val customerCache: CustomerCacheRepository by lazy { CustomerCacheRepository(this) }

    private lateinit var currentRow: SheetRow
    private var accountNo: String = ""
    private val TAG = "ReadingActivity"

    // True once getPreviousReading() has returned a value (online or cached).
    // While false, the Next button stays disabled so the reader can't proceed
    // with the silent 0.0 default that the field falls back to when empty —
    // that would inflate consumption against a fresh meter and over-bill.
    private var previousReadingFetched: Boolean = false

    // Same gate as CustomerInfo — kept in sync there. Defense-in-depth for
    // the QR-scan entry path which bypasses CustomerInfo entirely.
    private val readingAllowedCategories = setOf("active", "inactive")

    /**
     * Returns true and shows a blocking dialog when this customer's
     * AccountCategory disqualifies them from a reading. The activity finishes
     * once the dialog is dismissed so the user can't fall through to the
     * reading form. Returns false when the customer is eligible.
     */
    private fun gateByAccountCategory(r: SheetRow): Boolean {
        val cat = (r.AccountCategory ?: "").trim().lowercase(Locale.ROOT)
        if (cat in readingAllowedCategories) return false
        val catLabel = r.AccountCategory?.trim().orEmpty().ifBlank { "Unknown" }
        AlertDialog.Builder(this)
            .setTitle("Reading not allowed")
            .setMessage(
                "This account's category is \"$catLabel\". Readings and " +
                "billing are only allowed for Active or Inactive accounts.\n\n" +
                "Update the customer's AccountCategory in the customer master " +
                "sheet if this is incorrect."
            )
            .setCancelable(false)
            .setPositiveButton("OK") { d, _ ->
                d.dismiss()
                finish()
            }
            .show()
        return true
    }

    /**
     * Cascade-finish after a print — see SoaPreviewActivity.returnToCustomerListAfterPrint.
     */
    override fun onResume() {
        super.onResume()
        if (SoaPreviewActivity.returnToCustomerListAfterPrint) {
            finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityReadingBinding.inflate(layoutInflater)
        setContentView(binding.root)

        // Input filter: max 2 decimals
        binding.txtPresRdg.filters = arrayOf(
            InputFilter { source: CharSequence, start: Int, end: Int,
                          dest: CharSequence, dstart: Int, dend: Int ->
                val newValue = dest.substring(0, dstart) + source + dest.substring(dend)
                if (newValue.isEmpty()) return@InputFilter null
                val regex = Regex("^\\d*(\\.\\d{0,2})?$")
                if (regex.matches(newValue)) null else ""
            }
        )

        setupReaderSpinner()
        setupYearMonthSpinners()

        binding.txtPresRdg.addTextChangedListener(object : TextWatcher {
            override fun afterTextChanged(s: Editable?) { computeConsumption() }
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
        })

        binding.txtPrevRdg.addTextChangedListener(object : TextWatcher {
            override fun afterTextChanged(s: Editable?) { computeConsumption() }
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
        })

        binding.btnSaveReading.text = "Next"
        // Disabled until loadLatestReading() resolves. The "Fetching previous
        // reading…" row sitting under the Prev Reading field is the visual
        // partner to this gate.
        binding.btnSaveReading.isEnabled = false
        binding.btnSaveReading.setOnClickListener { onNextClicked() }

        binding.btnCancelReading.setOnClickListener { finish() }

        val json = intent.getStringExtra("row_json")
        if (!json.isNullOrEmpty()) {
            try {
                currentRow = Gson().fromJson(json, SheetRow::class.java)
                accountNo = currentRow.AccountNo ?: ""
                // Gate BEFORE binding/loading so the user sees the dialog
                // immediately without watching the form populate first.
                if (gateByAccountCategory(currentRow)) return
                bindCustomer(currentRow)
                loadLatestReading()
            } catch (e: Exception) {
                Log.e(TAG, "Invalid customer data in intent", e)
                Toast.makeText(this, "Invalid customer data", Toast.LENGTH_SHORT).show()
                finish()
                return
            }
            return
        }

        val incomingMeter = intent.getStringExtra("METER_NO")
        if (!incomingMeter.isNullOrBlank()) {
            Toast.makeText(this, "Scanned: $incomingMeter", Toast.LENGTH_SHORT).show()
            Log.d(TAG, "Scanned METER_NO raw: '$incomingMeter'")

            val normalized = incomingMeter.trim()
                .replace("\\s".toRegex(), "")
                .replace("[^0-9]".toRegex(), "")
            if (normalized.isBlank()) {
                Toast.makeText(this, "Invalid meter scanned", Toast.LENGTH_LONG).show()
                finish()
                return
            }

            lifecycleScope.launch {
                try {
                    val found: SheetRow? = withContext(Dispatchers.IO) {
                        repo.getRowByMeterNo(normalized)
                            ?: customerCache.getCachedCustomerByMeterNo(normalized)
                    }

                    if (found == null) {
                        Toast.makeText(
                            this@ReadingActivity,
                            "No customer found for meter $normalized. Refresh customers when online.",
                            Toast.LENGTH_LONG
                        ).show()
                        finish()
                        return@launch
                    }

                    currentRow = found
                    accountNo = currentRow.AccountNo ?: ""
                    if (gateByAccountCategory(currentRow)) return@launch
                    bindCustomer(currentRow)
                    loadLatestReading()
                } catch (e: Exception) {
                    Log.e(TAG, "Failed looking up customer by meter", e)
                    Toast.makeText(
                        this@ReadingActivity,
                        "Failed looking up customer",
                        Toast.LENGTH_LONG
                    ).show()
                    finish()
                }
            }
            return
        }

        Toast.makeText(this, "Missing customer data", Toast.LENGTH_SHORT).show()
        finish()
    }

    // Build formatted customer from SheetRow
    private fun formatCustomer(r: SheetRow): String {
        val last = (r.LastName ?: "").trim().uppercase()
        val first = (r.FirstName ?: "").trim().uppercase()
        val miRaw = (r.MiddleInitial ?: "").trim().uppercase()
        val suffix = (r.Suffix ?: "").trim().uppercase()
        val mi = if (miRaw.isNotEmpty()) miRaw.substring(0, 1) else ""

        val sb = StringBuilder()
        if (last.isNotEmpty()) sb.append(last)
        if (first.isNotEmpty()) sb.append(", ").append(first)
        if (mi.isNotEmpty()) sb.append(" ").append(mi).append(".")
        if (suffix.isNotEmpty()) sb.append(" ").append(suffix)
        val out = sb.toString().trim()
        return if (out.isNotEmpty()) out else (r.Customer ?: "").uppercase()
    }

    private fun bindCustomer(r: SheetRow) {
        Log.d(TAG, "bindCustomer() row => Customer='${r.Customer}' FirstName='${r.FirstName}' LastName='${r.LastName}' AccountNo='${r.AccountNo}'")

        val displayName = formatCustomer(r)
        binding.txtCustomer.setText(displayName)

        binding.txtAccount.setText(r.AccountNo ?: "")
        binding.txtAddress.setText(r.Address ?: "")
        binding.txtMeter.setText(r.MeterNo ?: "")

        val typeVal = extractTypeFromRow(r)
        try {
            binding.txtType.setText(typeVal)
        } catch (e: Exception) {
            Log.d(TAG, "txtType not present in layout; skipping")
        }
    }

    private fun setupReaderSpinner() {
        val session = SessionManager(this)
        val sessionNameRaw = session.getFullName()
        val sessionRole = session.getRole().trim().uppercase()

        val sessionName = sessionNameRaw.trim()

        val original = resources.getStringArray(R.array.meter_readers).toMutableList()
        val placeholder = "Select meter reader"

        // Ensure placeholder is at index 0
        if (original.isEmpty() || original.first() != placeholder) {
            original.add(0, placeholder)
        } else {
            // if placeholder already exists but not at index 0, make it 0
            if (original.indexOf(placeholder) != 0) {
                original.remove(placeholder)
                original.add(0, placeholder)
            }
        }

        // If logged-in name exists but not in list, insert it after placeholder
        if (sessionName.isNotBlank()) {
            val exists = original.any { it.trim().equals(sessionName, ignoreCase = true) }
            if (!exists) original.add(1, sessionName)
        }

        val adapter = object : ArrayAdapter<String>(this, android.R.layout.simple_spinner_item, original) {
            override fun isEnabled(position: Int): Boolean {
                return position != 0
            }

            override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View {
                val v = super.getDropDownView(position, convertView, parent)
                try {
                    val tv = v as TextView
                    tv.isEnabled = position != 0
                    tv.setTextColor(if (position == 0) Color.GRAY else tv.currentTextColor)
                } catch (_: Exception) { }
                return v
            }

            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val v = super.getView(position, convertView, parent)
                try {
                    val tv = v as TextView
                    tv.setTextColor(if (position == 0) Color.GRAY else tv.currentTextColor)
                } catch (_: Exception) { }
                return v
            }
        }

        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.spnReader.adapter = adapter

        // Auto-select logged-in name if available
        if (sessionName.isNotBlank()) {
            val idx = original.indexOfFirst { it.trim().equals(sessionName, ignoreCase = true) }
            if (idx >= 0) binding.spnReader.setSelection(idx) else binding.spnReader.setSelection(0)
        } else {
            binding.spnReader.setSelection(0)
        }

        // Lock for field users; Admin stays editable for control/testing.
        val lockForRole = (sessionRole == "BILLER" || sessionRole == "METER_READER" || sessionRole == "METER READER")
        if (lockForRole && sessionName.isNotBlank()) {
            binding.spnReader.isEnabled = false
            binding.spnReader.isClickable = false
            binding.spnReader.alpha = 0.85f
        } else {
            binding.spnReader.isEnabled = true
            binding.spnReader.isClickable = true
            binding.spnReader.alpha = 1f
        }

        Log.d(TAG, "setupReaderSpinner sessionName='$sessionName' role='$sessionRole' lock=$lockForRole")
    }

    private fun setupYearMonthSpinners() {
        val startYear = 2024
        val endYear = startYear + 50
        val years = (startYear..endYear).map { it.toString() }

        val yearAdapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_item,
            years
        )
        yearAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.spnYear.adapter = yearAdapter

        val monthAdapter = ArrayAdapter.createFromResource(
            this,
            R.array.months_mm,
            android.R.layout.simple_spinner_item
        )
        monthAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.spnMonth.adapter = monthAdapter

        // Resolve the initial billing month with this precedence:
        //   1. Last selection persisted to SharedPreferences — readers usually
        //      process the same billing month across many customers in a
        //      session, so remembering avoids them re-picking every time.
        //   2. Previous calendar month — the meter is read at the start of a
        //      new month for the consumption that happened in the prior one
        //      (e.g. reading on June 1 → bill covers May). Defaulting to the
        //      current month forced the user to manually correct on every
        //      first-of-month read.
        val (initialYear, initialMonthIdx) = resolveInitialBillingMonth(startYear, endYear)
        val initialYearIndex = years.indexOf(initialYear.toString()).coerceAtLeast(0)

        binding.spnYear.setSelection(initialYearIndex)
        binding.spnMonth.setSelection(initialMonthIdx.coerceIn(0, 11))

        val monthTwoDigit = String.format(Locale.getDefault(), "%02d", initialMonthIdx + 1)
        binding.txtBillingMonth.setText("$initialYear-$monthTwoDigit")

        // Keep txtBillingMonth + the persisted preference in sync as the user
        // changes either spinner. saveReading reads txtBillingMonth verbatim,
        // so this guarantees the value forwarded to BillingActivity always
        // matches what's visible on screen.
        val sync = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                syncBillingMonthFromSpinners()
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
        binding.spnYear.onItemSelectedListener = sync
        binding.spnMonth.onItemSelectedListener = sync
    }

    /**
     * Read saved selection from SharedPreferences and validate it's within
     * the year range. Falls back to the previous calendar month when no
     * saved value exists or the saved value is out of range.
     */
    private fun resolveInitialBillingMonth(startYear: Int, endYear: Int): Pair<Int, Int> {
        val prefs = getSharedPreferences(READING_PREFS, Context.MODE_PRIVATE)
        val saved = prefs.getString(KEY_LAST_BILLING_MONTH, null)
        if (saved != null && saved.matches(Regex("^\\d{4}-\\d{2}$"))) {
            val y = saved.substring(0, 4).toIntOrNull()
            val m = saved.substring(5, 7).toIntOrNull()
            if (y != null && m != null && y in startYear..endYear && m in 1..12) {
                return y to (m - 1)
            }
        }
        // Default: previous calendar month.
        val cal = Calendar.getInstance().apply { add(Calendar.MONTH, -1) }
        return cal.get(Calendar.YEAR) to cal.get(Calendar.MONTH)
    }

    /**
     * Mirror the current spinner choice into txtBillingMonth and persist it.
     * Called from both spinner listeners and just before navigating to
     * BillingActivity so the screen value never drifts from what's saved.
     */
    private fun syncBillingMonthFromSpinners() {
        val yearStr = binding.spnYear.selectedItem?.toString()?.trim().orEmpty()
        val monthIdx = binding.spnMonth.selectedItemPosition
        if (yearStr.isEmpty() || monthIdx < 0) return
        val monthTwo = String.format(Locale.US, "%02d", monthIdx + 1)
        val canonical = "$yearStr-$monthTwo"
        binding.txtBillingMonth.setText(canonical)
        getSharedPreferences(READING_PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_LAST_BILLING_MONTH, canonical)
            .apply()
    }

    private fun computeConsumption() {
        val prev = binding.txtPrevRdg.text.toString().trim().toDoubleOrNull() ?: 0.0
        val pres = binding.txtPresRdg.text.toString().trim().toDoubleOrNull()
        val cons = if (pres != null) pres - prev else null

        binding.txtConsumption.setText(
            if (cons != null) String.format(Locale.getDefault(), "%.2f", cons) else ""
        )
    }

    private fun loadLatestReading() {
        if (accountNo.isEmpty()) {
            Log.d(TAG, "loadLatestReading: accountNo is empty, skipping")
            // Nothing to fetch — drop the spinner and unlock Next so the user
            // isn't stuck (the present-reading validator will still catch an
            // empty value on submit).
            binding.prevReadingLoadingRow.visibility = View.GONE
            previousReadingFetched = true
            binding.btnSaveReading.isEnabled = true
            return
        }

        Log.d(TAG, "loadLatestReading: requesting latest reading for AccountNo='$accountNo'")

        // Make sure the loader is visible while we wait (also covers the
        // re-entry path if loadLatestReading is ever called more than once).
        binding.prevReadingLoadingRow.visibility = View.VISIBLE
        previousReadingFetched = false
        binding.btnSaveReading.isEnabled = false

        lifecycleScope.launch {
            try {
                val result = waterBillingRepo.getPreviousReading(accountNo)
                Log.d(TAG, "getPreviousReading for '$accountNo': prevRdg=${result.prevRdg} fromCache=${result.isFromCache}")

                val prevStr = String.format(Locale.getDefault(), "%.2f", result.prevRdg)
                binding.txtPrevRdg.setText(prevStr)
                binding.txtPresRdg.setText("")
                binding.txtConsumption.setText("")

                if (result.isFromCache) {
                    Toast.makeText(
                        this@ReadingActivity,
                        "Offline — showing cached previous reading",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } catch (e: Exception) {
                Log.e(TAG, "loadLatestReading failed", e)
                Toast.makeText(
                    this@ReadingActivity,
                    "Couldn't fetch previous reading: ${e.message ?: "unknown error"}",
                    Toast.LENGTH_LONG
                ).show()
            } finally {
                binding.prevReadingLoadingRow.visibility = View.GONE
                previousReadingFetched = true
                binding.btnSaveReading.isEnabled = true
            }
        }
    }

    private fun extractTypeFromRow(row: SheetRow): String {
        try {
            val cls = row.javaClass

            try {
                val f = cls.getDeclaredField("Type")
                f.isAccessible = true
                return (f.get(row) as? String)?.trim() ?: ""
            } catch (_: NoSuchFieldException) { }

            try {
                val f2 = cls.getDeclaredField("type")
                f2.isAccessible = true
                return (f2.get(row) as? String)?.trim() ?: ""
            } catch (_: NoSuchFieldException) { }

            try {
                val m = cls.getMethod("getType")
                val v = m.invoke(row) as? String
                if (!v.isNullOrBlank()) return v.trim()
            } catch (_: NoSuchMethodException) { }

            try {
                val m2 = cls.getMethod("gettype")
                val v2 = m2.invoke(row) as? String
                if (!v2.isNullOrBlank()) return v2.trim()
            } catch (_: NoSuchMethodException) { }
        } catch (e: Exception) {
        }

        return ""
    }

    private fun onNextClicked() {
        // Belt-and-suspenders: the button is disabled during fetch, but if
        // somehow the click gets through (race / theme override), block here.
        if (!previousReadingFetched) {
            Toast.makeText(
                this,
                "Still fetching the previous reading — please wait.",
                Toast.LENGTH_SHORT
            ).show()
            return
        }

        val session = SessionManager(this)
        val sessionName = session.getFullName().trim()

        val selectedReader = try { binding.spnReader.selectedItem?.toString()?.trim().orEmpty() } catch (_: Exception) { "" }
        val finalReader = if (sessionName.isNotBlank()) sessionName else selectedReader

        // Only enforce selection when there is no session name
        if (finalReader.isBlank() || finalReader.equals("Select meter reader", ignoreCase = true)) {
            Toast.makeText(this, "Please select meter reader", Toast.LENGTH_SHORT).show()
            binding.spnReader.requestFocus()
            return
        }

        val presText = binding.txtPresRdg.text.toString().trim()
        if (presText.isEmpty()) {
            Toast.makeText(this, "Enter present reading", Toast.LENGTH_SHORT).show()
            binding.txtPresRdg.requestFocus()
            return
        }

        val presVal = presText.toDoubleOrNull()
        if (presVal == null) {
            Toast.makeText(this, "Present reading must be a number", Toast.LENGTH_SHORT).show()
            binding.txtPresRdg.requestFocus()
            return
        }

        val prevVal = binding.txtPrevRdg.text.toString().trim().toDoubleOrNull() ?: 0.0

        if (presVal < prevVal) {
            Toast.makeText(this, "Present reading cannot be lower than previous reading.", Toast.LENGTH_SHORT).show()
            binding.txtPresRdg.requestFocus()
            return
        }

        val year = binding.spnYear.selectedItem?.toString()?.trim().orEmpty()
        if (year.isEmpty()) {
            Toast.makeText(this, "Select billing year and month", Toast.LENGTH_SHORT).show()
            return
        }
        // The months_mm array contains display names ("January"…), not numbers,
        // so we go by spinner position (0=January … 11=December). syncBillingMonthFromSpinners
        // both validates the selection and writes the canonical "YYYY-MM"
        // into txtBillingMonth + the persisted preference.
        if (binding.spnMonth.selectedItemPosition < 0) {
            Toast.makeText(this, "Select billing month", Toast.LENGTH_SHORT).show()
            return
        }
        syncBillingMonthFromSpinners()

        goToBilling(prevVal, presVal, finalReader)
    }

    private fun goToBilling(prevVal: Double, presVal: Double, finalReader: String) {
        if (!::currentRow.isInitialized) {
            Toast.makeText(this, "Missing customer data", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        val billingMonth = binding.txtBillingMonth.text.toString().trim()
        val type = try { binding.txtType.text.toString().trim() } catch (e: Exception) { extractTypeFromRow(currentRow) }

        val customerNameForIntent = formatCustomer(currentRow).ifEmpty { currentRow.Customer ?: "" }

        val intent = Intent(this, BillingActivity::class.java).apply {
            putExtra("ACCOUNT_NO", currentRow.AccountNo ?: "")
            putExtra("METER_NO", currentRow.MeterNo ?: "")
            putExtra("CUSTOMER_NAME", customerNameForIntent)
            putExtra("ADDRESS", currentRow.Address ?: "")
            putExtra("PREV_READING", prevVal)
            putExtra("CURR_READING", presVal)

            putExtra("BILLING_MONTH", billingMonth)
            putExtra("TYPE", type)
            putExtra("READER", finalReader) // ✅ logged-in user if available
        }
        startActivity(intent)
        finish()
    }

    companion object {
        private const val READING_PREFS = "jehii_reading_prefs"
        private const val KEY_LAST_BILLING_MONTH = "last_billing_month"
    }

}
