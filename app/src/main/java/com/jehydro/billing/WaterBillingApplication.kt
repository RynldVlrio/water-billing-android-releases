package com.jehydro.billing

import android.app.Application
import com.jehydro.billing.utils.NetworkConnectivityObserver
import com.jehydro.billing.work.SyncWorker

class WaterBillingApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        NetworkConnectivityObserver.register(this)
        SyncWorker.schedulePeriodicSync(this)
        SyncWorker.scheduleOnceNow(this)
    }
}
