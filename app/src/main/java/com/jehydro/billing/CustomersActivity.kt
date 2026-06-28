package com.jehydro.billing

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.google.gson.Gson
import com.jehydro.billing.databinding.ActivityCustomersBinding
import com.jehydro.billing.models.SheetRow
import com.jehydro.billing.net.CustomerCacheRepository
import com.jehydro.billing.net.Repository
import com.jehydro.billing.utils.OfflineQueue
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

class CustomersActivity : BaseActivity() {

    companion object {
        // Shared with BarangayCustomersActivity — avoids re-fetching on drill-down
        var cachedRows: List<SheetRow> = emptyList()
    }

    private lateinit var binding: ActivityCustomersBinding
    private val repo by lazy { Repository(AppConfig.BASE_URL) }
    private val customerCache by lazy { CustomerCacheRepository(this) }

    private lateinit var groupAdapter: AddressGroupAdapter
    private lateinit var customerAdapter: CustomerAdapter

    private var allRows = listOf<SheetRow>()

    // ── QR / barcode scanner ──────────────────────────────────────────────────

    private val barcodeLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result?.contents ?: return@registerForActivityResult
        val meterNo = normalizeScan(raw)
        if (meterNo.isBlank()) {
            Toast.makeText(this, "Could not read barcode", Toast.LENGTH_SHORT).show()
            return@registerForActivityResult
        }
        val match = allRows.firstOrNull {
            (it.MeterNo ?: "").trim().equals(meterNo.trim(), ignoreCase = true)
        }
        if (match != null) {
            startActivity(
                Intent(this, CustomerInfo::class.java)
                    .putExtra("row_json", Gson().toJson(match))
            )
        } else {
            binding.etSearch.setText(meterNo)
            Toast.makeText(this, "No customer matched meter: $meterNo", Toast.LENGTH_LONG).show()
        }
    }

    private val requestCameraPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) launchScanner()
            else Toast.makeText(this, "Camera permission required to scan", Toast.LENGTH_SHORT).show()
        }

    private fun launchScanner() {
        barcodeLauncher.launch(
            ScanOptions().apply {
                setPrompt("Scan customer meter QR / barcode")
                setBeepEnabled(true)
                setBarcodeImageEnabled(true)
                setOrientationLocked(true)
                captureActivity = CustomCaptureActivity::class.java
            }
        )
    }

    private fun normalizeScan(raw: String): String {
        val trimmed = raw.trim()
            .replace("﻿", "")
            .replace("\\s".toRegex(), "")
            .trim('"', '\'')
        return try {
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                val json = org.json.JSONObject(trimmed)
                val candidate = when {
                    json.has("meterNo") -> json.optString("meterNo")
                    json.has("MeterNo") -> json.optString("MeterNo")
                    json.has("meter")   -> json.optString("meter")
                    else                -> trimmed
                }
                candidate.replace("[^0-9]".toRegex(), "")
            } else {
                trimmed.replace("[^0-9]".toRegex(), "")
            }
        } catch (e: Exception) {
            trimmed.replace("[^0-9]".toRegex(), "")
        }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /**
     * Terminus of the post-print cascade-finish chain — clears the flag set
     * by SoaPreviewActivity so the NEXT print cycle works correctly.
     * BarangayCustomersActivity does the same; whichever one was the
     * original launch point catches the resume first and resets state.
     */
    override fun onResume() {
        super.onResume()
        SoaPreviewActivity.returnToCustomerListAfterPrint = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityCustomersBinding.inflate(layoutInflater)
        setContentView(binding.root)

        groupAdapter = AddressGroupAdapter(emptyList()) { group ->
            startActivity(
                Intent(this, BarangayCustomersActivity::class.java)
                    .putExtra("address", group.address)
            )
        }

        customerAdapter = CustomerAdapter(emptyList()) { row ->
            startActivity(
                Intent(this, CustomerInfo::class.java)
                    .putExtra("row_json", Gson().toJson(row))
            )
        }

        binding.rvCustomers.layoutManager = LinearLayoutManager(this)

        OfflineQueue.init(applicationContext)
        OfflineQueue.syncQueued(AppConfig.BASE_URL)

        // Search: empty → grouped view; non-empty → flat filtered list
        binding.etSearch.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                val q = s?.toString()?.trim() ?: ""
                if (q.isEmpty()) showGroupedView() else showFlatView(q)
            }
        })

        binding.btnScan.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                == PackageManager.PERMISSION_GRANTED
            ) launchScanner()
            else requestCameraPermission.launch(Manifest.permission.CAMERA)
        }

        binding.btnRefresh.setOnClickListener { loadCustomers() }

        loadCustomers()
    }

    // ── View switching ────────────────────────────────────────────────────────

    private fun showGroupedView() {
        val groups = allRows
            .groupBy { (it.Address ?: "").trim().ifEmpty { "Unknown" } }
            .map { (addr, rows) -> AddressGroup(addr, rows) }
            .sortedBy { it.address.lowercase(Locale.getDefault()) }

        groupAdapter.update(groups)
        if (binding.rvCustomers.adapter !== groupAdapter) {
            binding.rvCustomers.adapter = groupAdapter
        }
    }

    private fun showFlatView(query: String) {
        // Delegate filtering to CustomerAdapter's built-in logic
        if (binding.rvCustomers.adapter !== customerAdapter) {
            customerAdapter.update(allRows)
            binding.rvCustomers.adapter = customerAdapter
        }
        customerAdapter.filter(query)
    }

    // ── Data loading ──────────────────────────────────────────────────────────

    private fun loadCustomers() {
        lifecycleScope.launch {
            val cachedBeforeNetwork = customerCache.getCachedCustomers()
            if (cachedBeforeNetwork.isNotEmpty()) {
                showCustomers(cachedBeforeNetwork, fromCache = true)
            }

            try {
                binding.progressLoading.visibility = View.VISIBLE
                if (cachedBeforeNetwork.isEmpty()) {
                    binding.tvTotalCount.text = "Loading…"
                }

                val list = withContext(Dispatchers.IO) { repo.getAll() }
                if (list.isNotEmpty()) {
                    customerCache.replaceCache(list)
                    showCustomers(list, fromCache = false)
                } else {
                    val cached = customerCache.getCachedCustomers()
                    if (cached.isNotEmpty()) {
                        showCustomers(cached, fromCache = true)
                    } else {
                        showNoOfflineCache()
                    }
                }

            } catch (e: Exception) {
                e.printStackTrace()
                val cached = customerCache.getCachedCustomers()
                if (cached.isNotEmpty()) {
                    showCustomers(cached, fromCache = true)
                    Toast.makeText(this@CustomersActivity, "Offline — showing cached customers.", Toast.LENGTH_LONG).show()
                } else {
                    showNoOfflineCache()
                    Toast.makeText(
                        this@CustomersActivity,
                        "No offline customer cache yet. Connect once and tap Refresh.",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } finally {
                binding.progressLoading.visibility = View.GONE
            }
        }
    }

    private fun showCustomers(rows: List<SheetRow>, fromCache: Boolean) {
        allRows = rows.sortedWith(
            compareBy(
                { (it.LastName ?: it.Customer ?: "").trim().lowercase(Locale.getDefault()) },
                { (it.FirstName ?: "").trim().lowercase(Locale.getDefault()) },
                { (it.MiddleInitial ?: "").trim().lowercase(Locale.getDefault()) }
            )
        )
        cachedRows = allRows

        binding.tvTotalCount.text =
            if (fromCache) "Cached Customers: ${allRows.size}" else "Total Customers: ${allRows.size}"

        customerAdapter.update(allRows)

        val q = binding.etSearch.text?.toString()?.trim() ?: ""
        if (q.isEmpty()) showGroupedView() else showFlatView(q)
    }

    private fun showNoOfflineCache() {
        allRows = emptyList()
        cachedRows = emptyList()
        customerAdapter.update(emptyList())
        groupAdapter.update(emptyList())
        if (binding.rvCustomers.adapter !== customerAdapter) {
            binding.rvCustomers.adapter = customerAdapter
        }
        binding.tvTotalCount.text = "No offline customers yet"
    }
}
