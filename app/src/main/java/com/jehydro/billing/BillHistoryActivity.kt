package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.util.Log
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.button.MaterialButton
import com.google.gson.Gson
import com.jehydro.billing.models.SheetRow
import com.jehydro.billing.net.CustomerCacheRepository
import com.jehydro.billing.net.Repository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.NumberFormat
import java.util.Locale

/**
 * Two-state activity for the Reprint Bill flow:
 *   1. Customer picker — list of all customers, filterable by name/account/meter.
 *   2. Bill list — past bills for the picked customer, newest first.
 *
 * Tapping a bill launches [SoaPreviewActivity] in `MODE=REPRINT` with the full
 * Billing row passed via `BILL_JSON`. The reader never touches the readings
 * pipeline.
 */
class BillHistoryActivity : BaseActivity() {

    private enum class Mode { PICK_CUSTOMER, SHOW_BILLS }

    private lateinit var rvList: RecyclerView
    private lateinit var etSearch: com.google.android.material.textfield.TextInputEditText
    private lateinit var tilSearch: com.google.android.material.textfield.TextInputLayout
    private lateinit var tvSelectedCustomer: TextView
    private lateinit var tvTitle: TextView
    private lateinit var tvEmpty: TextView
    private lateinit var progressLoading: ProgressBar
    private lateinit var btnBack: MaterialButton

    private val repo by lazy { Repository(AppConfig.BASE_URL) }
    private val customerCache by lazy { CustomerCacheRepository(this) }
    private val gson = Gson()

    private var allCustomers: List<SheetRow> = emptyList()
    private val customerAdapter by lazy {
        CustomerAdapter(emptyList()) { row -> onCustomerPicked(row) }
    }
    private val billAdapter = BillAdapter { bill -> onBillPicked(bill) }

    private var mode: Mode = Mode.PICK_CUSTOMER
    private var selectedAccount: String = ""
    private var selectedCustomerName: String = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            setContentView(R.layout.activity_bill_history)

            rvList             = findViewById(R.id.rvList)
            etSearch           = findViewById(R.id.etSearch)
            tilSearch          = findViewById(R.id.tilSearch)
            tvSelectedCustomer = findViewById(R.id.tvSelectedCustomer)
            tvTitle            = findViewById(R.id.tvTitle)
            tvEmpty            = findViewById(R.id.tvEmpty)
            progressLoading    = findViewById(R.id.progressLoading)
            btnBack            = findViewById(R.id.btnBack)

            rvList.layoutManager = LinearLayoutManager(this)

            btnBack.setOnClickListener {
                if (mode == Mode.SHOW_BILLS) enterPickCustomerMode() else finish()
            }

            etSearch.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (mode == Mode.PICK_CUSTOMER) {
                        customerAdapter.filter(s?.toString().orEmpty())
                    }
                }
            })

            enterPickCustomerMode()
            loadCustomers()
        } catch (e: Throwable) {
            // Anything that goes wrong during inflation/init — surface it
            // to the user instead of force-closing. The previous build
            // crashed silently on this screen for some devices.
            Log.e("BillHistoryActivity", "onCreate failed", e)
            Toast.makeText(
                this,
                "Reprint screen failed to open: ${e.javaClass.simpleName} — ${e.message}",
                Toast.LENGTH_LONG
            ).show()
            finish()
        }
    }

    override fun onBackPressed() {
        if (mode == Mode.SHOW_BILLS) enterPickCustomerMode() else super.onBackPressed()
    }

    // ── State transitions ─────────────────────────────────────────────────────

    private fun enterPickCustomerMode() {
        mode = Mode.PICK_CUSTOMER
        tvTitle.text = "Reprint Bill — Pick Customer"
        tilSearch.visibility = View.VISIBLE
        tvSelectedCustomer.visibility = View.GONE
        tvEmpty.visibility = View.GONE
        rvList.adapter = customerAdapter
        if (allCustomers.isNotEmpty()) customerAdapter.update(allCustomers)
    }

    private fun enterShowBillsMode() {
        mode = Mode.SHOW_BILLS
        tvTitle.text = "Past Bills"
        tilSearch.visibility = View.GONE
        tvSelectedCustomer.visibility = View.VISIBLE
        tvSelectedCustomer.text = "Bills for: $selectedCustomerName\nAccount: $selectedAccount"
        rvList.adapter = billAdapter
    }

    // ── Customer picker ───────────────────────────────────────────────────────

    private fun loadCustomers() {
        lifecycleScope.launch {
            val cached = customerCache.getCachedCustomers()
            if (cached.isNotEmpty()) {
                allCustomers = cached
                customerAdapter.update(cached)
            }
            try {
                progressLoading.visibility = View.VISIBLE
                val list = withContext(Dispatchers.IO) { repo.getAll() }
                if (list.isNotEmpty()) {
                    customerCache.replaceCache(list)
                    allCustomers = list
                    customerAdapter.update(list)
                } else if (cached.isEmpty()) {
                    tvEmpty.text = "No customers available."
                    tvEmpty.visibility = View.VISIBLE
                }
            } catch (e: Exception) {
                if (allCustomers.isEmpty()) {
                    tvEmpty.text = "Could not load customers and no cache available."
                    tvEmpty.visibility = View.VISIBLE
                }
            } finally {
                progressLoading.visibility = View.GONE
            }
        }
    }

    private fun onCustomerPicked(row: SheetRow) {
        val acct = (row.AccountNo ?: "").trim()
        if (acct.isBlank()) {
            Toast.makeText(this, "Selected customer has no AccountNo.", Toast.LENGTH_SHORT).show()
            return
        }
        selectedAccount = acct
        selectedCustomerName = formatCustomerName(row)
        enterShowBillsMode()
        loadBillsForAccount(acct)
    }

    private fun formatCustomerName(row: SheetRow): String {
        val last = (row.LastName ?: "").trim()
        val first = (row.FirstName ?: "").trim()
        val mi = (row.MiddleInitial ?: "").trim()
        val suffix = (row.Suffix ?: "").trim()
        val built = buildString {
            if (last.isNotEmpty()) append(last.uppercase(Locale.getDefault()))
            if (first.isNotEmpty()) {
                if (isNotEmpty()) append(", ")
                append(first.uppercase(Locale.getDefault()))
            }
            if (mi.isNotEmpty()) append(" ${mi.first().uppercase(Locale.getDefault())}.")
            if (suffix.isNotEmpty()) append(" $suffix")
        }
        return built.ifEmpty { (row.Customer ?: "").uppercase(Locale.getDefault()) }
    }

    // ── Bill list ─────────────────────────────────────────────────────────────

    private fun loadBillsForAccount(account: String) {
        billAdapter.update(emptyList())
        tvEmpty.visibility = View.GONE
        progressLoading.visibility = View.VISIBLE
        lifecycleScope.launch {
            val bills = withContext(Dispatchers.IO) { repo.getBillingForAccount(account) }
            progressLoading.visibility = View.GONE
            if (bills.isEmpty()) {
                tvEmpty.text = "No bills found for account $account."
                tvEmpty.visibility = View.VISIBLE
                return@launch
            }
            billAdapter.update(bills)
        }
    }

    private fun onBillPicked(bill: Map<String, Any?>) {
        val intent = Intent(this, SoaPreviewActivity::class.java).apply {
            putExtra("MODE", "REPRINT")
            putExtra("BILL_JSON", gson.toJson(bill))
            // Fill the standard customer extras too so any code path that reads
            // them (header, lookups) still works — hydrateFromReprintExtras
            // overrides anyway, but the redundancy is cheap and defensive.
            putExtra("ACCOUNT_NO", (bill["AccountNo"] ?: "").toString())
            putExtra("CUSTOMER_NAME", (bill["Customer"] ?: "").toString())
            putExtra("METER_NO", (bill["MeterNo"] ?: "").toString())
            putExtra("ADDRESS", (bill["Address"] ?: "").toString())
        }
        startActivity(intent)
    }

    // ── Inline bill row adapter ───────────────────────────────────────────────

    private class BillAdapter(
        private val onClick: (Map<String, Any?>) -> Unit
    ) : RecyclerView.Adapter<BillAdapter.VH>() {

        private val items = mutableListOf<Map<String, Any?>>()
        private val money: NumberFormat = NumberFormat.getNumberInstance(Locale.getDefault()).apply {
            minimumFractionDigits = 2
            maximumFractionDigits = 2
        }

        fun update(rows: List<Map<String, Any?>>) {
            items.clear()
            items.addAll(rows)
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val v = LayoutInflater.from(parent.context)
                .inflate(R.layout.item_bill_history, parent, false)
            return VH(v)
        }

        override fun getItemCount(): Int = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val row = items[position]
            val month  = (row["BillingMonth"] ?: "").toString()
            val billId = (row["BillID"] ?: "").toString()
            val status = (row["PaymentStatus"] ?: "").toString().ifBlank { "UNPAID" }
            val total = (row["TotalAmountDue"] as? Number)?.toDouble()
                ?: (row["TotalAmountDue"] ?: "").toString().toDoubleOrNull() ?: 0.0
            holder.tvBillMonth.text = monthLabel(month)
            holder.tvBillId.text = if (billId.isNotBlank()) "Bill ID: $billId" else ""
            holder.tvBillTotal.text = "₱${money.format(total)}"
            holder.tvBillStatus.text = status
            holder.itemView.setOnClickListener { onClick(row) }
        }

        private fun monthLabel(canonical: String): String {
            if (canonical.length >= 7 && canonical[4] == '-') {
                val year = canonical.substring(0, 4)
                val monthIdx = canonical.substring(5, 7).toIntOrNull()?.minus(1) ?: return canonical
                val names = arrayOf(
                    "JAN","FEB","MAR","APR","MAY","JUN",
                    "JUL","AUG","SEP","OCT","NOV","DEC"
                )
                if (monthIdx in 0..11) return "${names[monthIdx]} $year"
            }
            return canonical
        }

        class VH(view: View) : RecyclerView.ViewHolder(view) {
            val tvBillMonth: TextView = view.findViewById(R.id.tvBillMonth)
            val tvBillId: TextView    = view.findViewById(R.id.tvBillId)
            val tvBillTotal: TextView = view.findViewById(R.id.tvBillTotal)
            val tvBillStatus: TextView = view.findViewById(R.id.tvBillStatus)
        }
    }
}
