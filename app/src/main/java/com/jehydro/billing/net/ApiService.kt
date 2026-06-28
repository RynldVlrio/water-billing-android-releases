package com.jehydro.billing.net

import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.POST

interface ApiService {
    // Post JSON body to your Apps Script exec URL
    @POST(".")
    suspend fun postToScript(@Body body: Map<String, String>): Response<ApiResult>
}
