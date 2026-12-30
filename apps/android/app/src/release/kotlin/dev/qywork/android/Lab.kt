package dev.qywork.android

import android.content.Context
import android.content.Intent

/** 正式包不提供任何测试入口：云端地址只取服务内置的取值，更新只来自官网。 */
@Suppress("UNUSED_PARAMETER")
object Lab {
    fun applyIntent(context: Context, intent: Intent?) = Unit

    fun cloudOrigin(context: Context): String? = null

    fun updateOrigin(context: Context): String? = "https://qywork.io"

    fun onReady(context: Context, endpoint: Endpoint) = Unit
}
