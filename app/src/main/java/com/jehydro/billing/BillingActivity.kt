package com.jehydro.billing

import android.app.AlertDialog
import android.app.DatePickerDialog
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.card.MaterialCardView
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.*
import androidx.lifecycle.lifecycleScope
import com.google.gson.Gson
import com.jehydro.billing.net.Repository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import android.util.Log

class BillingActivity : BaseActivity() {

    private lateinit var txtBillingCustomer: TextView
    private lateinit var txtBillingAccount: TextView
    private lateinit var txtBillingMeter: TextView
    private lateinit var txtMeterReader: TextView   // new read-only field for Meter Reader

    // Now non-editable displays
    private lateinit var txtBillingMonth: TextView
    private lateinit var txtType: TextView

    // PERIOD from/to UI (date pickers)
    private lateinit var txtPeriodFrom: TextView
    private lateinit var txtPeriodTo: TextView

    // computed dates
    private lateinit var txtDueDate: TextView
    private lateinit var txtDisconnectDate: TextView

    // NON-editable readings (from ReadingActivity)
    private lateinit var etPrevReading: EditText
    private lateinit var etCurrReading: EditText
    private lateinit var txtConsumption: TextView
    private lateinit var txtAmount: TextView

    // *** ADJUSTMENTS: now TextViews populated from sheet (no manual input) ***
    private lateinit var etArrears: TextView
    private lateinit var etSurcharges: TextView
    private lateinit var etInstallment: TextView
    private lateinit var etAdvances: TextView
    private lateinit var etDiscounts: TextView

    // Total
    private lateinit var txtTotalAmount: TextView

    // Loading-state row that sits under the ADJUSTMENTS header while we're
    // fetching the server's computed values. Visible until loadAdjustments()
    // either succeeds (re-enables Next) or fails (shows error dialog).
    private lateinit var adjustmentsLoadingRow: LinearLayout
    private lateinit var adjustmentsLoadingText: TextView

    // Per-source breakdown of arrears (under the Arrears row in Adjustments)
    private lateinit var arrearsItemsList: LinearLayout

    // Per-source breakdown of surcharges (under the Surcharges row)
    private lateinit var surchargeItemsList: LinearLayout

    // Per-source breakdown of advance credits (under the Advances row)
    private lateinit var advancesItemsList: LinearLayout

    // Installment items list (under the Installment row in Adjustments)
    private lateinit var installmentItemsList: LinearLayout

    // Remaining Obligations card (future installment balance + reference payables)
    private lateinit var cardOtherPayables: MaterialCardView
    private lateinit var lblFutureInstallments: TextView
    private lateinit var futureBalancesList: LinearLayout
    private lateinit var lblReferencePayables: TextView
    private lateinit var otherPayablesList: LinearLayout
    private lateinit var txtOtherPayablesTotal: TextView

    // Overall outstanding (water + remaining obligations)
    private lateinit var cardOverallOutstanding: MaterialCardView
    private lateinit var txtOverallOutstanding: TextView

    // In-memory copies forwarded to SOA preview
    private var installmentBreakdown: List<Map<String, Any?>> = emptyList()
    private var referencePayables: List<Map<String, Any?>> = emptyList()
    private var arrearsBreakdown: List<Map<String, Any?>> = emptyList()
    private var surchargeBreakdown: List<Map<String, Any?>> = emptyList()
    private var advancesBreakdown: List<Map<String, Any?>> = emptyList()
    // Raw (uncapped) advances breakdown straight from the server. Kept so
    // recalcTotals() can re-derive the capped per-item view whenever the
    // bill gross changes (readings edited, adjustments reloaded, etc.).
    private var rawAdvancesBreakdown: List<Map<String, Any?>> = emptyList()
    private var installmentDueThisMonth: Double = 0.0
    private var futurePayablesBalance: Double = 0.0
    private var referencePayablesBalance: Double = 0.0

    // Parsed adjustment values — kept separately from the TextView strings so
    // recalcTotals() and the SOA hand-off don't have to round-trip through the
    // currency-formatted display strings (which carry suffixes like "(est.)").
    private var estimatedArrearsValue: Double = 0.0
    private var surchargesValue: Double = 0.0
    private var installmentValue: Double = 0.0
    private var advancesValue: Double = 0.0
    // Manual discount carried over from the latest unpaid bill row. The server
    // adds the active monthly promo (if any) on top at save time, so this field
    // is sent verbatim to addBill — never include `promoDiscountValue` in it
    // or the promo would be double-counted.
    private var discountsValue: Double = 0.0
    // Active admin promo for the new bill's BillingMonth (or null when none /
    // customer ineligible). The server marks it null when the customer's
    // status doesn't match the promo's EligibleStatus, so the activity can
    // apply it unconditionally when non-null.
    private var activePromo: Map<String, Any?>? = null
    // Locally-computed promo discount for the on-screen preview and the SOA
    // print. Recomputed by recalcTotals() whenever readings change so the
    // total tracks live edits. NOT sent to the server — see comment on
    // discountsValue above.
    private var promoDiscountValue: Double = 0.0

    private val gson by lazy { Gson() }

    // Buttons
    private lateinit var btnSave: Button
    private lateinit var btnCancelBilling: Button

    private val RATE_PER_CUBIC = AppConfig.RATE_PER_CUBIC

    private var accountNo: String = ""
    private var meterNo: String = ""
    private var customerName: String = ""
    private var address: String = ""

    private var prevReadingExtra: Double? = null
    private var currReadingExtra: Double? = null

    // optional passed values
    private var billingMonthExtra: String? = null
    private var typeExtra: String? = null
    private var readerExtra: String? = null

    // period date storage as Calendar (we keep them defaulted but track whether user selected)
    private var periodFromCal: Calendar = Calendar.getInstance()
    private var periodToCal: Calendar = Calendar.getInstance()

    // flags to indicate whether user explicitly selected a period (so we show hint if not)
    private var periodFromSelected: Boolean = false
    private var periodToSelected: Boolean = false

    // Repository for fetching adjustments; make sure this repo exposes the method used below
    private val repo: Repository by lazy { Repository(AppConfig.BASE_URL) }

    private val TAG = "BillingActivity"

    private var surchargeWaived: String = "NO"

    companion object {
        private const val PREFS_NAME = "jehii_billing_prefs"
        private const val KEY_PERIOD_FROM_MS = "period_from_ms"
        private const val KEY_PERIOD_TO_MS = "period_to_ms"
        private const val KEY_PERIOD_FROM_SELECTED = "period_from_selected"
        private const val KEY_PERIOD_TO_SELECTED = "period_to_selected"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_billing)

        bindViews()
        readIntentExtras()

        // load persisted period selection (if any) BEFORE setup so UI is initialized with saved values
        loadPeriodSelectionFromPrefs()

        setupUi()
        initReadings()

        // load adjustment values from sheet, then recalc totals
        loadAdjustments()

        // recalcTotals() will be called after loadAdjustments completes
    }

    /**
     * Cascade-finish after a print: SoaPreviewActivity sets a process-wide
     * flag right before finishing, and every activity above the customer
     * list collapses itself in onResume. Skips re-running loadAdjustments
     * for the discarded screen.
     */
    override fun onResume() {
        super.onResume()
        if (SoaPreviewActivity.returnToCustomerListAfterPrint) {
            finish()
        }
    }

    private fun bindViews() {
        txtBillingCustomer = findViewById(R.id.txtBillingCustomer)
        txtBillingAccount = findViewById(R.id.txtBillingAccount)
        txtBillingMeter = findViewById(R.id.txtBillingMeter)
        txtMeterReader = findViewById(R.id.txtMeterReader)  // new

        txtType = findViewById(R.id.txtType)
        txtBillingMonth = findViewById(R.id.txtBillingMonth)

        // period pickers
        txtPeriodFrom = findViewById(R.id.txtPeriodFrom)
        txtPeriodTo = findViewById(R.id.txtPeriodTo)
        txtDueDate = findViewById(R.id.txtDueDate)
        txtDisconnectDate = findViewById(R.id.txtDisconnectDate)

        etPrevReading = findViewById(R.id.etPrevReading)
        etCurrReading = findViewById(R.id.etCurrReading)
        txtConsumption = findViewById(R.id.txtConsumption)
        txtAmount = findViewById(R.id.txtAmount)

        // THESE WERE EditTexts before — now TextViews (non-editable)
        etArrears = findViewById(R.id.etArrears)
        etSurcharges = findViewById(R.id.etSurcharges)
        etInstallment = findViewById(R.id.etInstallment)
        etAdvances = findViewById(R.id.etAdvances)
        etDiscounts = findViewById(R.id.etDiscounts)

        txtTotalAmount = findViewById(R.id.txtTotalAmount)

        adjustmentsLoadingRow = findViewById(R.id.adjustmentsLoadingRow)
        adjustmentsLoadingText = findViewById(R.id.adjustmentsLoadingText)
        arrearsItemsList = findViewById(R.id.arrearsItemsList)
        surchargeItemsList = findViewById(R.id.surchargeItemsList)
        advancesItemsList = findViewById(R.id.advancesItemsList)
        installmentItemsList = findViewById(R.id.installmentItemsList)
        cardOtherPayables = findViewById(R.id.cardOtherPayables)
        lblFutureInstallments = findViewById(R.id.lblFutureInstallments)
        futureBalancesList = findViewById(R.id.futureBalancesList)
        lblReferencePayables = findViewById(R.id.lblReferencePayables)
        otherPayablesList = findViewById(R.id.otherPayablesList)
        txtOtherPayablesTotal = findViewById(R.id.txtOtherPayablesTotal)
        cardOverallOutstanding = findViewById(R.id.cardOverallOutstanding)
        txtOverallOutstanding = findViewById(R.id.txtOverallOutstanding)

        btnSave = findViewById(R.id.btnSave)
        btnCancelBilling = findViewById(R.id.btnCancelBilling)
    }

    private fun readIntentExtras() {
        accountNo = intent.getStringExtra("ACCOUNT_NO") ?: ""
        meterNo = intent.getStringExtra("METER_NO") ?: ""
        customerName = intent.getStringExtra("CUSTOMER_NAME") ?: ""
        address = intent.getStringExtra("ADDRESS") ?: ""

        billingMonthExtra =
            intent.getStringExtra("BILLING_MONTH") // expected YYYY-MM or friendly text
        typeExtra = intent.getStringExtra("TYPE") // expected like "RES" etc.
        readerExtra = intent.getStringExtra("READER") // Meter Reader from ReadingActivity if passed

        val prev = intent.getDoubleExtra("PREV_READING", Double.NaN)
        val curr = intent.getDoubleExtra("CURR_READING", Double.NaN)
        prevReadingExtra = if (prev.isNaN()) null else prev
        currReadingExtra = if (curr.isNaN()) null else curr
    }

    private fun setupUi() {
        // Format customer nicely: LAST, FIRST M. SUFFIX
        val formattedCustomer = formatCustomerFromRaw(customerName)
        txtBillingCustomer.text = "Customer : $formattedCustomer"
        txtBillingAccount.text = "Account No.: $accountNo"
        txtBillingMeter.text = "Meter No.: $meterNo"

        // show meter reader (non-editable). prefer passed in readerExtra
        txtMeterReader.text = "Meter Reader: ${readerExtra ?: ""}"

        // Type: read-only display (fallback to RES if missing)
        val typeDisplay = when {
            !typeExtra.isNullOrBlank() -> typeExtra!!
            else -> "RES"
        }
        txtType.text = "Type: $typeDisplay"

        // ---------- UPDATED BLOCK ----------
        // Compute derived canonical & display (this respects periodToSelected / periodFromSelected)
        val (derivedCanonical, derivedDisplay) = deriveBillingMonthCanonicalAndDisplay()

        // If user has explicitly selected periodTo, prefer that derived display.
        // Otherwise prefer billingMonthExtra if present; else use derivedDisplay (current month)
        val rawBilling = when {
            periodToSelected -> derivedDisplay
            !billingMonthExtra.isNullOrBlank() -> billingMonthExtra!!
            else -> derivedDisplay
        }

        val billingMonthDisplay = convertBillingMonthDisplay(rawBilling)
        txtBillingMonth.text = "Billing Month: ${billingMonthDisplay.uppercase(Locale.getDefault())}"
        // ---------- END UPDATED BLOCK ----------

        // Period defaults (internal) — show hint until user selects
        if (!periodFromSelected) {
            periodFromCal = (Calendar.getInstance()).apply { add(Calendar.DAY_OF_MONTH, -31) }
        }
        if (!periodToSelected) {
            periodToCal = Calendar.getInstance()
        }
        updatePeriodTextsAndDerivedDates()

        txtPeriodFrom.setOnClickListener {
            showDatePicker(periodFromCal) { newCal ->
                periodFromCal = newCal
                periodFromSelected = true
                updatePeriodTextsAndDerivedDates()
                savePeriodSelectionToPrefs()
            }
        }
        txtPeriodTo.setOnClickListener {
            showDatePicker(periodToCal) { newCal ->
                periodToCal = newCal
                periodToSelected = true
                updatePeriodTextsAndDerivedDates()
                savePeriodSelectionToPrefs()
            }
        }

        etPrevReading.isEnabled = false
        etCurrReading.isEnabled = false

        // Removed text watchers — adjustments come from sheet now (not user-editable)

        btnSave.text = "Next"
        // Disabled until loadAdjustments() either succeeds (re-enables it) or
        // fails loudly (keeps it disabled and shows a dialog). Prevents the
        // reader from submitting a bill with zeroed-out adjustments before the
        // server response has arrived.
        btnSave.isEnabled = false
        btnSave.setOnClickListener { onNextClicked() }

        btnCancelBilling.setOnClickListener {
            val intent = Intent(this@BillingActivity, ReadingActivity::class.java).apply {
                putExtra("METER_NO", meterNo)
            }
            startActivity(intent)
            finish()
        }
    }

    /**
     * Helper: derive canonical billing month (yyyy-MM) and a display string (MMMM yyyy)
     * Preference order:
     *  1) billingMonthExtra if it already looks like yyyy-MM
     *  2) derive from selected PERIOD_TO (MM/dd/yyyy) -> prefer end date month
     *  3) derive from PERIOD_FROM if periodTo not selected
     *  4) fallback to current month
     */
    private fun deriveBillingMonthCanonicalAndDisplay(): Pair<String, String> {
        // 1) if billingMonthExtra is canonical (yyyy-MM) use it
        billingMonthExtra?.trim()?.let { raw ->
            val canonicalRegex = Regex("^\\d{4}-\\d{2}\$")
            if (canonicalRegex.matches(raw)) {
                val monthIdx = raw.substring(5, 7).toIntOrNull()?.minus(1) ?: -1
                if (monthIdx in 0..11) {
                    val cal = Calendar.getInstance()
                    cal.set(Calendar.MONTH, monthIdx)
                    val monthName = cal.getDisplayName(Calendar.MONTH, Calendar.LONG, Locale.getDefault())
                        ?: raw.substring(5, 7)
                    return Pair(raw, "$monthName ${raw.substring(0, 4)}")
                }
            }
        }

        // 2) If user selected a period-to, derive month from that date (use the period end month)
        if (periodToSelected) {
            try {
                val sdf = SimpleDateFormat("MM/dd/yyyy", Locale.getDefault())
                val d = sdf.parse(txtPeriodTo.text.toString())
                if (d != null) {
                    val cal = Calendar.getInstance().apply { time = d }
                    val year = cal.get(Calendar.YEAR)
                    val month = cal.get(Calendar.MONTH) + 1 // Calendar.MONTH is 0-based
                    val canonical = String.format(Locale.getDefault(), "%04d-%02d", year, month)
                    val display = SimpleDateFormat("MMMM yyyy", Locale.getDefault()).format(d)
                    return Pair(canonical, display)
                }
            } catch (_: Exception) {
                // ignore and fall back
            }
        }

        // 3) If periodTo not selected but periodFrom is selected, derive from periodFrom (fallback)
        if (periodFromSelected) {
            try {
                val sdf = SimpleDateFormat("MM/dd/yyyy", Locale.getDefault())
                val d = sdf.parse(txtPeriodFrom.text.toString())
                if (d != null) {
                    val cal = Calendar.getInstance().apply { time = d }
                    val year = cal.get(Calendar.YEAR)
                    val month = cal.get(Calendar.MONTH) + 1 // Calendar.MONTH is 0-based
                    val canonical = String.format(Locale.getDefault(), "%04d-%02d", year, month)
                    val display = SimpleDateFormat("MMMM yyyy", Locale.getDefault()).format(d)
                    return Pair(canonical, display)
                }
            } catch (_: Exception) {
                // ignore and fall back
            }
        }

        // 4) fallback to current month
        val now = Calendar.getInstance()
        val canonical = String.format(
            Locale.getDefault(),
            "%04d-%02d",
            now.get(Calendar.YEAR),
            now.get(Calendar.MONTH) + 1
        )
        val display = SimpleDateFormat("MMMM yyyy", Locale.getDefault()).format(now.time)
        return Pair(canonical, display)
    }

    /**
     * Convert various billing-month inputs into "MONTH YEAR" (uppercase).
     * Handles:
     *  - "2025-NOVEMBER" => "NOVEMBER 2025"
     *  - "2025-11"       => "NOVEMBER 2025"
     *  - "November 2025" => "NOVEMBER 2025"
     *  - "2025-11-01"    => "NOVEMBER 2025" (will parse date)
     */
    private fun convertBillingMonthDisplay(input: String): String {
        val raw = input.trim()
        if (raw.isEmpty()) return raw

        // Case: "YYYY-MONTHNAME" (e.g. 2025-NOVEMBER)
        val yMonthName = Regex("""^(\d{4})-([A-Za-z]+)$""").find(raw)
        if (yMonthName != null) {
            val year = yMonthName.groupValues[1]
            val monthName = yMonthName.groupValues[2]
            return "${monthName.uppercase(Locale.getDefault())} $year"
        }

        // Case: "YYYY-MM" (numeric month)
        val yMonthNum = Regex("""^(\d{4})-(\d{2})$""").find(raw)
        if (yMonthNum != null) {
            val year = yMonthNum.groupValues[1]
            val monthNum = yMonthNum.groupValues[2].toIntOrNull() ?: return raw.uppercase()
            val cal = Calendar.getInstance()
            cal.set(Calendar.MONTH, (monthNum - 1).coerceIn(0,11))
            val monthName = cal.getDisplayName(Calendar.MONTH, Calendar.LONG, Locale.getDefault()) ?: monthNum.toString()
            return "${monthName.uppercase(Locale.getDefault())} $year"
        }

        // Case: "MMMM yyyy" or "MonthName yyyy" -> normalize
        val monthYearRegex = Regex("""^([A-Za-z]+)\s+(\d{4})$""")
        val myMatch = monthYearRegex.find(raw)
        if (myMatch != null) {
            val month = myMatch.groupValues[1]
            val year = myMatch.groupValues[2]
            return "${month.uppercase(Locale.getDefault())} $year"
        }

        // Try to parse as date with common formats and return month+year
        val candidates = listOf("yyyy-MM-dd", "yyyy/MM/dd", "yyyy-MM", "MM/dd/yyyy", "M/d/yyyy", "dd/MM/yyyy", "d/M/yyyy")
        for (fmt in candidates) {
            try {
                val sdf = SimpleDateFormat(fmt, Locale.getDefault())
                sdf.isLenient = false
                val d = sdf.parse(raw)
                if (d != null) {
                    val out = SimpleDateFormat("MMMM yyyy", Locale.getDefault())
                    return out.format(d).uppercase(Locale.getDefault())
                }
            } catch (_: Exception) { }
        }

        // Fallback: uppercase raw
        return raw.uppercase(Locale.getDefault())
    }

    /**
     * Toggle the Adjustments loading state. While true:
     *   - the spinner + "Loading adjustments…" row is visible
     *   - every adjustment value field shows "—" (so a stale ₱0.00 from a
     *     prior bill never visually leaks through)
     *   - the Next button stays disabled
     * Hidden once loadAdjustments completes (success path re-enables Next;
     * error path leaves it disabled and surfaces a dialog).
     */
    private fun setAdjustmentsLoading(loading: Boolean) {
        adjustmentsLoadingRow.visibility = if (loading) View.VISIBLE else View.GONE
        if (loading) {
            etArrears.text = "—"
            etSurcharges.text = "—"
            etInstallment.text = "—"
            etAdvances.text = "—"
            etDiscounts.text = "—"
            txtTotalAmount.text = "—"
            // Hide any prior-bill breakdown panels that might still be
            // populated from a previous load.
            arrearsItemsList.visibility = View.GONE
            surchargeItemsList.visibility = View.GONE
            advancesItemsList.visibility = View.GONE
            installmentItemsList.visibility = View.GONE
            btnSave.isEnabled = false
        }
    }

    private fun loadAdjustments() {
        setAdjustmentsLoading(true)
        // Send NewBillingMonth so the server returns the promo for the month
        // we're actually about to bill (matches what handleAddBill will look
        // up on save). Falls back to the current calendar month on the server
        // when blank, but passing it explicitly avoids edge-case mismatches
        // when the user has selected a future cutoff period.
        val (canonicalForAdjustments, _) = deriveBillingMonthCanonicalAndDisplay()
        lifecycleScope.launch {
            try {
                val adjustments: Map<String, Any?>? = withContext(Dispatchers.IO) {
                    try {
                        repo.getAdjustmentsForAccount(accountNo, canonicalForAdjustments)
                    } catch (e: Throwable) {
                        null
                    }
                }

                if (adjustments == null) {
                    showAdjustmentsErrorAndDisableSave(
                        "Cannot load adjustments — no network response.\n" +
                        "Retry once the device is online."
                    )
                    return@launch
                }

                // Acceptance criterion #5: if the server does not return
                // installmentDueThisMonth at all (legacy deploy), refuse to
                // build the bill. Silently substituting the legacy
                // `installment` field is what caused the double-charging
                // incident this contract was designed to prevent.
                val installmentFieldPresent =
                    (adjustments["installmentDueThisMonthPresent"] as? Boolean) == true
                if (!installmentFieldPresent) {
                    showAdjustmentsErrorAndDisableSave(
                        "Cannot compute bill — server response is missing " +
                        "installmentDueThisMonth. The server may be on an older " +
                        "deploy. Ask the admin to update before billing this account."
                    )
                    return@launch
                }

                fun toD(v: Any?): Double = (v as? Double)
                    ?: (v as? Number)?.toDouble()
                    ?: v?.toString()?.toDoubleOrNull()
                    ?: 0.0

                // Past-due surcharge is server-authoritative now — fall back to
                // the legacy `surcharges` field only when the new one isn't
                // present (legacy server deploy).
                val s    = (adjustments["estimatedSurchargeForNewBill"] as? Number)?.toDouble()
                    ?: adjustments["estimatedSurchargeForNewBill"]?.toString()?.toDoubleOrNull()
                    ?: toD(adjustments["surcharges"])
                val ins  = toD(adjustments["installmentDueThisMonth"])
                // Advances are server-authoritative — pulled from available
                // ADVANCE_PAYMENT credits in CustomerPayables. Fall back to
                // the legacy `advances` field only on a legacy server deploy.
                val adv  = (adjustments["estimatedAdvancesForNewBill"] as? Number)?.toDouble()
                    ?: adjustments["estimatedAdvancesForNewBill"]?.toString()?.toDoubleOrNull()
                    ?: toD(adjustments["advances"])
                val disc = toD(adjustments["discounts"])
                surchargeWaived = adjustments["surchargeWaived"]?.toString()?.trim() ?: "NO"

                // Server-side preview arrears: total computed by the same rule
                // handleAddBill will use at save (latest unpaid Billing row +
                // open ARREARS-type CustomerPayables). The breakdown carries
                // per-source rows for the itemized panel + SOA receipt.
                val estimatedArrears = toD(adjustments["estimatedArrearsForNewBill"])

                @Suppress("UNCHECKED_CAST")
                arrearsBreakdown =
                    (adjustments["arrearsBreakdown"] as? List<Map<String, Any?>>) ?: emptyList()

                @Suppress("UNCHECKED_CAST")
                surchargeBreakdown =
                    (adjustments["surchargeBreakdown"] as? List<Map<String, Any?>>) ?: emptyList()

                @Suppress("UNCHECKED_CAST")
                rawAdvancesBreakdown =
                    (adjustments["advancesBreakdown"] as? List<Map<String, Any?>>) ?: emptyList()
                advancesBreakdown = rawAdvancesBreakdown

                @Suppress("UNCHECKED_CAST")
                installmentBreakdown =
                    (adjustments["installmentBreakdown"] as? List<Map<String, Any?>>) ?: emptyList()
                installmentDueThisMonth = ins

                @Suppress("UNCHECKED_CAST")
                referencePayables =
                    (adjustments["referencePayables"] as? List<Map<String, Any?>>) ?: emptyList()
                referencePayablesBalance = referencePayables.sumOf { toD(it["balance"]) }

                futurePayablesBalance = toD(adjustments["futurePayablesBalance"])

                estimatedArrearsValue = estimatedArrears
                surchargesValue = s
                installmentValue = ins
                advancesValue = adv
                discountsValue = disc

                // Capture the active monthly promo (or null). The server has
                // already filtered to eligible-for-this-customer, so the only
                // remaining question is the peso amount — that's recomputed
                // inside recalcTotals() since it depends on the live
                // CurrentAmount, which changes as readings are entered.
                val rawPromo = adjustments["activePromo"]
                Log.d(TAG, "loadAdjustments: activePromo raw=$rawPromo (class=${rawPromo?.javaClass?.simpleName})")
                @Suppress("UNCHECKED_CAST")
                activePromo = rawPromo as? Map<String, Any?>
                Log.d(TAG, "loadAdjustments: activePromo set to=$activePromo")

                etArrears.text = "₱%.2f".format(estimatedArrears)
                etSurcharges.text = "₱%.2f".format(s)
                etInstallment.text = "₱%.2f".format(ins)
                etAdvances.text = "₱%.2f".format(adv)
                // etDiscounts shows manual + promo combined; recalcTotals
                // refreshes it once the promo discount is computed.
                etDiscounts.text = "₱%.2f".format(disc)

                renderArrearsItems()
                renderSurchargeItems()
                renderAdvancesItems()
                renderInstallmentItems()
                renderRemainingObligations()

                recalcTotals()
                setAdjustmentsLoading(false)
                btnSave.isEnabled = true
            } catch (ex: Exception) {
                Log.e(TAG, "loadAdjustments failed", ex)
                showAdjustmentsErrorAndDisableSave(
                    "Cannot load adjustments: ${ex.message ?: "unknown error"}"
                )
            }
        }
    }

    /**
     * Hard-stop the bill build: blank the fields, hide breakdowns, disable
     * the Save button, and surface a dialog. Reader can cancel back to the
     * Reading screen and retry from there.
     */
    private fun showAdjustmentsErrorAndDisableSave(message: String) {
        // Loading is finished (failed) — drop the spinner and let the error
        // dialog be the focus.
        adjustmentsLoadingRow.visibility = View.GONE
        etArrears.text = "—"
        etSurcharges.text = "—"
        etInstallment.text = "—"
        etAdvances.text = "—"
        etDiscounts.text = "—"
        txtTotalAmount.text = "—"
        installmentBreakdown = emptyList()
        referencePayables = emptyList()
        arrearsBreakdown = emptyList()
        surchargeBreakdown = emptyList()
        advancesBreakdown = emptyList()
        rawAdvancesBreakdown = emptyList()
        installmentDueThisMonth = 0.0
        futurePayablesBalance = 0.0
        referencePayablesBalance = 0.0
        estimatedArrearsValue = 0.0
        surchargesValue = 0.0
        installmentValue = 0.0
        advancesValue = 0.0
        discountsValue = 0.0
        renderArrearsItems()
        renderSurchargeItems()
        renderAdvancesItems()
        renderInstallmentItems()
        renderRemainingObligations()
        btnSave.isEnabled = false
        AlertDialog.Builder(this)
            .setTitle("Bill cannot be computed")
            .setMessage(message)
            .setPositiveButton("OK") { d, _ -> d.dismiss() }
            .setCancelable(false)
            .show()
    }

    /**
     * Show one mini-row per source feeding the new bill's Arrears column.
     * Mirrors renderInstallmentItems() in look and behaviour.
     */
    private fun renderArrearsItems() {
        arrearsItemsList.removeAllViews()
        if (arrearsBreakdown.isEmpty()) {
            arrearsItemsList.visibility = View.GONE
            return
        }
        arrearsItemsList.visibility = View.VISIBLE
        for (item in arrearsBreakdown) {
            val label = item["label"]?.toString()?.takeIf { it.isNotBlank() } ?: "Arrears"
            val balance = (item["balance"] as? Number)?.toDouble()
                ?: item["balance"]?.toString()?.toDoubleOrNull() ?: 0.0
            val source = item["source"]?.toString()?.uppercase().orEmpty()
            val sublabel = when (source) {
                "BILLING_ROW"     -> "previous bill"
                "ARREARS_PAYABLE" -> "migrated"
                else              -> ""
            }
            arrearsItemsList.addView(buildLabeledRow(label, sublabel, balance, dimmed = true))
        }
    }

    /**
     * Show one mini-row per past-due source contributing 10% penalty to the
     * new bill's Surcharges column.
     */
    private fun renderSurchargeItems() {
        surchargeItemsList.removeAllViews()
        if (surchargeBreakdown.isEmpty()) {
            surchargeItemsList.visibility = View.GONE
            return
        }
        surchargeItemsList.visibility = View.VISIBLE
        for (item in surchargeBreakdown) {
            val label = item["label"]?.toString()?.takeIf { it.isNotBlank() } ?: "Surcharge"
            val amount = (item["amount"] as? Number)?.toDouble()
                ?: item["amount"]?.toString()?.toDoubleOrNull() ?: 0.0
            val base = (item["base"] as? Number)?.toDouble()
                ?: item["base"]?.toString()?.toDoubleOrNull() ?: 0.0
            val rate = (item["rate"] as? Number)?.toDouble()
                ?: item["rate"]?.toString()?.toDoubleOrNull() ?: 0.0
            val pct = (rate * 100).toInt()
            // Build the sublabel via concatenation — `%` characters inside a
            // String.format template trip up format parsing if not escaped.
            // Preview-only context; the printed receipt does not show this.
            val sublabel = if (base > 0.0 && pct > 0)
                "$pct% of ₱" + "%.2f".format(base)
            else
                ""
            surchargeItemsList.addView(buildLabeledRow(label, sublabel, amount, dimmed = true))
        }
    }

    /**
     * Show one mini-row per advance-payment credit being consumed against
     * this bill. Bullet style mirrors the arrears/surcharge breakdowns. When
     * the credit was only partially consumed (bill < available credit), the
     * sublabel surfaces how much is carrying over to the next bill.
     */
    private fun renderAdvancesItems() {
        advancesItemsList.removeAllViews()
        if (advancesBreakdown.isEmpty()) {
            advancesItemsList.visibility = View.GONE
            return
        }
        advancesItemsList.visibility = View.VISIBLE
        for (item in advancesBreakdown) {
            val label = item["label"]?.toString()?.takeIf { it.isNotBlank() } ?: "Advance credit"
            val amount = (item["amount"] as? Number)?.toDouble()
                ?: item["amount"]?.toString()?.toDoubleOrNull() ?: 0.0
            val remainingAfter = (item["remainingAfter"] as? Number)?.toDouble()
                ?: item["remainingAfter"]?.toString()?.toDoubleOrNull() ?: 0.0
            val fullyConsumed = (item["fullyConsumed"] as? Boolean)
                ?: item["fullyConsumed"]?.toString()?.toBoolean()
                ?: (remainingAfter <= 0.0)
            val sublabel = if (!fullyConsumed && remainingAfter > 0.0)
                "₱" + "%.2f".format(remainingAfter) + " carries over"
            else
                ""
            advancesItemsList.addView(buildLabeledRow(label, sublabel, amount, dimmed = true))
        }
    }

    /**
     * Show one mini-row per active installment plan immediately below the
     * "Installment (this month)" line in the Adjustments card.
     */
    private fun renderInstallmentItems() {
        installmentItemsList.removeAllViews()
        if (installmentBreakdown.isEmpty()) {
            installmentItemsList.visibility = View.GONE
            return
        }
        installmentItemsList.visibility = View.VISIBLE
        for (item in installmentBreakdown) {
            val label = item["label"]?.toString()?.takeIf { it.isNotBlank() } ?: "Installment"
            val monthlyDue = (item["monthlyDue"] as? Number)?.toDouble()
                ?: item["monthlyDue"]?.toString()?.toDoubleOrNull() ?: 0.0
            val monthsRemaining = (item["monthsRemaining"] as? Number)?.toInt()
                ?: item["monthsRemaining"]?.toString()?.toIntOrNull() ?: 0
            val sublabel = if (monthsRemaining > 0) "$monthsRemaining mo. remaining" else ""
            installmentItemsList.addView(buildLabeledRow(label, sublabel, monthlyDue, dimmed = true))
        }
    }

    /**
     * Show two sub-sections under "Remaining Obligations":
     *  - Future installment balance (per active plan, after this month)
     *  - Reference payables (no payment plan)
     */
    private fun renderRemainingObligations() {
        futureBalancesList.removeAllViews()
        otherPayablesList.removeAllViews()

        val futureItems = installmentBreakdown.filter {
            val bal = (it["balanceAfter"] as? Number)?.toDouble()
                ?: it["balanceAfter"]?.toString()?.toDoubleOrNull() ?: 0.0
            bal > 0.0
        }
        val refItems = referencePayables.filter {
            val bal = (it["balance"] as? Number)?.toDouble()
                ?: it["balance"]?.toString()?.toDoubleOrNull() ?: 0.0
            bal > 0.0
        }

        if (futureItems.isEmpty() && refItems.isEmpty()) {
            cardOtherPayables.visibility = View.GONE
            txtOtherPayablesTotal.text = "₱0.00"
            return
        }

        cardOtherPayables.visibility = View.VISIBLE
        lblFutureInstallments.visibility = if (futureItems.isNotEmpty()) View.VISIBLE else View.GONE
        for (item in futureItems) {
            val label = item["label"]?.toString() ?: "Installment"
            val balance = (item["balanceAfter"] as? Number)?.toDouble()
                ?: item["balanceAfter"]?.toString()?.toDoubleOrNull() ?: 0.0
            val termMonths = (item["termMonths"] as? Number)?.toInt()
                ?: item["termMonths"]?.toString()?.toIntOrNull() ?: 0
            val monthsRemaining = (item["monthsRemaining"] as? Number)?.toInt()
                ?: item["monthsRemaining"]?.toString()?.toIntOrNull() ?: 0
            val sublabel = when {
                termMonths > 0 && monthsRemaining > 0 ->
                    "${monthsRemaining - 1} of $termMonths mo. left after this bill"
                monthsRemaining > 0 -> "${monthsRemaining - 1} mo. left after this bill"
                else -> ""
            }
            futureBalancesList.addView(buildLabeledRow(label, sublabel, balance))
        }

        lblReferencePayables.visibility = if (refItems.isNotEmpty()) View.VISIBLE else View.GONE
        for (item in refItems) {
            val label = item["label"]?.toString() ?: "Other"
            val balance = (item["balance"] as? Number)?.toDouble()
                ?: item["balance"]?.toString()?.toDoubleOrNull() ?: 0.0
            otherPayablesList.addView(buildLabeledRow(label, "no payment plan", balance))
        }

        val total = futureItems.sumOf {
            (it["balanceAfter"] as? Number)?.toDouble()
                ?: it["balanceAfter"]?.toString()?.toDoubleOrNull() ?: 0.0
        } + refItems.sumOf {
            (it["balance"] as? Number)?.toDouble()
                ?: it["balance"]?.toString()?.toDoubleOrNull() ?: 0.0
        }
        txtOtherPayablesTotal.text = "₱%.2f".format(total)
    }

    private fun buildLabeledRow(label: String, sublabel: String, amount: Double, dimmed: Boolean = false): View {
        val container = LinearLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, 8)
        }
        val labelColumn = LinearLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
            )
            orientation = LinearLayout.VERTICAL
        }
        val labelView = TextView(this).apply {
            text = label
            textSize = 13f
            setTextColor(ContextCompat.getColor(
                this@BillingActivity,
                if (dimmed) R.color.md_on_surface_variant else R.color.md_on_surface
            ))
        }
        labelColumn.addView(labelView)
        if (sublabel.isNotBlank()) {
            val subView = TextView(this).apply {
                text = sublabel
                textSize = 11f
                setTextColor(ContextCompat.getColor(this@BillingActivity, R.color.md_on_surface_variant))
            }
            labelColumn.addView(subView)
        }
        val valueView = TextView(this).apply {
            text = "₱%.2f".format(amount)
            textSize = if (dimmed) 13f else 14f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setTextColor(ContextCompat.getColor(
                this@BillingActivity,
                if (dimmed) R.color.md_on_surface_variant else R.color.md_on_surface
            ))
            gravity = android.view.Gravity.END
        }
        container.addView(labelColumn)
        container.addView(valueView)
        return container
    }

    private fun showDatePicker(initialCal: Calendar, onSelected: (Calendar) -> Unit) {
        val y = initialCal.get(Calendar.YEAR)
        val m = initialCal.get(Calendar.MONTH)
        val d = initialCal.get(Calendar.DAY_OF_MONTH)
        val dp = DatePickerDialog(this, { _, year, month, dayOfMonth ->
            val c = Calendar.getInstance().apply {
                set(Calendar.YEAR, year)
                set(Calendar.MONTH, month)
                set(Calendar.DAY_OF_MONTH, dayOfMonth)
            }
            onSelected(c)
        }, y, m, d)
        dp.show()
    }

    private fun updatePeriodTextsAndDerivedDates() {
        val sdf = SimpleDateFormat("MM/dd/yyyy", Locale.getDefault())

        // If user selected a period-from, show its formatted text; otherwise show a hint
        if (periodFromSelected) {
            txtPeriodFrom.text = sdf.format(periodFromCal.time)
            txtPeriodFrom.hint = "" // clear hint
        } else {
            txtPeriodFrom.text = ""
            txtPeriodFrom.hint = "(select cut off start date)"
        }

        // If user selected period-to, show it; otherwise show hint
        if (periodToSelected) {
            txtPeriodTo.text = sdf.format(periodToCal.time)
            txtPeriodTo.hint = ""
        } else {
            txtPeriodTo.text = ""
            txtPeriodTo.hint = "(select cut off end date)"
        }

        // Timestamp (now)
        val now = Calendar.getInstance()

        // Due date = timestamp + 15 days
        val due = (now.clone() as Calendar).apply { add(Calendar.DAY_OF_MONTH, 19) }
        // Disconnection = timestamp + 30 days
        val disconn = (now.clone() as Calendar).apply { add(Calendar.DAY_OF_MONTH, 30) }

        txtDueDate.text = SimpleDateFormat("MM/dd/yyyy", Locale.getDefault()).format(due.time)
        txtDisconnectDate.text =
            SimpleDateFormat("MM/dd/yyyy", Locale.getDefault()).format(disconn.time)

        // --- NEW: update the visible billing month label (prefer periodTo / fallback to periodFrom) ---
        try {
            val (canonical, display) = deriveBillingMonthCanonicalAndDisplay()
            if (periodToSelected) {
                txtBillingMonth.text = "Billing Month: ${display.uppercase(Locale.getDefault())}"
            } else if (periodFromSelected && !periodToSelected) {
                // fallback: if only start selected, show its month
                txtBillingMonth.text = "Billing Month: ${display.uppercase(Locale.getDefault())}"
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to update billing month from period selection", e)
        }
        // --- end new block ---
    }

    private fun initReadings() {
        prevReadingExtra?.let {
            etPrevReading.setText(
                String.format(
                    Locale.getDefault(),
                    "%.2f",
                    it
                )
            )
        }
        currReadingExtra?.let {
            etCurrReading.setText(
                String.format(
                    Locale.getDefault(),
                    "%.2f",
                    it
                )
            )
        }

        val prev = prevReadingExtra ?: 0.0
        val curr = currReadingExtra ?: prev
        val cons = (curr - prev).coerceAtLeast(0.0)
        val amount = cons * RATE_PER_CUBIC

        txtConsumption.text = String.format(Locale.getDefault(), "%.2f", cons)
        txtAmount.text = String.format(Locale.getDefault(), "₱%.2f", amount)
    }

    private fun recalcTotals() {
        // Current-month water amount is still parsed from txtAmount because it
        // comes from the readings input flow, not the adjustments load.
        val amountNumeric = txtAmount.text.toString()
            .replace("[^0-9.]".toRegex(), "")
            .toDoubleOrNull() ?: 0.0

        // Recompute the admin-promo discount against the live numbers. Mirrors
        // computePromoDiscountForBill_ in Apps Script: promos only touch the
        // water portion of the bill (CurrentAmount + Arrears + Surcharges),
        // never Installment / amortization. Kept in sync with the server so
        // the preview total matches what addBill will store.
        promoDiscountValue = computePromoDiscountAmount(
            amountNumeric, estimatedArrearsValue, surchargesValue, discountsValue
        )
        Log.d(TAG, "recalcTotals: amountNumeric=$amountNumeric arrears=$estimatedArrearsValue surcharges=$surchargesValue discounts=$discountsValue activePromo=$activePromo promoDiscountValue=$promoDiscountValue")
        // Refresh the Discounts row to show manual + promo combined.
        etDiscounts.text = "₱%.2f".format(discountsValue + promoDiscountValue)

        // Cap Advances at the bill's gross-before-advances so the total can
        // never go negative. Server-side handleAddBill applies the same cap
        // and leaves any unused credit on the customer's ADVANCE_PAYMENT
        // payable for the next bill, so the leftover automatically carries
        // over. We display the *applied* amount here so the on-screen math
        // matches the printed AMOUNT DUE.
        val grossBeforeAdvances = (
            amountNumeric + estimatedArrearsValue + surchargesValue + installmentValue -
            discountsValue - promoDiscountValue
        ).coerceAtLeast(0.0)
        val effectiveAdvances = advancesValue.coerceAtMost(grossBeforeAdvances)
        etAdvances.text = "₱%.2f".format(effectiveAdvances)

        // Re-derive the per-item breakdown against the capped bill gross so the
        // sub-rows under Advances sum to the displayed summary (and not the
        // full available credit pool). The carry-over hint each row carries
        // becomes meaningful too — server preview reports remainingAfter=0
        // for everything because cap is infinity at preview, so we recompute.
        val cappedBreakdown = capAdvancesForBill(rawAdvancesBreakdown, grossBeforeAdvances)
        if (cappedBreakdown != advancesBreakdown) {
            advancesBreakdown = cappedBreakdown
            renderAdvancesItems()
        }

        // Water bill total — includes THIS MONTH'S amortization (installment),
        // but NOT the remaining future installment balance or reference-only
        // payables. Those are shown separately under "Remaining Obligations".
        // Floored at zero: when advances exceed the bill, the unused portion
        // stays as carry-over credit (handled server-side), and the printed
        // bill shows ₱0.00 owed — never a negative number.
        val waterBillTotal = (grossBeforeAdvances - effectiveAdvances).coerceAtLeast(0.0)

        txtTotalAmount.text = String.format(Locale.getDefault(), "₱%.2f", waterBillTotal)

        val remaining = futurePayablesBalance + referencePayablesBalance
        if (remaining > 0.0) {
            val overall = waterBillTotal + remaining
            txtOverallOutstanding.text = String.format(Locale.getDefault(), "₱%.2f", overall)
            cardOverallOutstanding.visibility = View.VISIBLE
        } else {
            cardOverallOutstanding.visibility = View.GONE
        }
    }

    /**
     * Apply the bill-gross cap to an uncapped advances breakdown, the same
     * way computeAdvancesForNewBill_ does server-side: walk items in order,
     * consume each fully when room remains, partial-fill the last one when
     * the bill runs out, drop the rest. Returns a new list with corrected
     * `amount`, `remainingAfter`, and `fullyConsumed` per item so the
     * sub-line totals match the displayed Advances summary.
     */
    private fun capAdvancesForBill(
        raw: List<Map<String, Any?>>,
        billGross: Double
    ): List<Map<String, Any?>> {
        if (raw.isEmpty()) return raw
        val cap = billGross.coerceAtLeast(0.0)
        if (cap <= 0.0) return emptyList() // bill is fully covered before any advance
        val out = mutableListOf<Map<String, Any?>>()
        var consumed = 0.0
        for (item in raw) {
            val remaining = (cap - consumed).coerceAtLeast(0.0)
            if (remaining <= 0.009) break
            val full = (item["amount"] as? Number)?.toDouble()
                ?: item["amount"]?.toString()?.toDoubleOrNull() ?: 0.0
            if (full <= 0.009) continue
            val applied = kotlin.math.min(full, remaining)
                .let { kotlin.math.round(it * 100.0) / 100.0 }
            if (applied <= 0.009) continue
            consumed += applied
            val fullyConsumed = applied + 0.0001 >= full
            val remainingAfter = if (fullyConsumed) 0.0
                else kotlin.math.round((full - applied) * 100.0) / 100.0
            val patched = item.toMutableMap()
            patched["amount"] = applied
            patched["originalAmount"] = full
            patched["remainingAfter"] = remainingAfter
            patched["fullyConsumed"] = fullyConsumed
            out.add(patched)
        }
        return out
    }

    /**
     * Local port of computePromoDiscountForBill_ from Code.gs. Kept byte-for-byte
     * equivalent so the on-screen preview matches what addBill will store at save.
     * Promo applies ONLY to the current month's water charge — Arrears,
     * Surcharges, Installment, and other payables are excluded. The arrears
     * and surcharges params are accepted for signature compatibility with
     * earlier call sites but are intentionally not used in the math. The
     * (currentAmount - existingDiscounts) ceiling guarantees the combined
     * discount can never exceed this month's water due.
     */
    @Suppress("UNUSED_PARAMETER")
    private fun computePromoDiscountAmount(
        currentAmount: Double,
        arrears: Double,
        surcharges: Double,
        existingDiscounts: Double
    ): Double {
        val promo = activePromo ?: return 0.0
        val amount = (promo["Amount"] as? Number)?.toDouble()
            ?: promo["Amount"]?.toString()?.toDoubleOrNull() ?: 0.0
        if (amount <= 0.0) return 0.0
        val type = (promo["Type"]?.toString() ?: "FIXED").uppercase(Locale.ROOT)
        val cap = (promo["Cap"] as? Number)?.toDouble()
            ?: promo["Cap"]?.toString()?.toDoubleOrNull() ?: 0.0

        val subtotal = currentAmount.coerceAtLeast(0.0)
        val prior = existingDiscounts.coerceAtLeast(0.0)
        val ceiling = (subtotal - prior).coerceAtLeast(0.0)
        if (ceiling <= 0.0) return 0.0

        var amt = if (type == "PERCENT") {
            val raw = subtotal * (amount / 100.0)
            if (cap > 0.0 && raw > cap) cap else raw
        } else {
            amount
        }
        if (amt > ceiling) amt = ceiling
        if (amt < 0.0) amt = 0.0
        return kotlin.math.round(amt * 100.0) / 100.0
    }

    /**
     * NEW: Next button behavior — validate inputs then go to SOA preview WITHOUT saving to the Billing sheet
     * Also ensure Period From/To are selected (same as you requested earlier).
     */
    private fun onNextClicked() {
        // Require period From / To to be selected
        if (!periodFromSelected) {
            Toast.makeText(this, "Enter cut off start date", Toast.LENGTH_SHORT).show()
            return
        }
        if (!periodToSelected) {
            Toast.makeText(this, "Enter cut off end date", Toast.LENGTH_SHORT).show()
            return
        }

        // persist current period selection so next time BillingActivity opens we restore these values
        savePeriodSelectionToPrefs()

        val periodStr = "${txtPeriodFrom.text} - ${txtPeriodTo.text}"
        val typeStr = txtType.text.toString().removePrefix("Type: ").ifBlank { "RES" }

        val prev = prevReadingExtra
        val curr = currReadingExtra
        val cons = txtConsumption.text.toString().toDoubleOrNull()
        val amountNumeric = txtAmount.text.toString()
            .replace("[^0-9.]".toRegex(), "")
            .toDoubleOrNull()

        if (prev == null || curr == null || cons == null || amountNumeric == null) {
            Toast.makeText(this, "Missing or invalid readings.", Toast.LENGTH_SHORT).show()
            return
        }

        // Use the cached numeric values from loadAdjustments rather than
        // re-parsing the formatted display strings (which carry the "(est.)"
        // suffix on the Arrears field).
        val estimatedArrears = estimatedArrearsValue
        val surcharges = surchargesValue
        val installment = installmentValue
        val discounts = discountsValue
        // Forward the *effective* advances (capped at bill gross) so the SOA
        // preview total matches what's been showing on the Adjustments page.
        // The advancesBreakdown field already holds the capped per-item view
        // from recalcTotals(), so the receipt sub-lines stay consistent.
        val grossBeforeAdvances = (
            amountNumeric + estimatedArrears + surcharges + installment -
            discounts - promoDiscountValue
        ).coerceAtLeast(0.0)
        val advances = advancesValue.coerceAtMost(grossBeforeAdvances)

        // Timestamp now in ISO-like format
        val df = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault())
        val timestampStr = df.format(Date())

        // Collect computed due/disconnect
        val dueDateStr = txtDueDate.text.toString().trim()
        val disconnStr = txtDisconnectDate.text.toString().trim()

        // Derive canonical billing month + display BEFORE navigating so SoaPreview receives the correct values
        val (billingCanonical, billingDisplay) = deriveBillingMonthCanonicalAndDisplay()

        // Serialize the per-plan breakdowns so the SOA can render them and the
        // backend can later split installment payments back to CustomerPayables.
        val installmentBreakdownJson =
            if (installmentBreakdown.isNotEmpty()) gson.toJson(installmentBreakdown) else ""
        val referencePayablesJson =
            if (referencePayables.isNotEmpty()) gson.toJson(referencePayables) else ""
        // Per-source arrears for receipt display. The server's addBill response
        // will return an authoritative version that overwrites this in the SOA
        // preview before printing.
        val arrearsBreakdownJson =
            if (arrearsBreakdown.isNotEmpty()) gson.toJson(arrearsBreakdown) else ""
        // Same for the past-due surcharge breakdown.
        val surchargeBreakdownJson =
            if (surchargeBreakdown.isNotEmpty()) gson.toJson(surchargeBreakdown) else ""
        // And the advances breakdown — credit sources consumed against the bill.
        val advancesBreakdownJson =
            if (advancesBreakdown.isNotEmpty()) gson.toJson(advancesBreakdown) else ""

        // Directly proceed to preview without network save; pass new extras.
        // We forward the preview-only `estimatedArrears` so the SOA preview can
        // render an estimate before the user hits Save. SoaPreviewActivity does
        // NOT submit this number — it posts Arrears=0 and re-renders with the
        // server-authoritative value returned by addBill.
        goToPreview(
            periodStr,
            typeStr,
            prev,
            curr,
            cons,
            amountNumeric,
            estimatedArrears,
            surcharges,
            installment,
            advances,
            discounts,
            txtPeriodFrom.text.toString(),
            txtPeriodTo.text.toString(),
            dueDateStr,
            disconnStr,
            readerExtra ?: "",
            timestampStr,
            billingCanonical,
            billingDisplay,
            surchargeWaived,
            installmentBreakdownJson,
            referencePayablesJson,
            futurePayablesBalance,
            referencePayablesBalance,
            arrearsBreakdownJson,
            surchargeBreakdownJson,
            advancesBreakdownJson
        )
    }

    private fun goToPreview(
        periodStr: String,
        typeStr: String,
        prev: Double,
        curr: Double,
        cons: Double,
        currentAmount: Double,
        arrears: Double,
        surcharges: Double,
        installment: Double,
        advances: Double,
        discounts: Double,
        periodFrom: String,
        periodTo: String,
        dueDate: String,
        disconnectDate: String,
        reader: String,
        timestamp: String,
        billingCanonical: String,
        billingDisplay: String,
        surchargeWaivedFlag: String,
        installmentBreakdownJson: String,
        referencePayablesJson: String,
        futureBalance: Double,
        referenceBalance: Double,
        arrearsBreakdownJson: String,
        surchargeBreakdownJson: String,
        advancesBreakdownJson: String
    ) {
        val intent = Intent(this, SoaPreviewActivity::class.java).apply {
            putExtra("PERIOD", periodStr)
            putExtra("CUSTOMER_NAME", customerName)
            putExtra("ACCOUNT_NO", accountNo)
            putExtra("METER_NO", meterNo)
            putExtra("ADDRESS", address)
            putExtra("TYPE", typeStr)

            putExtra("PREV_READING", prev)
            putExtra("CURR_READING", curr)
            putExtra("CONSUMPTION", cons)
            putExtra("CURRENT_AMOUNT", currentAmount)

            putExtra("ARREARS", arrears)
            putExtra("SURCHARGES", surcharges)
            putExtra("INSTALLMENT", installment)
            putExtra("ADVANCES", advances)
            putExtra("DISCOUNTS", discounts)

            putExtra("PERIOD_FROM", periodFrom)
            putExtra("PERIOD_TO", periodTo)
            putExtra("DUE_DATE", dueDate)
            putExtra("DISCONNECT_DATE", disconnectDate)
            putExtra("READER", reader)
            putExtra("TIMESTAMP", timestamp)
            putExtra("SURCHARGE_WAIVED", surchargeWaivedFlag)

            // Per-plan amortization for THIS month (charged on this bill)
            putExtra("INSTALLMENT_BREAKDOWN_JSON", installmentBreakdownJson)
            // Remaining future installment balance (reference only on SOA)
            putExtra("FUTURE_PAYABLES_BALANCE", futureBalance)
            // Outstanding payables WITHOUT a payment plan (reference only on SOA)
            putExtra("REFERENCE_PAYABLES_JSON", referencePayablesJson)
            putExtra("REFERENCE_PAYABLES_BALANCE", referenceBalance)
            // Per-source arrears for the SOA preview. Replaced by the
            // authoritative breakdown returned in addBill's `bill` object.
            putExtra("ARREARS_BREAKDOWN_JSON", arrearsBreakdownJson)
            // Per-source past-due surcharge for the SOA preview.
            putExtra("SURCHARGE_BREAKDOWN_JSON", surchargeBreakdownJson)
            // Per-source advance credits consumed against this bill.
            putExtra("ADVANCES_BREAKDOWN_JSON", advancesBreakdownJson)

            // Active admin promo + its locally-computed peso amount. The SOA
            // preview uses these to render the itemized "Discounts" line.
            // PROMO_DISCOUNT is what's displayed/printed; it's NOT sent to
            // addBill (the server reapplies the promo from its own Promos
            // sheet on save, which is the authoritative source).
            putExtra("PROMO_DISCOUNT", promoDiscountValue)
            val promo = activePromo
            if (promo != null) {
                putExtra("PROMO_ID",          promo["PromoID"]?.toString().orEmpty())
                putExtra("PROMO_NAME",        promo["Name"]?.toString().orEmpty())
                putExtra("PROMO_DESCRIPTION", promo["Description"]?.toString().orEmpty())
                putExtra("PROMO_TYPE",        promo["Type"]?.toString().orEmpty())
                putExtra("PROMO_AMOUNT",      (promo["Amount"] as? Number)?.toDouble() ?: 0.0)
                putExtra("PROMO_CAP",         (promo["Cap"] as? Number)?.toDouble() ?: 0.0)
            }
        }

        //-----------------------------
        // 🔥 Preserve block that builds final display + canonical
        //-----------------------------
        val finalBillingDisplay = billingDisplay.takeIf { it.isNotBlank() }
            ?: billingCanonical.takeIf { it.isNotBlank() }?.let {
                try {
                    val inSdf = SimpleDateFormat("yyyy-MM", Locale.getDefault())
                    val d = inSdf.parse(it)
                    if (d != null) SimpleDateFormat("MMMM yyyy", Locale.getDefault()).format(d)
                    else it
                } catch (_: Exception) {
                    it
                }
            } ?: SimpleDateFormat("MMMM yyyy", Locale.getDefault()).format(Date())

        intent.putExtra("BILLING_MONTH", billingCanonical)
        intent.putExtra(
            "BILLING_MONTH_DISPLAY",
            finalBillingDisplay.uppercase(Locale.getDefault())
        )

        Log.d(
            "BillingActivity",
            "Sent billing extras -> canonical=$billingCanonical display=${
                finalBillingDisplay.uppercase(
                    Locale.getDefault()
                )
            }"
        )
        //-----------------------------

        startActivity(intent)
    }

    /**
     * Format incoming customer string into "LASTNAME, FIRSTNAME M. SUFFIX"
     * If input is already in "LAST, FIRST" style we preserve it (but uppercase).
     * If input is raw full name like "First Last" or "First Middle Last Suffix" we attempt to arrange.
     */
    private fun formatCustomerFromRaw(raw: String): String {
        val s = raw.trim()
        if (s.isEmpty()) return "N/A"

        // If already contains comma, assume it's in desired Last, First format
        if (s.contains(",")) return s.uppercase(Locale.getDefault())

        // Split by whitespace (ignore extra spaces)
        val parts = s.split(Regex("\\s+")).filter { it.isNotBlank() }
        if (parts.isEmpty()) return s.uppercase(Locale.getDefault())
        if (parts.size == 1) return parts[0].uppercase(Locale.getDefault())

        // Heuristic: If last token looks numeric or account-like, fallback to original uppercase
        val lastToken = parts.last()
        if (lastToken.any { it.isDigit() }) {
            return s.uppercase(Locale.getDefault())
        }

        // Common case: "First Middle Last Suffix?" or "First Last"
        // We will assume last token is LASTNAME, first token is FIRSTNAME.
        val first = parts.first()
        val last = parts.last()
        val middle = if (parts.size >= 3) parts.subList(1, parts.size - 1).joinToString(" ") else ""
        // If middle contains more than 1 word, take first char of first middle token as MI
        val mi = middle.split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotBlank() }?.substring(0,1) ?: ""
        // If there's a recognized suffix token (e.g., JR, SR, I, II, III) at the end, attempt to detect
        val suffixCandidates = setOf("JR", "SR", "I", "II", "III", "IV", "V")
        var suffix = ""
        // if the penultimate is a last name? Hard to be deterministic — we keep simple heuristic: if middle is empty and parts.size==3 then treat third as last; else if last token is typical suffix, pull it out.
        if (parts.size >= 2) {
            val possibleSuffix = parts.last().uppercase(Locale.getDefault())
            if (suffixCandidates.contains(possibleSuffix)) {
                // treat penultimate as last name
                if (parts.size >= 3) {
                    suffix = possibleSuffix
                    val lastIdx = parts.size - 2
                    val lastName = parts[lastIdx]
                    val firstName = parts.first()
                    val middleTokens = if (lastIdx - 1 > 0) parts.subList(1, lastIdx) else emptyList()
                    val mi2 = middleTokens.firstOrNull()?.substring(0,1) ?: ""
                    val sb = StringBuilder()
                    sb.append(lastName.uppercase(Locale.getDefault()))
                    sb.append(", ")
                    sb.append(firstName.uppercase(Locale.getDefault()))
                    if (mi2.isNotBlank()) sb.append(" ").append(mi2.uppercase(Locale.getDefault())).append(".")
                    sb.append(" ").append(suffix)
                    return sb.toString().trim()
                }
            }
        }

        // default compose
        val sb = StringBuilder()
        sb.append(last.uppercase(Locale.getDefault()))
        sb.append(", ")
        sb.append(first.uppercase(Locale.getDefault()))
        if (mi.isNotBlank()) sb.append(" ").append(mi.uppercase(Locale.getDefault())).append(".")
        // No suffix detected in general case
        return sb.toString().trim()
    }

    // -------------------------------
    // Persistence helpers for Period
    // -------------------------------
    private fun savePeriodSelectionToPrefs() {
        try {
            val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            prefs.edit()
                .putLong(KEY_PERIOD_FROM_MS, periodFromCal.timeInMillis)
                .putLong(KEY_PERIOD_TO_MS, periodToCal.timeInMillis)
                .putBoolean(KEY_PERIOD_FROM_SELECTED, periodFromSelected)
                .putBoolean(KEY_PERIOD_TO_SELECTED, periodToSelected)
                .apply()
            Log.d(TAG, "Saved period prefs: from=${periodFromCal.time}, to=${periodToCal.time}, fromSel=$periodFromSelected, toSel=$periodToSelected")
        } catch (e: Exception) {
            Log.w(TAG, "savePeriodSelectionToPrefs failed", e)
        }
    }

    private fun loadPeriodSelectionFromPrefs() {
        try {
            val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            val fromMs = prefs.getLong(KEY_PERIOD_FROM_MS, -1L)
            val toMs = prefs.getLong(KEY_PERIOD_TO_MS, -1L)
            val fromSel = prefs.getBoolean(KEY_PERIOD_FROM_SELECTED, false)
            val toSel = prefs.getBoolean(KEY_PERIOD_TO_SELECTED, false)

            if (fromMs > 0L) {
                periodFromCal = Calendar.getInstance().apply { timeInMillis = fromMs }
                periodFromSelected = fromSel
            }
            if (toMs > 0L) {
                periodToCal = Calendar.getInstance().apply { timeInMillis = toMs }
                periodToSelected = toSel
            }

            Log.d(TAG, "Loaded period prefs: from=${if (fromMs>0) Date(fromMs) else "none"}, to=${if (toMs>0) Date(toMs) else "none"}")
        } catch (e: Exception) {
            Log.w(TAG, "loadPeriodSelectionFromPrefs failed", e)
        }
    }

}
