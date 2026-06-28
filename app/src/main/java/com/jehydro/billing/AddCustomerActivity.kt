package com.jehydro.billing

import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.jehydro.billing.databinding.ActivityAddCustomerBinding
import com.jehydro.billing.net.Repository
import com.jehydro.billing.utils.OfflineQueue
import com.jehydro.billing.utils.forceUppercase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class AddCustomerActivity : BaseActivity() {

    private lateinit var binding: ActivityAddCustomerBinding
    private val repo by lazy { Repository(AppConfig.BASE_URL) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityAddCustomerBinding.inflate(layoutInflater)
        setContentView(binding.root)

        // Force uppercase on text input fields (exclude spinners)
        binding.etLastName.forceUppercase()
        binding.etFirstName.forceUppercase()
        binding.etMiddleInitial.forceUppercase()
        binding.etSuffix.forceUppercase()
        binding.etNewTapstandNo.forceUppercase()
        binding.etNewMeterNo.forceUppercase()
        // DO NOT call forceUppercase() on binding.etNewAddress (Spinner)
        // DO NOT call forceUppercase() on spType or spStatus (they use resource strings)

        // --- Barangay spinner (from arrays.xml) ---
        val barangays = resources.getStringArray(R.array.barangays_barugo)
        val barangayAdapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, barangays)
        barangayAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.etNewAddress.adapter = barangayAdapter
        // show hint for NEW customers (before loading existing customer info)
        binding.etNewAddress.setSelection(0)

        // --- Type spinner (from arrays.xml) ---
        val types = resources.getStringArray(R.array.types)
        val typeAdapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, types)
        typeAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.spType.adapter = typeAdapter
        // default selection
        binding.spType.setSelection(types.indexOf("RES").coerceAtLeast(0))

        // --- Status spinner (from arrays.xml) ---
        val statuses = resources.getStringArray(R.array.statuses)
        val statusAdapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, statuses)
        statusAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.spStatus.adapter = statusAdapter
        // default selection
        binding.spStatus.setSelection(statuses.indexOf("Active - NEW").coerceAtLeast(0))

        binding.btnAddCustomer.setOnClickListener {
            saveCustomer()
        }
    }

    // ... rest of your saveCustomer() stays the same (reading spinner via selectedItem)
    private fun saveCustomer() {
        val last = binding.etLastName.text.toString().trim()
        val first = binding.etFirstName.text.toString().trim()
        val miRaw = binding.etMiddleInitial.text.toString().trim()
        val suffix = binding.etSuffix.text.toString().trim()

        val mi = if (miRaw.isNotEmpty()) miRaw.substring(0, 1).uppercase() else ""

        if (last.isEmpty() || first.isEmpty()) {
            Toast.makeText(this, "Enter first and last name", Toast.LENGTH_SHORT).show()
            return
        }

        val customerFull = buildString {
            append("$last, $first")
            if (mi.isNotEmpty()) append(" $mi.")
            if (suffix.isNotEmpty()) append(" $suffix")
        }

        // Read selected barangay from spinner (using Address id)
        val address = (binding.etNewAddress.selectedItem as? String)?.trim() ?: ""

        // ❌ OLD: val account = binding.etNewAccountNo.text.toString().trim()
        // We will not use manual AccountNo anymore

        val tapstand = binding.etNewTapstandNo.text.toString().trim()
        val meter = binding.etNewMeterNo.text.toString().trim()

        if (meter.isEmpty()) {
            Toast.makeText(this, "Enter Meter No. (required to generate Account No.)", Toast.LENGTH_SHORT).show()
            return
        }

        // Read selected Type & Status from their spinners
        val type = (binding.spType.selectedItem as? String)?.trim() ?: "RES"
        val status = (binding.spStatus.selectedItem as? String)?.trim() ?: "Active - NEW"

        val body = mapOf(
            "Customer" to customerFull,
            "LastName" to last,
            "FirstName" to first,
            "MiddleInitial" to mi,
            "Suffix" to suffix,
            "Address" to address,

            // 🔹 Let Apps Script generate AccountNo (send empty string)
            "AccountNo" to "",

            "TapstandNo" to tapstand,
            "MeterNo" to meter,
            "Type" to type,
            "Status" to status,

            // no "op" => goes to CREATE path in doPost
            "sheet" to "Customerdetails"
        )

        lifecycleScope.launch {
            try {
                val ok = withContext(Dispatchers.IO) { repo.postRow(body) }

                if (ok) {
                    Toast.makeText(this@AddCustomerActivity, "Customer saved", Toast.LENGTH_SHORT).show()
                    setResult(RESULT_OK)
                    finish()
                } else {
                    OfflineQueue.queue(body)
                    Toast.makeText(this@AddCustomerActivity, "Saved offline", Toast.LENGTH_SHORT).show()
                    setResult(RESULT_OK)
                    finish()
                }
            } catch (e: Exception) {
                OfflineQueue.queue(body)
                Toast.makeText(this@AddCustomerActivity, "Queued offline", Toast.LENGTH_LONG).show()
                setResult(RESULT_OK)
                finish()
            }
        }
    }

}
