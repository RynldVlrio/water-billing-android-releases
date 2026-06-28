package com.jehydro.billing.net

import android.util.Log
import com.google.gson.Gson
import com.google.gson.JsonElement
import com.google.gson.JsonParser
import com.google.gson.reflect.TypeToken
import com.jehydro.billing.models.SheetRow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.SocketTimeoutException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class Repository(private val baseUrl: String) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    private val gson = Gson()
    private val jsonType = "application/json; charset=utf-8".toMediaTypeOrNull()

    private fun toDoubleVal(v: Any?): Double {
        if (v == null) return 0.0
        return when (v) {
            is Number -> v.toDouble()
            is String -> v.replace("[^0-9.-]".toRegex(), "").toDoubleOrNull() ?: 0.0
            else -> v.toString().replace("[^0-9.-]".toRegex(), "").toDoubleOrNull() ?: 0.0
        }
    }

    // ------------------------------------------------------------------------
    // Login against the users sheet through Apps Script.
    // ------------------------------------------------------------------------
    suspend fun login(email: String, password: String): Map<String, Any?>? =
        withContext(Dispatchers.IO) {
            try {
                val url = "$baseUrl?op=login" +
                        "&email=${URLEncoder.encode(email, "UTF-8")}" +
                        "&password=${URLEncoder.encode(password, "UTF-8")}"

                val request = Request.Builder()
                    .url(url)
                    .get()
                    .build()

                client.newCall(request).execute().use { resp ->
                    if (!resp.isSuccessful) return@withContext null

                    val bodyStr = resp.body?.string() ?: return@withContext null
                    Log.d("Repository", "login => $bodyStr")

                    val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                    return@use gson.fromJson<Map<String, Any?>>(bodyStr, mapType)
                }
            } catch (e: Exception) {
                Log.e("Repository", "login error", e)
                null
            }
        }

    // ------------------------------------------------------------------------

    suspend fun getAll(): List<SheetRow> = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(baseUrl)
            .get()
            .build()

        client.newCall(request).execute().use { resp ->
            if (!resp.isSuccessful) throw Exception("Network error: ${resp.code}")

            val body = resp.body?.string() ?: return@use emptyList<SheetRow>()
            val type = object : TypeToken<List<SheetRow>>() {}.type

            return@use try {
                gson.fromJson<List<SheetRow>>(body, type)
            } catch (e: Exception) {
                Log.e("Repository", "Failed parsing GET list", e)
                emptyList()
            }
        }
    }

    // ------------------------------------------------------------------------

    suspend fun postRow(data: Map<String, Any?>): Boolean = withContext(Dispatchers.IO) {
        val result = postRowWithResponse(data) ?: return@withContext false

        val okVal = result["ok"]
        if (okVal is Boolean && okVal) return@withContext true
        if (okVal is String && okVal.equals("true", true)) return@withContext true

        val statusVal = result["status"]
        if (statusVal is String && statusVal.equals("success", true)) return@withContext true

        val msg = result["message"]
        if (msg is String && msg.isNotBlank()) return@withContext true

        false
    }

    // ------------------------------------------------------------------------

    suspend fun postRowWithResponse(data: Map<String, Any?>): Map<String, Any?>? =
        withContext(Dispatchers.IO) {

            val json = gson.toJson(data)
            val body = json.toRequestBody(jsonType)

            val request = Request.Builder()
                .url(baseUrl)
                .post(body)
                .addHeader("Content-Type", "application/json")
                .addHeader("Accept", "application/json")
                .build()

            try {
                client.newCall(request).execute().use { resp ->
                    val bodyStr = resp.body?.string() ?: return@withContext null
                    Log.d("Repository", "postRowWithResponse => $bodyStr")

                    val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                    return@use gson.fromJson<Map<String, Any?>>(bodyStr, mapType)
                }
            } catch (e: Exception) {
                Log.e("Repository", "postRowWithResponse error", e)
                null
            }
        }

    // ------------------------------------------------------------------------

    suspend fun getLatestReading(accountNo: String): Map<String, Any?>? =
        withContext(Dispatchers.IO) {

            try {
                val url = "$baseUrl?op=getLatestReading&AccountNo=${URLEncoder.encode(accountNo, "UTF-8")}"

                val request = Request.Builder()
                    .url(url)
                    .get()
                    .build()

                client.newCall(request).execute().use { resp ->
                    if (!resp.isSuccessful) return@withContext null

                    val body = resp.body?.string() ?: return@withContext null
                    Log.d("Repository", "getLatestReading => $body")

                    val type = object : TypeToken<Map<String, Any?>>() {}.type
                    return@use gson.fromJson<Map<String, Any?>>(body, type)
                }

            } catch (e: SocketTimeoutException) {
                Log.e("Repository", "getLatestReading timeout", e)
                null
            } catch (e: Exception) {
                Log.e("Repository", "getLatestReading error", e)
                null
            }
        }

    /**
     * Fetch adjustments for a given account.
     * Expected server endpoint: baseUrl?op=getAdjustmentsForAccount&AccountNo=...
     * Response shapes supported:
     *  - { "installmentDueThisMonth": 316.67, "installmentBreakdown": [...], ... }
     *  - { "row": { ... } }
     *  - { "data": { ... } }
     *  - [ { ... }, ... ]
     *
     * Authoritative keys (caller MUST use these for a new bill):
     *  - "installmentDueThisMonth" (Double): sum of MonthlyDue across active
     *      INSTALLMENT-plan CustomerPayables. Absent if the server is on a
     *      legacy deploy.
     *  - "installmentDueThisMonthPresent" (Boolean): true iff the field was
     *      present in the raw response. Lets callers refuse to build a bill
     *      against a legacy server instead of silently using 0.
     *  - "installmentBreakdown" (List<Map>): per-plan detail for the new bill.
     *  - "estimatedArrearsForNewBill" (Double): server-side preview of what
     *      handleAddBill will store as Arrears on save. NOT the legacy
     *      Billing-row arrears value.
     *  - "arrearsBreakdown" (List<Map>): per-source rows behind that estimate.
     *  - "estimatedSurchargeForNewBill" (Double) / "surchargeBreakdown"
     *      (List<Map>): same for the past-due surcharge.
     *
     * Reference-only keys (display, never used to compute the new bill):
     *  - "referencePayables", "futurePayablesBalance", "totalPayablesBalance",
     *    "customerPayables", "surchargeWaived".
     *
     * The legacy "installment" / "Installment" field from the raw response is
     * intentionally NOT surfaced here — see the doc on
     * `installmentDueThisMonthPresent` below for the reasoning.
     */
    suspend fun getAdjustmentsForAccount(
        accountNo: String,
        newBillingMonth: String = ""
    ): Map<String, Any?>? = withContext(Dispatchers.IO) {
        try {
            val encoded = URLEncoder.encode(accountNo, "UTF-8")
            val monthParam = if (newBillingMonth.isBlank()) "" else
                "&NewBillingMonth=" + URLEncoder.encode(newBillingMonth, "UTF-8")
            val url = "$baseUrl?op=getAdjustmentsForAccount&AccountNo=$encoded$monthParam"

            val request = Request.Builder()
                .url(url)
                .get()
                .build()

            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) {
                    Log.w("Repository", "getAdjustmentsForAccount HTTP ${resp.code}")
                    return@withContext null
                }

                val bodyStr = resp.body?.string() ?: return@withContext null
                Log.d("Repository", "getAdjustmentsForAccount => $bodyStr")

                // Try parse as generic map
                val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                val raw: Map<String, Any?> = try {
                    gson.fromJson(bodyStr, mapType)
                } catch (e: Exception) {
                    // try parse wrapper/object/array gently
                    try {
                        val jsonElem = JsonParser.parseString(bodyStr)
                        // If wrapper like { row: {...} } or { data: {...} }
                        if (jsonElem.isJsonObject) {
                            val obj = jsonElem.asJsonObject
                            val candidate = when {
                                obj.has("row") -> obj.get("row")
                                obj.has("data") -> obj.get("data")
                                else -> obj
                            }
                            if (candidate.isJsonObject) {
                                return@withContext try {
                                    val candidateStr = candidate.toString()
                                    gson.fromJson(candidateStr, mapType)
                                } catch (ex: Exception) {
                                    Log.e("Repository", "parse candidate map failed", ex)
                                    null
                                }
                            }
                        }
                        // If array, try first element
                        if (jsonElem.isJsonArray) {
                            val arr = jsonElem.asJsonArray
                            if (arr.size() > 0 && arr[0].isJsonObject) {
                                return@withContext try {
                                    val firstStr = arr[0].toString()
                                    gson.fromJson(firstStr, mapType)
                                } catch (ex: Exception) {
                                    Log.e("Repository", "parse first array element failed", ex)
                                    null
                                }
                            }
                        }
                        // give up
                        null
                    } catch (ex: Exception) {
                        Log.e("Repository", "getAdjustmentsForAccount JSON fallback error", ex)
                        null
                    } ?: return@withContext null
                }

                val arrears = toDoubleVal(raw["arrears"] ?: raw["Arrears"])
                val surcharges = toDoubleVal(raw["surcharges"] ?: raw["Surcharges"])
                val payableBalanceFromAdjustments = toDoubleVal(
                    raw["totalPayablesBalance"] ?: raw["TotalPayablesBalance"] ?: raw["customerPayablesBalance"]
                )
                // Track presence separately so callers can refuse to build a
                // bill against a legacy server that doesn't return the new
                // field at all. The legacy "installment" field is intentionally
                // not read here — silently substituting it is what caused the
                // double-charging incident this contract was designed to prevent.
                val installmentDueThisMonthPresent =
                    raw.containsKey("installmentDueThisMonth") ||
                    raw.containsKey("InstallmentDueThisMonth")
                val installmentDueThisMonth = toDoubleVal(
                    raw["installmentDueThisMonth"] ?: raw["InstallmentDueThisMonth"]
                )
                // Server-side preview arrears + per-source list. Absent on legacy
                // servers; callers fall back gracefully to 0.0 / empty list.
                val estimatedArrearsForNewBill = toDoubleVal(
                    raw["estimatedArrearsForNewBill"] ?: raw["EstimatedArrearsForNewBill"]
                )
                val arrearsBreakdown = extractArrearsBreakdown(
                    raw["arrearsBreakdown"] ?: raw["ArrearsBreakdown"]
                )
                // Past-due surcharge: 10% of latest unpaid Billing row (if past
                // DueDate and not waived) + 10% of every open ARREARS payable.
                val estimatedSurchargeForNewBill = toDoubleVal(
                    raw["estimatedSurchargeForNewBill"] ?: raw["EstimatedSurchargeForNewBill"]
                )
                val surchargeBreakdown = extractSurchargeBreakdown(
                    raw["surchargeBreakdown"] ?: raw["SurchargeBreakdown"]
                )
                // Advance-payment credits available against the new bill (e.g.
                // ₱250 pipe-hose credit from the installation flow). Preview
                // value is uncapped — handleAddBill caps the actually-applied
                // amount at the bill's gross so the bill can't go negative.
                val estimatedAdvancesForNewBill = toDoubleVal(
                    raw["estimatedAdvancesForNewBill"] ?: raw["EstimatedAdvancesForNewBill"]
                )
                val advancesBreakdown = extractAdvancesBreakdown(
                    raw["advancesBreakdown"] ?: raw["AdvancesBreakdown"]
                )
                val advances = toDoubleVal(raw["advances"] ?: raw["Advances"])
                val discounts = toDoubleVal(raw["discounts"] ?: raw["Discounts"])

                // Per-payable amortization for THIS month (charged on this bill)
                val installmentBreakdown = extractInstallmentBreakdown(
                    raw["installmentBreakdown"] ?: raw["InstallmentBreakdown"]
                )
                // Outstanding payables WITHOUT a payment plan (SOA reference only)
                val referencePayables = extractReferencePayables(
                    raw["referencePayables"] ?: raw["ReferencePayables"]
                )
                val futurePayablesBalance = toDoubleVal(
                    raw["futurePayablesBalance"] ?: raw["FuturePayablesBalance"]
                )

                // Itemized customer payables (legacy field) for backward-compat display
                val payablesItems = extractCustomerPayables(raw["customerPayables"] ?: raw["CustomerPayables"])
                val payableBalance = if (payableBalanceFromAdjustments > 0.0) {
                    payableBalanceFromAdjustments
                } else if (payablesItems.isNotEmpty()) {
                    payablesItems.sumOf { (it["balance"] as? Double) ?: 0.0 }
                } else {
                    getPendingCustomerPayablesBalance(accountNo)
                }

                val surchargeWaivedStr = (raw["surchargeWaived"] ?: raw["SurchargeWaived"])
                    ?.toString()?.trim() ?: "NO"
                // Admin-managed promo for the new billing month (or null when
                // none active / customer not eligible). The server already
                // checked eligibility against the account's status, so the
                // caller only needs `eligibleForCustomer` to decide whether
                // to apply the discount on the preview.
                val rawActivePromo = raw["activePromo"] ?: raw["ActivePromo"]
                val activePromo = extractActivePromo(rawActivePromo)
                Log.d("Repository", "getAdjustmentsForAccount: rawActivePromo=$rawActivePromo (class=${rawActivePromo?.javaClass?.simpleName}) extracted=$activePromo")
                val newBillingMonthEcho = (raw["newBillingMonth"] ?: raw["NewBillingMonth"])
                    ?.toString()?.trim() ?: ""
                return@withContext mapOf(
                    "arrears" to arrears,
                    "surcharges" to surcharges,
                    "installmentDueThisMonth" to installmentDueThisMonth,
                    "installmentDueThisMonthPresent" to installmentDueThisMonthPresent,
                    "installmentBreakdown" to installmentBreakdown,
                    "estimatedArrearsForNewBill" to estimatedArrearsForNewBill,
                    "arrearsBreakdown" to arrearsBreakdown,
                    "estimatedSurchargeForNewBill" to estimatedSurchargeForNewBill,
                    "surchargeBreakdown" to surchargeBreakdown,
                    "estimatedAdvancesForNewBill" to estimatedAdvancesForNewBill,
                    "advancesBreakdown" to advancesBreakdown,
                    "referencePayables" to referencePayables,
                    "futurePayablesBalance" to futurePayablesBalance,
                    "advances" to advances,
                    "discounts" to discounts,
                    "totalPayablesBalance" to payableBalance,
                    "customerPayables" to payablesItems,
                    "surchargeWaived" to surchargeWaivedStr,
                    "activePromo" to activePromo,
                    "newBillingMonth" to newBillingMonthEcho
                )
            }
        } catch (e: SocketTimeoutException) {
            Log.e("Repository", "getAdjustmentsForAccount timeout", e)
            null
        } catch (e: Exception) {
            Log.e("Repository", "getAdjustmentsForAccount error", e)
            null
        }
    }

    /**
     * Parse the server's `activePromo` object into a compact map. Server
     * already filters to one Active promo per BillingMonth and stamps
     * `eligibleForCustomer` based on the account's status, so the caller
     * only needs to read those two fields plus Type/Amount/Cap to compute
     * the discount locally for the SOA preview.
     *
     * Returns null when no promo is active for the month, the payload is
     * malformed, or the customer is ineligible — keeping the call sites
     * simple ("if (activePromo != null) apply").
     */
    private fun extractActivePromo(raw: Any?): Map<String, Any?>? {
        val rawMap: Map<*, *> = when (raw) {
            null -> return null
            is Map<*, *> -> raw
            is String -> {
                val trimmed = raw.trim()
                if (trimmed.isEmpty() || trimmed.equals("null", ignoreCase = true)) return null
                try {
                    val parsed = JsonParser.parseString(trimmed)
                    if (!parsed.isJsonObject) return null
                    val type = object : TypeToken<Map<String, Any?>>() {}.type
                    gson.fromJson<Map<String, Any?>>(parsed, type)
                } catch (_: Exception) {
                    return null
                }
            }
            else -> return null
        }

        val promoId = (rawMap["PromoID"] ?: rawMap["promoId"])?.toString()?.trim().orEmpty()
        if (promoId.isEmpty()) return null

        val eligibleRaw = rawMap["eligibleForCustomer"] ?: rawMap["EligibleForCustomer"]
        val eligible = when (eligibleRaw) {
            is Boolean -> eligibleRaw
            is String -> eligibleRaw.equals("true", ignoreCase = true)
            else -> false
        }
        if (!eligible) return null

        val type = (rawMap["Type"] ?: rawMap["type"])?.toString()?.trim()?.uppercase() ?: "FIXED"
        return mapOf(
            "PromoID"        to promoId,
            "Name"           to ((rawMap["Name"] ?: rawMap["name"])?.toString()?.trim().orEmpty()),
            "Description"    to ((rawMap["Description"] ?: rawMap["description"])?.toString()?.trim().orEmpty()),
            "BillingMonth"   to ((rawMap["BillingMonth"] ?: rawMap["billingMonth"])?.toString()?.trim().orEmpty()),
            "Type"           to type,
            "Amount"         to toDoubleVal(rawMap["Amount"] ?: rawMap["amount"]),
            "Cap"            to toDoubleVal(rawMap["Cap"] ?: rawMap["cap"]),
            "EligibleStatus" to ((rawMap["EligibleStatus"] ?: rawMap["eligibleStatus"])?.toString()?.trim().orEmpty()),
            "customerStatus" to ((rawMap["customerStatus"] ?: rawMap["CustomerStatus"])?.toString()?.trim().orEmpty())
        )
    }

    /**
     * Normalize the raw `customerPayables` array from the server into a list of
     * compact maps for display: type, description, net, paid, balance.
     * Skips PAID/CANCELLED/VOID rows and any row with zero balance.
     */
    private fun extractCustomerPayables(raw: Any?): List<Map<String, Any?>> {
        if (raw == null) return emptyList()

        val list: List<*> = when (raw) {
            is List<*> -> raw
            is String -> try {
                val parsed = JsonParser.parseString(raw)
                if (parsed.isJsonArray) {
                    val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
                    gson.fromJson<List<Map<String, Any?>>>(parsed, type)
                } else emptyList<Any?>()
            } catch (_: Exception) {
                emptyList<Any?>()
            }
            else -> emptyList<Any?>()
        }

        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row: Map<*, *> = when (el) {
                is Map<*, *> -> el
                else -> continue
            }

            val status = (row["Status"] ?: row["status"])?.toString()?.trim()?.uppercase() ?: ""
            if (status == "PAID" || status == "CANCELLED" || status == "VOID") continue

            val net = toDoubleVal(row["NetAmount"] ?: row["OriginalAmount"] ?: row["GrossAmount"])
            val paid = toDoubleVal(row["AmountPaid"])
            val balanceCell = row["Balance"]
            val balance = if (balanceCell != null && balanceCell.toString().isNotBlank()) {
                toDoubleVal(balanceCell)
            } else {
                (net - paid).coerceAtLeast(0.0)
            }
            if (balance <= 0.0) continue

            val rawType = (row["PayableType"] ?: row["payableType"])?.toString()?.trim() ?: "OTHER"
            val description = (row["ItemDescription"] ?: row["Description"] ?: row["itemDescription"] ?: row["description"])
                ?.toString()?.trim().orEmpty()

            out.add(
                mapOf(
                    "type" to rawType,
                    "label" to prettyPayableLabel(rawType, description),
                    "description" to description,
                    "net" to net,
                    "paid" to paid,
                    "balance" to balance
                )
            )
        }
        return out
    }

    /**
     * Parse the server's `installmentBreakdown` — one entry per active
     * INSTALLMENT-plan payable amortizing onto THIS month's bill.
     * Output map keys: payableId, payableType, label, description, monthlyDue,
     * balanceBefore, balanceAfter, termMonths, monthsRemaining.
     */
    private fun extractInstallmentBreakdown(raw: Any?): List<Map<String, Any?>> {
        val list = coerceToList(raw)
        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row = (el as? Map<*, *>) ?: continue
            val monthlyDue = toDoubleVal(row["monthlyDue"] ?: row["MonthlyDue"])
            if (monthlyDue <= 0.0) continue
            val type = (row["payableType"] ?: row["PayableType"])?.toString()?.trim() ?: "OTHER"
            val description = (row["description"] ?: row["Description"])?.toString()?.trim().orEmpty()
            val explicitLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
            out.add(
                mapOf(
                    "payableId"       to (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty(),
                    "payableType"     to type,
                    "label"           to (if (explicitLabel.isNotEmpty()) explicitLabel else prettyPayableLabel(type, description)),
                    "description"     to description,
                    "monthlyDue"      to monthlyDue,
                    "balanceBefore"   to toDoubleVal(row["balanceBefore"] ?: row["BalanceBefore"]),
                    "balanceAfter"    to toDoubleVal(row["balanceAfter"]  ?: row["BalanceAfter"]),
                    "termMonths"      to toDoubleVal(row["termMonths"]    ?: row["TermMonths"]),
                    "monthsRemaining" to toDoubleVal(row["monthsRemaining"] ?: row["MonthsRemaining"])
                )
            )
        }
        return out
    }

    /**
     * Parse the server's `arrearsBreakdown` — one entry per source feeding the
     * new bill's Arrears column (the latest unpaid prior Billing row plus any
     * open ARREARS-type CustomerPayables). Used by BillingActivity to render
     * the itemized panel and by SoaPreviewActivity for the receipt.
     */
    fun extractArrearsBreakdown(raw: Any?): List<Map<String, Any?>> {
        val list = coerceToList(raw)
        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row = (el as? Map<*, *>) ?: continue
            val balance = toDoubleVal(row["balance"] ?: row["Balance"])
            if (balance <= 0.0) continue
            val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase() ?: ""
            val label = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
            val billingMonth = (row["billingMonth"] ?: row["BillingMonth"])?.toString()?.trim().orEmpty()
            val billId = (row["billId"] ?: row["BillID"])?.toString()?.trim().orEmpty()
            val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
            val description = (row["description"] ?: row["Description"])?.toString()?.trim().orEmpty()
            out.add(
                mapOf(
                    "source"       to source,
                    "label"        to label.ifEmpty {
                        when (source) {
                            "BILLING_ROW"      -> if (billingMonth.isNotEmpty()) "${friendlyBillingMonth(billingMonth)} Bill" else "Prior bill"
                            "ARREARS_PAYABLE"  -> if (billingMonth.isNotEmpty()) "Migrated arrears (${friendlyBillingMonth(billingMonth)})" else "Migrated arrears"
                            else -> "Arrears"
                        }
                    },
                    "billId"       to billId,
                    "payableId"    to payableId,
                    "billingMonth" to billingMonth,
                    "description"  to description,
                    "balance"      to balance
                )
            )
        }
        return out
    }

    /**
     * Parse the server's `surchargeBreakdown` — one entry per past-due source
     * contributing 10% penalty to the new bill's Surcharges column.
     */
    fun extractSurchargeBreakdown(raw: Any?): List<Map<String, Any?>> {
        val list = coerceToList(raw)
        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row = (el as? Map<*, *>) ?: continue
            val amount = toDoubleVal(row["amount"] ?: row["Amount"])
            if (amount <= 0.0) continue
            val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase().orEmpty()
            val billingMonth = (row["billingMonth"] ?: row["BillingMonth"])?.toString()?.trim().orEmpty()
            val billId = (row["billId"] ?: row["BillID"])?.toString()?.trim().orEmpty()
            val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
            val base = toDoubleVal(row["base"] ?: row["Base"])
            val rate = toDoubleVal(row["rate"] ?: row["Rate"])
            val rawLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
            val label = rawLabel.ifEmpty {
                when (source) {
                    "BILLING_ROW"     -> if (billingMonth.isNotEmpty()) "${friendlyBillingMonth(billingMonth)} Bill" else "Prior bill"
                    "ARREARS_PAYABLE" -> if (billingMonth.isNotEmpty()) "Migrated arrears (${friendlyBillingMonth(billingMonth)})" else "Migrated arrears"
                    else              -> "Surcharge"
                }
            }
            out.add(
                mapOf(
                    "source"       to source,
                    "label"        to label,
                    "billId"       to billId,
                    "payableId"    to payableId,
                    "billingMonth" to billingMonth,
                    "base"         to base,
                    "rate"         to rate,
                    "amount"       to amount
                )
            )
        }
        return out
    }

    /**
     * Parse the server's `advancesBreakdown` — one entry per ADVANCE_PAYMENT
     * credit being consumed against the new bill. Each item carries the
     * payableId so we could later cross-reference what was applied.
     */
    fun extractAdvancesBreakdown(raw: Any?): List<Map<String, Any?>> {
        val list = coerceToList(raw)
        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row = (el as? Map<*, *>) ?: continue
            val amount = toDoubleVal(row["amount"] ?: row["Amount"])
            if (amount <= 0.0) continue
            val source = (row["source"] ?: row["Source"])?.toString()?.trim()?.uppercase().orEmpty()
            val payableId = (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty()
            val description = (row["description"] ?: row["Description"])?.toString()?.trim().orEmpty()
            val rawLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
            val label = rawLabel.ifEmpty {
                if (description.lowercase().contains("pipe hose") ||
                    description.lowercase().contains("pipe-hose")) "Pipe-hose credit"
                else "Advance credit"
            }
            val originalAmount = toDoubleVal(row["originalAmount"] ?: row["OriginalAmount"])
            val remainingAfter = toDoubleVal(row["remainingAfter"] ?: row["RemainingAfter"])
            val fullyConsumed = when (val v = row["fullyConsumed"] ?: row["FullyConsumed"]) {
                is Boolean -> v
                is String  -> v.equals("true", ignoreCase = true)
                else       -> remainingAfter <= 0.0
            }
            out.add(
                mapOf(
                    "source"         to source,
                    "label"          to label,
                    "payableId"      to payableId,
                    "description"    to description,
                    "amount"         to amount,
                    "originalAmount" to originalAmount,
                    "remainingAfter" to remainingAfter,
                    "fullyConsumed"  to fullyConsumed
                )
            )
        }
        return out
    }

    /**
     * Parse the server's `referencePayables` — outstanding payables that are
     * NOT on an installment plan (no monthly charge, SOA reference only).
     */
    private fun extractReferencePayables(raw: Any?): List<Map<String, Any?>> {
        val list = coerceToList(raw)
        val out = mutableListOf<Map<String, Any?>>()
        for (el in list) {
            val row = (el as? Map<*, *>) ?: continue
            val balance = toDoubleVal(row["balance"] ?: row["Balance"])
            if (balance <= 0.0) continue
            val type = (row["payableType"] ?: row["PayableType"])?.toString()?.trim() ?: "OTHER"
            val description = (row["description"] ?: row["Description"])?.toString()?.trim().orEmpty()
            val explicitLabel = (row["label"] ?: row["Label"])?.toString()?.trim().orEmpty()
            out.add(
                mapOf(
                    "payableId"   to (row["payableId"] ?: row["PayableID"])?.toString()?.trim().orEmpty(),
                    "payableType" to type,
                    "label"       to (if (explicitLabel.isNotEmpty()) explicitLabel else prettyPayableLabel(type, description)),
                    "description" to description,
                    "balance"     to balance,
                    "paymentPlan" to (row["paymentPlan"] ?: row["PaymentPlan"])?.toString()?.trim().orEmpty()
                )
            )
        }
        return out
    }

    /**
     * Fetch every Billing row for an account, newest-first.
     *
     * Hits `?op=getBillingForAccount&AccountNo=...`. The server returns
     * `{ ok:true, data:[ { ...row }, ... ] }`. Each row carries every column
     * on the Billing sheet, including the JSON breakdowns persisted by
     * handleAddBill (InstallmentBreakdown, ArrearsBreakdown).
     *
     * Returns an empty list on network failure or any parse error.
     */
    suspend fun getBillingForAccount(accountNo: String): List<Map<String, Any?>> =
        withContext(Dispatchers.IO) {
            try {
                val encoded = URLEncoder.encode(accountNo, "UTF-8")
                val url = "$baseUrl?op=getBillingForAccount&AccountNo=$encoded"
                val request = Request.Builder().url(url).get().build()
                client.newCall(request).execute().use { resp ->
                    if (!resp.isSuccessful) return@withContext emptyList()
                    val bodyStr = resp.body?.string() ?: return@withContext emptyList()
                    Log.d("Repository", "getBillingForAccount => ${bodyStr.take(200)}")

                    val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                    val parsed: Map<String, Any?> = try {
                        gson.fromJson(bodyStr, mapType)
                    } catch (e: Exception) {
                        Log.e("Repository", "getBillingForAccount parse error", e)
                        return@withContext emptyList()
                    }
                    val ok = parsed["ok"]
                    val isOk = (ok is Boolean && ok) ||
                               (ok is String && ok.equals("true", ignoreCase = true))
                    if (!isOk) return@withContext emptyList()

                    @Suppress("UNCHECKED_CAST")
                    val data = parsed["data"] as? List<Map<String, Any?>> ?: emptyList()

                    // Sort newest BillingMonth first; fall back to BillID lexicographic.
                    return@use data.sortedWith(
                        compareByDescending<Map<String, Any?>> {
                            (it["BillingMonth"] ?: "").toString()
                        }.thenByDescending {
                            (it["BillID"] ?: "").toString()
                        }
                    )
                }
            } catch (e: Exception) {
                Log.e("Repository", "getBillingForAccount error", e)
                emptyList()
            }
        }

    private fun coerceToList(raw: Any?): List<*> {
        if (raw == null) return emptyList<Any?>()
        return when (raw) {
            is List<*> -> raw
            is String -> try {
                val parsed = JsonParser.parseString(raw)
                if (parsed.isJsonArray) {
                    val type = object : TypeToken<List<Map<String, Any?>>>() {}.type
                    gson.fromJson<List<Map<String, Any?>>>(parsed, type)
                } else emptyList<Any?>()
            } catch (_: Exception) {
                emptyList<Any?>()
            }
            else -> emptyList<Any?>()
        }
    }

    /**
     * Convert a canonical "YYYY-MM" key to "YYYY-MonName" (e.g. "2026-04" →
     * "2026-Apr"). Mirrors the server's formatBillingMonthLabel_ so client-side
     * fallback labels match the server's authoritative ones. Returns the raw
     * input unchanged if it doesn't match the YYYY-MM shape.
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

    private fun prettyPayableLabel(type: String, description: String): String {
        val typeUpper = type.trim().uppercase()
        val base = when (typeUpper) {
            "INSTALLATION_FEE" -> "Installation Fee"
            "PIPE_HOSE" -> "Pipe Hose / Materials"
            "SURCHARGE" -> "Surcharge"
            "ARREARS" -> "Arrears"
            "INSTALLMENT" -> "Installment"
            "ADVANCE_PAYMENT" -> "Advance Payment"
            "DISCOUNT_ADJUSTMENT" -> "Discount Adjustment"
            "" -> "Other"
            else -> type.replace("_", " ")
                .lowercase()
                .replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }
        }
        return if (description.isNotBlank() && !description.equals(base, ignoreCase = true)) {
            "$base — $description"
        } else {
            base
        }
    }

    private fun getPendingCustomerPayablesBalance(accountNo: String): Double {
        return try {
            val encoded = URLEncoder.encode(accountNo, "UTF-8")
            val url = "$baseUrl?op=getcustomerpayables&AccountNo=$encoded"
            val request = Request.Builder().url(url).get().build()

            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) {
                    Log.w("Repository", "getPendingCustomerPayablesBalance HTTP ${resp.code}")
                    return 0.0
                }

                val bodyStr = resp.body?.string() ?: return 0.0
                Log.d("Repository", "getcustomerpayables => $bodyStr")
                val jsonElem = JsonParser.parseString(bodyStr)
                val payablesElem = when {
                    jsonElem.isJsonObject && jsonElem.asJsonObject.has("payables") ->
                        jsonElem.asJsonObject.get("payables")
                    jsonElem.isJsonArray -> jsonElem
                    else -> return 0.0
                }
                if (!payablesElem.isJsonArray) return 0.0

                val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                var total = 0.0
                for (el in payablesElem.asJsonArray) {
                    if (!el.isJsonObject) continue
                    val row: Map<String, Any?> = try {
                        gson.fromJson(el, mapType)
                    } catch (_: Exception) {
                        continue
                    }

                    val status = (row["Status"] ?: row["status"])?.toString()?.trim()?.uppercase() ?: ""
                    if (status == "PAID" || status == "CANCELLED" || status == "VOID") continue

                    val net = toDoubleVal(row["NetAmount"] ?: row["OriginalAmount"] ?: row["GrossAmount"])
                    val paid = toDoubleVal(row["AmountPaid"])
                    val balanceCell = row["Balance"]
                    val balance = if (balanceCell != null && balanceCell.toString().isNotBlank()) {
                        toDoubleVal(balanceCell)
                    } else {
                        (net - paid).coerceAtLeast(0.0)
                    }
                    if (balance > 0.0) total += balance
                }
                total
            }
        } catch (e: Exception) {
            Log.e("Repository", "getPendingCustomerPayablesBalance error", e)
            0.0
        }
    }

    // ------------------------------------------------------------------------
    // NEW: App Control (license + force update)
    // Endpoint:
    //   baseUrl?op=appControl&deviceId=...&versionCode=...
    // Expected JSON:
    //   {
    //     "status":"ACTIVE|SUSPENDED|MAINTENANCE",
    //     "message":"...",
    //     "latestVersionCode":25,
    //     "minSupportedVersionCode":23,
    //     "apkUrl":"https://.../latest.apk",
    //     "graceDays":7
    //   }
    // ------------------------------------------------------------------------
    suspend fun getAppControl(deviceId: String, versionCode: Int): AppControlResponse? =
        withContext(Dispatchers.IO) {
            try {
                val url = "$baseUrl?op=appControl" +
                        "&deviceId=${URLEncoder.encode(deviceId, "UTF-8")}" +
                        "&versionCode=$versionCode"

                val request = Request.Builder()
                    .url(url)
                    .get()
                    .build()

                client.newCall(request).execute().use { resp ->
                    if (!resp.isSuccessful) return@withContext null

                    val bodyStr = resp.body?.string() ?: return@withContext null
                    Log.d("Repository", "getAppControl => $bodyStr")

                    val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                    val raw = try {
                        gson.fromJson<Map<String, Any?>>(bodyStr, mapType)
                    } catch (e: Exception) {
                        Log.e("Repository", "getAppControl parse error", e)
                        return@withContext null
                    }

                    fun asInt(v: Any?, def: Int): Int {
                        return when (v) {
                            is Number -> v.toInt()
                            is String -> v.toIntOrNull() ?: def
                            else -> def
                        }
                    }

                    fun asString(v: Any?, def: String = ""): String {
                        return v?.toString() ?: def
                    }

                    return@withContext AppControlResponse(
                        status = asString(raw["status"], "ACTIVE").uppercase(),
                        message = asString(raw["message"], ""),
                        latestVersionCode = asInt(raw["latestVersionCode"], versionCode),
                        minSupportedVersionCode = asInt(raw["minSupportedVersionCode"], versionCode),
                        apkUrl = asString(raw["apkUrl"], ""),
                        graceDays = asInt(raw["graceDays"], 7)
                    )
                }
            } catch (e: SocketTimeoutException) {
                Log.e("Repository", "getAppControl timeout", e)
                null
            } catch (e: Exception) {
                Log.e("Repository", "getAppControl error", e)
                null
            }
        }

    // ------------------------------------------------------------------------
    // Bulk latest readings for offline cache seeding.
    // Endpoint: baseUrl?op=getalllatestreadings
    // Response: JSON array — one entry per AccountNo with PresRdg, BillingMonth,
    //           ReadingDate, ReadingID, MeterNo.
    // Returns raw maps so callers can convert to their preferred entity type.
    // ------------------------------------------------------------------------
    suspend fun getAllLatestReadings(): List<Map<String, Any?>> = withContext(Dispatchers.IO) {
        try {
            val url = "$baseUrl?op=getalllatestreadings"
            val request = Request.Builder().url(url).get().build()

            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) return@withContext emptyList()
                val bodyStr = resp.body?.string() ?: return@withContext emptyList()
                Log.d("Repository", "getAllLatestReadings => ${bodyStr.take(200)}")

                val jsonElem = try {
                    JsonParser.parseString(bodyStr)
                } catch (e: Exception) {
                    Log.e("Repository", "getAllLatestReadings parse error", e)
                    return@withContext emptyList()
                }

                if (!jsonElem.isJsonArray) return@withContext emptyList()

                val mapType = object : TypeToken<Map<String, Any?>>() {}.type
                val results = mutableListOf<Map<String, Any?>>()
                for (el in jsonElem.asJsonArray) {
                    if (!el.isJsonObject) continue
                    try {
                        val map: Map<String, Any?> = gson.fromJson(el, mapType)
                        results.add(map)
                    } catch (e: Exception) {
                        Log.w("Repository", "getAllLatestReadings element parse error", e)
                    }
                }
                results
            }
        } catch (e: SocketTimeoutException) {
            Log.e("Repository", "getAllLatestReadings timeout", e)
            emptyList()
        } catch (e: Exception) {
            Log.e("Repository", "getAllLatestReadings error", e)
            emptyList()
        }
    }

    // ------------------------------------------------------------------------
    // Robust getRowByMeterNo: can handle object, wrapper, or array responses.
    // It matches by numeric digits of MeterNo (tolerant compare).
    // ------------------------------------------------------------------------
    suspend fun getRowByMeterNo(meterNo: String): SheetRow? = withContext(Dispatchers.IO) {
        try {
            val encoded = URLEncoder.encode(meterNo, "UTF-8")
            val url = "$baseUrl?op=getRowByMeterNo&MeterNo=$encoded"

            val request = Request.Builder()
                .url(url)
                .get()
                .build()

            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) {
                    Log.w("Repository", "getRowByMeterNo HTTP ${resp.code}")
                    return@withContext null
                }

                val bodyStr = resp.body?.string() ?: return@withContext null
                Log.d("Repository", "getRowByMeterNo => $bodyStr")

                val jsonElem: JsonElement = try {
                    JsonParser.parseString(bodyStr)
                } catch (e: Exception) {
                    Log.e("Repository", "JSON parse error", e)
                    return@withContext null
                }

                // Helper: remove non-digits for comparison
                fun digitsOnly(s: String?): String {
                    if (s == null) return ""
                    return s.replace("[^0-9]".toRegex(), "")
                }

                val target = digitsOnly(meterNo)

                // If JSON object, try row/data or object itself
                if (jsonElem.isJsonObject) {
                    val obj = jsonElem.asJsonObject

                    // Try wrapper keys
                    val rowElem: JsonElement? = when {
                        obj.has("row") -> obj.get("row")
                        obj.has("data") -> obj.get("data")
                        else -> null
                    }

                    if (rowElem != null && rowElem.isJsonObject) {
                        // check its MeterNo
                        val candidate = if (rowElem.asJsonObject.has("MeterNo")) rowElem.asJsonObject.get("MeterNo").toString() else null
                        if (digitsOnly(candidate) == target) {
                            return@withContext try {
                                gson.fromJson(rowElem, SheetRow::class.java)
                            } catch (e: Exception) {
                                Log.e("Repository", "Failed converting rowElem to SheetRow", e)
                                null
                            }
                        } else {
                            // maybe wrapper contains array in "row" or "data"
                            if (rowElem.isJsonArray) {
                                val arr = rowElem.asJsonArray
                                for (el in arr) {
                                    if (el.isJsonObject) {
                                        val cand = if (el.asJsonObject.has("MeterNo")) el.asJsonObject.get("MeterNo").toString() else el.toString()
                                        if (digitsOnly(cand) == target) {
                                            return@withContext try {
                                                gson.fromJson(el, SheetRow::class.java)
                                            } catch (e: Exception) {
                                                Log.e("Repository", "Failed converting element to SheetRow", e)
                                                null
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // If object itself looks like a row (has MeterNo/Customer/AccountNo), try it
                    if ((obj.has("MeterNo") || obj.has("Customer") || obj.has("AccountNo"))) {
                        val candidate = if (obj.has("MeterNo")) obj.get("MeterNo").toString() else null
                        if (digitsOnly(candidate) == target) {
                            return@withContext try {
                                gson.fromJson(obj, SheetRow::class.java)
                            } catch (e: Exception) {
                                Log.e("Repository", "Failed parsing top-level object to SheetRow", e)
                                null
                            }
                        }
                    }
                }

                // If JSON array at top-level, search elements for matching MeterNo
                if (jsonElem.isJsonArray) {
                    val arr = jsonElem.asJsonArray
                    for (el in arr) {
                        if (!el.isJsonObject) continue
                        val elObj = el.asJsonObject
                        val candidate = if (elObj.has("MeterNo")) elObj.get("MeterNo").toString() else elObj.toString()
                        if (digitsOnly(candidate) == target) {
                            return@withContext try {
                                gson.fromJson(elObj, SheetRow::class.java)
                            } catch (e: Exception) {
                                Log.e("Repository", "Failed converting matched array element to SheetRow", e)
                                null
                            }
                        }
                    }
                }

                // Fallback: try to parse the whole response as SheetRow (rare)
                return@withContext try {
                    gson.fromJson(bodyStr, SheetRow::class.java)
                } catch (e: Exception) {
                    Log.e("Repository", "Fallback parse to SheetRow failed", e)
                    null
                }
            }
        } catch (e: SocketTimeoutException) {
            Log.e("Repository", "getRowByMeterNo timeout", e)
            null
        } catch (e: Exception) {
            Log.e("Repository", "getRowByMeterNo error", e)
            null
        }
    }
}
