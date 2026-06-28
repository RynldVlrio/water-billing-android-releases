package com.jehydro.billing

import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/**
 * Empty subclass used to provide a custom layout / orientation for ZXing capture.
 */
class CustomCaptureActivity : CaptureActivity() {
    override fun initializeContent(): DecoratedBarcodeView {
        setContentView(R.layout.activity_custom_capture)
        return findViewById(R.id.zxing_barcode_scanner)
    }
}
