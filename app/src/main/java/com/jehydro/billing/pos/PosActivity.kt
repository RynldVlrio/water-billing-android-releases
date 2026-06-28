package com.jehydro.billing.pos

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.PendingIntent
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothSocket
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.*
import android.os.Build
import android.os.Bundle
import com.jehydro.billing.BaseActivity
import android.util.Log
import android.view.View
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.lifecycle.lifecycleScope
import com.google.gson.Gson
import com.jehydro.billing.AppConfig
import com.jehydro.billing.R
import com.jehydro.billing.models.SheetRow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.OutputStream
import java.util.*
import kotlin.collections.ArrayList
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class PosActivity : BaseActivity() {

    private val gson = Gson()
    private val okHttp = OkHttpClient()

    // UI refs
    private lateinit var progressLoading: ProgressBar
    private lateinit var tvCustomerName: TextView
    private lateinit var tvAccountNo: TextView
    private lateinit var tvAddress: TextView
    private lateinit var tvBillingMonth: TextView
    private lateinit var tvCurrentAmount: TextView
    private lateinit var tvArrears: TextView
    private lateinit var tvSurcharges: TextView
    private lateinit var tvInstallments: TextView
    private lateinit var tvAdvances: TextView
    private lateinit var tvDiscounts: TextView
    private lateinit var tvTotalAmount: TextView
    private var tvChangeAmount: TextView? = null
    private lateinit var spPaymentMethod: Spinner
    private lateinit var etAmountPaid: EditText
    private lateinit var btnPay: Button
    private lateinit var btnPrintPOS: Button
    private lateinit var tvMessage: TextView

    // data
    private var selectedRow: SheetRow? = null
    private var selectedMeterNo: String = ""

    // --- Bluetooth printing constants ---
    private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
    private val REQUEST_BLUETOOTH_PERMS = 1001
    private var lineWidth = 32 // receipt characters per line for formatting

    // USB helper instance (created when needed)
    private var usbPrinterHelper: UsbPrinterHelper? = null

    // ---------------- onCreate ----------------
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_pos)

        // bind
        progressLoading = findViewById(R.id.progressLoading)
        tvCustomerName = findViewById(R.id.tvCustomerName)
        tvAccountNo = findViewById(R.id.tvAccountNo)
        tvAddress = findViewById(R.id.tvAddress)
        tvBillingMonth = findViewById(R.id.tvBillingMonth)
        tvCurrentAmount = findViewById(R.id.tvCurrentAmount)
        tvArrears = findViewById(R.id.tvArrears)
        tvSurcharges = findViewById(R.id.tvSurcharges)
        tvInstallments = findViewById(R.id.tvInstallments)
        tvAdvances = findViewById(R.id.tvAdvances)
        tvDiscounts = findViewById(R.id.tvDiscounts)
        tvTotalAmount = findViewById(R.id.tvTotalAmount)
        tvChangeAmount = try { findViewById<TextView>(R.id.tvChangeAmount) } catch (_: Exception) { null }
        spPaymentMethod = findViewById(R.id.spPaymentMethod)
        etAmountPaid = findViewById(R.id.etAmountPaid)
        btnPay = findViewById(R.id.btnPay)
        btnPrintPOS = findViewById(R.id.btnPrintPOS)
        tvMessage = findViewById(R.id.tvMessage)

        // Buttons
        btnPay.setOnClickListener { lifecycleScope.launch { savePos() } }
        btnPrintPOS.setOnClickListener { lifecycleScope.launch { attemptAutoPrint() } }

        // spinner
        try {
            val methods = resources.getStringArray(R.array.payment_methods)
            val adapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, methods)
            adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
            spPaymentMethod.adapter = adapter
        } catch (e: Exception) {
            spPaymentMethod.adapter =
                ArrayAdapter(this, android.R.layout.simple_spinner_item, listOf("Cash", "GCash", "Card"))
        }

        // live update change when user types amount paid
        etAmountPaid.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { updateChangeDisplay() }
            override fun afterTextChanged(s: android.text.Editable?) {}
        })

        // Accept three possible inputs:
        val billingJson = intent.getStringExtra("billing_json")
        val rowJson = intent.getStringExtra("row_json")
        val meterNoExtra = intent.getStringExtra("meter_no")

        Log.d("POS_DEBUG", "billing_json present=${billingJson != null}, row_json present=${rowJson != null}, meter_no present=${meterNoExtra != null}")

        when {
            !billingJson.isNullOrBlank() -> {
                try {
                    populateBillingFromJsonString(billingJson)
                } catch (e: Exception) {
                    e.printStackTrace()
                    showMessage("Invalid billing data passed", true)
                }
            }
            !rowJson.isNullOrBlank() -> {
                try {
                    val r = gson.fromJson(rowJson, SheetRow::class.java)
                    onCustomerSelected(r)
                } catch (e: Exception) {
                    e.printStackTrace()
                    showMessage("Invalid customer passed", true)
                }
            }
            !meterNoExtra.isNullOrBlank() -> {
                selectedMeterNo = meterNoExtra
                lifecycleScope.launch { loadBillingByMeter(selectedMeterNo) }
            }
            else -> {
                showMessage("No customer or billing provided. Open Customers or Billing first.", true)
            }
        }
    }

    // ---------------- Safe register helper (fixes Android 13 lint) ----------------
    private fun Context.safeRegisterReceiver(receiver: BroadcastReceiver, filter: IntentFilter) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // lint-safe overload
            this.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            this.registerReceiver(receiver, filter)
        }
    }

    // ---------------- formatting & helpers ----------------
    private fun formatBillingMonth(raw: String?): String {
        if (raw.isNullOrBlank()) return "—"
        val s = raw.trim()
        try {
            val ymRegex = Regex("""(\d{4})\s*[-/]\s*(\d{1,2})""")
            val m1 = ymRegex.find(s)
            if (m1 != null) {
                val year = m1.groupValues[1]
                val mon = m1.groupValues[2].toIntOrNull() ?: return raw.uppercase()
                if (mon in 1..12) {
                    val months = arrayOf(
                        "JANUARY","FEBRUARY","MARCH","APRIL","MAY","JUNE",
                        "JULY","AUGUST","SEPTEMBER","OCTOBER","NOVEMBER","DECEMBER"
                    )
                    return "${months[mon - 1]} $year"
                }
            }

            val isoRegex = Regex("""(\d{4})-(\d{2})-(\d{2})""")
            val m2 = isoRegex.find(s)
            if (m2 != null) {
                val year = m2.groupValues[1]
                val mon = m2.groupValues[2].toIntOrNull() ?: return raw.uppercase()
                if (mon in 1..12) {
                    val months = arrayOf(
                        "JANUARY","FEBRUARY","MARCH","APRIL","MAY","JUNE",
                        "JULY","AUGUST","SEPTEMBER","OCTOBER","NOVEMBER","DECEMBER"
                    )
                    return "${months[mon - 1]} $year"
                }
            }

            val txtRegex = Regex("""([A-Za-z]+)\s+(\d{4})""")
            val m3 = txtRegex.find(s)
            if (m3 != null) {
                val monStr = m3.groupValues[1].uppercase()
                val year = m3.groupValues[2]
                val map = mapOf(
                    "JAN" to "JANUARY","JANUARY" to "JANUARY",
                    "FEB" to "FEBRUARY","FEBRUARY" to "FEBRUARY",
                    "MAR" to "MARCH","MARCH" to "MARCH",
                    "APR" to "APRIL","APRIL" to "APRIL",
                    "MAY" to "MAY",
                    "JUN" to "JUNE","JUNE" to "JUNE",
                    "JUL" to "JULY","JULY" to "JULY",
                    "AUG" to "AUGUST","AUGUST" to "AUGUST",
                    "SEP" to "SEPTEMBER","SEPT" to "SEPTEMBER","SEPTEMBER" to "SEPTEMBER",
                    "OCT" to "OCTOBER","OCTOBER" to "OCTOBER",
                    "NOV" to "NOVEMBER","NOVEMBER" to "NOVEMBER",
                    "DEC" to "DECEMBER","DECEMBER" to "DECEMBER"
                )
                val resolved = map[monStr] ?: map[monStr.take(3)]
                if (resolved != null) return "$resolved $year"
            }
        } catch (e: Exception) {
            Log.d("POS_DEBUG", "formatBillingMonth error for '$raw': ${e.message}")
        }
        return raw.uppercase()
    }

    private fun getDoubleFromJson(obj: JSONObject, vararg keys: String): Double {
        for (k in keys) {
            try {
                if (!obj.has(k)) continue
                val v = obj.get(k) ?: continue
                when (v) {
                    is Number -> return v.toDouble()
                    is String -> {
                        val cleaned = v.replace("[^0-9.-]".toRegex(), "")
                        val d = cleaned.toDoubleOrNull()
                        if (d != null) return d
                    }
                    else -> {
                        val s = v.toString().replace("[^0-9.-]".toRegex(), "")
                        val d = s.toDoubleOrNull()
                        if (d != null) return d
                    }
                }
            } catch (_: Exception) {}
        }
        return 0.0
    }

    // ---------------- UI helpers ----------------
    private fun updateChangeDisplay() {
        try {
            val paid = etAmountPaid.text?.toString()?.replace("[^0-9.-]".toRegex(), "")?.toDoubleOrNull() ?: 0.0
            val total = parseCurrency(tvTotalAmount.text?.toString() ?: "")
            val change = (paid - total).coerceAtLeast(0.0)
            val formattedValue = "₱${"%,.2f".format(change)}"
            if (tvChangeAmount != null) {
                tvChangeAmount?.visibility = View.VISIBLE
                tvChangeAmount?.text = formattedValue
            } else {
                tvMessage.visibility = View.VISIBLE
                tvMessage.text = "Change: $formattedValue"
                tvMessage.setTextColor(0xFF000000.toInt())
            }
        } catch (_: Exception) {}
    }

    private fun parseCurrency(text: String): Double {
        val cleaned = text.replace("[^0-9.-]".toRegex(), "")
        return cleaned.toDoubleOrNull() ?: 0.0
    }

    private fun showMessage(msg: String, isError: Boolean) {
        runOnUiThread {
            tvMessage.visibility = View.VISIBLE
            tvMessage.text = msg
            tvMessage.setTextColor(
                if (isError) 0xFFB00020.toInt() else 0xFF000000.toInt()
            )
        }
    }

    private fun getOrCreateDeviceId(): String {
        val prefs = getSharedPreferences("pos_device", MODE_PRIVATE)
        var id = prefs.getString("device_id", null)
        if (id == null) {
            id = UUID.randomUUID().toString()
            prefs.edit().putString("device_id", id).apply()
        }
        return id
    }

    // ---------------- network / billing code ----------------
    private fun populateBillingFromJsonString(jsonStr: String) {
        var body = jsonStr.trim()
        var obj: JSONObject? = null

        if (body.startsWith("[")) {
            val arr = JSONArray(body)
            if (arr.length() > 0) obj = arr.getJSONObject(0)
        } else if (body.startsWith("{")) {
            val root = JSONObject(body)
            if (root.has("d")) {
                val d = root.get("d")
                if (d is JSONArray && d.length() > 0) obj = d.getJSONObject(0)
                else if (d is JSONObject) obj = d
            } else {
                obj = root
            }
        }

        if (obj == null) throw Exception("No billing record in passed JSON")

        val customer = obj.optString("Customer", null)
        val accountNo = obj.optString("AccountNo", null)
        val addr = obj.optString("Address", null)
        val meter = obj.optString("MeterNo", null)

        runOnUiThread {
            if (!customer.isNullOrBlank()) tvCustomerName.text = "Customer: $customer"
            if (!accountNo.isNullOrBlank()) tvAccountNo.text = "Account: $accountNo"
            if (!addr.isNullOrBlank()) tvAddress.text = "Address: $addr"
            if (!meter.isNullOrBlank()) selectedMeterNo = meter
        }

        val billingMonth = obj.optString("BillingMonth", "—")
        val current = getDoubleFromJson(obj, "CurrentAmount", "Current", "CurrentDue")
        val arrears = getDoubleFromJson(obj, "Arrears")
        val surcharges = getDoubleFromJson(obj, "Surcharges", "Surcharge")
        val installments = getDoubleFromJson(obj, "Installment", "Installments")
        val advances = getDoubleFromJson(obj, "Advances", "Advance")
        val discounts = getDoubleFromJson(obj, "Discounts", "Discount")
        val total = getDoubleFromJson(obj, "TotalAmount", "TotalAmountDue", "Total Amount", "Total")

        runOnUiThread {
            tvBillingMonth.text = "Billing Month: ${formatBillingMonth(billingMonth)}"
            tvCurrentAmount.text = "₱${"%,.2f".format(current)}"
            tvArrears.text = "₱${"%,.2f".format(arrears)}"
            tvSurcharges.text = "₱${"%,.2f".format(surcharges)}"
            tvInstallments.text = "₱${"%,.2f".format(installments)}"
            tvAdvances.text = "₱${"%,.2f".format(advances)}"
            tvDiscounts.text = "₱${"%,.2f".format(discounts)}"
            tvTotalAmount.text = "₱${"%,.2f".format(total)}"

            etAmountPaid.setText("")
            tvChangeAmount?.text = "₱0.00"
            tvMessage.visibility = View.GONE
        }
    }

    private fun onCustomerSelected(row: SheetRow) {
        selectedRow = row
        selectedMeterNo = row.MeterNo?.toString() ?: ""

        runOnUiThread {
            tvCustomerName.text = row.Customer ?: "—"
            tvAccountNo.text = "Account: ${row.AccountNo ?: "—"}"
            tvAddress.text = row.Address ?: "—"
            clearBillingUI()
        }

        if (selectedMeterNo.isNotBlank()) {
            lifecycleScope.launch { loadBillingByMeter(selectedMeterNo) }
        } else {
            showMessage("Selected customer has no MeterNo", true)
        }
    }

    private fun clearBillingUI() {
        runOnUiThread {
            tvBillingMonth.text = "Billing Month: —"
            tvCurrentAmount.text = "₱0.00"
            tvArrears.text = "₱0.00"
            tvSurcharges.text = "₱0.00"
            tvInstallments.text = "₱0.00"
            tvAdvances.text = "₱0.00"
            tvDiscounts.text = "₱0.00"
            tvTotalAmount.text = "₱0.00"
            tvChangeAmount?.text = "₱0.00"
            tvMessage.visibility = View.GONE
        }
    }

    private suspend fun loadBillingByMeter(meterNo: String) {
        runOnUiThread { progressLoading.visibility = View.VISIBLE }
        try {
            val url = "${AppConfig.BASE_URL}?op=getbilling&MeterNo=${meterNo}"
            val req = Request.Builder().url(url).get().build()
            val resp = withContext(Dispatchers.IO) { okHttp.newCall(req).execute() }
            val body = resp.body?.string().orEmpty().trim()
            Log.d("POS_DEBUG", "getbilling response: $body")
            if (body.isEmpty()) throw Exception("Empty response")

            populateBillingFromJsonString(body)

            try {
                var billingObj: JSONObject? = null
                val b = body.trim()
                if (b.startsWith("{")) {
                    val root = JSONObject(b)
                    if (root.has("d")) {
                        val d = root.get("d")
                        if (d is JSONArray && d.length() > 0) billingObj = d.getJSONObject(0)
                        else if (d is JSONObject) billingObj = d
                    } else {
                        billingObj = root
                    }
                } else if (b.startsWith("[")) {
                    val arr = JSONArray(b)
                    if (arr.length() > 0) billingObj = arr.getJSONObject(0)
                }

                billingObj?.let {
                    val srJson = JSONObject()
                    srJson.put("AccountNo", it.optString("AccountNo", it.optString("Account", "")))
                    srJson.put("Customer", it.optString("Customer", tvCustomerName.text.toString()))
                    srJson.put("Address", it.optString("Address", tvAddress.text.toString()))
                    srJson.put("MeterNo", it.optString("MeterNo", selectedMeterNo))
                    selectedRow = gson.fromJson(srJson.toString(), SheetRow::class.java)
                    Log.d("POS_DEBUG", "created minimal selectedRow from billing")
                }
            } catch (e: Exception) {
                Log.d("POS_DEBUG", "failed to create selectedRow from billing: ${e.message}")
            }

        } catch (e: Exception) {
            e.printStackTrace()
            showMessage("Error loading billing: ${e.message}", true)
        } finally {
            runOnUiThread { progressLoading.visibility = View.GONE }
        }
    }

    // ---------------- savePos -> prints first, saves only if printed ----------------
    private suspend fun savePos() {
        val row = selectedRow
        val accountNoFromUi = tvAccountNo.text?.toString()?.replace("Account: ", "")?.trim() ?: ""
        val customerFromUi = tvCustomerName.text?.toString()?.trim() ?: ""
        val addressFromUi = tvAddress.text?.toString()?.trim() ?: ""
        val meterFromUi = selectedMeterNo

        if (row == null && accountNoFromUi.isBlank() && customerFromUi.isBlank() && meterFromUi.isBlank()) {
            showMessage("Select a customer or load billing first", true)
            return
        }

        val accountNo = row?.AccountNo ?: accountNoFromUi
        val customerName = row?.Customer ?: customerFromUi
        val address = row?.Address ?: addressFromUi
        val meterNoToUse = row?.MeterNo?.toString() ?: meterFromUi

        val paymentMethod = spPaymentMethod.selectedItem?.toString() ?: "Cash"
        val paidText = etAmountPaid.text?.toString()?.trim().orEmpty()
        val paid = paidText.replace("[^0-9.-]".toRegex(), "").toDoubleOrNull() ?: 0.0

        val current = parseCurrency(tvCurrentAmount.text?.toString() ?: "")
        val arrears = parseCurrency(tvArrears.text?.toString() ?: "")
        val surcharges = parseCurrency(tvSurcharges.text?.toString() ?: "")
        val installments = parseCurrency(tvInstallments.text?.toString() ?: "")
        val advances = parseCurrency(tvAdvances.text?.toString() ?: "")
        val discounts = parseCurrency(tvDiscounts.text?.toString() ?: "")
        val totalAmountDue = parseCurrency(tvTotalAmount.text?.toString() ?: "")

        val changeAmount = (paid - totalAmountDue).coerceAtLeast(0.0)

        // Update change UI
        runOnUiThread {
            val formattedValue = "₱${"%,.2f".format(changeAmount)}"
            if (tvChangeAmount != null) {
                tvChangeAmount?.visibility = View.VISIBLE
                tvChangeAmount?.text = formattedValue
            } else {
                tvMessage.visibility = View.VISIBLE
                tvMessage.text = "Change: $formattedValue"
                tvMessage.setTextColor(0xFF000000.toInt())
            }
            progressLoading.visibility = View.VISIBLE
        }

        // Build receipt text upfront
        val receiptText = buildReceiptTextForPrint()

        // Try to print first
        var printed = false
        try {
            printed = withContext(Dispatchers.IO) { performPrintAndReturnBoolean(receiptText) }
        } catch (e: Exception) {
            Log.e("POS_DEBUG", "Printing attempt failed: ${e.message}", e)
            printed = false
        }

        if (!printed) {
            runOnUiThread {
                progressLoading.visibility = View.GONE
                showMessage("Printing failed or no printer found — sale not saved.", true)
                Toast.makeText(this@PosActivity, "Sale not saved because printing didn't complete.", Toast.LENGTH_LONG).show()
            }
            return
        }

        // Proceed with save only if printed
        val payload = mutableMapOf<String, Any?>()
        payload["saleId"] = UUID.randomUUID().toString()
        payload["AccountNo"] = accountNo
        payload["Customer"] = customerName
        payload["Address"] = address
        payload["BillingMonth"] = formatBillingMonth(tvBillingMonth.text?.toString()?.replace("Billing Month: ", ""))
        payload["CurrentAmount"] = current
        payload["Arrears"] = arrears
        payload["Surcharges"] = surcharges
        payload["Installment"] = installments
        payload["Advances"] = advances
        payload["Discounts"] = discounts
        payload["TotalAmountDue"] = totalAmountDue
        payload["PaymentMethod"] = paymentMethod
        payload["AmountPaid"] = paid
        payload["ChangeAmount"] = changeAmount
        payload["DeviceId"] = getOrCreateDeviceId()
        payload["MeterNo"] = meterNoToUse ?: ""

        val requestMap = mutableMapOf<String, Any?>("op" to "savepos", "sheet" to "Sales")
        requestMap.putAll(payload)
        val json = gson.toJson(requestMap)
        val mediaType = "application/json; charset=utf-8".toMediaTypeOrNull()!!
        val body = json.toRequestBody(mediaType)

        var saveOk = false
        try {
            val req = Request.Builder().url(AppConfig.BASE_URL).post(body).build()
            val resp = withContext(Dispatchers.IO) { okHttp.newCall(req).execute() }
            val respStr = resp.body?.string().orEmpty()

            var ok = false
            try {
                val j = JSONObject(respStr)
                ok = j.optBoolean("ok", false) || j.optString("message").isNotEmpty()
            } catch (_: Exception) {}

            saveOk = ok
            if (ok) showMessage("Sale saved", false) else showMessage("Save response: $respStr", true)
        } catch (e: Exception) {
            e.printStackTrace()
            showMessage("Failed to save: ${e.message}", true)
        } finally {
            runOnUiThread { progressLoading.visibility = View.GONE }
        }
    }

    // ---------------- performPrintAndReturnBoolean ----------------
    private suspend fun performPrintAndReturnBoolean(receiptText: String): Boolean {
        // Try USB first (suspending)
        try {
            val usbOk = attemptUsbPrintSuspend(receiptText)
            if (usbOk) return true
        } catch (e: Exception) {
            Log.w("POS_DEBUG", "USB print path failed: ${e.message}")
        }

        // USB not available or failed -> try Bluetooth auto-detect (suspending)
        try {
            val btOk = attemptBluetoothAutoPrint(receiptText)
            if (btOk) return true
        } catch (e: Exception) {
            Log.w("POS_DEBUG", "BT print path failed: ${e.message}")
        }

        return false
    }

    // ---------------- USB suspend wrapper ----------------
    private suspend fun attemptUsbPrintSuspend(receiptText: String): Boolean = withContext(Dispatchers.IO) {
        usbPrinterHelper = UsbPrinterHelper(this@PosActivity)
        if (!usbPrinterHelper!!.findPrinter()) {
            Log.d("POS_DEBUG", "No USB printer found")
            return@withContext false
        }

        val bytes = receiptText.toByteArray(Charsets.ISO_8859_1)

        return@withContext suspendCancellableCoroutine<Boolean> { cont ->
            try {
                lifecycleScope.launch(Dispatchers.Main) {
                    try {
                        usbPrinterHelper!!.requestPermission(onGranted = {
                            lifecycleScope.launch(Dispatchers.IO) {
                                try {
                                    val opened = usbPrinterHelper!!.open()
                                    if (!opened) {
                                        Log.w("POS_DEBUG", "USB open failed")
                                        try { usbPrinterHelper!!.close() } catch (_: Exception) {}
                                        if (!cont.isCompleted) cont.resume(false)
                                        return@launch
                                    }
                                    val ok = try { usbPrinterHelper!!.print(bytes) } catch (e: Exception) {
                                        Log.e("POS_DEBUG", "USB print exception during print", e)
                                        false
                                    }
                                    try { usbPrinterHelper!!.close() } catch (_: Exception) {}
                                    if (!cont.isCompleted) cont.resume(ok)
                                } catch (ex: Exception) {
                                    Log.e("POS_DEBUG", "USB print exception", ex)
                                    try { usbPrinterHelper!!.close() } catch (_: Exception) {}
                                    if (!cont.isCompleted) cont.resumeWithException(ex)
                                }
                            }
                        }, onDenied = {
                            Log.d("POS_DEBUG", "USB permission denied")
                            if (!cont.isCompleted) cont.resume(false)
                        })
                    } catch (reqEx: Exception) {
                        Log.e("POS_DEBUG", "requestPermission threw", reqEx)
                        if (!cont.isCompleted) cont.resumeWithException(reqEx)
                    }
                }
            } catch (outer: Exception) {
                Log.e("POS_DEBUG", "attemptUsbPrintSuspend outer error", outer)
                if (!cont.isCompleted) cont.resumeWithException(outer)
            }
        }
    }

    // ---------------- Bluetooth auto-detect print (suspend) ----------------
    private suspend fun attemptBluetoothAutoPrint(receiptText: String): Boolean {
        return withContext(Dispatchers.IO) {
            val btAdapter = BluetoothAdapter.getDefaultAdapter()
            if (btAdapter == null) {
                Log.w("POS_DEBUG", "Bluetooth not supported")
                return@withContext false
            }
            if (!btAdapter.isEnabled) {
                Log.w("POS_DEBUG", "Bluetooth disabled")
                return@withContext false
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (ActivityCompat.checkSelfPermission(this@PosActivity, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED ||
                    ActivityCompat.checkSelfPermission(this@PosActivity, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED
                ) {
                    Log.w("POS_DEBUG", "Missing BT permissions for connect/scan")
                    return@withContext false
                }
            }

            val paired = try {
                btAdapter.bondedDevices.toList()
            } catch (se: SecurityException) {
                Log.e("POS_DEBUG", "Missing BLUETOOTH_CONNECT when reading bondedDevices", se)
                return@withContext false
            }

            if (paired.isEmpty()) {
                Log.w("POS_DEBUG", "No paired BT devices")
                return@withContext false
            }

            val keywords = listOf("PT-210", "PT210", "PT 210")
            val autoDevice = paired.firstOrNull { device ->
                device.name?.let { name ->
                    keywords.any { key -> name.contains(key, ignoreCase = true) }
                } ?: false
            }

            if (autoDevice == null) {
                Log.d("POS_DEBUG", "No auto-matching BT device found")
                return@withContext false
            }

            try {
                printToBluetoothDevice(autoDevice, receiptText)
                Log.d("POS_DEBUG", "Bluetooth printed to ${autoDevice.name}")
                return@withContext true
            } catch (e: Exception) {
                Log.e("POS_DEBUG", "BT print exception", e)
                return@withContext false
            }
        }
    }

    private fun attemptAutoPrint() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (!ensureBluetoothPermissions()) {
                Toast.makeText(this, "Please grant Bluetooth permissions to print.", Toast.LENGTH_LONG).show()
                return
            }
        }

        lifecycleScope.launch(Dispatchers.IO) {
            try {
                autoPrintUnified()
            } catch (se: SecurityException) {
                Log.e("POS_DEBUG", "SecurityException during autoPrint", se)
                runOnUiThread { Toast.makeText(this@PosActivity, "Bluetooth permission missing.", Toast.LENGTH_LONG).show() }
            } catch (e: Exception) {
                Log.e("POS_DEBUG", "Auto print failed", e)
                runOnUiThread { Toast.makeText(this@PosActivity, "Auto-print failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    private fun ensureBluetoothPermissions(): Boolean {
        val needed = ArrayList<String>()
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

    // This old manual path kept for manual printing (USB->BT)
    private fun autoPrintUnified() {
        lifecycleScope.launch(Dispatchers.IO) {
            // Try USB first
            try {
                usbPrinterHelper = UsbPrinterHelper(this@PosActivity)
                if (usbPrinterHelper!!.findPrinter()) {
                    runOnUiThread { Toast.makeText(this@PosActivity, "USB printer detected. Printing…", Toast.LENGTH_SHORT).show() }
                    usbPrinterHelper!!.requestPermission(onGranted = {
                        lifecycleScope.launch(Dispatchers.IO) {
                            try {
                                if (usbPrinterHelper!!.open()) {
                                    val receipt = buildReceiptTextForPrint()
                                    val bytes = receipt.toByteArray(Charsets.ISO_8859_1)
                                    val ok = usbPrinterHelper!!.print(bytes)
                                    usbPrinterHelper!!.close()
                                    runOnUiThread {
                                        Toast.makeText(this@PosActivity, if (ok) "Printed via USB." else "USB print failed.", Toast.LENGTH_SHORT).show()
                                    }
                                } else {
                                    runOnUiThread { Toast.makeText(this@PosActivity, "USB open failed", Toast.LENGTH_SHORT).show() }
                                }
                            } catch (e: Exception) {
                                Log.e("POS_DEBUG", "USB print exception", e)
                                runOnUiThread { Toast.makeText(this@PosActivity, "USB print error: ${e.message}", Toast.LENGTH_LONG).show() }
                            }
                        }
                    }, onDenied = {
                        runOnUiThread { Toast.makeText(this@PosActivity, "USB permission denied", Toast.LENGTH_SHORT).show() }
                    })
                    return@launch // if USB present we stop here (permission may still run async)
                }
            } catch (e: Exception) {
                Log.w("POS_DEBUG", "USB detection/print failed: ${e.message}")
                // continue to BT fallback
            }

            // Bluetooth fallback
            try {
                runOnUiThread { Toast.makeText(this@PosActivity, "Trying Bluetooth printer…", Toast.LENGTH_SHORT).show() }
                autoPrintToPreferredBluetoothPrinter()
            } catch (e: Exception) {
                Log.e("POS_DEBUG", "Bluetooth fallback failed: ${e.message}", e)
                runOnUiThread { Toast.makeText(this@PosActivity, "Print failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    // ---------------- Bluetooth printing code ----------------
    private suspend fun printToBluetoothDevice(device: BluetoothDevice, receiptText: String) {
        var socket: BluetoothSocket? = null
        try {
            Log.d("POS_DEBUG", "printToBluetoothDevice connecting to ${device.name} ${device.address}")
            socket = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        throw SecurityException("Missing BLUETOOTH_CONNECT")
                    }
                }
                device.createRfcommSocketToServiceRecord(SPP_UUID)
            } catch (e: Exception) {
                Log.w("POS_DEBUG", "Secure socket failed, trying insecure fallback: ${e.message}")
                try {
                    device.javaClass.getMethod("createInsecureRfcommSocketToServiceRecord", UUID::class.java)
                        .invoke(device, SPP_UUID) as BluetoothSocket
                } catch (ex: Exception) {
                    Log.e("POS_DEBUG", "Insecure socket fallback also failed", ex)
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
                BluetoothAdapter.getDefaultAdapter().cancelDiscovery()
            } catch (se: SecurityException) {
                Log.e("POS_DEBUG", "Missing permission to cancel discovery", se)
            } catch (ex: Exception) {
                Log.w("POS_DEBUG", "cancelDiscovery() warning: ${ex.message}")
            }

            try {
                sock.connect()
                Log.d("POS_DEBUG", "Socket connected")
            } catch (se: SecurityException) {
                Log.e("POS_DEBUG", "SecurityException on socket.connect()", se)
                throw se
            } catch (ioe: IOException) {
                Log.e("POS_DEBUG", "IOException on socket.connect()", ioe)
                throw ioe
            }

            val out: OutputStream = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ActivityCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        throw SecurityException("Missing BLUETOOTH_CONNECT")
                    }
                }
                sock.outputStream
            } catch (se: SecurityException) {
                Log.e("POS_DEBUG", "Missing BLUETOOTH_CONNECT permission for outputStream", se)
                throw se
            }

            try {
                printTextOverBluetooth(out, receiptText)
                runOnUiThread { Toast.makeText(this@PosActivity, "Printed over Bluetooth.", Toast.LENGTH_SHORT).show() }
            } catch (e: Exception) {
                Log.e("POS_DEBUG", "printTextOverBluetooth failed", e)
                throw e
            }

            try {
                out.write(byteArrayOf(0x1B, 0x64, 0x05))
                out.write(byteArrayOf(0x1D, 0x56, 0x00))
                out.flush()
            } catch (e: Exception) {
                Log.w("POS_DEBUG", "Feed/cut command failed or unsupported: ${e.message}")
            }

            try { Thread.sleep(300) } catch (_: InterruptedException) {}
        } catch (ioe: IOException) {
            Log.e("POS_DEBUG", "IO error during BT print", ioe)
            runOnUiThread { Toast.makeText(this@PosActivity, "Bluetooth IO error: ${ioe.message}", Toast.LENGTH_LONG).show() }
            throw ioe
        } finally {
            try {
                socket?.close()
            } catch (closeEx: Exception) {
                Log.w("POS_DEBUG", "Failed to close socket: ${closeEx.message}")
            }
        }
    }

    private fun autoPrintToPreferredBluetoothPrinter() {
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val btAdapter = BluetoothAdapter.getDefaultAdapter()
                if (btAdapter == null) {
                    runOnUiThread { Toast.makeText(this@PosActivity, "Bluetooth not supported on this device.", Toast.LENGTH_SHORT).show() }
                    Log.e("POS_DEBUG", "BluetoothAdapter == null")
                    return@launch
                }
                if (!btAdapter.isEnabled) {
                    runOnUiThread { Toast.makeText(this@PosActivity, "Please enable Bluetooth and retry.", Toast.LENGTH_SHORT).show() }
                    Log.e("POS_DEBUG", "Bluetooth not enabled")
                    return@launch
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ActivityCompat.checkSelfPermission(this@PosActivity, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED ||
                        ActivityCompat.checkSelfPermission(this@PosActivity, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED
                    ) {
                        Log.e("POS_DEBUG", "Missing BLUETOOTH_CONNECT/SCAN permission")
                        throw SecurityException("Missing BLUETOOTH_CONNECT or BLUETOOTH_SCAN permission")
                    }
                }

                val paired = try {
                    btAdapter.bondedDevices.toList()
                } catch (se: SecurityException) {
                    Log.e("POS_DEBUG", "Missing BLUETOOTH_CONNECT permission when accessing bondedDevices", se)
                    throw se
                }

                if (paired.isEmpty()) {
                    runOnUiThread { Toast.makeText(this@PosActivity, "No paired Bluetooth printers found. Pair the printer first.", Toast.LENGTH_LONG).show() }
                    Log.w("POS_DEBUG", "No paired devices")
                    return@launch
                }

                val keywords = listOf("PT-210", "PT210", "PT 210")
                val autoDevice = paired.firstOrNull { device ->
                    device.name?.let { name ->
                        keywords.any { key -> name.contains(key, ignoreCase = true) }
                    } ?: false
                }

                if (autoDevice != null) {
                    runOnUiThread { Toast.makeText(this@PosActivity, "Printing via ${autoDevice.name}...", Toast.LENGTH_SHORT).show() }
                    try {
                        val receipt = buildReceiptTextForPrint()
                        printToBluetoothDevice(autoDevice, receipt)
                    } catch (e: Exception) {
                        Log.e("POS_DEBUG", "Auto BT print error", e)
                        runOnUiThread { Toast.makeText(this@PosActivity, "Auto-print failed: ${e.message}", Toast.LENGTH_LONG).show() }
                    }
                } else {
                    Log.d("POS_DEBUG", "No auto-match device; showing paired list")
                    runOnUiThread { showPairedBluetoothDevicesDialogAndPrint() }
                }
            } catch (e: Exception) {
                Log.e("POS_DEBUG", "autoPrintToPreferredBluetoothPrinter exception", e)
                runOnUiThread { Toast.makeText(this@PosActivity, "Auto-print error: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    private fun showPairedBluetoothDevicesDialogAndPrint() {
        val btAdapter = BluetoothAdapter.getDefaultAdapter()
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
            Log.e("POS_DEBUG", "Missing BLUETOOTH_CONNECT permission when accessing bondedDevices", se)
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
                        Log.d("POS_DEBUG", "User selected device ${device.name} ${device.address}")
                        val receipt = buildReceiptTextForPrint()
                        printToBluetoothDevice(device, receipt)
                    } catch (e: Exception) {
                        Log.e("POS_DEBUG", "BT print error", e)
                        runOnUiThread { Toast.makeText(this@PosActivity, "Bluetooth print failed: ${e.message}", Toast.LENGTH_LONG).show() }
                    }
                }
            }
            .show()
    }

    // ---------------- receipt builder and printer helpers ----------------
    private fun buildReceiptTextForPrint(): String {
        val acctRaw = tvAccountNo.text?.toString().orEmpty().replace("Account:", "").trim()
        val acct = if (acctRaw.isBlank()) "—" else acctRaw
        val addressRaw = tvAddress.text?.toString().orEmpty().replace("Address:", "").trim()
        val address = if (addressRaw.isBlank()) "—" else addressRaw
        val billmonthRaw = tvBillingMonth.text?.toString().orEmpty().replace("Billing Month:", "").trim()
        val billmonth = if (billmonthRaw.isBlank()) "—" else billmonthRaw
        val custRaw = tvCustomerName.text?.toString().orEmpty().replace("Customer:", "").trim()
        val cust = if (custRaw.isBlank()) "—" else custRaw

        val currRaw = tvCurrentAmount.text?.toString().orEmpty().trim()
        val curr = if (currRaw.isBlank()) "₱0.00" else currRaw
        val arrearsRaw = tvArrears.text?.toString().orEmpty().trim()
        val arrs = if (arrearsRaw.isBlank()) "₱0.00" else arrearsRaw
        val surchRaw = tvSurcharges.text?.toString().orEmpty().trim()
        val surch = if (surchRaw.isBlank()) "₱0.00" else surchRaw
        val instRaw = tvInstallments.text?.toString().orEmpty().trim()
        val inst = if (instRaw.isBlank()) "₱0.00" else instRaw
        val advanceRaw = tvAdvances.text?.toString().orEmpty().trim()
        val advance = if (advanceRaw.isBlank()) "₱0.00" else advanceRaw
        val discountRaw = tvDiscounts.text?.toString().orEmpty().trim()
        val discount = if (discountRaw.isBlank()) "₱0.00" else discountRaw
        val totalRaw = tvTotalAmount.text?.toString().orEmpty().trim()
        val total = if (totalRaw.isBlank()) "₱0.00" else totalRaw
        val paidRaw = etAmountPaid.text?.toString().orEmpty().trim()
        val paid = if (paidRaw.isBlank()) "₱0.00" else paidRaw
        val changeRaw = tvChangeAmount?.text?.toString().orEmpty().trim()
        val change = if (changeRaw.isBlank()) "₱0.00" else changeRaw

        fun dash() = "-".repeat(lineWidth)
        fun rightAlign(label: String, value: String): String {
            val l = label.trim()
            val v = value.trim()
            val spaces = (lineWidth - l.length - v.length).coerceAtLeast(1)
            return l + " ".repeat(spaces) + v
        }

        val sb = StringBuilder()
        sb.appendLine(centerText("NemeXUS", lineWidth))
        sb.appendLine(centerText("Water Billing App", lineWidth))
        sb.appendLine(centerText("Level 3 Water System", lineWidth))
        sb.appendLine(centerText("Barugo, Leyte", lineWidth))
        sb.appendLine()
        sb.appendLine(centerText("TEMPORARY RECEIPT", lineWidth))
        sb.appendLine()
        sb.appendLine(dash())
        sb.appendLine(dash())
        sb.appendLine("CUSTOMER: $cust")
        sb.appendLine("Account: $acct")
        sb.appendLine("Address: $address")
        sb.appendLine(dash())
        sb.appendLine(centerText("Billing Month: $billmonth", lineWidth))
        sb.appendLine()
        sb.appendLine(rightAlign("CURRENT DUE", curr))
        sb.appendLine(rightAlign("Arrears", arrs))
        sb.appendLine(rightAlign("Surcharges", surch))
        sb.appendLine(rightAlign("Installment", inst))
        sb.appendLine(rightAlign("Advances", advance))
        sb.appendLine(rightAlign("Discounts", discount))
        sb.appendLine(dash())
        sb.appendLine(rightAlign("TOTAL DUE", total))
        sb.appendLine(rightAlign("PAID", paid))
        sb.appendLine(rightAlign("CHANGE", change))
        sb.appendLine(dash())
        sb.appendLine(centerText("Thank you!", lineWidth))
        return sb.toString()
    }

    private fun centerText(s: String, width: Int): String {
        val clean = s.trim()
        if (clean.length >= width) return clean.take(width)
        val pad = (width - clean.length) / 2
        return " ".repeat(pad) + clean
    }

    private fun printTextOverBluetooth(out: OutputStream, plainText: String) {
        val CHARSET = Charsets.ISO_8859_1
        val DELAY_MS_BETWEEN_LINES = 18L
        val FLUSH_EVERY_LINES = 6
        val INIT_CMD = byteArrayOf(0x1B, 0x40)  // ESC @
        val PARTIAL_CUT = byteArrayOf(0x1D, 0x56, 0x01) // GS V 1
        val FULL_CUT = byteArrayOf(0x1D, 0x56, 0x00)    // GS V 0

        try {
            out.write(INIT_CMD)
            out.flush()

            val lines = plainText.split("\n")
            var counter = 0
            var i = 0
            while (i < lines.size) {
                val line = lines[i]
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
                counter++
                i++

                if (counter % FLUSH_EVERY_LINES == 0) {
                    out.flush()
                    try { Thread.sleep(DELAY_MS_BETWEEN_LINES) } catch (_: InterruptedException) {}
                } else {
                    try { Thread.sleep(DELAY_MS_BETWEEN_LINES) } catch (_: InterruptedException) {}
                }
            }

            try {
                out.write("\n".toByteArray(CHARSET))
                out.flush()
            } catch (e: Exception) {
                Log.w("POS_DEBUG", "Couldn't write final newline", e)
            }

            try {
                out.write(PARTIAL_CUT)
                out.flush()
            } catch (e: Exception) {
                try {
                    out.write(FULL_CUT)
                    out.flush()
                } catch (ee: Exception) {
                    Log.w("POS_DEBUG", "Cut command unsupported", ee)
                }
            }

            try {
                out.write(byteArrayOf(0x1B, 0x32))
                out.flush()
            } catch (_: Exception) {}

            try { Thread.sleep(300) } catch (_: InterruptedException) {}
        } catch (ioe: IOException) {
            Log.e("POS_DEBUG", "Error sending text to BT printer", ioe)
            throw ioe
        }
    }

    // ----------------- USB Printer Helper (inner class) -----------------
    inner class UsbPrinterHelper(private val ctx: Context) {
        private val usbManager = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
        private val ACTION_USB_PERMISSION = "com.jehydro.billing.USB_PERMISSION"
        private var usbDevice: UsbDevice? = null
        private var connection: UsbDeviceConnection? = null
        private var endpointOut: UsbEndpoint? = null

        /**
         * Find a connected USB device that looks like a printer.
         */
        fun findPrinter(): Boolean {
            usbDevice = null
            for (dev in usbManager.deviceList.values) {
                try {
                    if (dev.interfaceCount > 0) {
                        val iface = dev.getInterface(0)
                        if (iface.interfaceClass == UsbConstants.USB_CLASS_PRINTER) {
                            usbDevice = dev
                            return true
                        } else {
                            for (i in 0 until iface.endpointCount) {
                                val ep = iface.getEndpoint(i)
                                if (ep.type == UsbConstants.USB_ENDPOINT_XFER_BULK && ep.direction == UsbConstants.USB_DIR_OUT) {
                                    usbDevice = dev
                                    return true
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w("USB_HELPER", "device enumerate error ${e.message}")
                }
            }
            return false
        }

        /**
         * Request permission and wait for the permission broadcast.
         */
        @SuppressLint("UnprotectedBroadcastReceiver")
        fun requestPermission(onGranted: () -> Unit, onDenied: () -> Unit) {
            val device = usbDevice
            if (device == null) {
                onDenied()
                return
            }

            val pi = PendingIntent.getBroadcast(
                ctx,
                0,
                Intent(ACTION_USB_PERMISSION),
                PendingIntent.FLAG_IMMUTABLE
            )

            val filter = IntentFilter(ACTION_USB_PERMISSION)

            val receiver = object : BroadcastReceiver() {
                override fun onReceive(c: Context?, i: Intent?) {
                    try { ctx.unregisterReceiver(this) } catch (_: Exception) {}
                    val granted = i?.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false) ?: false
                    if (granted) onGranted() else onDenied()
                }
            }

            try {
                // Use the safeRegisterReceiver helper to ensure lint-safe registration on API33+
                ctx.safeRegisterReceiver(receiver, filter)
            } catch (ex: Exception) {
                try { ctx.unregisterReceiver(receiver) } catch (_: Exception) {}
                onDenied()
                return
            }

            usbManager.requestPermission(device, pi)
        }

        fun open(): Boolean {
            val dev = usbDevice ?: return false
            val iface = dev.getInterface(0)
            val epOut = (0 until iface.endpointCount).map { iface.getEndpoint(it) }
                .firstOrNull { it.type == UsbConstants.USB_ENDPOINT_XFER_BULK && it.direction == UsbConstants.USB_DIR_OUT }
                ?: iface.getEndpoint(0)

            val conn = usbManager.openDevice(dev) ?: return false
            if (!conn.claimInterface(iface, true)) {
                try { conn.releaseInterface(iface) } catch (_: Exception) {}
                if (!conn.claimInterface(iface, true)) {
                    conn.close()
                    return false
                }
            }
            connection = conn
            endpointOut = epOut
            return true
        }

        fun print(bytes: ByteArray): Boolean {
            val ep = endpointOut ?: return false
            val conn = connection ?: return false
            val sent = conn.bulkTransfer(ep, bytes, bytes.size, 5000)
            return sent >= 0
        }

        fun close() {
            try { connection?.close() } catch (_: Exception) {}
            connection = null
            usbDevice = null
            endpointOut = null
        }
    }
}
