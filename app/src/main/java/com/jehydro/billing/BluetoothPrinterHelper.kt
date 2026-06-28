package com.jehydro.billing

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import androidx.core.content.ContextCompat
import com.jehydro.billing.utils.EscPosPrinter
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.*

class BluetoothPrinterHelper(private val context: Context) {

    private val adapter: BluetoothAdapter? by lazy {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
            manager.adapter
        } else {
            BluetoothAdapter.getDefaultAdapter()
        }
    }

    private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb")

    /**
     * Print simple text
     */
    @SuppressLint("MissingPermission")
    fun printText(text: String) {
        val device = getPairedPrinter() ?: return
        try {
            if (!checkBluetoothConnectPermission()) return
            val socket = device.createRfcommSocketToServiceRecord(SPP_UUID)
            cancelDiscoveryIfAllowed()
            socket.connect()
            val out = socket.outputStream
            EscPosPrinter.printEsc(out, EscPosPrinter.alignCenter())
            EscPosPrinter.printEsc(out, EscPosPrinter.boldOn())
            EscPosPrinter.printText(out, text + "\n")
            EscPosPrinter.printEsc(out, EscPosPrinter.boldOff())
            EscPosPrinter.printEsc(out, EscPosPrinter.newLine(3))
            out.flush()
            out.close()
            socket.close()
        } catch (e: IOException) {
            e.printStackTrace()
        }
    }

    /**
     * Print bill lines, optionally with QR code bitmap
     */
    @SuppressLint("MissingPermission")
    fun printBillLines(title: String, lines: List<String>, qrBitmap: Bitmap? = null) {
        val device = getPairedPrinter() ?: return
        try {
            if (!checkBluetoothConnectPermission()) return
            val socket = device.createRfcommSocketToServiceRecord(SPP_UUID)
            cancelDiscoveryIfAllowed()
            socket.connect()
            val out = socket.outputStream
            EscPosPrinter.printBill(out, title, lines)
            // TODO: Add bitmap QR printing if printer supports raster graphics
            out.flush()
            out.close()
            socket.close()
        } catch (e: IOException) {
            e.printStackTrace()
        }
    }

    @SuppressLint("MissingPermission")
    private fun getPairedPrinter(): BluetoothDevice? {
        if (!checkBluetoothConnectPermission()) return null
        val paired = adapter?.bondedDevices ?: return null
        return paired.firstOrNull() // Optionally filter by name
    }

    @SuppressLint("MissingPermission")
    private fun cancelDiscoveryIfAllowed() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED) {
                adapter?.cancelDiscovery()
            }
        } else {
            adapter?.cancelDiscovery()
        }
    }

    private fun checkBluetoothConnectPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    /**
     * Convert bitmap to ESC/POS raster format (monochrome)
     */
    fun bitmapToRasterCmd(bitmap: Bitmap): ByteArray {
        val scaled = Bitmap.createScaledBitmap(bitmap, bitmap.width, bitmap.height, true)
        val width = (scaled.width + 7) / 8
        val baos = ByteArrayOutputStream()
        baos.write(byteArrayOf(0x1D, 0x76, 0x30, 0x00))
        baos.write(width and 0xFF)
        baos.write((width shr 8) and 0xFF)
        baos.write(scaled.height and 0xFF)
        baos.write((scaled.height shr 8) and 0xFF)
        for (y in 0 until scaled.height) {
            for (xbyte in 0 until width) {
                var b = 0
                for (bit in 0 until 8) {
                    val x = xbyte * 8 + bit
                    if (x < scaled.width) {
                        val pixel = scaled.getPixel(x, y)
                        val luminance = (0.299 * ((pixel shr 16) and 0xFF) +
                                0.587 * ((pixel shr 8) and 0xFF) +
                                0.114 * (pixel and 0xFF))
                        if (luminance < 128) b = b or (1 shl (7 - bit))
                    }
                }
                baos.write(b)
            }
        }
        return baos.toByteArray()
    }
}
