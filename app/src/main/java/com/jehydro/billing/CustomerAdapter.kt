package com.jehydro.billing

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import com.jehydro.billing.models.SheetRow
import java.util.Locale

class CustomerAdapter(
    private var rows: List<SheetRow>,
    private val onClick: (SheetRow) -> Unit
) : RecyclerView.Adapter<CustomerAdapter.VH>() {

    private var originalList: List<SheetRow> = rows.toList()
    private var filteredList: MutableList<SheetRow> = rows.toMutableList()

    // Current filter states
    private var currentQuery: String = ""
    private var currentAddressFilter: String = "" // "All" or actual barangay
    private var currentTapstandFilter: String = "" // "All" or actual TapstandNo

    private fun isAllLabel(value: String?): Boolean {
        val v = value?.trim() ?: ""
        return v.isEmpty() || v.equals("All", ignoreCase = true) ||
                v.startsWith("All (", ignoreCase = true) || v.equals("All (Barangay)", ignoreCase = true) ||
                v.equals("All (Tapstand ID)", ignoreCase = true)
    }

    fun update(newRows: List<SheetRow>) {
        // ensure master list sorted by LastName/FirstName/MI case-insensitively
        originalList = newRows.sortedWith(
            compareBy(
                { ((it.LastName ?: it.Customer ?: "").trim()).lowercase(Locale.getDefault()) },
                { (it.FirstName ?: "").trim().lowercase(Locale.getDefault()) },
                { (it.MiddleInitial ?: "").trim().lowercase(Locale.getDefault()) }
            )
        )
        applyFilters()
    }

    /** Combined filter: search query + address filter + tapstand filter */
    fun filter(query: String, address: String = "All (Barangay)", tapstand: String = "All (Tapstand ID)") {
        currentQuery = query.trim().lowercase(Locale.getDefault())
        currentAddressFilter = address
        currentTapstandFilter = tapstand
        applyFilters()
    }

    private fun applyFilters() {

        val filtered = originalList.filter { row ->

            // Address filter
            val addressOk = when {
                isAllLabel(currentAddressFilter) -> true
                else -> (row.Address ?: "").equals(currentAddressFilter, ignoreCase = true)
            }
            if (!addressOk) return@filter false

            // Tapstand filter
            val tapVal = (row.TapstandNo?.toString() ?: "").trim()
            val tapOk = when {
                isAllLabel(currentTapstandFilter) -> true
                else -> tapVal.equals(currentTapstandFilter, ignoreCase = true)
            }
            if (!tapOk) return@filter false

            // Search text (if any)
            if (currentQuery.isEmpty()) return@filter true


            // ----------- BUILD SEARCHABLE NAME STRINGS -----------------

            val last = (row.LastName ?: "").trim()
            val first = (row.FirstName ?: "").trim()
            val mi = (row.MiddleInitial ?: "").trim()
            val suffix = (row.Suffix ?: "").trim()

            // Full display WITH COMMA: "LAST, FIRST M. SUFFIX"
            val formattedName = buildString {
                if (last.isNotEmpty()) append(last)
                if (first.isNotEmpty()) {
                    if (isNotEmpty()) append(", ")
                    append(first)
                }
                if (mi.isNotEmpty()) append(" ${mi.first()}.")
                if (suffix.isNotEmpty()) append(" $suffix")
            }.lowercase(Locale.getDefault())

            // Unformatted concatenated name
            val rawName = listOf(last, first, mi, suffix)
                .filter { it.isNotBlank() }
                .joinToString(" ")
                .lowercase(Locale.getDefault())

            // Fallback Customer field
            val customerField = (row.Customer ?: "")
                .lowercase(Locale.getDefault())

            // -------------------- OTHER SEARCH FIELDS ------------------

            val meter    = (row.MeterNo ?: "").lowercase(Locale.getDefault())
            val account  = (row.AccountNo ?: "").lowercase(Locale.getDefault())
            val status   = (row.Status ?: "").lowercase(Locale.getDefault())
            val address  = (row.Address ?: "").lowercase(Locale.getDefault())
            val tapstand = (row.TapstandNo?.toString() ?: "").lowercase(Locale.getDefault())


            // -------------------- MATCHING LOGIC -----------------------
            formattedName.contains(currentQuery) ||   // <-- comma included
                    rawName.contains(currentQuery) ||
                    customerField.contains(currentQuery) ||
                    meter.contains(currentQuery) ||
                    account.contains(currentQuery) ||
                    status.contains(currentQuery) ||
                    address.contains(currentQuery) ||
                    tapstand.contains(currentQuery)
        }

        // keep sorted order
        val sorted = filtered.sortedWith(
            compareBy(
                { ((it.LastName ?: it.Customer ?: "").trim()).lowercase(Locale.getDefault()) },
                { (it.FirstName ?: "").trim().lowercase(Locale.getDefault()) },
                { (it.MiddleInitial ?: "").trim().lowercase(Locale.getDefault()) }
            )
        )

        rows = sorted
        filteredList = sorted.toMutableList()
        notifyDataSetChanged()
    }


    // RecyclerView core
    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
        val v = LayoutInflater.from(parent.context)
            .inflate(R.layout.item_customer_compact, parent, false)
        return VH(v)
    }

    override fun onBindViewHolder(holder: VH, position: Int) {
        val row = filteredList[position]
        holder.bind(row)
        holder.itemView.setOnClickListener { onClick(row) }
    }

    override fun getItemCount(): Int = filteredList.size

    // ViewHolder
    inner class VH(view: View) : RecyclerView.ViewHolder(view) {

        private val tvCustomerTitle: TextView = view.findViewById(R.id.tvCustomerTitle)
        private val tvAccount: TextView = view.findViewById(R.id.tvAccount)
        private val tvSubtitle: TextView = view.findViewById(R.id.tvSubtitle)

        fun bind(r: SheetRow) {
            // Build customer display as "LASTNAME, FIRSTNAME M. SUFFIX"
            val last = (r.LastName ?: "").trim()
            val first = (r.FirstName ?: "").trim()
            val miRaw = (r.MiddleInitial ?: "").trim()
            val mi = if (miRaw.isNotEmpty()) miRaw.substring(0, 1).uppercase(Locale.getDefault()) + "." else ""
            val suffix = (r.Suffix ?: "").trim()

            val customerDisplay = buildString {
                if (last.isNotEmpty()) append(last.uppercase(Locale.getDefault()))
                if (first.isNotEmpty()) {
                    if (isNotEmpty()) append(", ")
                    append(first.uppercase(Locale.getDefault()))
                }
                if (mi.isNotEmpty()) append(" $mi")
                if (suffix.isNotEmpty()) append(" $suffix")
            }.ifEmpty { (r.Customer ?: "").uppercase(Locale.getDefault()) }

            tvCustomerTitle.text = customerDisplay
            tvAccount.text = r.AccountNo ?: ""

            // Subtitle – Address • Meter • Tapstand
            val address = r.Address ?: ""
            val meter = r.MeterNo ?: ""
            val tap = r.TapstandNo?.toString() ?: ""

            val subtitle = listOfNotNull(
                address.takeIf { it.isNotBlank() },
                meter.takeIf { it.isNotBlank() },
                tap.takeIf { it.isNotBlank() }
            ).joinToString(" • ")

            tvSubtitle.text = subtitle
        }

    }

}
