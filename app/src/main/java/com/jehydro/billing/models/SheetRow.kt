package com.jehydro.billing.models

data class SheetRow(
    var Timestamp: String? = "",
    var CustomerName: String? = "",       // full formatted name from sheet column
    var Customer: String? = "",           // legacy fallback
    var LastName: String? = "",
    var FirstName: String? = "",
    var MiddleInitial: String? = "",
    var Suffix: String? = "",
    var Address: String? = "",
    var AccountNo: String? = "",
    var TapstandNo: String? = "",
    var MeterNo: String? = "",
    var AccountType: String? = "",        // e.g. RES, COM
    var AccountCategory: String? = "",    // Active, Inactive, Temporary DC, Disconnected — gates reading/billing
    var DiscountType: String? = "",       // e.g. NONE, SENIOR
    var AccountStatus: String? = "",      // e.g. ACTIVE, INACTIVE
    var Type: String? = "",              // legacy
    var Status: String? = "",            // legacy
    var PresRdg: String? = "",
    var PrevRdg: String? = "",
    var Consumption: String? = "",
    var CurrentDue: String? = "",
    var TotalAmount: String? = "",
    var PeriodFrom: String? = "",
    var PeriodTo: String? = "",
    var DueDate: String? = "",
    var MeterReader: String? = ""
)
