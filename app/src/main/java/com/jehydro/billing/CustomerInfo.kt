package com.jehydro.billing

import android.content.Intent
import android.os.Bundle
import androidx.appcompat.app.AlertDialog
import com.google.gson.Gson
import com.jehydro.billing.databinding.ActivityCustomerInfoBinding
import com.jehydro.billing.models.SheetRow
import com.jehydro.billing.utils.QRUtil
import java.util.Locale

class CustomerInfo : BaseActivity() {

    private lateinit var binding: ActivityCustomerInfoBinding
    private lateinit var currentRow: SheetRow

    companion object {
        // Reading & billing are allowed only for these AccountCategory values.
        // Temporary DC and Disconnected accounts are excluded — the meter is
        // either unavailable or the account is closed, so a new bill would
        // be invalid. Comparison is case-insensitive against the trimmed
        // value, and any unrecognized / blank category is also blocked.
        private val READING_ALLOWED_CATEGORIES = setOf("active", "inactive")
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
        binding = ActivityCustomerInfoBinding.inflate(layoutInflater)
        setContentView(binding.root)

        val json = intent.getStringExtra("row_json") ?: return
        currentRow = Gson().fromJson(json, SheetRow::class.java)
        bind(currentRow)

        applyReadingGate(currentRow)

        binding.btnTakeReading.setOnClickListener {
            // Defensive re-check in case the row was mutated externally.
            // Cheaper than trusting the disabled state alone.
            if (!isReadingAllowed(currentRow)) {
                showReadingBlockedDialog(currentRow)
                return@setOnClickListener
            }
            startActivity(
                Intent(this, ReadingActivity::class.java)
                    .putExtra("row_json", Gson().toJson(currentRow))
            )
        }

        binding.btnCancelToList.setOnClickListener { finish() }
    }

    private fun isReadingAllowed(r: SheetRow): Boolean {
        val cat = (r.AccountCategory ?: "").trim().lowercase(Locale.ROOT)
        return cat in READING_ALLOWED_CATEGORIES
    }

    /**
     * Disable the Take Reading button (with a visual hint) when the customer's
     * AccountCategory is anything other than Active / Inactive. The user can
     * still see the customer record and tap Back to List, but the bill flow
     * is gated to prevent generating bills for disconnected meters.
     */
    private fun applyReadingGate(r: SheetRow) {
        if (isReadingAllowed(r)) {
            binding.btnTakeReading.isEnabled = true
            binding.btnTakeReading.alpha = 1.0f
            binding.btnTakeReading.text = "Take Reading"
        } else {
            binding.btnTakeReading.isEnabled = false
            binding.btnTakeReading.alpha = 0.5f
            val catLabel = r.AccountCategory?.trim().orEmpty().ifBlank { "Unknown" }
            binding.btnTakeReading.text = "Reading disabled ($catLabel)"
        }
    }

    private fun showReadingBlockedDialog(r: SheetRow) {
        val catLabel = r.AccountCategory?.trim().orEmpty().ifBlank { "Unknown" }
        AlertDialog.Builder(this)
            .setTitle("Reading not allowed")
            .setMessage(
                "This account's category is \"$catLabel\". Readings and " +
                "billing are only allowed for Active or Inactive accounts.\n\n" +
                "Update the customer's AccountCategory in the customer master " +
                "sheet if this is incorrect."
            )
            .setPositiveButton("OK") { d, _ -> d.dismiss() }
            .show()
    }

    private fun bind(r: SheetRow) {
        binding.imgQr.setImageBitmap(QRUtil.encodeAsBitmap(r.MeterNo ?: "", 180, 180))

        // Full name: prefer dedicated CustomerName column, fall back to legacy Customer field
        binding.tvCustomerName.text =
            r.CustomerName?.takeIf { it.isNotBlank() } ?: r.Customer ?: ""

        binding.tvAddress.text = r.Address ?: ""
        binding.tvAccountNo.text = r.AccountNo ?: ""
        binding.tvTapstand.text = r.TapstandNo ?: ""
        binding.tvMeterNo.text = r.MeterNo ?: ""

        // Account details — new columns with legacy fallbacks
        binding.tvAccountType.text =
            r.AccountType?.takeIf { it.isNotBlank() } ?: r.Type ?: ""
        binding.tvAccountCategory.text = r.AccountCategory ?: ""
        binding.tvDiscountType.text = r.DiscountType ?: ""
        binding.tvAccountStatus.text =
            r.AccountStatus?.takeIf { it.isNotBlank() } ?: r.Status ?: ""
    }
}
