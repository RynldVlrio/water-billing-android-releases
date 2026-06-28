package com.jehydro.billing.utils

import java.io.OutputStream
import kotlin.math.roundToInt

object EscPosPrinter {

    // Basic ESC/POS helper methods for common operations
    fun boldOn(): ByteArray = byteArrayOf(0x1B, 0x45, 0x01) // ESC E n
    fun boldOff(): ByteArray = byteArrayOf(0x1B, 0x45, 0x00)

    fun underlineOn(): ByteArray = byteArrayOf(0x1B, 0x2D, 0x01)
    fun underlineOff(): ByteArray = byteArrayOf(0x1B, 0x2D, 0x00)

    fun alignCenter(): ByteArray = byteArrayOf(0x1B, 0x61, 0x01)
    fun alignLeft(): ByteArray = byteArrayOf(0x1B, 0x61, 0x00)
    fun alignRight(): ByteArray = byteArrayOf(0x1B, 0x61, 0x02)

    fun newLine(n: Int = 1): ByteArray = ByteArray(n) { 0x0A }

    // Print bitmap: use ESC '*' bit-image mode or GS v 0; complex but basic helper provided
    // Converting bitmap to ESC/POS is beyond scope here; printers often support image printing via SDK.

    fun printText(out: OutputStream, text: String) {
        out.write(sanitizeForPrint(text).toByteArray(Charsets.UTF_8))
    }

    /**
     * Map characters that thermal printers (CP437/default) can't render to
     * their closest ASCII equivalent so they print as the visibly-correct
     * letter instead of being silently dropped. Covers the Filipino "Ñ/ñ"
     * (the immediate trigger for this helper) plus common Spanish-accented
     * vowels that show up in regional surnames. Only the print path uses
     * this — the on-screen UI, PDF, and stored data keep the original
     * Unicode so audit + non-receipt views stay correct.
     */
    fun sanitizeForPrint(text: String): String {
        if (text.isEmpty()) return text
        val sb = StringBuilder(text.length)
        for (ch in text) {
            sb.append(
                when (ch) {
                    'Ñ' -> 'N'
                    'ñ' -> 'n'
                    'Á', 'À', 'Â', 'Ã', 'Ä' -> 'A'
                    'á', 'à', 'â', 'ã', 'ä' -> 'a'
                    'É', 'È', 'Ê', 'Ë' -> 'E'
                    'é', 'è', 'ê', 'ë' -> 'e'
                    'Í', 'Ì', 'Î', 'Ï' -> 'I'
                    'í', 'ì', 'î', 'ï' -> 'i'
                    'Ó', 'Ò', 'Ô', 'Õ', 'Ö' -> 'O'
                    'ó', 'ò', 'ô', 'õ', 'ö' -> 'o'
                    'Ú', 'Ù', 'Û', 'Ü' -> 'U'
                    'ú', 'ù', 'û', 'ü' -> 'u'
                    'Ç' -> 'C'
                    'ç' -> 'c'
                    else -> ch
                }
            )
        }
        return sb.toString()
    }

    fun printEsc(out: OutputStream, data: ByteArray) {
        out.write(data)
    }

    // Helper to print a formatted bill succinctly
    fun printBill(out: OutputStream, title: String, lines: List<String>, qrData: ByteArray? = null) {
        printEsc(out, alignCenter())
        printEsc(out, boldOn())
        printText(out, title + "\n")
        printEsc(out, boldOff())
        printEsc(out, alignLeft())
        printText(out, "\n")
        for (l in lines) {
            printText(out, l + "\n")
        }
        printText(out, "\n\n")
        // Cut paper if supported (partial cut)
        printEsc(out, byteArrayOf(0x1D, 0x56, 0x42, 0x00))
    }
}
