package dev.qywork.android

import android.app.Application
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 覆盖 UpdateInstaller 从系统读取的身份：安装包文件与已安装应用两种来源须一致。 */
@RunWith(AndroidJUnit4::class)
class UpdateDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext.applicationContext as Application
    private val installer = UpdateInstaller(app)

    @Test
    fun packageFileMatchesTheInstalledApp() {
        val file = installer.inspect(File(app.applicationInfo.sourceDir))
        assertEquals(installer.installed, file)
        assertEquals(1, file.signers.size)
        assertEquals(1, file.abis.size)
        assertEquals(BuildConfig.VERSION_NAME, file.versionName)
        assertEquals(BuildConfig.VERSION_CODE.toLong(), file.versionCode)
    }

    @Test
    fun anotherPackageIsRejected() {
        val other = installer.inspect(File(instrumentation.context.applicationInfo.sourceDir))
        val release = Release("9.9.9", 9_009_009, "", "", "", 1)
        val error = assertThrows(IOException::class.java) { other.requireUpgrade(release, installer.installed) }
        assertTrue(error.message, error.message!!.contains("包名"))
    }

    @Test
    fun damagedFileIsRejected() {
        val file = File.createTempFile("damaged", ".apk", app.cacheDir)
        try {
            file.writeBytes(ByteArray(4096))
            assertThrows(IOException::class.java) { installer.inspect(file) }
        } finally {
            file.delete()
        }
    }
}
