package com.jehydro.billing

import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import com.jehydro.billing.databinding.ItemAddressGroupBinding
import com.jehydro.billing.models.SheetRow

data class AddressGroup(
    val address: String,
    val customers: List<SheetRow>
)

class AddressGroupAdapter(
    private var groups: List<AddressGroup>,
    private val onClick: (AddressGroup) -> Unit
) : RecyclerView.Adapter<AddressGroupAdapter.VH>() {

    fun update(newGroups: List<AddressGroup>) {
        groups = newGroups
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
        val binding = ItemAddressGroupBinding.inflate(
            LayoutInflater.from(parent.context), parent, false
        )
        return VH(binding)
    }

    override fun onBindViewHolder(holder: VH, position: Int) = holder.bind(groups[position])

    override fun getItemCount() = groups.size

    inner class VH(private val b: ItemAddressGroupBinding) : RecyclerView.ViewHolder(b.root) {
        fun bind(group: AddressGroup) {
            b.tvAddressName.text = group.address
            val n = group.customers.size
            b.tvCustomerCount.text = "$n customer${if (n != 1) "s" else ""}"
            b.root.setOnClickListener { onClick(group) }
        }
    }
}
