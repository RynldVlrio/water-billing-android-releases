package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import androidx.recyclerview.widget.LinearLayoutManager
import com.google.gson.Gson
import com.jehydro.billing.databinding.ActivityBarangayCustomersBinding
import com.jehydro.billing.models.SheetRow
import java.util.Locale

class BarangayCustomersActivity : BaseActivity() {

    private lateinit var binding: ActivityBarangayCustomersBinding
    private lateinit var adapter: CustomerAdapter

    /**
     * Terminus of the post-print cascade-finish chain when the reader
     * drilled in from this barangay view. Clears the flag SoaPreviewActivity
     * set so subsequent print cycles work cleanly.
     */
    override fun onResume() {
        super.onResume()
        SoaPreviewActivity.returnToCustomerListAfterPrint = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityBarangayCustomersBinding.inflate(layoutInflater)
        setContentView(binding.root)

        val address = intent.getStringExtra("address") ?: run { finish(); return }

        val customers: List<SheetRow> = CustomersActivity.cachedRows
            .filter { (it.Address ?: "").trim().equals(address.trim(), ignoreCase = true) }
            .sortedWith(
                compareBy(
                    { (it.LastName ?: it.Customer ?: "").trim().lowercase(Locale.getDefault()) },
                    { (it.FirstName ?: "").trim().lowercase(Locale.getDefault()) },
                    { (it.MiddleInitial ?: "").trim().lowercase(Locale.getDefault()) }
                )
            )

        binding.tvBarangayName.text = address
        val n = customers.size
        binding.tvBarangayCount.text = "$n customer${if (n != 1) "s" else ""}"

        adapter = CustomerAdapter(customers) { row ->
            startActivity(
                Intent(this, CustomerInfo::class.java)
                    .putExtra("row_json", Gson().toJson(row))
            )
        }

        binding.rvBarangayCustomers.layoutManager = LinearLayoutManager(this)
        binding.rvBarangayCustomers.adapter = adapter

        // Seed the adapter with the full barangay list so filter() works on it
        adapter.update(customers)

        // Real-time search within this barangay
        binding.etBarangaySearch.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                adapter.filter(s?.toString() ?: "")
            }
        })

        binding.btnBack.setOnClickListener { finish() }
    }
}
