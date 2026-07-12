package com.jehydro.billing

import android.Manifest
import android.app.AlertDialog
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.*
import android.graphics.drawable.BitmapDrawable
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.text.Layout
import android.text.Spannable
import android.text.SpannableString
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.RelativeSizeSpan
import android.text.style.ScaleXSpan
import android.text.style.StyleSpan
import android.util.Log
import android.util.TypedValue
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.imin.printer.PrinterHelper
import android.annotation.SuppressLint
import android.provider.Settings
import com.jehydro.billing.net.Repository
import com.jehydro.billing.net.WaterBillingRepository
import com.jehydro.billing.utils.EscPosPrinter
import com.jehydro.billing.utils.OfflineQueue
import com.jehydro.billing.utils.SessionManager
import com.jehydro.billing.work.SyncWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.*
import kotlin.math.ceil

class SoaPreviewActivity : BaseActivity() {

    private lateinit var txtSoaPreview: TextView
    private lateinit var btnSavePrint: Button
    private lateinit var btnSavePrintBluetooth: Button
    private lateinit var btnPrintPdf: Button
    private lateinit var btnCancel: Button

    // plain string used for sending to printer/PDF (with no markers)
    private var soaTextPlain: String = ""
    private var accountNo: String = ""
    private var meterNo: String = ""

    // repo used to post rows
    private val repo: Repository by lazy { Repository(AppConfig.BASE_URL) }
    private val waterBillingRepo: WaterBillingRepository by lazy { WaterBillingRepository(this) }

    // Intent-derived fields
    private var period: String = ""
    private var billingMonthRaw: String = ""
    private var billingMonthCanonical: String = ""
    private var billingMonthDisplay: String = ""

    private var customer: String = ""
    private var address: String = ""
    private var type: String = ""
    private var periodFrom: String = ""
    private var periodTo: String = ""
    private var dueDate: String = ""
    private var disconnectDate: String = ""

    // IMPORTANT: we will prefer SessionManager name if available
    private var reader: String = ""

    private var prev: Double = 0.0
    private var curr: Double = 0.0
    private var cons: Double = 0.0
    private var currentAmount: Double = 0.0

    private var arrears: Double = 0.0
    private var surcharges: Double = 0.0
    private var installment: Double = 0.0
    private var advances: Double = 0.0
    // Manual discount that was sent to addBill. The total printed on the SOA
    // is (discounts + promoDiscount) — keeping them split lets the receipt
    // itemize the promo line under Discounts without losing the manual entry.
    private var discounts: Double = 0.0
    // Admin promo applied to this bill. promoDiscount is the peso amount
    // already baked into the bill's Discounts column server-side; the rest
    // (name / type / amount / cap) drive the bulleted print line. All
    // optional — when promoDiscount is 0 the SOA falls back to the legacy
    // single Discounts line for backwards-compat with promo-free bills.
    private var promoDiscount: Double = 0.0
    private var promoName: String = ""
    private var promoDescription: String = ""
    private var promoType: String = ""
    private var promoAmount: Double = 0.0
    private var promoCap: Double = 0.0
    private var promoId: String = ""

    // Set true once the server's addBill response has replaced [arrears] and
    // [installment] with the authoritative figures. While false, the preview
    // is showing a client-side estimate that may diverge from the saved bill.
    private var arrearsIsServerAuthoritative: Boolean = false

    // Captured from addBill's `bill` response — surfaced in the Save Summary
    // dialog when they differ from the server-authoritative values (i.e. when
    // the client's estimate was wrong). Used to spot future regressions early.
    private var clientClaimedArrears: Double? = null
    private var clientClaimedInstallment: Double? = null
    private var clientClaimedSurcharges: Double? = null
    private var clientClaimedAdvances: Double? = null

    private var surchargeWaived: String = "NO"

    // Per-plan amortization charged on THIS month's bill
    private data class InstallmentItem(
        val payableId: String,
        val payableType: String,
        val label: String,
        val monthlyDue: Double,
        val balanceBefore: Double,
        val balanceAfter: Double,
        val termMonths: Int,
        val monthsRemaining: Int
    )
    private var installmentBreakdown: List<InstallmentItem> = emptyList()
    private var installmentBreakdownJson: String = ""
    private var futurePayablesBalance: Double = 0.0

    // Reference-only payables (no installment plan) — SOA display only
    private data class ReferencePayable(val label: String, val balance: Double)
    private var referencePayables: List<ReferencePayable> = emptyList()
    private var referencePayablesBalance: Double = 0.0

    // Per-source arrears breakdown for the receipt (latest unpaid Billing row
    // + open ARREARS-type CustomerPayables). Pre-save value comes from
    // getadjustments; post-save replaced by addBill's bill.ArrearsBreakdown.
    private data class ArrearsItem(
        val source: String,        // "BILLING_ROW" or "ARREARS_PAYABLE"
        val label: String,
        val balance: Double,
        val billingMonth: String,
        val billId: String,
        val payableId: String
    )
    private var arrearsBreakdown: List<ArrearsItem> = emptyList()

    // Per-source past-due surcharge breakdown for the receipt. Same lifecycle
    // as arrearsBreakdown: pre-save from getadjustments, post-save from the
    // addBill response's bill.SurchargeBreakdown.
    private data class SurchargeItem(
        val source: String,
        val label: String,
        val base: Double,
        val rate: Double,
        val amount: Double,
        val billingMonth: String,
        val billId: String,
        val payableId: String
    )
    private var surchargeBreakdown: List<SurchargeItem> = emptyList()

    // Per-source advance-credit breakdown — credits consumed against this bill.
    private data class AdvanceItem(
        val source: String,
        val label: String,
        val amount: Double,
        val payableId: String,
        val description: String,
        // Peso amount of this credit still available AFTER applying `amount`
        // to the current bill. Non-zero only when the credit was partially
        // consumed (bill ran out before the credit did). Drives the
        // "carries over to next bill" hint on the printed receipt.
        val remainingAfter: Double = 0.0
    )
    private var advancesBreakdown: List<AdvanceItem> = emptyList()

    // Reprint mode: when true, this activity was launched to reprint an
    // existing bill. saveReadingAndBilling is never called; figures come from
    // the BILL_JSON intent extra and are server-authoritative from the start.
    private var reprintMode: Boolean = false
    // Original bill identifiers for reprint footer (so the receipt shows the
    // ID the customer originally received, not "PENDING").
    private var reprintBillId: String = ""
    private var reprintReadingId: String = ""
    private var reprintTimestamp: String = ""

    // Recommended line width for 58mm receipts — tweak if needed for printing layout
    private var lineWidth = 32

    // Lines matching any of these patterns are rendered BOLD in the on-screen
    // preview, the printed bitmap, the PDF, and via ESC/POS commands on the
    // thermal printer. Keep these tight and exact — they match the labels
    // produced by `buildAndShowPreview`.
    private val BOLD_LINE_PATTERNS: List<Regex> = listOf(
        Regex("""^Consumption\b.*$"""),
        Regex("""^AMOUNT DUE THIS MONTH\b.*$"""),
        Regex("""^AMOUNT AFTER DUE DATE\b.*$"""),
        Regex("""^DUE DATE\b.*$"""),
        Regex("""^DISCONNECTION DATE\b.*$""")
    )

    // Emphasis = bold + larger text (preview/PDF/bitmap) and double-height
    // (ESC/POS thermal). Reserved for the single most important figure on
    // the receipt — what the customer must pay this month.
    private val EMPHASIS_LINE_PATTERNS: List<Regex> = listOf(
        Regex("""^AMOUNT DUE THIS MONTH\b.*$""")
    )

    private fun isBoldLine(line: String): Boolean =
        BOLD_LINE_PATTERNS.any { it.matches(line) }

    private fun isEmphasisLine(line: String): Boolean =
        EMPHASIS_LINE_PATTERNS.any { it.matches(line) }

    /**
     * Build a SpannableString from the plain receipt text, applying a BOLD
     * StyleSpan to every line that matches a `BOLD_LINE_PATTERNS` entry.
     * Used by the on-screen preview, the printer bitmap, and the PDF.
     */
    private fun buildSoaSpanned(plain: String): SpannableString {
        val spanned = SpannableString(plain)
        var offset = 0
        for (line in plain.split("\n")) {
            if (line.isNotEmpty()) {
                if (isBoldLine(line)) {
                    spanned.setSpan(
                        StyleSpan(Typeface.BOLD),
                        offset,
                        offset + line.length,
                        Spannable.SPAN_EXCLUSIVE_EXCLUSIVE
                    )
                }
                if (isEmphasisLine(line)) {
                    // We want HEIGHT-only emphasis to match the ESC/POS
                    // GS ! 0x10 thermal-print behavior. RelativeSizeSpan scales
                    // both axes, so we counter the horizontal stretch with
                    // ScaleXSpan(1/scale) — the line keeps its original width
                    // (still fits "AMOUNT DUE THIS MONTH ... 2,833.34" on one
                    // row) while standing taller and bolder than the rest.
                    val scale = 1.55f
                    spanned.setSpan(
                        RelativeSizeSpan(scale),
                        offset, offset + line.length,
                        Spannable.SPAN_EXCLUSIVE_EXCLUSIVE
                    )
                    spanned.setSpan(
                        ScaleXSpan(1f / scale),
                        offset, offset + line.length,
                        Spannable.SPAN_EXCLUSIVE_EXCLUSIVE
                    )
                }
            }
            offset += line.length + 1 // +1 for the consumed newline separator
        }
        return spanned
    }

    // Bluetooth SPP UUID and permission request code
    private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
    private val REQUEST_BLUETOOTH_PERMS = 1001

    private val bluetoothAdapter: BluetoothAdapter?
        get() = (getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_soa_preview)

        PrinterHelper.getInstance().initPrinterService(applicationContext)

        bindViews()
        readIntentValues()
        // For reprint, prefer the original timestamp stamped on the saved bill
        // so the reprinted receipt shows the date the customer actually got it.
        val initialTs = if (reprintMode && reprintTimestamp.isNotBlank())
            reprintTimestamp
        else
            (intent.getStringExtra("TIMESTAMP") ?: "")
        buildAndShowPreview(
            initialTs,
            readingId = if (reprintMode) reprintReadingId else "PENDING",
            billId    = if (reprintMode) reprintBillId    else "PENDING"
        )
        setupUi()
    }

    override fun onDestroy() {
        super.onDestroy()
        stopReceiptFeedAnimation()
        try {
            PrinterHelper.getInstance().deInitPrinterService(applicationContext)
        } catch (_: Exception) {
        }
    }

    // Tracks the currently-running "paper feed" scroll animation so we can
    // cancel it if the user kicks off another print, and so the print
    // handlers don't accidentally stack overlapping animations.
    private var feedAnimator: android.animation.ValueAnimator? = null

    /**
     * Animate the receipt preview ScrollView so the entire content scrolls
     * completely off the TOP of the viewport (the "paper rolls past" effect).
     *
     * Two key tricks:
     *  1. We temporarily add a bottom padding equal to the viewport height
     *     so the ScrollView CAN scroll past its natural end (otherwise it
     *     would stop with the receipt's bottom flush to the viewport bottom).
     *  2. Duration is derived from the line count so the animation roughly
     *     tracks the actual thermal-printer feed rate. iMin Swift 2 Pro is
     *     faster than the old estimate, so keep the animation brisk.
     *
     * Returns the chosen duration in ms, or null if there's nothing to scroll.
     */
    private fun startReceiptFeedAnimation(): Long? {
        feedAnimator?.cancel()
        val scroll = findViewById<android.widget.ScrollView>(R.id.scrollSoa) ?: return null
        val content = scroll.getChildAt(0) ?: return null
        val viewportH = scroll.height
        val originalContentH = content.height
        if (viewportH <= 0 || originalContentH <= 0) return null

        // Estimate print-feed duration from the number of receipt lines.
        val lineCount = soaTextPlain.count { it == '\n' }.coerceAtLeast(1)
        val durationMs = (lineCount * 55L).coerceIn(1200L, 6500L)

        // Add a viewport-sized bottom pad so the content can scroll past its
        // natural end and the receipt's original bottom can rise to (and past)
        // the viewport top.
        val origPaddingBottom = content.paddingBottom
        content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, origPaddingBottom + viewportH)
        scroll.scrollTo(0, 0)

        scroll.post {
            // Scrolling from 0 to originalContentH puts the original bottom of
            // the receipt at viewport-top; the added pad fills the viewport.
            val animator = android.animation.ValueAnimator.ofInt(0, originalContentH).apply {
                duration = durationMs
                interpolator = android.view.animation.LinearInterpolator()
                addUpdateListener { scroll.scrollTo(0, it.animatedValue as Int) }
                addListener(object : android.animation.AnimatorListenerAdapter() {
                    private fun restorePadding() {
                        content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, origPaddingBottom)
                    }
                    override fun onAnimationEnd(animation: android.animation.Animator) = restorePadding()
                    override fun onAnimationCancel(animation: android.animation.Animator) = restorePadding()
                })
            }
            feedAnimator = animator
            animator.start()
        }
        return durationMs
    }

    private fun stopReceiptFeedAnimation() {
        feedAnimator?.cancel()
        feedAnimator = null
    }

    /**
     * Run a synchronous print operation while the receipt-feed scroll
     * animation plays on-screen. The navigateBackToCustomers() call is
     * postponed until the animation finishes (or fails immediately) so the
     * user actually gets to see the receipt scroll past instead of being
     * yanked back to the customers list mid-feed.
     */
    private fun runPrintWithFeedAnimation(printBlock: () -> Unit) {
        val anim = startReceiptFeedAnimation()
        try {
            printBlock()
        } catch (e: Exception) {
            Log.e("SoaPreviewActivity", "Print error", e)
            Toast.makeText(this, "Print failed: ${e.message}", Toast.LENGTH_SHORT).show()
        }
        // Defer navigation by the animation duration (or a short fallback) so
        // the on-screen "paper feed" finishes before the activity tears down.
        val delayMs = anim ?: 250L
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
            { navigateBackToCustomers() },
            delayMs
        )
    }

    private fun bindViews() {
        txtSoaPreview = findViewById(R.id.txtSoaPreview)
        btnSavePrint = findViewById(R.id.btnSavePrint)
        btnSavePrintBluetooth = findViewById(R.id.btnSavePrintBluetooth)
        btnPrintPdf = findViewById(R.id.btnPrintPdf)
        btnCancel = findViewById(R.id.btnCancel)

        // preview styling
        txtSoaPreview.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        txtSoaPreview.typeface = Typeface.MONOSPACE

        // Render the JE HYDRO ISABEL INC. logo above the SOA text in
        // monochrome (saturation 0) so it matches the look of the printed
        // thermal receipt, which is black-and-white only.
        findViewById<android.widget.ImageView>(R.id.imgSoaLogo)?.colorFilter =
            android.graphics.ColorMatrixColorFilter(
                android.graphics.ColorMatrix().apply { setSaturation(0f) }
            )
    }

    /**
     * Read values from intent and compute canonical billing month...
     * Also: prefer SessionManager full name for Reader when available.
     */
    private fun readIntentValues() {
        period = intent.getStringExtra("PERIOD") ?: ""
        billingMonthRaw = intent.getStringExtra("BILLING_MONTH") ?: ""
        customer = intent.getStringExtra("CUSTOMER_NAME") ?: ""
        accountNo = intent.getStringExtra("ACCOUNT_NO") ?: ""
        meterNo = intent.getStringExtra("METER_NO") ?: ""
        address = intent.getStringExtra("ADDRESS") ?: ""
        type = intent.getStringExtra("TYPE") ?: "RES"

        periodFrom = intent.getStringExtra("PERIOD_FROM") ?: ""
        periodTo = intent.getStringExtra("PERIOD_TO") ?: ""
        dueDate = intent.getStringExtra("DUE_DATE") ?: ""
        disconnectDate = intent.getStringExtra("DISCONNECT_DATE") ?: ""

        // reader: prefer SessionManager (same approach as ReadingActivity)
        val readerFromIntent = intent.getStringExtra("READER") ?: ""
        val sessionName = SessionManager(this).getFullName().trim()
        reader = if (sessionName.isNotBlank()) sessionName else readerFromIntent.trim()

        prev = intent.getDoubleExtra("PREV_READING", 0.0)
        curr = intent.getDoubleExtra("CURR_READING", 0.0)
        cons = intent.getDoubleExtra("CONSUMPTION", 0.0)
        currentAmount = intent.getDoubleExtra("CURRENT_AMOUNT", 0.0)

        arrears = intent.getDoubleExtra("ARREARS", 0.0)
        surcharges = intent.getDoubleExtra("SURCHARGES", 0.0)
        installment = intent.getDoubleExtra("INSTALLMENT", 0.0)
        advances = intent.getDoubleExtra("ADVANCES", 0.0)
        discounts = intent.getDoubleExtra("DISCOUNTS", 0.0)
        surchargeWaived = intent.getStringExtra("SURCHARGE_WAIVED") ?: "NO"

        // Admin-promo extras forwarded from BillingActivity. Only present on
        // the new-bill path; reprint mode pulls these from the persisted row
        // via hydrateFromReprintExtras() and the post-save path refreshes
        // them via applyServerBillValues().
        promoDiscount    = intent.getDoubleExtra("PROMO_DISCOUNT", 0.0)
        promoId          = intent.getStringExtra("PROMO_ID") ?: ""
        promoName        = intent.getStringExtra("PROMO_NAME") ?: ""
        promoDescription = intent.getStringExtra("PROMO_DESCRIPTION") ?: ""
        promoType        = intent.getStringExtra("PROMO_TYPE") ?: ""
        promoAmount      = intent.getDoubleExtra("PROMO_AMOUNT", 0.0)
        promoCap         = intent.getDoubleExtra("PROMO_CAP", 0.0)

        // Per-plan installment breakdown for this month (forwarded to server on save)
        installmentBreakdownJson = intent.getStringExtra("INSTALLMENT_BREAKDOWN_JSON") ?: ""
        installmentBreakdown = parseInstallmentBreakdown(installmentBreakdownJson)
        futurePayablesBalance = intent.getDoubleExtra("FUTURE_PAYABLES_BALANCE", 0.0)
        if (futurePayablesBalance <= 0.0 && installmentBreakdown.isNotEmpty()) {
            futurePayablesBalance = installmentBreakdown.sumOf { it.balanceAfter }
        }

        // Reference payables (no plan)
        referencePayablesBalance = intent.getDoubleExtra("REFERENCE_PAYABLES_BALANCE", 0.0)
        referencePayables = parseReferencePayables(intent.getStringExtra("REFERENCE_PAYABLES_JSON"))
        if (referencePayablesBalance <= 0.0 && referencePayables.isNotEmpty()) {
            referencePayablesBalance = referencePayables.sumOf { it.balance }
        }

        // Per-source arrears breakdown for receipt (pre-save value; replaced
        // by addBill's authoritative list in applyServerBillValues).
        arrearsBreakdown = parseArrearsBreakdown(intent.getStringExtra("ARREARS_BREAKDOWN_JSON"))
        surchargeBreakdown = parseSurchargeBreakdown(intent.getStringExtra("SURCHARGE_BREAKDOWN_JSON"))
        advancesBreakdown = parseAdvancesBreakdown(intent.getStringExtra("ADVANCES_BREAKDOWN_JSON"))

        // Reprint mode: BillHistoryActivity launches us with MODE=REPRINT and a
        // BILL_JSON payload of the full Billing row. We hydrate every field
        // from that and skip the readings/save pipeline entirely.
        reprintMode = (intent.getStringExtra("MODE") ?: "").equals("REPRINT", ignoreCase = true)
        if (reprintMode) hydrateFromReprintExtras()

        Log.d(
            "SoaPreviewActivity",
            "Intent extras: BILLING_MONTH='${billingMonthRaw}' BILLING_MONTH_DISPLAY='${intent.getStringExtra("BILLING_MONTH_DISPLAY")}' PERIOD_TO='${periodTo}' PERIOD='${period}' READER_INTENT='${readerFromIntent}' READER_FINAL='${reader}'"
        )

        // 1) If explicit friendly display was passed → use it
        val explicitDisplay = intent.getStringExtra("BILLING_MONTH_DISPLAY")?.takeIf { it.isNotBlank() }
        if (!explicitDisplay.isNullOrBlank()) {
            billingMonthDisplay = explicitDisplay.uppercase(Locale.getDefault())

            billingMonthCanonical =
                if (billingMonthRaw.matches(Regex("^\\d{4}-\\d{2}$"))) billingMonthRaw.trim()
                else deriveCanonicalBillingMonth(billingMonthRaw, periodTo, period)

            Log.d(
                "SoaPreviewActivity",
                "Using explicit BILLING_MONTH_DISPLAY -> display='$billingMonthDisplay' canonical='$billingMonthCanonical'"
            )
            return
        }

        // 2) If valid canonical billing month was passed → use it
        if (billingMonthRaw.isNotBlank() && billingMonthRaw.matches(Regex("^\\d{4}-\\d{2}$"))) {
            billingMonthCanonical = billingMonthRaw.trim()
            billingMonthDisplay = canonicalToDisplayMonth(billingMonthCanonical)

            Log.d(
                "SoaPreviewActivity",
                "Using passed BILLING_MONTH -> canonical='$billingMonthCanonical' display='$billingMonthDisplay'"
            )
            return
        }

        // 3) Derive canonical from PERIOD_TO or PERIOD
        billingMonthCanonical = deriveCanonicalBillingMonth(billingMonthRaw, periodTo, period)

        // 4) If STILL empty → Use PRESENT MONTH (conduct reading month)
        if (billingMonthCanonical.isBlank()) {
            val cal = Calendar.getInstance()
            val y = cal.get(Calendar.YEAR)
            val m = cal.get(Calendar.MONTH) + 1 // zero-based
            billingMonthCanonical = String.format(Locale.getDefault(), "%04d-%02d", y, m)
        }

        // Build display version (MONTH YYYY) — direct string parse avoids timezone shift
        billingMonthDisplay = canonicalToDisplayMonth(billingMonthCanonical)

        Log.d("SoaPreviewActivity", "Derived billing -> canonical='$billingMonthCanonical' display='$billingMonthDisplay'")
    }

    /**
     * Mirror of the server's formatBillingMonthLabel_ — converts a canonical
     * "YYYY-MM" to "YYYY-MonName". Used for client-side fallback labels in
     * the arrears / surcharge breakdowns so they match server output.
     */
    private fun friendlyBillingMonth(canonical: String): String {
        val s = canonical.trim()
        val m = Regex("^(\\d{4})-(\\d{2})$").matchEntire(s) ?: return s
        val year = m.groupValues[1]
        val monthIdx = m.groupValues[2].toIntOrNull()?.minus(1) ?: return s
        val names = arrayOf(
            "Jan","Feb","Mar","Apr","May","Jun",
            "Jul","Aug","Sep","Oct","Nov","Dec"
        )
        if (monthIdx !in 0..11) return s
        return "$year-${names[monthIdx]}"
    }

    private fun canonicalToDisplayMonth(canonical: String): String {
        if (canonical.length >= 7 && canonical[4] == '-') {
            val year = canonical.substring(0, 4)
            val monthIdx = canonical.substring(5, 7).toIntOrNull()?.minus(1) ?: return canonical.uppercase(Locale.getDefault())
            val names = arrayOf("JANUARY","FEBRUARY","MARCH","APRIL","MAY","JUNE",
                                "JULY","AUGUST","SEPTEMBER","OCTOBER","NOVEMBER","DECEMBER")
            if (monthIdx in 0..11) return "${names[monthIdx]} $year"
        }
        return canonical.uppercase(Locale.getDefault())
    }

    private fun deriveCanonicalBillingMonth(billingMonthExtra: String, periodFrom: String, period: String): String {
        if (billingMonthExtra.isNotBlank() && Regex("""^\d{4}-\d{2}$""").matches(billingMonthExtra.trim())) {
            return billingMonthExtra.trim()
        }

        if (periodFrom.isNotBlank()) {
            val candidates = listOf(
                "yyyy-MM-dd", "yyyy/MM/dd", "yyyy-MM",
                "MM/dd/yyyy", "M/d/yyyy",
                "dd/MM/yyyy", "d/M/yyyy"
            )
            for (fmt in candidates) {
                try {
                    val sdf = SimpleDateFormat(fmt, Locale.getDefault())
                    sdf.isLenient = false
                    val d = sdf.parse(periodFrom.trim())
                    if (d != null) {
                        val out = SimpleDateFormat("yyyy-MM", Locale.getDefault())
                        return out.format(d)
                    }
                } catch (_: Exception) {
                }
            }
        }

        if (period.isNotBlank() && Regex("""^\d{4}-\d{2}$""").matches(period.trim())) {
            return period.trim()
        }

        return ""
    }

    private fun setupUi() {
        if (reprintMode) {
            // Strip out the save-and-print dialog flow; reprint never saves.
            btnSavePrint.text = "Reprint (iMin)"
            btnSavePrintBluetooth.text = "Reprint (Bluetooth)"
            btnSavePrint.setOnClickListener {
                if (soaTextPlain.isBlank()) {
                    Toast.makeText(this, "Nothing to print.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                runPrintWithFeedAnimation { printWithIminIncludingLogo(soaTextPlain) }
            }
            btnSavePrintBluetooth.setOnClickListener {
                if (soaTextPlain.isBlank()) {
                    Toast.makeText(this, "Nothing to print.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !ensureBluetoothPermissions()) {
                    Toast.makeText(this, "Please grant Bluetooth permissions and retry.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                startReceiptFeedAnimation()
                lifecycleScope.launch { launchBluetoothPrint() }
            }
            btnPrintPdf.setOnClickListener {
                if (soaTextPlain.isBlank()) {
                    Toast.makeText(this, "Nothing to print.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                lifecycleScope.launch(Dispatchers.IO) {
                    val uri = saveSoaAsPdfReturningUri(soaTextPlain)
                    withContext(Dispatchers.Main) {
                        if (uri != null) openSavedPdf(uri)
                        else Toast.makeText(this@SoaPreviewActivity, "Failed to save PDF.", Toast.LENGTH_LONG).show()
                    }
                }
            }
            btnCancel.setOnClickListener { finish() }
            return
        }

        btnSavePrint.setOnClickListener {
            if (soaTextPlain.isBlank()) {
                Toast.makeText(this, "Nothing to save/print.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            AlertDialog.Builder(this)
                .setTitle("Confirm")
                .setMessage("Save to sheets? Print now?")
                .setPositiveButton("Yes") { dlg, _ ->
                    dlg.dismiss()
                    btnSavePrint.isEnabled = false
                    lifecycleScope.launch {
                        try {
                            val df = SimpleDateFormat("MMM dd, yyyy hh:mm a", Locale.getDefault())
                            val runtimeTs = df.format(Date())
                            runOnUiThread { buildAndShowPreview(runtimeTs) }

                            when (val result = saveReadingAndBilling()) {
                                is SaveResult.ReadingDuplicate -> runOnUiThread { showReadingDuplicateDialog(result) }
                                is SaveResult.BillDuplicate    -> runOnUiThread { showBillDuplicateDialog(result) }
                                is SaveResult.Aborted          -> runOnUiThread { showAbortedDialog(result.reason) }
                                is SaveResult.SavedOffline     -> runOnUiThread {
                                    showSavedOfflineDialog(result, runtimeTs) {
                                        runPrintWithFeedAnimation { printWithIminIncludingLogo(soaTextPlain) }
                                    }
                                }
                                is SaveResult.BothSaved        -> {
                                    applyServerBillValues(result.serverBill)
                                    val summary = buildSaveSummary(result)
                                    runOnUiThread {
                                        // Re-render preview AFTER applyServerBillValues so the
                                        // printed receipt carries the server-authoritative
                                        // Arrears / Installment / TotalAmountDue, not the
                                        // pre-save estimate.
                                        buildAndShowPreview(runtimeTs, result.readingId, result.billId)
                                        AlertDialog.Builder(this@SoaPreviewActivity)
                                            .setTitle("Save Summary")
                                            .setMessage(summary)
                                            .setPositiveButton("OK") { d, _ ->
                                                d.dismiss()
                                                runPrintWithFeedAnimation { printWithIminIncludingLogo(soaTextPlain) }
                                            }
                                            .show()
                                    }
                                }
                            }
                        } finally {
                            runOnUiThread { btnSavePrint.isEnabled = true }
                        }
                    }
                }
                .setNegativeButton("No") { d, _ -> d.dismiss() }
                .show()
        }

        btnSavePrintBluetooth.setOnClickListener {
            if (soaTextPlain.isBlank()) {
                Toast.makeText(this, "Nothing to save/print.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (!ensureBluetoothPermissions()) {
                    Toast.makeText(this, "Please grant Bluetooth permissions and retry.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
            }

            AlertDialog.Builder(this)
                .setTitle("Confirm")
                .setMessage("Save to sheets? Print now using Bluetooth printer?")
                .setPositiveButton("Yes") { dlg, _ ->
                    dlg.dismiss()
                    btnSavePrintBluetooth.isEnabled = false
                    lifecycleScope.launch {
                        try {
                            val df = SimpleDateFormat("MMM dd, yyyy hh:mm a", Locale.getDefault())
                            val runtimeTs = df.format(Date())
                            runOnUiThread { buildAndShowPreview(runtimeTs) }

                            when (val result = saveReadingAndBilling()) {
                                is SaveResult.ReadingDuplicate -> runOnUiThread { showReadingDuplicateDialog(result) }
                                is SaveResult.BillDuplicate    -> runOnUiThread { showBillDuplicateDialog(result) }
                                is SaveResult.Aborted          -> runOnUiThread { showAbortedDialog(result.reason) }
                                is SaveResult.SavedOffline     -> withContext(Dispatchers.Main) {
                                    showSavedOfflineDialog(result, runtimeTs) {
                                        // Bluetooth print itself runs on a bg coroutine; the
                                        // animation only needs to run here on the UI thread.
                                        startReceiptFeedAnimation()
                                        lifecycleScope.launch { launchBluetoothPrint() }
                                    }
                                }
                                is SaveResult.BothSaved        -> {
                                    applyServerBillValues(result.serverBill)
                                    val summary = buildSaveSummary(result)
                                    withContext(Dispatchers.Main) {
                                        buildAndShowPreview(runtimeTs, result.readingId, result.billId)
                                        AlertDialog.Builder(this@SoaPreviewActivity)
                                            .setTitle("Save Summary")
                                            .setMessage(summary)
                                            .setPositiveButton("OK") { d, _ ->
                                                d.dismiss()
                                                startReceiptFeedAnimation()
                                                lifecycleScope.launch { launchBluetoothPrint() }
                                            }
                                            .show()
                                    }
                                }
                            }
                        } finally {
                            runOnUiThread { btnSavePrintBluetooth.isEnabled = true }
                        }
                    }
                }
                .setNegativeButton("No") { d, _ -> d.dismiss() }
                .show()
        }

        btnPrintPdf.setOnClickListener {
            if (soaTextPlain.isBlank()) {
                Toast.makeText(this, "Nothing to print.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            val choices = arrayOf("Save PDF", "Save & Open", "Save & Share")
            AlertDialog.Builder(this)
                .setTitle("PDF Options")
                .setItems(choices) { dialog, which ->
                    dialog.dismiss()
                    when (which) {
                        0 -> {
                            btnPrintPdf.isEnabled = false
                            lifecycleScope.launch(Dispatchers.IO) {
                                val uri = saveSoaAsPdfReturningUri(soaTextPlain)
                                withContext(Dispatchers.Main) {
                                    if (uri != null) Toast.makeText(this@SoaPreviewActivity, "PDF saved.", Toast.LENGTH_SHORT).show()
                                    else Toast.makeText(this@SoaPreviewActivity, "Failed to save PDF.", Toast.LENGTH_LONG).show()
                                    btnPrintPdf.isEnabled = true
                                }
                            }
                        }
                        1 -> {
                            btnPrintPdf.isEnabled = false
                            lifecycleScope.launch(Dispatchers.IO) {
                                val uri = saveSoaAsPdfReturningUri(soaTextPlain)
                                withContext(Dispatchers.Main) {
                                    if (uri != null) openSavedPdf(uri)
                                    else Toast.makeText(this@SoaPreviewActivity, "Failed to save PDF.", Toast.LENGTH_LONG).show()
                                    btnPrintPdf.isEnabled = true
                                }
                            }
                        }
                        2 -> {
                            btnPrintPdf.isEnabled = false
                            lifecycleScope.launch(Dispatchers.IO) {
                                val uri = saveSoaAsPdfReturningUri(soaTextPlain)
                                withContext(Dispatchers.Main) {
                                    if (uri != null) sharePdf(uri)
                                    else Toast.makeText(this@SoaPreviewActivity, "Failed to save PDF.", Toast.LENGTH_LONG).show()
                                    btnPrintPdf.isEnabled = true
                                }
                            }
                        }
                    }
                }
                .show()
        }

        btnCancel.setOnClickListener { finish() }
    }

    private sealed class SaveResult {
        // Both reading and billing saved successfully online.
        // `serverBill` carries the addBill `bill` object so the UI can replace
        // the estimated arrears/installment with the server-authoritative
        // figures before printing the receipt.
        data class BothSaved(
            val readingId: String,
            val billId: String,
            val serverBill: Map<String, Any?>?
        ) : SaveResult()
        // Saved to local Room DB (offline); SyncWorker will push when network returns
        data class SavedOffline(val readingLocalId: Long, val billLocalId: Long) : SaveResult()
        // Duplicate reading detected — nothing was saved
        data class ReadingDuplicate(
            val accountNo: String,
            val billingMonth: String,
            val existingReadingId: String?
        ) : SaveResult()
        // Duplicate bill detected — reading was already saved in this session
        data class BillDuplicate(
            val accountNo: String,
            val billingMonth: String,
            val existingBillId: String?
        ) : SaveResult()
        // Any hard stop with a human-readable reason
        data class Aborted(val reason: String) : SaveResult()
    }

    private fun showReadingDuplicateDialog(result: SaveResult.ReadingDuplicate) {
        val msg = buildString {
            append("Reading already exists for this account and billing month.")
            append("\n\nAccount No: ${result.accountNo}")
            append("\nBilling Month: ${result.billingMonth}")
            result.existingReadingId?.let { append("\nExisting Reading ID: $it") }
            append("\n\nThe reading is already saved on the server. " +
                   "You can still print the SOA shown on screen.")
        }
        androidx.appcompat.app.AlertDialog.Builder(this@SoaPreviewActivity)
            .setTitle("Duplicate Reading")
            .setMessage(msg)
            .setPositiveButton("Print Anyway") { d, _ ->
                d.dismiss()
                runPrintWithFeedAnimation { printWithIminIncludingLogo(soaTextPlain) }
            }
            .setNegativeButton("Cancel") { d, _ -> d.dismiss() }
            .setCancelable(false)
            .show()
    }

    private fun showBillDuplicateDialog(result: SaveResult.BillDuplicate) {
        val msg = buildString {
            append("Bill already exists for this account and billing month.")
            append("\n\nAccount No: ${result.accountNo}")
            append("\nBilling Month: ${result.billingMonth}")
            result.existingBillId?.let { append("\nExisting Bill ID: $it") }
            append("\n\nThe reading and bill are already saved on the server. " +
                   "You can still print the SOA shown on screen. " +
                   "Contact your administrator if this is unexpected.")
        }
        androidx.appcompat.app.AlertDialog.Builder(this@SoaPreviewActivity)
            .setTitle("Duplicate Bill")
            .setMessage(msg)
            .setPositiveButton("Print Anyway") { d, _ ->
                d.dismiss()
                runPrintWithFeedAnimation { printWithIminIncludingLogo(soaTextPlain) }
            }
            .setNegativeButton("Cancel") { d, _ -> d.dismiss() }
            .setCancelable(false)
            .show()
    }

    private fun showSavedOfflineDialog(result: SaveResult.SavedOffline, runtimeTs: String, onPrint: () -> Unit) {
        val summary = "Reading: Saved offline (local ID: ${result.readingLocalId})" +
                      "\nBilling: Saved offline (local ID: ${result.billLocalId})" +
                      "\n\nWill sync automatically when network is available."
        buildAndShowPreview(runtimeTs, "OFFLINE", "OFFLINE")
        androidx.appcompat.app.AlertDialog.Builder(this@SoaPreviewActivity)
            .setTitle("Saved Offline")
            .setMessage(summary)
            .setPositiveButton("OK") { d, _ ->
                d.dismiss()
                onPrint()
            }
            .setCancelable(false)
            .show()
    }

    private fun showAbortedDialog(reason: String) {
        androidx.appcompat.app.AlertDialog.Builder(this@SoaPreviewActivity)
            .setTitle("Save Failed")
            .setMessage(reason)
            .setPositiveButton("OK") { d, _ -> d.dismiss() }
            .setCancelable(false)
            .show()
    }

    private suspend fun saveReadingAndBilling(): SaveResult {
        return withContext(Dispatchers.IO) {
            val billingMonthForSave = billingMonthCanonical
            val readerForSave = reader.trim().ifBlank { "N/A" }
            val readingDate = java.text.SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date())
            val deviceId = fetchAndroidId()
            val callerEmail = SessionManager(this@SoaPreviewActivity).getEmail()
            // promoDiscount is included in the TOTAL but NOT sent to addBill —
            // the server reapplies the active promo from its own Promos sheet
            // at save time, so including it in the request body would
            // double-count. addBill returns the final Discounts (manual +
            // promo) in its response which the SOA reprint path reads.
            // Advances are capped at the bill gross so the Room-stored
            // totalAmountDue can't go negative — leftover credit stays on
            // ADVANCE_PAYMENT for the next bill (server bookkeeping).
            val saveGrossBeforeAdvances = (
                currentAmount + arrears + surcharges + installment - discounts - promoDiscount
            ).coerceAtLeast(0.0)
            val saveAdvancesApplied = advances.coerceAtMost(saveGrossBeforeAdvances)
            val totalAmountDue = (saveGrossBeforeAdvances - saveAdvancesApplied).coerceAtLeast(0.0)

            // Local PromoApplied snapshot for the offline save path. Mirrors
            // the JSON shape handleAddBill writes server-side so reprints from
            // Room render identical text. Empty when no promo was applied.
            val localPromoAppliedJson = if (promoDiscount > 0.0 && promoId.isNotBlank()) {
                val snapshot = linkedMapOf<String, Any?>(
                    "promoId" to promoId,
                    "name" to promoName,
                    "description" to promoDescription,
                    "type" to promoType,
                    "amount" to promoAmount,
                    "cap" to promoCap,
                    "computedDiscount" to promoDiscount,
                    "source" to "client-preview"
                )
                Gson().toJson(snapshot)
            } else ""

            Log.d("SoaPreviewActivity", "saveReadingAndBilling: AccountNo=$accountNo MeterNo=$meterNo BillingMonth=$billingMonthForSave ReaderID=$readerForSave")

            // ── Step 1: Save reading to Room (always, regardless of network) ──
            val localReadingId = waterBillingRepo.saveReadingToRoom(
                accountNo = accountNo,
                meterNo = meterNo,
                customer = customer,
                prevRdg = prev,
                presRdg = curr,
                consumption = cons,
                billingMonth = billingMonthForSave,
                readingDate = readingDate,
                readerId = readerForSave,
                deviceId = deviceId
            )

            // ── Step 2: Try reading API ────────────────────────────────────────
            val readingBody = mapOf(
                "action" to "addReading",
                "ReaderID" to readerForSave,
                "AccountNo" to accountNo,
                "Customer" to customer,
                "MeterNo" to meterNo,
                "PrevRdg" to prev,
                "PresRdg" to curr,
                "ReadingDate" to readingDate,
                "Consumption" to cons,
                "BillingMonth" to billingMonthForSave,
                "DeviceID" to deviceId,
                "CallerEmail" to callerEmail
            )

            var savedReadingId = ""
            val readingApiResult: SaveResult? = try {
                val response = repo.postRowWithResponse(readingBody)
                Log.d("SoaPreviewActivity", "addReading response: $response")

                if (response == null) {
                    null  // network failure — fall through to offline save
                } else {
                    val okVal = response["ok"]
                    val isOk = (okVal is Boolean && okVal) ||
                               (okVal is String && okVal.equals("true", ignoreCase = true))
                    if (isOk) {
                        val rid = (response["ReadingID"]?.toString()
                            ?: response["readingId"]?.toString()
                            ?: "").trim()
                        if (rid.isBlank()) {
                            SaveResult.Aborted(
                                "Reading saved but ReadingID was not returned by the server.\n" +
                                "Billing was not saved."
                            )
                        } else {
                            savedReadingId = rid
                            Log.d("SoaPreviewActivity", "Reading saved online. ReadingID=$rid")
                            db_markReadingSynced(localReadingId, rid)
                            null  // proceed to billing
                        }
                    } else {
                        val isDuplicate = response["duplicate"] == true ||
                            response["error"]?.toString()?.contains("already exists", ignoreCase = true) == true
                        if (isDuplicate) {
                            SaveResult.ReadingDuplicate(
                                accountNo         = response["AccountNo"]?.toString() ?: accountNo,
                                billingMonth      = response["BillingMonth"]?.toString() ?: billingMonthForSave,
                                existingReadingId = response["ExistingReadingID"]?.toString()
                            )
                        } else {
                            val serverMsg = response["error"]?.toString()
                                ?: response["message"]?.toString()
                                ?: "Server rejected the reading (ok=false)"
                            Log.w("SoaPreviewActivity", "addReading server error: $serverMsg")
                            SaveResult.Aborted(serverMsg)
                        }
                    }
                }
            } catch (e: Exception) {
                Log.e("SoaPreviewActivity", "addReading network exception", e)
                null  // network failure — fall through to offline save
            }

            // Duplicate or server hard-reject: don't proceed to billing
            if (readingApiResult != null) return@withContext readingApiResult

            // Arrears + Surcharges + Advances are all server-authoritative:
            // handleAddBill computes them (open prior bills / past-due payables /
            // available ADVANCE_PAYMENT credits) and stores the client's
            // submitted values as ClientClaimed* for audit. We send 0.0 for all
            // three so the audit columns don't carry forward stale client-side
            // estimates. Installment IS sent — the bill builder already computed
            // it from installmentDueThisMonth, which matches the server's
            // derivation; sending it keeps the divergence detector quiet.
            val billingBody = mapOf(
                "op"                   to "addBill",
                "BillingMonth"         to billingMonthForSave,
                "AccountNo"            to accountNo,
                "Customer"             to customer,
                "Address"              to address,
                "MeterNo"              to meterNo,
                "Type"                 to type,
                "PrevRdg"              to prev,
                "PresRdg"              to curr,
                "Consumption"          to cons,
                "CurrentAmount"        to currentAmount,
                "Arrears"              to 0.0,
                "Surcharges"           to 0.0,
                "Installment"          to installment,
                "Advances"             to 0.0,
                "Discounts"            to discounts,
                "DueDate"              to dueDate,
                "GeneratedBy"          to readerForSave,
                "Reader"               to readerForSave,
                "ReaderID"             to readerForSave,
                "DeviceID"             to deviceId,
                "ReadingID"            to savedReadingId,
                "CallerEmail"          to callerEmail,
                // Per-plan amortization for THIS month — stored so the payment
                // processor can decrement the matching CustomerPayables rows.
                "InstallmentBreakdown" to installmentBreakdownJson
                // TotalAmountDue intentionally omitted — the server derives it
                // from its own Arrears/Installment computation. Sending a
                // client total would just be replaced and add noise.
            )

            // If reading didn't make it online, save bill to Room too and return SavedOffline.
            // Note: arrears is stored as 0.0 in Room so SyncWorker resubmits 0.0
            // and the server computes the authoritative value at sync time.
            if (savedReadingId.isBlank()) {
                val localBillId = waterBillingRepo.saveBillToRoom(
                    accountNo = accountNo, meterNo = meterNo, customer = customer,
                    address = address, type = type, billingMonth = billingMonthForSave,
                    prevRdg = prev, presRdg = curr, consumption = cons,
                    currentAmount = currentAmount, arrears = 0.0, surcharges = 0.0,
                    installment = installment, advances = 0.0, discounts = discounts,
                    totalAmountDue = totalAmountDue, dueDate = dueDate,
                    generatedBy = readerForSave, readerId = readerForSave, deviceId = deviceId,
                    readingId = "",
                    localReadingId = localReadingId,
                    promoApplied = localPromoAppliedJson, promoDiscount = promoDiscount
                )
                SyncWorker.scheduleOnceNow(applicationContext)
                return@withContext SaveResult.SavedOffline(localReadingId, localBillId)
            }

            // ── Step 3: Save billing API (reading already online) ─────────────
            try {
                val billResponse = repo.postRowWithResponse(billingBody)
                Log.d("SoaPreviewActivity", "addBill response: $billResponse")

                if (billResponse == null) {
                    val localBillId = waterBillingRepo.saveBillToRoom(
                        accountNo = accountNo, meterNo = meterNo, customer = customer,
                        address = address, type = type, billingMonth = billingMonthForSave,
                        prevRdg = prev, presRdg = curr, consumption = cons,
                        currentAmount = currentAmount, arrears = 0.0, surcharges = 0.0,
                        installment = installment, advances = 0.0, discounts = discounts,
                        totalAmountDue = totalAmountDue, dueDate = dueDate,
                        generatedBy = readerForSave, readerId = readerForSave, deviceId = deviceId,
                        readingId = savedReadingId,
                        localReadingId = localReadingId,
                        promoApplied = localPromoAppliedJson, promoDiscount = promoDiscount
                    )
                    SyncWorker.scheduleOnceNow(applicationContext)
                    SaveResult.SavedOffline(localReadingId, localBillId)
                } else {
                    val billOkVal = billResponse["ok"]
                    val isBillOk = (billOkVal is Boolean && billOkVal) ||
                                   (billOkVal is String && billOkVal.equals("true", ignoreCase = true))
                    if (isBillOk) {
                        val billId = billResponse["BillID"]?.toString()?.trim() ?: ""
                        @Suppress("UNCHECKED_CAST")
                        val serverBill = billResponse["bill"] as? Map<String, Any?>
                        Log.d("SoaPreviewActivity", "Bill saved online. BillID=$billId serverBill=$serverBill")
                        SaveResult.BothSaved(
                            readingId = savedReadingId,
                            billId = billId,
                            serverBill = serverBill
                        )
                    } else {
                        val isBillDuplicate = billResponse["duplicate"] == true ||
                            billResponse["error"]?.toString()?.contains("already exists", ignoreCase = true) == true
                        if (isBillDuplicate) {
                            SaveResult.BillDuplicate(
                                accountNo      = billResponse["AccountNo"]?.toString() ?: accountNo,
                                billingMonth   = billResponse["BillingMonth"]?.toString() ?: billingMonthForSave,
                                existingBillId = billResponse["ExistingBillID"]?.toString()
                            )
                        } else {
                            val serverMsg = billResponse["error"]?.toString()
                                ?: billResponse["message"]?.toString()
                                ?: "Server rejected the bill (ok=false)"
                            Log.w("SoaPreviewActivity", "addBill server error: $serverMsg")
                            SaveResult.Aborted(
                                "Reading saved online (ReadingID=$savedReadingId).\n" +
                                "Bill save failed: $serverMsg"
                            )
                        }
                    }
                }
            } catch (e: Exception) {
                Log.e("SoaPreviewActivity", "addBill network exception", e)
                val localBillId = waterBillingRepo.saveBillToRoom(
                    accountNo = accountNo, meterNo = meterNo, customer = customer,
                    address = address, type = type, billingMonth = billingMonthForSave,
                    prevRdg = prev, presRdg = curr, consumption = cons,
                    currentAmount = currentAmount, arrears = 0.0, surcharges = 0.0,
                    installment = installment, advances = 0.0, discounts = discounts,
                    totalAmountDue = totalAmountDue, dueDate = dueDate,
                    generatedBy = readerForSave, readerId = readerForSave, deviceId = deviceId,
                    readingId = savedReadingId,
                    localReadingId = localReadingId,
                    promoApplied = localPromoAppliedJson, promoDiscount = promoDiscount
                )
                SyncWorker.scheduleOnceNow(applicationContext)
                SaveResult.SavedOffline(localReadingId, localBillId)
            }
        }
    }

    /**
     * Replace the in-memory estimated arrears/installment with the
     * server-authoritative figures returned in addBill's `bill` object, and
     * capture the ClientClaimed* audit fields so the Save Summary dialog can
     * surface any divergence.
     *
     * Also replaces the per-source arrears breakdown with the server's list
     * so the printed receipt matches the row written to the sheet.
     *
     * Returns true if the server response carried a usable bill object.
     */
    private fun applyServerBillValues(serverBill: Map<String, Any?>?): Boolean {
        if (serverBill == null) return false
        fun toD(v: Any?): Double = (v as? Double)
            ?: (v as? Number)?.toDouble()
            ?: v?.toString()?.toDoubleOrNull()
            ?: 0.0
        val serverArrears = toD(serverBill["Arrears"] ?: serverBill["arrears"])
        val serverInstallment = toD(serverBill["Installment"] ?: serverBill["installment"])
        val serverSurcharges = toD(serverBill["Surcharges"] ?: serverBill["surcharges"])
        val serverAdvances = toD(serverBill["Advances"] ?: serverBill["advances"])
        clientClaimedArrears = (serverBill["ClientClaimedArrears"] as? Number)?.toDouble()
            ?: serverBill["ClientClaimedArrears"]?.toString()?.toDoubleOrNull()
        clientClaimedInstallment = (serverBill["ClientClaimedInstallment"] as? Number)?.toDouble()
            ?: serverBill["ClientClaimedInstallment"]?.toString()?.toDoubleOrNull()
        clientClaimedSurcharges = (serverBill["ClientClaimedSurcharges"] as? Number)?.toDouble()
            ?: serverBill["ClientClaimedSurcharges"]?.toString()?.toDoubleOrNull()
        clientClaimedAdvances = (serverBill["ClientClaimedAdvances"] as? Number)?.toDouble()
            ?: serverBill["ClientClaimedAdvances"]?.toString()?.toDoubleOrNull()
        arrears = serverArrears
        installment = serverInstallment
        surcharges = serverSurcharges
        advances = serverAdvances
        arrearsIsServerAuthoritative = true

        fun parseListField(field: Any?): List<Map<String, Any?>>? = when (field) {
            is List<*> -> @Suppress("UNCHECKED_CAST") (field as? List<Map<String, Any?>>)
            is String  -> try {
                val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
                Gson().fromJson<List<Map<String, Any?>>>(field, type)
            } catch (_: Exception) { null }
            else -> null
        }

        // Server's authoritative ArrearsBreakdown — present in the addBill
        // response from the new server contract. Accepts either a parsed
        // List or a JSON string.
        parseListField(serverBill["ArrearsBreakdown"] ?: serverBill["arrearsBreakdown"])
            ?.let { list -> arrearsBreakdown = list.mapNotNull { mapToArrearsItem(it) } }

        parseListField(serverBill["SurchargeBreakdown"] ?: serverBill["surchargeBreakdown"])
            ?.let { list -> surchargeBreakdown = list.mapNotNull { mapToSurchargeItem(it) } }

        parseListField(serverBill["AdvancesBreakdown"] ?: serverBill["advancesBreakdown"])
            ?.let { list -> advancesBreakdown = list.mapNotNull { mapToAdvanceItem(it) } }

        // Server-authoritative promo: handleAddBill returns the peso amount
        // it baked into the bill's Discounts column plus a JSON snapshot of
        // the promo. Adopt these over any locally-computed values so the
        // printed receipt matches the saved row even if the customer's
        // status changed between preview and save (rare, but possible).
        val serverDiscounts = toD(serverBill["Discounts"] ?: serverBill["discounts"])
        val serverPromoDiscount = toD(serverBill["PromoDiscount"] ?: serverBill["promoDiscount"])
        if (serverPromoDiscount > 0.0) {
            promoDiscount = serverPromoDiscount
            // Server's `Discounts` already INCLUDES the promo. Subtract it so
            // `discounts` continues to mean "manual discount only" on the
            // print path (matches BillingActivity's contract and the
            // existing buildAndShowPreview render math).
            discounts = (serverDiscounts - serverPromoDiscount).coerceAtLeast(0.0)
        }
        val promoJsonRaw = serverBill["PromoApplied"]?.toString()?.trim().orEmpty()
        if (promoJsonRaw.isNotEmpty() && promoJsonRaw != "{}" && !promoJsonRaw.equals("null", ignoreCase = true)) {
            try {
                val parsed = com.google.gson.JsonParser.parseString(promoJsonRaw)
                if (parsed.isJsonObject) {
                    val obj = parsed.asJsonObject
                    fun gs(vararg keys: String): String {
                        for (k in keys) {
                            if (obj.has(k) && !obj.get(k).isJsonNull) return obj.get(k).asString.trim()
                        }
                        return ""
                    }
                    fun gd(vararg keys: String): Double {
                        for (k in keys) {
                            if (obj.has(k) && !obj.get(k).isJsonNull) {
                                return try { obj.get(k).asDouble } catch (_: Exception) { 0.0 }
                            }
                        }
                        return 0.0
                    }
                    promoId          = gs("promoId", "PromoID")
                    promoName        = gs("name", "Name")
                    promoDescription = gs("description", "Description")
                    promoType        = gs("type", "Type").uppercase(Locale.ROOT)
                    promoAmount      = gd("amount", "Amount")
                    promoCap         = gd("cap", "Cap")
                }
            } catch (e: Exception) {
                Log.w("SoaPreviewActivity", "PromoApplied parse (server response) failed", e)
            }
        }

        return true
    }

    /**
     * Reprint path: rebuild every field of this activity from a stored
     * Billing row passed via the BILL_JSON intent extra. After this returns,
     * buildAndShowPreview produces the exact receipt the customer originally
     * received — except for the "*** REPRINT ***" stamp added in the footer.
     */
    private fun hydrateFromReprintExtras() {
        val raw = intent.getStringExtra("BILL_JSON") ?: return
        if (raw.isBlank()) return
        val mapType = object : TypeToken<Map<String, Any?>>() {}.type
        val bill: Map<String, Any?> = try {
            Gson().fromJson<Map<String, Any?>>(raw, mapType) ?: return
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "hydrateFromReprintExtras parse failed", e)
            return
        }
        fun s(vararg keys: String): String {
            for (k in keys) {
                val v = bill[k]?.toString()?.trim()
                if (!v.isNullOrBlank()) return v
            }
            return ""
        }
        fun d(vararg keys: String): Double {
            for (k in keys) {
                val v = bill[k]
                if (v != null) {
                    val parsed = (v as? Number)?.toDouble() ?: v.toString().toDoubleOrNull()
                    if (parsed != null) return parsed
                }
            }
            return 0.0
        }
        customer       = s("Customer")
        accountNo      = s("AccountNo")
        meterNo        = s("MeterNo")
        address        = s("Address")
        type           = s("Type").ifBlank { "RES" }
        periodFrom     = s("PeriodFrom")
        periodTo       = s("PeriodTo")
        dueDate        = s("DueDate")
        disconnectDate = s("DisconnectDate")
        surchargeWaived = s("SurchargeWaived").ifBlank { "NO" }
        // The reader who took THIS reading/bill, not whoever is doing the
        // reprint (readIntentValues() above defaults `reader` to the current
        // session's user, which is wrong for a reprint done by someone else,
        // e.g. an admin reprinting a field reader's bill).
        reader = s("GeneratedBy", "Reader", "ReaderID").ifBlank { reader }
        prev          = d("PrevRdg")
        curr          = d("PresRdg")
        cons          = d("Consumption")
        currentAmount = d("CurrentAmount")
        arrears       = d("Arrears")
        surcharges    = d("Surcharges")
        installment   = d("Installment")
        advances      = d("Advances")
        discounts     = d("Discounts")
        arrearsIsServerAuthoritative = true
        clientClaimedArrears     = bill["ClientClaimedArrears"]?.toString()?.toDoubleOrNull()
        clientClaimedInstallment = bill["ClientClaimedInstallment"]?.toString()?.toDoubleOrNull()
        clientClaimedSurcharges  = bill["ClientClaimedSurcharges"]?.toString()?.toDoubleOrNull()
        clientClaimedAdvances    = bill["ClientClaimedAdvances"]?.toString()?.toDoubleOrNull()
        reprintBillId    = s("BillID")
        reprintReadingId = s("ReadingID")
        reprintTimestamp = s("Timestamp")
        val canonicalMonth = s("BillingMonth")
        if (canonicalMonth.matches(Regex("^\\d{4}-\\d{2}$"))) {
            billingMonthCanonical = canonicalMonth
            billingMonthDisplay   = canonicalToDisplayMonth(canonicalMonth)
        }
        // Reprint breakdown comes straight from the persisted Billing row.
        val ib = bill["InstallmentBreakdown"]?.toString()?.takeIf { it.isNotBlank() && it != "[]" }
        if (ib != null) {
            installmentBreakdownJson = ib
            installmentBreakdown = parseInstallmentBreakdown(ib)
        }
        val ab = bill["ArrearsBreakdown"]?.toString()?.takeIf { it.isNotBlank() && it != "[]" }
        if (ab != null) arrearsBreakdown = parseArrearsBreakdown(ab)
        val sb_ = bill["SurchargeBreakdown"]?.toString()?.takeIf { it.isNotBlank() && it != "[]" }
        if (sb_ != null) surchargeBreakdown = parseSurchargeBreakdown(sb_)
        val adb = bill["AdvancesBreakdown"]?.toString()?.takeIf { it.isNotBlank() && it != "[]" }
        if (adb != null) advancesBreakdown = parseAdvancesBreakdown(adb)

        // "REMAINING OBLIGATIONS" section (informational, not charged on this
        // bill): persisted verbatim at save time (see handleAddBill) so the
        // reprint shows the exact figures originally printed rather than a
        // live recomputation that would drift as new payments land.
        futurePayablesBalance = d("FuturePayablesBalance")
        val rp = bill["ReferencePayables"]?.toString()?.takeIf { it.isNotBlank() && it != "[]" }
        referencePayables = if (rp != null) parseReferencePayables(rp) else emptyList()
        referencePayablesBalance = referencePayables.sumOf { it.balance }

        // Admin-promo audit columns. PromoDiscount is the peso amount the
        // server added to the bill's Discounts column at save; PromoApplied
        // is a JSON snapshot of the promo at that moment, so even if the
        // admin later edits or disables the promo, the reprint still shows
        // the exact name / type / amount that was honored on this bill.
        // Note: the `discounts` field already includes promoDiscount (server
        // bakes it in at addBill), so to render the manual line we have to
        // subtract — see buildAndShowPreview's render logic.
        promoDiscount = d("PromoDiscount")
        val promoJsonRaw = bill["PromoApplied"]?.toString()?.trim().orEmpty()
        if (promoJsonRaw.isNotEmpty() && promoJsonRaw != "{}" && !promoJsonRaw.equals("null", ignoreCase = true)) {
            try {
                val parsed = com.google.gson.JsonParser.parseString(promoJsonRaw)
                if (parsed.isJsonObject) {
                    val obj = parsed.asJsonObject
                    fun gs(vararg keys: String): String {
                        for (k in keys) {
                            if (obj.has(k) && !obj.get(k).isJsonNull) return obj.get(k).asString.trim()
                        }
                        return ""
                    }
                    fun gd(vararg keys: String): Double {
                        for (k in keys) {
                            if (obj.has(k) && !obj.get(k).isJsonNull) {
                                return try { obj.get(k).asDouble } catch (_: Exception) { 0.0 }
                            }
                        }
                        return 0.0
                    }
                    promoId          = gs("promoId", "PromoID")
                    promoName        = gs("name", "Name")
                    promoDescription = gs("description", "Description")
                    promoType        = gs("type", "Type").uppercase(Locale.ROOT)
                    promoAmount      = gd("amount", "Amount")
                    promoCap         = gd("cap", "Cap")
                    // Snapshot's computedDiscount wins if the row's PromoDiscount
                    // column is missing/zero (older bills before that column existed).
                    if (promoDiscount <= 0.0) promoDiscount = gd("computedDiscount", "ComputedDiscount")
                }
            } catch (e: Exception) {
                Log.w("SoaPreviewActivity", "PromoApplied parse failed", e)
            }
        }
    }

    /**
     * Render the BothSaved summary, including a divergence section when the
     * client's submitted Arrears/Installment differed from what the server
     * stored (audit columns). Catches future regressions early.
     */
    private fun buildSaveSummary(result: SaveResult.BothSaved): String {
        val sb = StringBuilder()
        sb.append("Reading: Saved online\nBilling: Saved online")
        sb.append("\n\nReading ID: ${result.readingId}")
        sb.append("\nBill ID: ${result.billId}")
        if (arrearsIsServerAuthoritative) {
            sb.append("\n\nArrears (server): ${nf(arrears)}")
            sb.append("\nSurcharges (server): ${nf(surcharges)}")
            sb.append("\nInstallment (server): ${nf(installment)}")
            sb.append("\nAdvances (server): ${nf(advances)}")
            val claimedArr  = clientClaimedArrears
            val claimedInst = clientClaimedInstallment
            val claimedSur  = clientClaimedSurcharges
            val claimedAdv  = clientClaimedAdvances
            val arrDiff  = claimedArr  != null && kotlin.math.abs(claimedArr  - arrears)    > 0.01
            val instDiff = claimedInst != null && kotlin.math.abs(claimedInst - installment) > 0.01
            val surDiff  = claimedSur  != null && kotlin.math.abs(claimedSur  - surcharges) > 0.01
            val advDiff  = claimedAdv  != null && kotlin.math.abs(claimedAdv  - advances)   > 0.01
            if (arrDiff || instDiff || surDiff || advDiff) {
                sb.append("\n\n⚠ Server adjusted values:")
                if (arrDiff)  sb.append("\n  • Arrears: app sent ${nf(claimedArr!!)} → server stored ${nf(arrears)}")
                if (surDiff)  sb.append("\n  • Surcharges: app sent ${nf(claimedSur!!)} → server stored ${nf(surcharges)}")
                if (instDiff) sb.append("\n  • Installment: app sent ${nf(claimedInst!!)} → server stored ${nf(installment)}")
                if (advDiff)  sb.append("\n  • Advances: app sent ${nf(claimedAdv!!)} → server stored ${nf(advances)}")
            }
        }
        return sb.toString()
    }

    private suspend fun db_markReadingSynced(localId: Long, readingId: String) {
        try {
            com.jehydro.billing.db.WaterBillingDatabase
                .getInstance(applicationContext)
                .readingDao()
                .markSynced(localId, readingId)
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "db_markReadingSynced failed", e)
        }
    }

    private fun nf(value: Double): String {
        val nf = NumberFormat.getNumberInstance(Locale.getDefault())
        nf.minimumFractionDigits = 2
        nf.maximumFractionDigits = 2
        return nf.format(value)
    }

    /**
     * Render a "Label : value" row. When the value is too long to fit on one
     * line, wrap on whitespace and indent continuation lines under where the
     * value starts (hanging indent). So a long customer name like
     *   `CUSTOMER   : VALERIO, REYNALD D. JR`
     * becomes:
     *   `CUSTOMER   : VALERIO, REYNALD D.`
     *   `             JR`
     */
    private fun renderLabeledField(sb: StringBuilder, label: String, value: String) {
        val prefix = "$label: "
        val full = prefix + value
        if (full.length <= lineWidth) {
            sb.appendLine(full)
            return
        }
        val indent = " ".repeat(prefix.length)
        val words = value.split(Regex("\\s+")).filter { it.isNotBlank() }
        var current = StringBuilder(prefix)
        for (w in words) {
            val sep = if (current.toString() == prefix || current.toString() == indent) "" else " "
            if (current.length + sep.length + w.length <= lineWidth) {
                current.append(sep).append(w)
            } else {
                sb.appendLine(current.toString())
                current = StringBuilder(indent).append(w)
            }
        }
        if (current.toString().trim().isNotEmpty()) sb.appendLine(current.toString())
    }

    /**
     * Drop any " — description" / " - description" suffix from a payable
     * label, leaving just the canonical type name ("Installation Fee",
     * "Pipe Hose / Materials"). The em-dash also breaks on thermal printers
     * with limited code pages — printing only the base avoids the "?" glyph.
     */
    private fun stripDescription(label: String): String =
        label.substringBefore(" — ").substringBefore(" - ").trim()

    /**
     * Receipt label for the admin-promo bullet line — just the promo name
     * (e.g. "Service Credit"). The type/amount/cap details live on the web
     * Promos page and on the bill's PromoApplied audit JSON; printing them
     * on the customer receipt added clutter without clarifying the discount.
     * Falls back to "Admin promo" when the snapshot is missing a name
     * (older bills generated before PromoApplied existed).
     */
    private fun buildPromoReceiptLabel(): String =
        promoName.ifBlank { "Admin promo" }

    /**
     * Render one breakdown item:
     *
     *   *<Label>            <amount>
     *      (N mo)
     *
     * — or, when the label is too long to share a line with the amount, wrap
     * the label onto a second line with the (N mo) suffix and let the amount
     * land on whichever line has room. Continuation lines use deeper indent
     * (no asterisk) for visual clarity.
     */
    private fun renderBreakdownItem(
        sb: StringBuilder,
        label: String,
        months: Int,
        amount: String
    ) {
        val bullet = "  *"
        val contIndent = "    "
        val monthsTxt = if (months > 0) "(${months} mo)" else ""
        val bulletLabel = bullet + label

        // Preferred: label + amount on one line, months on the next indented line.
        if (bulletLabel.length + 1 + amount.length <= lineWidth) {
            val padding = lineWidth - bulletLabel.length - amount.length
            sb.appendLine(bulletLabel + " ".repeat(padding.coerceAtLeast(1)) + amount)
            if (monthsTxt.isNotEmpty()) sb.appendLine(contIndent + monthsTxt)
            return
        }

        // Fallback: wrap label (plus the months suffix) across multiple lines,
        // amount sits on the last line if it fits.
        val joined = if (monthsTxt.isNotEmpty()) "$label $monthsTxt" else label
        val words = joined.split(Regex("\\s+")).filter { it.isNotBlank() }
        val lines = mutableListOf<String>()
        var current = StringBuilder(bullet)
        var indent = bullet
        for (w in words) {
            val sep = if (current.length == indent.length) "" else " "
            if (current.length + sep.length + w.length <= lineWidth) {
                current.append(sep).append(w)
            } else {
                lines.add(current.toString())
                current = StringBuilder(contIndent).append(w)
                indent = contIndent
            }
        }
        if (current.length > indent.length) lines.add(current.toString())

        val lastLine = lines.removeAt(lines.size - 1)
        for (l in lines) sb.appendLine(l)
        if (lastLine.length + 1 + amount.length <= lineWidth) {
            val padding = lineWidth - lastLine.length - amount.length
            sb.appendLine(lastLine + " ".repeat(padding.coerceAtLeast(1)) + amount)
        } else {
            sb.appendLine(lastLine)
            val padding = (lineWidth - amount.length).coerceAtLeast(1)
            sb.appendLine(" ".repeat(padding) + amount)
        }
    }

    /**
     * Render `label  ........  amount` to the receipt buffer.
     *
     * Strategy:
     *  1. If `label + amount` fit on one line, use that (best case).
     *  2. Otherwise wrap the label across multiple lines using a HANGING INDENT
     *     equal to the leading whitespace of `label` (no bullets / dots on the
     *     continuation lines — that's what made the old layout look ratty).
     *     The amount goes on its OWN right-aligned line below.
     */
    private fun renderItemizedLine(sb: StringBuilder, label: String, amount: String) {
        val trimmedEnd = label.trimEnd()
        // One-line case: label + at least one space + amount fits in lineWidth.
        if (trimmedEnd.length + 1 + amount.length <= lineWidth) {
            val padding = lineWidth - trimmedEnd.length - amount.length
            sb.appendLine(trimmedEnd + " ".repeat(padding.coerceAtLeast(1)) + amount)
            return
        }

        // Multi-line case: label wraps with hanging indent; amount sits alone.
        val leadingSpaces = trimmedEnd.takeWhile { it == ' ' }
        val indent = " ".repeat(leadingSpaces.length)
        val body = trimmedEnd.substring(leadingSpaces.length)
        val words = body.split(Regex("\\s+")).filter { it.isNotBlank() }
        val lines = mutableListOf<String>()
        var current = StringBuilder(indent)
        for (w in words) {
            val attempt = if (current.length == indent.length) current.length + w.length
                          else current.length + 1 + w.length
            if (attempt <= lineWidth) {
                if (current.length > indent.length) current.append(" ")
                current.append(w)
            } else {
                lines.add(current.toString())
                current = StringBuilder(indent).append(w)
            }
        }
        if (current.length > indent.length) lines.add(current.toString())

        for (line in lines) sb.appendLine(line)
        // Amount alone on its own line, right-aligned.
        val padding = (lineWidth - amount.length).coerceAtLeast(1)
        sb.appendLine(" ".repeat(padding) + amount)
    }

    private fun parseInstallmentBreakdown(json: String?): List<InstallmentItem> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
            val list: List<Map<String, Any?>> = Gson().fromJson(json, type) ?: return emptyList()
            list.mapNotNull { row ->
                val monthlyDue = (row["monthlyDue"] as? Number)?.toDouble()
                    ?: row["monthlyDue"]?.toString()?.toDoubleOrNull() ?: 0.0
                if (monthlyDue <= 0.0) return@mapNotNull null
                val label = row["label"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: row["description"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: row["payableType"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: "Installment"
                InstallmentItem(
                    payableId = row["payableId"]?.toString().orEmpty(),
                    payableType = row["payableType"]?.toString().orEmpty(),
                    label = label,
                    monthlyDue = monthlyDue,
                    balanceBefore = (row["balanceBefore"] as? Number)?.toDouble()
                        ?: row["balanceBefore"]?.toString()?.toDoubleOrNull() ?: 0.0,
                    balanceAfter = (row["balanceAfter"] as? Number)?.toDouble()
                        ?: row["balanceAfter"]?.toString()?.toDoubleOrNull() ?: 0.0,
                    termMonths = (row["termMonths"] as? Number)?.toInt()
                        ?: row["termMonths"]?.toString()?.toIntOrNull() ?: 0,
                    monthsRemaining = (row["monthsRemaining"] as? Number)?.toInt()
                        ?: row["monthsRemaining"]?.toString()?.toIntOrNull() ?: 0
                )
            }
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "parseInstallmentBreakdown failed", e)
            emptyList()
        }
    }

    private fun parseArrearsBreakdown(json: String?): List<ArrearsItem> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
            val list: List<Map<String, Any?>> = Gson().fromJson(json, type) ?: return emptyList()
            list.mapNotNull { row -> mapToArrearsItem(row) }
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "parseArrearsBreakdown failed", e)
            emptyList()
        }
    }

    /**
     * Build an [ArrearsItem] from a generic JSON map. Used both when reading
     * the BillingActivity intent extra and when parsing addBill's `bill`
     * response object after save.
     */
    private fun mapToArrearsItem(row: Map<String, Any?>): ArrearsItem? {
        val balance = (row["balance"] as? Number)?.toDouble()
            ?: row["balance"]?.toString()?.toDoubleOrNull()
            ?: (row["Balance"] as? Number)?.toDouble()
            ?: row["Balance"]?.toString()?.toDoubleOrNull()
            ?: 0.0
        if (balance <= 0.0) return null
        val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase().orEmpty()
        val billingMonth = (row["billingMonth"] ?: row["BillingMonth"])?.toString()?.trim().orEmpty()
        val billId = (row["billId"] ?: row["BillID"])?.toString()?.trim().orEmpty()
        val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
        val rawLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
        val label = rawLabel.ifEmpty {
            when (source) {
                "BILLING_ROW"     -> if (billingMonth.isNotEmpty()) "${friendlyBillingMonth(billingMonth)} Bill" else "Prior bill"
                "ARREARS_PAYABLE" -> if (billingMonth.isNotEmpty()) "Migrated arrears (${friendlyBillingMonth(billingMonth)})" else "Migrated arrears"
                else              -> "Arrears"
            }
        }
        return ArrearsItem(source, label, balance, billingMonth, billId, payableId)
    }

    private fun parseSurchargeBreakdown(json: String?): List<SurchargeItem> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
            val list: List<Map<String, Any?>> = Gson().fromJson(json, type) ?: return emptyList()
            list.mapNotNull { row -> mapToSurchargeItem(row) }
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "parseSurchargeBreakdown failed", e)
            emptyList()
        }
    }

    private fun mapToSurchargeItem(row: Map<String, Any?>): SurchargeItem? {
        fun d(v: Any?): Double = (v as? Number)?.toDouble()
            ?: v?.toString()?.toDoubleOrNull() ?: 0.0
        val amount = d(row["amount"] ?: row["Amount"])
        if (amount <= 0.0) return null
        val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase().orEmpty()
        val billingMonth = (row["billingMonth"] ?: row["BillingMonth"])?.toString()?.trim().orEmpty()
        val billId = (row["billId"] ?: row["BillID"])?.toString()?.trim().orEmpty()
        val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
        val base = d(row["base"] ?: row["Base"])
        val rate = d(row["rate"] ?: row["Rate"])
        val rawLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
        val label = rawLabel.ifEmpty {
            when (source) {
                "BILLING_ROW"     -> if (billingMonth.isNotEmpty()) "${friendlyBillingMonth(billingMonth)} Bill" else "Prior bill"
                "ARREARS_PAYABLE" -> if (billingMonth.isNotEmpty()) "Migrated arrears (${friendlyBillingMonth(billingMonth)})" else "Migrated arrears"
                else              -> "Surcharge"
            }
        }
        return SurchargeItem(source, label, base, rate, amount, billingMonth, billId, payableId)
    }

    private fun parseAdvancesBreakdown(json: String?): List<AdvanceItem> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
            val list: List<Map<String, Any?>> = Gson().fromJson(json, type) ?: return emptyList()
            list.mapNotNull { row -> mapToAdvanceItem(row) }
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "parseAdvancesBreakdown failed", e)
            emptyList()
        }
    }

    private fun mapToAdvanceItem(row: Map<String, Any?>): AdvanceItem? {
        fun d(v: Any?): Double = (v as? Number)?.toDouble()
            ?: v?.toString()?.toDoubleOrNull() ?: 0.0
        val amount = d(row["amount"] ?: row["Amount"])
        if (amount <= 0.0) return null
        val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase().orEmpty()
        val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
        val description = (row["description"] ?: row["Description"])?.toString()?.trim().orEmpty()
        val rawLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
        val label = rawLabel.ifEmpty {
            if (description.lowercase().contains("pipe hose") ||
                description.lowercase().contains("pipe-hose")) "Pipe-hose credit"
            else "Advance credit"
        }
        // `remainingAfter` is set by BillingActivity.capAdvancesForBill (or by
        // the server post-save / on reprint). When absent the credit was
        // either fully consumed by this bill or we're on a legacy payload —
        // both safely default to 0 (no carry-over hint).
        val remainingAfter = d(row["remainingAfter"] ?: row["RemainingAfter"])
        return AdvanceItem(source, label, amount, payableId, description, remainingAfter)
    }

    private fun parseReferencePayables(json: String?): List<ReferencePayable> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
            val list: List<Map<String, Any?>> = Gson().fromJson(json, type) ?: return emptyList()
            list.mapNotNull { row ->
                val balance = (row["balance"] as? Number)?.toDouble()
                    ?: row["balance"]?.toString()?.toDoubleOrNull() ?: 0.0
                if (balance <= 0.0) return@mapNotNull null
                val label = row["label"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: row["description"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: row["payableType"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: "Other"
                ReferencePayable(label, balance)
            }
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "parseReferencePayables failed", e)
            emptyList()
        }
    }

    @SuppressLint("HardwareIds")
    private fun fetchAndroidId(): String =
        Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID)
            ?.takeIf { it.isNotBlank() } ?: "UNKNOWN"

    private fun buildAndShowPreview(
        timestampOverride: String,
        readingId: String = "PENDING",
        billId: String = "PENDING"
    ) {
        val prevS = nf(prev)
        val currS = nf(curr)
        val consS = nf(cons)
        val currentAmountS = nf(currentAmount)
        val arrearsS = nf(arrears)
        val surchargesS = nf(surcharges)
        val installmentS = nf(installment)
        // `discounts` is the MANUAL discount only; `promoDiscount` is the
        // admin-promo amount, rendered as a separate bulleted line under
        // Discounts. Total math uses the combined deduction so the receipt's
        // AMOUNT DUE THIS MONTH matches what handleAddBill stores.
        val totalDiscount = discounts + promoDiscount
        val discountsS = nf(totalDiscount)
        // Cap Advances at the bill gross (everything else minus discounts) so
        // the printed AMOUNT DUE THIS MONTH can never be negative. Any
        // leftover advance stays on the customer's ADVANCE_PAYMENT credit and
        // carries over to next month — server-side bookkeeping handles it.
        val grossBeforeAdvances = (
            currentAmount + arrears + surcharges + installment - totalDiscount
        ).coerceAtLeast(0.0)
        val advancesApplied = advances.coerceAtMost(grossBeforeAdvances)
        val advancesS = nf(advancesApplied)
        val totalAmount = (grossBeforeAdvances - advancesApplied).coerceAtLeast(0.0)
        val totalAmountS = nf(totalAmount)
        // AMOUNT AFTER DUE DATE = totalAmount + penalty.
        // Penalty base excludes installment — installment plans carry their own
        // deferred-interest logic, so penalizing them here would double-charge.
        // Advances/discounts still net out of the base (clamped at zero) so
        // credits shrink what gets penalized.
        // Penalty rate is intentionally NOT printed on the receipt.
        val penaltyBase = (currentAmount + arrears + surcharges - advancesApplied - totalDiscount)
            .coerceAtLeast(0.0)
        val afterDueSurcharge: Double =
            if (surchargeWaived.equals("YES", ignoreCase = true)) 0.0
            else penaltyBase * 0.10
        val totalAfterDue = totalAmount + afterDueSurcharge
        val totalAfterDueS = nf(totalAfterDue)

        val prettyTsFormat = SimpleDateFormat("MMM dd, yyyy hh:mm a", Locale.getDefault())
        val tsToShow = if (timestampOverride.isNotBlank()) timestampOverride else prettyTsFormat.format(Date())

        fun dashLine(): String = "-".repeat(lineWidth)
        fun center(s: String): String {
            val clean = s.trim()
            if (clean.length >= lineWidth) return clean.take(lineWidth)
            val pad = (lineWidth - clean.length) / 2
            return " ".repeat(pad) + clean
        }

        fun rightAlignLine(label: String, value: String): String {
            val lbl = label.trim()
            val valStr = value.trim()
            val spaceCount = (lineWidth - lbl.length - valStr.length).coerceAtLeast(1)
            return lbl + " ".repeat(spaceCount) + valStr
        }

        fun rightAlignWithUnit(label: String, unit: String, value: String): String {
            val lbl = label.trim()
            val u = unit.trim()
            val valStr = value.trim()
            val clusterLen = u.length + 1 + valStr.length
            val spaceCount = (lineWidth - lbl.length - clusterLen).coerceAtLeast(1)
            return lbl + " ".repeat(spaceCount) + u + " " + valStr
        }

        fun wrapAndCenter(text: String): List<String> {
            val words = text.trim().split(Regex("\\s+"))
            val lines = mutableListOf<String>()
            var cur = StringBuilder()

            for (w in words) {
                if (cur.isEmpty()) {
                    cur.append(w)
                } else {
                    if (cur.length + 1 + w.length <= lineWidth) {
                        cur.append(" ").append(w)
                    } else {
                        lines.add(center(cur.toString()))
                        cur = StringBuilder(w)
                    }
                }
            }
            if (cur.isNotEmpty()) lines.add(center(cur.toString()))
            return lines
        }

        val sb = StringBuilder()
        // Logo sits directly above this line — no leading blank lines so the
        // header butts right up under the image.
        sb.appendLine(center("JE HYDRO ISABEL INC."))
        sb.appendLine(center("Water Billing"))
        sb.appendLine()
        sb.appendLine(center("STATEMENT OF ACCOUNT"))
        sb.appendLine()
        sb.appendLine(center("Billing Month: $billingMonthDisplay"))
        sb.appendLine(dashLine())
        sb.appendLine(dashLine())

        renderLabeledField(sb, "CUSTOMER   ", customer)
        renderLabeledField(sb, "Account No.", accountNo)
        renderLabeledField(sb, "Meter No.  ", meterNo)
        if (address.isNotBlank()) renderLabeledField(sb, "Address    ", address)
        renderLabeledField(sb, "Type       ", type)
        sb.appendLine(dashLine())

        sb.appendLine(rightAlignLine("Present. Rdg.", currS))
        sb.appendLine(rightAlignLine("Previous. Rdg.", prevS))
        sb.appendLine(rightAlignWithUnit("Consumption", "cu.m.", consS))
        sb.appendLine(dashLine())

        // Billing period sits right under consumption (per customer preference)
        if (periodFrom.isNotBlank()) sb.appendLine(rightAlignLine("Period from", periodFrom))
        if (periodTo.isNotBlank())   sb.appendLine(rightAlignLine("Period to",   periodTo))
        if (periodFrom.isNotBlank() || periodTo.isNotBlank()) sb.appendLine(dashLine())

        sb.appendLine(center("WATER BILL THIS MONTH"))
        sb.appendLine(rightAlignLine("Current Due", currentAmountS))

        // Arrears + Surcharges rows:
        //  - If we have a per-source breakdown, print the header alone and
        //    let the itemized lines below carry the figures (matches how the
        //    Installment row is rendered).
        //  - Otherwise fall back to a single right-aligned amount line.
        //
        // No "(est.)" suffix: the same computeArrearsForNewBill_ /
        // computePastDueSurchargeForNewBill_ helpers run in both the preview
        // (handleGetAdjustments) and the save (handleAddBill), so the numbers
        // are effectively identical. The Save Summary still surfaces any
        // divergence after save (e.g. a payment landed mid-flow).
        if (arrearsBreakdown.isNotEmpty()) {
            sb.appendLine("Arrears:")
            for (item in arrearsBreakdown) {
                renderBreakdownItem(sb, stripDescription(item.label), 0, nf(item.balance))
            }
        } else {
            sb.appendLine(rightAlignLine("Arrears", arrearsS))
        }

        if (surchargeBreakdown.isNotEmpty()) {
            sb.appendLine("Surcharges:")
            for (item in surchargeBreakdown) {
                renderBreakdownItem(sb, stripDescription(item.label), 0, nf(item.amount))
            }
        } else {
            sb.appendLine(rightAlignLine("Surcharges", surchargesS))
        }

        // Installment row:
        //  - If we have a per-plan breakdown, print the label alone (the
        //    itemized lines below carry the figures, so showing the rolled-up
        //    amount here is redundant).
        //  - Otherwise fall back to the legacy right-aligned amount line.
        if (installmentBreakdown.isNotEmpty()) {
            sb.appendLine("Installment (this month)")
            for (item in installmentBreakdown) {
                renderBreakdownItem(
                    sb,
                    stripDescription(item.label),
                    item.monthsRemaining,
                    nf(item.monthlyDue)
                )
            }
            sb.appendLine()
        } else {
            sb.appendLine(rightAlignLine("Installment (this month)", installmentS))
        }

        // Advances: same render rule as Arrears/Surcharges. When there's a
        // per-source breakdown (one bullet per consumed ADVANCE_PAYMENT credit),
        // print the header alone and bullet each contributor. Otherwise fall
        // back to a single right-aligned amount line.
        if (advancesBreakdown.isNotEmpty()) {
            sb.appendLine("Advances:")
            for (item in advancesBreakdown) {
                renderBreakdownItem(sb, stripDescription(item.label), 0, nf(item.amount))
                // Carry-over hint: when this credit wasn't fully consumed
                // by the current bill, surface the leftover so the customer
                // knows it stays as available credit for next month.
                if (item.remainingAfter > 0.0) {
                    sb.appendLine("       ₱${nf(item.remainingAfter)} carries over")
                }
            }
        } else {
            sb.appendLine(rightAlignLine("Advances", advancesS))
        }
        // Discounts row — when an admin promo is applied, render a header +
        // bulleted breakdown (matches the Arrears/Surcharges style above);
        // otherwise keep the legacy single right-aligned line so receipts
        // for promo-free bills look identical to the prior format.
        if (promoDiscount > 0.0) {
            sb.appendLine("Discounts:")
            if (discounts > 0.0) {
                renderBreakdownItem(sb, "Manual discount", 0, nf(discounts))
            }
            val promoLabel = buildPromoReceiptLabel()
            renderBreakdownItem(sb, promoLabel, 0, nf(promoDiscount))
        } else {
            sb.appendLine(rightAlignLine("Discounts", discountsS))
        }
        sb.appendLine(dashLine())

        sb.appendLine(rightAlignLine("AMOUNT DUE THIS MONTH", totalAmountS))
        sb.appendLine(dashLine())

        // Due-date / penalty / after-due block. Penalty is shown as a plain
        // peso figure — we deliberately do NOT print the "10%" rate.
        if (dueDate.isNotBlank()) sb.appendLine(rightAlignLine("DUE DATE", dueDate))
        sb.appendLine()
        if (afterDueSurcharge > 0.0) {
            sb.appendLine(rightAlignLine("Penalty", nf(afterDueSurcharge)))
            sb.appendLine(rightAlignLine("AMOUNT AFTER DUE DATE", totalAfterDueS))
            sb.appendLine(dashLine())
        } else if (surchargeWaived.equals("YES", ignoreCase = true)) {
            sb.appendLine(center("(Penalty waived)"))
            sb.appendLine(dashLine())
        }
        if (disconnectDate.isNotBlank()) sb.appendLine(rightAlignLine("DISCONNECTION DATE", disconnectDate))
        sb.appendLine(dashLine())

        // ── REMAINING OBLIGATIONS (NOT due this month — informational) ──
        val hasFuture = installmentBreakdown.any { it.balanceAfter > 0.0 }
        val hasReference = referencePayables.isNotEmpty()
        if (hasFuture || hasReference) {
            sb.appendLine(center("REMAINING OBLIGATIONS"))
            sb.appendLine(center("NOT charged on this bill"))
            sb.appendLine(dashLine())

            if (hasFuture) {
                sb.appendLine("Future installment balance:")
                for (item in installmentBreakdown) {
                    if (item.balanceAfter <= 0.0) continue
                    val left = (item.monthsRemaining - 1).coerceAtLeast(0)
                    renderBreakdownItem(
                        sb,
                        stripDescription(item.label),
                        left,
                        nf(item.balanceAfter)
                    )
                }
            }

            if (hasReference) {
                if (hasFuture) sb.appendLine()
                sb.appendLine("Other payables (no plan):")
                for (item in referencePayables) {
                    renderBreakdownItem(
                        sb,
                        stripDescription(item.label),
                        0,
                        nf(item.balance)
                    )
                }
            }

            val remainingTotal = futurePayablesBalance + referencePayablesBalance
            sb.appendLine(dashLine())
            sb.appendLine(rightAlignLine("REMAINING OBLIGATIONS", nf(remainingTotal)))
            sb.appendLine(dashLine())

            sb.appendLine(center("OVERALL OUTSTANDING"))
            sb.appendLine(rightAlignLine("This Month", totalAmountS))
            sb.appendLine(rightAlignLine("Remaining Obligations", nf(remainingTotal)))
            sb.appendLine(dashLine())
            sb.appendLine(
                rightAlignLine("TOTAL OUTSTANDING", nf(totalAmount + remainingTotal))
            )
            sb.appendLine(dashLine())
        }

        val readerToShow = reader.trim().ifBlank { "N/A" }
        sb.appendLine(rightAlignLine("Meter Reader", readerToShow))
        sb.appendLine(rightAlignLine("Timestamp", tsToShow))
        // Bill / Reading identifiers live here at the bottom so the top of the
        // receipt stays focused on customer + amounts.
        sb.appendLine(rightAlignLine("Bill ID", billId))
        sb.appendLine(rightAlignLine("Reading ID", readingId))
        if (reprintMode) {
            sb.appendLine(center("*** REPRINT ***"))
        }
        sb.appendLine(dashLine())

        val footer2 = "THIS IS NOT VALID AS AN OFFICIAL RECEIPT. THIS SERVES AS A DISCONNECTION NOTICE IF NOT PAID ON TIME"
        for (ln in wrapAndCenter(footer2)) sb.appendLine(ln)
        sb.appendLine(dashLine())
        sb.appendLine()

        val footer3 = "Thank you for your continued trust and support. For inquiries call (05)3832-4054 or email jehbec.barugo@gmail.com"
        for (ln in wrapAndCenter(footer3)) sb.appendLine(ln)
        sb.appendLine()

        soaTextPlain = sb.toString()
        // The on-screen preview gets the spanned (bolded) version. The plain
        // String is kept for the ESC/POS thermal-printer path, which injects
        // bold commands line-by-line on its own.
        txtSoaPreview.text = buildSoaSpanned(soaTextPlain)
    }

    // Build the string payload encoded into the QR. Modify to your desired format / URL.
    private fun buildQrContent(
        account: String,
        customer: String,
        meter: String,
        total: String,
        due: String
    ): String {
        val acct = account.ifBlank { "UNKNOWN" }
        val cust = customer.ifBlank { "UNKNOWN" }
        val mtr  = meter.ifBlank { "UNKNOWN" }
        val dueS = due.ifBlank { "N/A" }
        return "Customer:$cust|Account:$acct|Meter:$mtr|Total:$total|Due:$dueS"
    }

    // Generate a QR bitmap via ZXing
    private fun generateQrBitmap(content: String, sizePx: Int): Bitmap? {
        return try {
            val hints = HashMap<EncodeHintType, Any>().apply {
                put(EncodeHintType.MARGIN, 1)
                put(EncodeHintType.CHARACTER_SET, "UTF-8")
            }
            val writer = QRCodeWriter()
            val bitMatrix: BitMatrix = writer.encode(content, BarcodeFormat.QR_CODE, sizePx, sizePx, hints)
            val width = bitMatrix.width
            val height = bitMatrix.height
            val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            for (x in 0 until width) {
                for (y in 0 until height) {
                    bmp.setPixel(x, y, if (bitMatrix.get(x, y)) Color.BLACK else Color.WHITE)
                }
            }
            bmp
        } catch (e: Exception) {
            Log.e("SoaPreviewActivity", "generateQrBitmap failed", e)
            null
        }
    }

    // ===== PDF helpers (A4 one-page, text only) =====

    private fun mmToPdfPoints(mm: Float): Int {
        val inches = mm / 25.4f
        return ceil(inches * 72f).toInt()
    }

    private fun measureMaxLineWidthPx(text: String, paint: TextPaint): Float {
        var max = 0f
        for (ln in text.split("\n")) {
            val w = paint.measureText(ln)
            if (w > max) max = w
        }
        return max
    }

    private fun findBestTextSizeToFitWidth(
        plainText: String,
        basePaint: TextPaint,
        maxWidthPx: Int,
        minSp: Float = 6f,
        maxSp: Float = 12f
    ): Float {
        val dm = resources.displayMetrics
        fun spToPx(sp: Float) = sp * dm.scaledDensity

        var low = minSp
        var high = maxSp
        var best = minSp

        for (_i in 0 until 18) {
            val mid = (low + high) / 2f
            basePaint.textSize = spToPx(mid)

            val maxLine = measureMaxLineWidthPx(plainText, basePaint)
            if (maxLine <= maxWidthPx) {
                best = mid
                low = mid
            } else {
                high = mid
            }
        }
        return best
    }

    private fun saveSoaAsPdfReturningUri(plainText: String): android.net.Uri? {
        // A4 PAGE (Portrait)
        val pageWidth = 595
        val pageHeight = 842

        val marginLeft = 20f
        val marginTop = 20f
        val marginRight = 20f
        val marginBottom = 20f

        val contentWidth = (pageWidth - marginLeft - marginRight).toInt()
        val contentHeight = (pageHeight - marginTop - marginBottom).toInt()

        val textPaint = TextPaint().apply {
            isAntiAlias = true
            color = Color.BLACK
            typeface = Typeface.MONOSPACE
            textSize = 10f
        }

        // Spanned text carries BOLD styling for "important" lines; StaticLayout
        // honours StyleSpans automatically when drawn.
        val spanned = buildSoaSpanned(plainText)

        fun buildLayoutForSize(textSizePx: Float): StaticLayout {
            textPaint.textSize = textSizePx
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                StaticLayout.Builder
                    .obtain(spanned, 0, spanned.length, textPaint, contentWidth)
                    .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                    .setLineSpacing(0f, 1f)
                    .setIncludePad(false)
                    .build()
            } else {
                @Suppress("DEPRECATION")
                StaticLayout(spanned, textPaint, contentWidth, Layout.Alignment.ALIGN_NORMAL, 1f, 0f, false)
            }
        }

        var low = 6f
        var high = 12f
        var best = low
        for (_i in 0 until 18) {
            val mid = (low + high) / 2f
            val layout = buildLayoutForSize(mid)
            if (layout.height <= contentHeight) {
                best = mid
                low = mid
            } else {
                high = mid
            }
        }

        val finalLayout = buildLayoutForSize(best)

        val document = android.graphics.pdf.PdfDocument()
        val pageInfo = android.graphics.pdf.PdfDocument.PageInfo.Builder(pageWidth, pageHeight, 1).create()
        val page = document.startPage(pageInfo)
        val canvas = page.canvas

        canvas.drawColor(Color.WHITE)

        // Render JE HYDRO ISABEL INC. logo at the top of the page in monochrome.
        var textY = marginTop
        val pdfLogo = loadJehiiLogoBitmap(targetWidthPx = 100)
        if (pdfLogo != null) {
            val grayLogo = toGrayscaleBitmap(pdfLogo)
            val logoX = (pageWidth - grayLogo.width) / 2f
            val logoY = marginTop
            canvas.drawBitmap(grayLogo, logoX, logoY, null)
            textY = logoY + grayLogo.height + 8f
        }

        canvas.save()
        canvas.translate(marginLeft, textY)
        finalLayout.draw(canvas)
        canvas.restore()

        document.finishPage(page)

        val filename = "SOA_${accountNo}_${System.currentTimeMillis()}.pdf"
        var savedUri: android.net.Uri? = null

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, filename)
                    put(MediaStore.MediaColumns.MIME_TYPE, "application/pdf")
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/NemeXUS")
                }
                val resolver = applicationContext.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    resolver.openOutputStream(uri).use { out ->
                        document.writeTo(out)
                    }
                    savedUri = uri
                }
            } else {
                val dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: filesDir
                if (!dir.exists()) dir.mkdirs()
                val file = File(dir, filename)
                FileOutputStream(file).use { out ->
                    document.writeTo(out)
                }
                savedUri = FileProvider.getUriForFile(
                    this,
                    "${applicationContext.packageName}.fileprovider",
                    file
                )
            }
        } catch (e: Exception) {
            e.printStackTrace()
            savedUri = null
        } finally {
            document.close()
        }

        return savedUri
    }

    private fun openSavedPdf(uri: android.net.Uri) {
        try {
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/pdf")
                flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK
            }
            startActivity(Intent.createChooser(viewIntent, "Open PDF"))
        } catch (e: Exception) {
            e.printStackTrace()
            Toast.makeText(this, "No app to open PDF.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun sharePdf(uri: android.net.Uri) {
        try {
            val share = Intent(Intent.ACTION_SEND).apply {
                type = "application/pdf"
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(share, "Share PDF"))
        } catch (e: Exception) {
            e.printStackTrace()
            Toast.makeText(this, "No app to share PDF.", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Print the SOA body via the printer's native text mode (compact
     * layout), followed by a QR code + label at the bottom.
     *
     * The logo is intentionally omitted: helper.printBitmap raced with
     * subsequent printText calls and truncated the logo to a fragment,
     * and the workarounds (raster-via-printText, callback-blocked
     * background print) each introduced new failures. Body text + QR
     * is the last reliably-working combination.
     */
    private fun printWithIminIncludingLogo(plainText: String) {
        try {
            val helper = PrinterHelper.getInstance()
            val paperWidthPx = 384
            helper.setPageFormat(58)
            helper.initPrinterParams()

            // 1) Body text — native printer font, compact layout.
            val boldOn       = byteArrayOf(0x1B, 0x45, 0x01)
            val boldOff      = byteArrayOf(0x1B, 0x45, 0x00)
            val doubleHeight = byteArrayOf(0x1D, 0x21, 0x10)
            val normalSize   = byteArrayOf(0x1D, 0x21, 0x00)
            val alignCenter  = byteArrayOf(0x1B, 0x61, 0x01)
            val alignLeft    = byteArrayOf(0x1B, 0x61, 0x00)

            for (line in plainText.split("\n")) {
                val emphasized = isEmphasisLine(line)
                val bold = isBoldLine(line) || emphasized
                if (emphasized) sendEscPosCommand(helper, doubleHeight)
                if (bold) sendEscPosCommand(helper, boldOn)
                // Thermal printers default to a code page without 'Ñ' (and
                // other accented Latin letters), which would silently drop
                // those characters. Transliterate at the boundary so the
                // printed receipt shows the closest ASCII equivalent (e.g.
                // PIÑEDA → PINEDA) — UI / PDF still keep the original.
                helper.printText(EscPosPrinter.sanitizeForPrint(line) + "\n", null)
                if (bold) sendEscPosCommand(helper, boldOff)
                if (emphasized) sendEscPosCommand(helper, normalSize)
            }

            // 2) QR code (centered, ~35% of paper width) + label.
            try {
                val gross = (currentAmount + arrears + surcharges + installment - discounts - promoDiscount)
                    .coerceAtLeast(0.0)
                val applied = advances.coerceAtMost(gross)
                val totalAmount = (gross - applied).coerceAtLeast(0.0)
                val qrContent = buildQrContent(accountNo, customer, meterNo, nf(totalAmount), dueDate)
                val qrRaw = generateQrBitmap(qrContent, 256)
                if (qrRaw != null) {
                    val targetQrW = (paperWidthPx * 0.35f).toInt()
                    val scaledQr = Bitmap.createScaledBitmap(qrRaw, targetQrW, targetQrW, true)
                    val centeredQr = padBitmapToCenter(scaledQr, paperWidthPx)
                    helper.printText("\n", null)
                    helper.printBitmap(centeredQr, null)
                    sendEscPosCommand(helper, alignCenter)
                    helper.printText("Scan to view / pay\n", null)
                    sendEscPosCommand(helper, alignLeft)
                }
            } catch (qrEx: Exception) {
                Log.w("SoaPreviewActivity", "iMin QR footer skipped: ${qrEx.message}")
            }

            helper.printAndFeedPaper(80)
            Toast.makeText(this, "Print job sent to iMin printer.", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            e.printStackTrace()
            printWithImin(plainText)
            Toast.makeText(this, "Printing error; fallback to text print.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun composeSoaBitmap(plainText: String, targetWidthPx: Int): Bitmap {
        val paddingTop = 12.dpToPx()
        val paddingBetween = 8.dpToPx()
        val leftRightPadding = 8.dpToPx()

        val logoBitmap = try {
            val logoDrawable = ContextCompat.getDrawable(this, R.drawable.nx_water_bill)
            when {
                logoDrawable == null -> null
                logoDrawable is BitmapDrawable -> logoDrawable.bitmap
                else -> {
                    val w = logoDrawable.intrinsicWidth.takeIf { it > 0 } ?: 200
                    val h = logoDrawable.intrinsicHeight.takeIf { it > 0 } ?: 80
                    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                    val c = Canvas(bmp)
                    logoDrawable.setBounds(0, 0, c.width, c.height)
                    logoDrawable.draw(c)
                    bmp
                }
            }
        } catch (_: Exception) {
            null
        }?.let { original ->
            // Match the on-screen 30dp preview footprint (~25% of paper width).
            val maxLogoWidth = (targetWidthPx * 0.25f).toInt()
            val scaledW = original.width.coerceAtMost(maxLogoWidth)
            val scaledH = (original.height * (scaledW.toFloat() / original.width)).toInt()
            Bitmap.createScaledBitmap(original, scaledW, scaledH, true)
        }

        val textPaint = TextPaint().apply {
            isAntiAlias = true
            textSize = 12f * resources.displayMetrics.scaledDensity
            color = Color.BLACK
            typeface = Typeface.MONOSPACE
        }

        val textAvailWidth = targetWidthPx - leftRightPadding * 2

        // Use the spanned (bolded) text so the printed bitmap also shows bold
        // on the important lines.
        val spannedForBitmap = buildSoaSpanned(plainText)

        val textLayout: StaticLayout = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            StaticLayout.Builder.obtain(spannedForBitmap, 0, spannedForBitmap.length, textPaint, textAvailWidth)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setLineSpacing(0f, 1f)
                .setIncludePad(true)
                .build()
        } else {
            @Suppress("DEPRECATION")
            StaticLayout(spannedForBitmap, textPaint, textAvailWidth, Layout.Alignment.ALIGN_NORMAL, 1f, 0f, true)
        }

        val composeGross = (currentAmount + arrears + surcharges + installment - discounts - promoDiscount)
            .coerceAtLeast(0.0)
        val composeApplied = advances.coerceAtMost(composeGross)
        val totalAmount = (composeGross - composeApplied).coerceAtLeast(0.0)
        val totalS = nf(totalAmount)
        val qrContent = buildQrContent(accountNo, customer, meterNo, totalS, dueDate)
        val qrBmpRaw = generateQrBitmap(qrContent, 256)
        val qrBmp = qrBmpRaw?.let {
            val maxQrW = (targetWidthPx * 0.35f).toInt()
            Bitmap.createScaledBitmap(it, maxQrW, maxQrW, true)
        }

        val logoHeight = logoBitmap?.height ?: 0
        val qrHeight = qrBmp?.height ?: 0
        val totalHeight = paddingTop + logoHeight + (if (logoHeight > 0) paddingBetween else 0) +
                textLayout.height + 12.dpToPx() + qrHeight + paddingBetween

        val finalBmp = Bitmap.createBitmap(targetWidthPx, totalHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(finalBmp)
        canvas.drawColor(Color.WHITE)

        var y = paddingTop

        logoBitmap?.let { lb ->
            val x = ((targetWidthPx - lb.width) / 2f)
            val paint = Paint().apply { isFilterBitmap = true }
            canvas.drawBitmap(lb, x, y.toFloat(), paint)
            y += lb.height + paddingBetween
        }

        val leftPadding = leftRightPadding.toFloat()
        canvas.save()
        canvas.translate(leftPadding, y.toFloat())
        textLayout.draw(canvas)
        canvas.restore()

        y += textLayout.height + 12.dpToPx()

        qrBmp?.let { q ->
            val x = ((targetWidthPx - q.width) / 2f)
            canvas.drawBitmap(q, x, y.toFloat(), null)

            val labelPaint = Paint().apply {
                color = Color.BLACK
                textSize = (10f * resources.displayMetrics.scaledDensity)
                textAlign = Paint.Align.CENTER
                isAntiAlias = true
            }
            val labelY = y + q.height + 12.dpToPx()
            canvas.drawText("Scan to view / pay", (targetWidthPx / 2f), labelY.toFloat(), labelPaint)

            y += q.height + paddingBetween + 12.dpToPx()
        }

        return finalBmp
    }

    private fun toBlackWhiteDither(src: Bitmap): Bitmap {
        val w = src.width
        val h = src.height
        val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)

        val pixels = IntArray(w * h)
        src.getPixels(pixels, 0, w, 0, 0, w, h)

        val gray = IntArray(w * h)
        for (i in pixels.indices) {
            val c = pixels[i]
            val r = (c shr 16) and 0xff
            val g = (c shr 8) and 0xff
            val b = c and 0xff
            gray[i] = (0.299 * r + 0.587 * g + 0.114 * b).toInt()
        }

        for (y in 0 until h) {
            for (x in 0 until w) {
                val idx = y * w + x
                val oldVal = gray[idx]
                val newVal = if (oldVal < 128) 0 else 255
                val err = oldVal - newVal
                gray[idx] = newVal
                if (x + 1 < w) gray[idx + 1] = (gray[idx + 1] + (err * 7 / 16)).coerceIn(0, 255)
                if (y + 1 < h) {
                    if (x > 0) gray[idx + w - 1] = (gray[idx + w - 1] + (err * 3 / 16)).coerceIn(0, 255)
                    gray[idx + w] = (gray[idx + w] + (err * 5 / 16)).coerceIn(0, 255)
                    if (x + 1 < w) gray[idx + w + 1] = (gray[idx + w + 1] + (err * 1 / 16)).coerceIn(0, 255)
                }
            }
        }

        val outPixels = IntArray(w * h)
        for (i in gray.indices) {
            outPixels[i] = if (gray[i] == 0) Color.BLACK else Color.WHITE
        }
        out.setPixels(outPixels, 0, w, 0, 0, w, h)
        return out
    }

    private fun Int.dpToPx(): Int = (this * resources.displayMetrics.density).toInt()
    private fun Float.dpToPx(): Int = (this * resources.displayMetrics.density).toInt()

    /**
     * Load the JE HYDRO ISABEL INC. logo from drawable, scaled so its width
     * matches `targetWidthPx`. Returns null if the asset is missing.
     */
    private fun loadJehiiLogoBitmap(targetWidthPx: Int): Bitmap? {
        return try {
            val drawable = ContextCompat.getDrawable(this, R.drawable.nx_water_bill) ?: return null
            val raw = when (drawable) {
                is BitmapDrawable -> drawable.bitmap
                else -> {
                    val w = drawable.intrinsicWidth.takeIf { it > 0 } ?: targetWidthPx
                    val h = drawable.intrinsicHeight.takeIf { it > 0 } ?: targetWidthPx
                    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                    val c = Canvas(bmp)
                    drawable.setBounds(0, 0, c.width, c.height)
                    drawable.draw(c)
                    bmp
                }
            }
            val scale = targetWidthPx.toFloat() / raw.width.toFloat()
            val scaledH = (raw.height * scale).toInt().coerceAtLeast(1)
            Bitmap.createScaledBitmap(raw, targetWidthPx, scaledH, true)
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "loadJehiiLogoBitmap failed", e)
            null
        }
    }

    /**
     * Place `src` centered on a white canvas of `paperWidthPx` pixels wide.
     * Used so the small JE HYDRO logo prints in the middle of the receipt
     * instead of pinned to the left edge.
     */
    private fun padBitmapToCenter(src: Bitmap, paperWidthPx: Int): Bitmap {
        if (src.width >= paperWidthPx) return src
        val out = Bitmap.createBitmap(paperWidthPx, src.height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        canvas.drawColor(Color.WHITE)
        val x = ((paperWidthPx - src.width) / 2f)
        canvas.drawBitmap(src, x, 0f, null)
        return out
    }

    /** Convert a Bitmap to grayscale (saturation 0) without changing dimensions. */
    private fun toGrayscaleBitmap(src: Bitmap): Bitmap {
        val out = Bitmap.createBitmap(src.width, src.height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        paint.colorFilter = ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })
        canvas.drawBitmap(src, 0f, 0f, paint)
        return out
    }

    /**
     * Your original iMin printing routine — left unchanged.
     */
    private fun printWithImin(plainText: String) {
        try {
            val helper = PrinterHelper.getInstance()
            helper.setPageFormat(58)
            helper.initPrinterParams()

            // ESC E 1 / ESC E 0 toggles "emphasized" (bold) on ESC/POS printers.
            // GS ! 0x10 doubles the height; GS ! 0x00 resets it.
            val boldOn       = byteArrayOf(0x1B, 0x45, 0x01)
            val boldOff      = byteArrayOf(0x1B, 0x45, 0x00)
            val doubleHeight = byteArrayOf(0x1D, 0x21, 0x10)
            val normalSize   = byteArrayOf(0x1D, 0x21, 0x00)

            for (line in plainText.split("\n")) {
                val emphasized = isEmphasisLine(line)
                val bold = isBoldLine(line) || emphasized
                if (emphasized) sendEscPosCommand(helper, doubleHeight)
                if (bold) sendEscPosCommand(helper, boldOn)
                helper.printText(EscPosPrinter.sanitizeForPrint(line) + "\n", null)
                if (bold) sendEscPosCommand(helper, boldOff)
                if (emphasized) sendEscPosCommand(helper, normalSize)
            }

            helper.printText("\n\n\n", null)
            Toast.makeText(this, "Print job sent to iMin printer.", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Log.e("SoaPreviewActivity", "iMin print failed", e)
            try {
                PrinterHelper.getInstance().printText(
                    EscPosPrinter.sanitizeForPrint(plainText) + "\n\n\n", null
                )
            } catch (ex: Exception) {
                Log.e("SoaPreviewActivity", "Fallback plain print also failed", ex)
            }
            Toast.makeText(this, "Printing failed: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun sendEscPosCommand(helper: PrinterHelper, bytes: ByteArray) {
        try {
            val raw = String(bytes, Charsets.ISO_8859_1)
            helper.printText(raw, null)
        } catch (e: Exception) {
            Log.w("SoaPreviewActivity", "sendEscPosCommand failed", e)
        }
    }

    // ---------------------------
    // Bluetooth + printing helpers
    // ---------------------------

    private fun ensureBluetoothPermissions(): Boolean {
        val needed = mutableListOf<String>()
        if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.BLUETOOTH_CONNECT)
        }
        if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.BLUETOOTH_SCAN)
        }
        return if (needed.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toTypedArray(), REQUEST_BLUETOOTH_PERMS)
            false
        } else true
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_BLUETOOTH_PERMS) {
            if (grantResults.any { it != PackageManager.PERMISSION_GRANTED }) {
                Toast.makeText(this, "Bluetooth permission required to print via Bluetooth.", Toast.LENGTH_LONG).show()
            } else {
                Toast.makeText(this, "Bluetooth permissions granted. Please retry printing.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private suspend fun autoPrintToPreferredBluetoothPrinter() {
        Log.d("SoaPreviewActivity", "autoPrintToPreferredBluetoothPrinter started")
        val btAdapter = bluetoothAdapter
        if (btAdapter == null) {
            runOnUiThread { Toast.makeText(this, "Bluetooth not supported on this device.", Toast.LENGTH_SHORT).show() }
            Log.e("SoaPreviewActivity", "BluetoothAdapter == null")
            return
        }
        if (!btAdapter.isEnabled) {
            runOnUiThread { Toast.makeText(this, "Please enable Bluetooth and retry.", Toast.LENGTH_SHORT).show() }
            Log.e("SoaPreviewActivity", "Bluetooth not enabled")
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED ||
                ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED
            ) {
                Log.e("SoaPreviewActivity", "Missing BLUETOOTH_CONNECT/SCAN permission")
                throw SecurityException("Missing BLUETOOTH_CONNECT or BLUETOOTH_SCAN permission")
            }
        }

        val paired = try {
            btAdapter.bondedDevices.toList()
        } catch (se: SecurityException) {
            Log.e("SoaPreviewActivity", "Missing BLUETOOTH_CONNECT permission when accessing bondedDevices", se)
            throw se
        }

        if (paired.isEmpty()) {
            runOnUiThread { Toast.makeText(this, "No paired Bluetooth printers found. Pair the printer first.", Toast.LENGTH_LONG).show() }
            Log.w("SoaPreviewActivity", "No paired devices")
            return
        }

        val keywords = listOf("PT-210", "PT210", "PT 210")
        val autoDevice = paired.firstOrNull { device ->
            device.name?.let { name ->
                keywords.any { key -> name.contains(key, ignoreCase = true) }
            } ?: false
        }

        if (autoDevice != null) {
            runOnUiThread { Toast.makeText(this, "Printing via ${autoDevice.name}...", Toast.LENGTH_SHORT).show() }
            Log.d("SoaPreviewActivity", "Found autoDevice=${autoDevice.name} address=${autoDevice.address}")
            try {
                printToBluetoothDevice(autoDevice)
            } catch (e: Exception) {
                Log.e("SoaPreviewActivity", "Auto BT print error", e)
                runOnUiThread { Toast.makeText(this@SoaPreviewActivity, "Auto-print failed: ${e.message}", Toast.LENGTH_LONG).show() }
                throw e
            }
        } else {
            Log.d("SoaPreviewActivity", "No auto-match device; showing paired list")
            runOnUiThread { showPairedBluetoothDevicesDialogAndPrint() }
        }
    }

    private fun showPairedBluetoothDevicesDialogAndPrint() {
        val btAdapter = bluetoothAdapter
        if (btAdapter == null) {
            Toast.makeText(this, "Bluetooth not supported on this device.", Toast.LENGTH_SHORT).show()
            return
        }
        if (!btAdapter.isEnabled) {
            Toast.makeText(this, "Please enable Bluetooth and retry.", Toast.LENGTH_SHORT).show()
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED ||
                ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED
            ) {
                ensureBluetoothPermissions()
                return
            }
        }

        val pairedDevices: List<BluetoothDevice> = try {
            btAdapter.bondedDevices.toList()
        } catch (se: SecurityException) {
            Log.e("SoaPreviewActivity", "Missing BLUETOOTH_CONNECT permission when accessing bondedDevices", se)
            ensureBluetoothPermissions()
            return
        }

        if (pairedDevices.isEmpty()) {
            Toast.makeText(this, "No paired Bluetooth devices. Pair the printer first.", Toast.LENGTH_LONG).show()
            return
        }

        val names = pairedDevices.map { "${it.name} — ${it.address}" }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("Select paired printer")
            .setItems(names) { d, idx ->
                d.dismiss()
                val device = pairedDevices[idx]
                lifecycleScope.launch(Dispatchers.IO) {
                    try {
                        Log.d("SoaPreviewActivity", "User selected device ${device.name} ${device.address}")
                        printToBluetoothDevice(device)
                    } catch (e: Exception) {
                        Log.e("SoaPreviewActivity", "BT print error", e)
                        runOnUiThread { Toast.makeText(this@SoaPreviewActivity, "Bluetooth print failed: ${e.message}", Toast.LENGTH_LONG).show() }
                    }
                }
            }
            .show()
    }

    private suspend fun printToBluetoothDevice(device: BluetoothDevice) {
        var socket: BluetoothSocket? = null
        try {
            Log.d("SoaPreviewActivity", "printToBluetoothDevice connecting to ${device.name} ${device.address}")
            socket = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        throw SecurityException("Missing BLUETOOTH_CONNECT")
                    }
                }
                device.createRfcommSocketToServiceRecord(SPP_UUID)
            } catch (e: Exception) {
                Log.w("SoaPreviewActivity", "Secure socket failed, trying insecure fallback: ${e.message}")
                try {
                    device.javaClass.getMethod("createInsecureRfcommSocketToServiceRecord", UUID::class.java)
                        .invoke(device, SPP_UUID) as BluetoothSocket
                } catch (ex: Exception) {
                    Log.e("SoaPreviewActivity", "Insecure socket fallback also failed", ex)
                    null
                }
            }

            val sock = socket ?: throw IOException("Failed to create Bluetooth socket")

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        throw SecurityException("Missing BLUETOOTH_CONNECT")
                    }
                }
                bluetoothAdapter?.cancelDiscovery()
            } catch (se: SecurityException) {
                Log.e("SoaPreviewActivity", "Missing permission to cancel discovery", se)
            } catch (ex: Exception) {
                Log.w("SoaPreviewActivity", "cancelDiscovery() warning: ${ex.message}")
            }

            sock.connect()
            Log.d("SoaPreviewActivity", "Socket connected")

            val out: OutputStream = sock.outputStream

            try {
                printTextOverBluetooth(out, soaTextPlain)
                runOnUiThread { Toast.makeText(this@SoaPreviewActivity, "Printed over Bluetooth.", Toast.LENGTH_SHORT).show() }
            } catch (e: Exception) {
                Log.e("SoaPreviewActivity", "printTextOverBluetooth failed", e)
                try {
                    val bitmapToPrint = generateSoaBitmapForPrinting(soaTextPlain)
                    val escposBytes = bitmapToEscPos(bitmapToPrint)
                    val CHUNK = 512
                    var pos = 0
                    while (pos < escposBytes.size) {
                        val len = minOf(CHUNK, escposBytes.size - pos)
                        out.write(escposBytes, pos, len)
                        pos += len
                        out.flush()
                        try { Thread.sleep(12) } catch (_: InterruptedException) {}
                    }
                    runOnUiThread { Toast.makeText(this@SoaPreviewActivity, "Printed bitmap fallback over Bluetooth.", Toast.LENGTH_SHORT).show() }
                } catch (ex: Exception) {
                    Log.e("SoaPreviewActivity", "Bitmap fallback also failed", ex)
                    runOnUiThread { Toast.makeText(this@SoaPreviewActivity, "Bluetooth print failed: ${ex.message}", Toast.LENGTH_LONG).show() }
                    throw ex
                }
            }

            try {
                out.write(byteArrayOf(0x1B, 0x64, 0x05))
                out.write(byteArrayOf(0x1D, 0x56, 0x00))
                out.flush()
            } catch (e: Exception) {
                Log.w("SoaPreviewActivity", "Feed/cut command failed or unsupported: ${e.message}")
            }

            try { Thread.sleep(300) } catch (_: InterruptedException) {}
        } finally {
            try { socket?.close() } catch (_: Exception) {}
        }
    }

    private fun printTextOverBluetooth(out: OutputStream, plainText: String) {
        val CHARSET = Charsets.ISO_8859_1
        val DELAY_MS_BETWEEN_LINES = 18L
        val FLUSH_EVERY_LINES = 6
        val INIT_CMD = byteArrayOf(0x1B, 0x40)
        val PARTIAL_CUT = byteArrayOf(0x1D, 0x56, 0x01)
        val FULL_CUT = byteArrayOf(0x1D, 0x56, 0x00)

        out.write(INIT_CMD)
        out.flush()

        // Send the JE HYDRO logo as a bitmap header BEFORE the text body.
        // Pure text-mode printing has no way to render an image, so this is
        // the only way to get the logo onto the BT thermal receipt.
        try {
            val paperWidthPx = 384
            val rawLogo = loadJehiiLogoBitmap(targetWidthPx = (paperWidthPx * 0.25f).toInt())
            if (rawLogo != null) {
                val grayLogo = toGrayscaleBitmap(rawLogo)
                val centered = padBitmapToCenter(grayLogo, paperWidthPx)
                val dithered = toBlackWhiteDither(centered)
                val logoBytes = bitmapToEscPos(dithered)
                val CHUNK = 512
                var pos = 0
                while (pos < logoBytes.size) {
                    val len = minOf(CHUNK, logoBytes.size - pos)
                    out.write(logoBytes, pos, len)
                    pos += len
                    out.flush()
                    try { Thread.sleep(12) } catch (_: InterruptedException) {}
                }
                out.write("\n".toByteArray(CHARSET))
                out.flush()
            }
        } catch (logoEx: Exception) {
            Log.w("SoaPreviewActivity", "BT logo header skipped: ${logoEx.message}")
        }

        // ESC E n  →  emphasized (bold) on/off
        // GS  ! 0x10 → double-height; GS ! 0x00 → reset.
        val boldOn       = byteArrayOf(0x1B, 0x45, 0x01)
        val boldOff      = byteArrayOf(0x1B, 0x45, 0x00)
        val doubleHeight = byteArrayOf(0x1D, 0x21, 0x10)
        val normalSize   = byteArrayOf(0x1D, 0x21, 0x00)

        var counter = 0
        for (line in plainText.split("\n")) {
            val emphasized = isEmphasisLine(line)
            val bold = isBoldLine(line) || emphasized
            if (emphasized) {
                try { out.write(doubleHeight) } catch (_: Exception) {}
            }
            if (bold) {
                try { out.write(boldOn) } catch (_: Exception) {}
            }

            val toSend = (line + "\n").toByteArray(CHARSET)
            val CHUNK = 256
            if (toSend.size <= CHUNK) {
                out.write(toSend)
            } else {
                var pos = 0
                while (pos < toSend.size) {
                    val len = minOf(CHUNK, toSend.size - pos)
                    out.write(toSend, pos, len)
                    pos += len
                    out.flush()
                    try { Thread.sleep(6) } catch (_: InterruptedException) {}
                }
            }

            if (bold) {
                try { out.write(boldOff) } catch (_: Exception) {}
            }
            if (emphasized) {
                try { out.write(normalSize) } catch (_: Exception) {}
            }

            counter++

            if (counter % FLUSH_EVERY_LINES == 0) {
                out.flush()
            }
            try { Thread.sleep(DELAY_MS_BETWEEN_LINES) } catch (_: InterruptedException) {}
        }

        try {
            out.write("\n".toByteArray(CHARSET))
            out.flush()
        } catch (_: Exception) {}

        try { Thread.sleep(80) } catch (_: InterruptedException) {}

        try {
            out.write(PARTIAL_CUT)
            out.flush()
        } catch (_: Exception) {
            try {
                out.write(FULL_CUT)
                out.flush()
            } catch (_: Exception) {}
        }

        try { Thread.sleep(300) } catch (_: InterruptedException) {}
    }

    private fun bitmapToEscPos(bitmap: Bitmap): ByteArray {
        val src = bitmap.copy(Bitmap.Config.ARGB_8888, true)
        val width = src.width
        val height = src.height

        val paddedWidth = if (width % 8 == 0) width else width + (8 - (width % 8))
        val widthBytes = paddedWidth / 8
        val imageData = ByteArray(widthBytes * height)

        for (y in 0 until height) {
            for (x in 0 until paddedWidth) {
                val sx = x.coerceAtMost(width - 1)
                val pixel = src.getPixel(sx, y)
                val r = (pixel shr 16) and 0xFF
                val g = (pixel shr 8) and 0xFF
                val b = pixel and 0xFF
                val lum = (0.299 * r + 0.587 * g + 0.114 * b).toInt()
                val bit = if (lum < 127) 1 else 0
                val index = y * widthBytes + x / 8
                imageData[index] = (imageData[index].toInt() or (bit shl (7 - (x % 8)))).toByte()
            }
        }

        val baos = java.io.ByteArrayOutputStream()
        baos.write(byteArrayOf(0x1B, 0x40))

        val xL = (widthBytes % 256).toByte()
        val xH = (widthBytes / 256).toByte()
        val yL = (height % 256).toByte()
        val yH = (height / 256).toByte()

        baos.write(byteArrayOf(0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH))
        baos.write(imageData)
        return baos.toByteArray()
    }

    private fun generateSoaBitmapForPrinting(text: String, targetWidth: Int = 384): Bitmap {
        val leftRightPaddingPx = 6
        val hardwareMarginPx = 12
        val availWidth = targetWidth - leftRightPaddingPx * 2 - hardwareMarginPx
        val safeTolerancePx = 1.0f

        val paint = TextPaint().apply {
            isAntiAlias = true
            color = Color.BLACK
            typeface = Typeface.MONOSPACE
        }

        // Bluetooth-bitmap fallback also picks up bold styling on important lines.
        val spannedForBmp = buildSoaSpanned(text)

        fun buildLayoutForSize(textSizePx: Float): StaticLayout {
            paint.textSize = textSizePx
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                StaticLayout.Builder.obtain(spannedForBmp, 0, spannedForBmp.length, paint, availWidth)
                    .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                    .setLineSpacing(0f, 1f)
                    .setIncludePad(false)
                    .build()
            } else {
                @Suppress("DEPRECATION")
                StaticLayout(spannedForBmp, paint, availWidth, Layout.Alignment.ALIGN_NORMAL, 1.0f, 0f, false)
            }
        }

        var low = 6f
        var high = 36f
        var best = low
        while (low <= high) {
            val mid = ((low + high) / 2f)
            val layout = buildLayoutForSize(mid)

            var maxLineWidth = 0f
            for (i in 0 until layout.lineCount) {
                val lw = try { layout.getLineWidth(i) } catch (_: Exception) {
                    paint.measureText(text.substring(layout.getLineStart(i), layout.getLineEnd(i)))
                }
                if (lw > maxLineWidth) maxLineWidth = lw
            }

            if (maxLineWidth <= (availWidth - safeTolerancePx)) {
                best = mid
                low = mid + 0.1f
            } else {
                high = mid - 0.1f
            }
        }

        paint.textSize = best
        val finalLayout = buildLayoutForSize(best)

        val logoBitmap = try {
            val logoDrawable = ContextCompat.getDrawable(this, R.drawable.nx_water_bill)
            when {
                logoDrawable == null -> null
                logoDrawable is BitmapDrawable -> logoDrawable.bitmap
                else -> {
                    val w = logoDrawable.intrinsicWidth.takeIf { it > 0 } ?: 200
                    val h = logoDrawable.intrinsicHeight.takeIf { it > 0 } ?: 80
                    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                    val c = Canvas(bmp)
                    logoDrawable.setBounds(0, 0, c.width, c.height)
                    logoDrawable.draw(c)
                    bmp
                }
            }
        } catch (_: Exception) {
            null
        }?.let {
            // Match the on-screen preview footprint (~25% of paper width).
            val maxLogoW = (targetWidth * 0.25f).toInt()
            val w = it.width.coerceAtMost(maxLogoW)
            val h = (it.height * (w.toFloat() / it.width)).toInt()
            Bitmap.createScaledBitmap(it, w, h, true)
        }

        val logoHeight = logoBitmap?.height ?: 0
        val paddingBetween = 6
        val footerSpace = 16

        val contentHeight = logoHeight + (if (logoHeight > 0) paddingBetween else 0) + finalLayout.height + footerSpace
        val bmp = Bitmap.createBitmap(targetWidth, contentHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        canvas.drawColor(Color.WHITE)

        var y = 0
        logoBitmap?.let { lb ->
            val x = ((targetWidth - lb.width) / 2f)
            canvas.drawBitmap(lb, x, y.toFloat(), null)
            y += lb.height + paddingBetween
        }

        canvas.save()
        canvas.translate(leftRightPaddingPx.toFloat(), y.toFloat())
        finalLayout.draw(canvas)
        canvas.restore()

        var maxLineWidthPx = 0f
        for (i in 0 until finalLayout.lineCount) {
            val lw = try { finalLayout.getLineWidth(i) } catch (_: Exception) {
                paint.measureText(text.substring(finalLayout.getLineStart(i), finalLayout.getLineEnd(i)))
            }
            if (lw > maxLineWidthPx) maxLineWidthPx = lw
        }

        val allowed = availWidth.toFloat()
        if (maxLineWidthPx > allowed) {
            val scaleX = allowed / maxLineWidthPx
            val finalBmp = Bitmap.createBitmap((bmp.width * scaleX).toInt(), bmp.height, Bitmap.Config.ARGB_8888)
            val c2 = Canvas(finalBmp)
            c2.drawColor(Color.WHITE)
            val matrix = Matrix()
            matrix.setScale(scaleX, 1.0f)
            c2.drawBitmap(bmp, matrix, null)

            val full = Bitmap.createBitmap(targetWidth, finalBmp.height, Bitmap.Config.ARGB_8888)
            val c3 = Canvas(full)
            c3.drawColor(Color.WHITE)
            val left = ((targetWidth - finalBmp.width) / 2f)
            c3.drawBitmap(finalBmp, left, 0f, null)
            bmp.recycle()
            return full
        }

        return bmp
    }

    private suspend fun launchBluetoothPrint() {
        var printSuccess = false
        var printMessage = "Unknown"
        try {
            withContext(Dispatchers.IO) {
                Log.d("SoaPreviewActivity", "Starting autoPrintToPreferredBluetoothPrinter()")
                autoPrintToPreferredBluetoothPrinter()
                Log.d("SoaPreviewActivity", "autoPrintToPreferredBluetoothPrinter() completed")
            }
            printSuccess = true
            printMessage = "Printed over Bluetooth."
        } catch (se: SecurityException) {
            Log.e("SoaPreviewActivity", "Security/permission during BT print", se)
            printSuccess = false
            printMessage = "Bluetooth permission missing: ${se.message}"
        } catch (e: Exception) {
            Log.e("SoaPreviewActivity", "Bluetooth print flow failed", e)
            printSuccess = false
            printMessage = "Bluetooth print failed: ${e.message}"
        } finally {
            withContext(Dispatchers.Main) {
                AlertDialog.Builder(this@SoaPreviewActivity)
                    .setTitle(if (printSuccess) "Print Success" else "Print Failed")
                    .setMessage(printMessage)
                    .setPositiveButton("OK") { dd, _ ->
                        dd.dismiss()
                        navigateBackToCustomers()
                    }
                    .show()
            }
        }
    }

    /**
     * Return to whichever customer-list view originally launched this flow —
     * either CustomersActivity (top-level list) or BarangayCustomersActivity
     * (drill-down filtered by address). Previously this jumped straight to
     * CustomersActivity with FLAG_ACTIVITY_REORDER_TO_FRONT, which discarded
     * the reader's barangay filter and forced them to redo the search.
     *
     * Instead, we set a process-wide cleanup flag and finish() ourselves.
     * The intermediate activities (BillingActivity, ReadingActivity,
     * CustomerInfo) read the flag in onResume and self-finish, cascading
     * up the back stack until the customer-list view that's still resident
     * gets resumed. That view clears the flag, leaving the next print
     * cycle in a clean state.
     */
    private fun navigateBackToCustomers() {
        returnToCustomerListAfterPrint = true
        finish()
        // Safety net: clear the flag after the cascade-finish should have
        // settled (typically <300ms across 3-4 activities). Guards against
        // entry paths that bypass CustomersActivity / BarangayCustomersActivity
        // entirely — e.g. the BillHistory reprint flow, or a QR-scan that
        // launches ReadingActivity directly. Without this, a stale `true`
        // would linger and prematurely self-finish the NEXT print flow's
        // intermediate activities. The window is well below any
        // human-driven re-entry, so a real cascade can't be aborted by it.
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
            { returnToCustomerListAfterPrint = false },
            1500L
        )
    }

    companion object {
        /**
         * Set true by SoaPreviewActivity right before it finishes after a
         * print. CustomerInfo / ReadingActivity / BillingActivity check
         * this in their onResume() to cascade-finish themselves so the
         * back stack collapses down to the original customer-list view
         * (CustomersActivity or BarangayCustomersActivity) without
         * destroying that view's filter state. CustomersActivity and
         * BarangayCustomersActivity clear the flag in their onResume().
         */
        @JvmStatic
        var returnToCustomerListAfterPrint: Boolean = false
    }
}
