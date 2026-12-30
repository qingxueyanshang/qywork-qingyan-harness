package dev.qywork.android

import android.app.Application

class QyApplication : Application() {
    lateinit var host: Host
        private set

    override fun onCreate() {
        super.onCreate()
        host = Host(this)
        host.observe()
    }
}
