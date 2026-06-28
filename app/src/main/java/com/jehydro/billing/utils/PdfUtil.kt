package com.jehydro.billing.utils

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.pdf.PdfDocument
import com.jehydro.billing.models.SheetRow
import java.io.File
import java.io.FileOutputStream

object PdfUtil {

    fun createBillPdf(context: Context, row: SheetRow, qr: Bitmap?): File {
        val doc = PdfDocument()
        val pageInfo = PdfDocument.PageInfo.Builder(300, 500, 1).create()
        val page = doc.startPage(pageInfo)
        val c: Canvas = page.canvas
        val p = Paint()
        p.textSize = 10f
        var y = 10f

        // Draw text
        c.drawText("JF HYDRO", 80f, y, p); y += 14f
        c.drawText("Level 3 Water System", 60f, y, p); y += 14f
        c.drawText("STATEMENT OF ACCOUNT", 50f, y, p); y += 18f
        c.drawText("Customer: ${row.Customer}", 10f, y, p); y += 12f
        c.drawText("Account: ${row.AccountNo}", 10f, y, p); y += 12f
        c.drawText("Pres: ${row.PresRdg}  Prev: ${row.PrevRdg}", 10f, y, p); y += 12f
        c.drawText("Consumption: ${row.Consumption}", 10f, y, p); y += 12f
        c.drawText("TOTAL: ₱${row.TotalAmount}", 10f, y, p); y += 16f

        // Draw QR code if present
        qr?.let { c.drawBitmap(it, 80f, y, null) }

        doc.finishPage(page)

        // Create file
        val file = File(context.getExternalFilesDir(null), "bill_${System.currentTimeMillis()}.pdf")
        FileOutputStream(file).use { doc.writeTo(it) }
        doc.close()

        return file
    }
}
