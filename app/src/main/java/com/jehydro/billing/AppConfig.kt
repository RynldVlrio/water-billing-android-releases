package com.jehydro.billing

object AppConfig {
    const val BASE_URL =
        "https://script.google.com/macros/s/AKfycbxU3GUlzEb6NfGp6KgWUoZFO0s63TCX4hEk6D7dOO7fsiGNbc6cj3cGqnHNT6MWDpA/exec"

    /** Water billing rate per cubic meter (₱). Update here to affect all billing calculations. */
    const val RATE_PER_CUBIC = 50.0
}
