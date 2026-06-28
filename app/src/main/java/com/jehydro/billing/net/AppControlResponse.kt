package com.jehydro.billing.net

data class AppControlResponse(
    val status: String = "ACTIVE",                 // ACTIVE | SUSPENDED | MAINTENANCE
    val message: String = "",
    val latestVersionCode: Int = 1,
    val minSupportedVersionCode: Int = 1,
    val apkUrl: String = "",
    val graceDays: Int = 7
)
