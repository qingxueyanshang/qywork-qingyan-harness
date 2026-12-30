package dev.qywork.android

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Log
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 以 Android Keystore 中不可导出的密钥加密的小型凭据存储，每个条目一个文件。
 *
 * 文件内容为 IV 与密文，条目名称是附加认证数据，条目之间互换文件后无法解密。
 * 不要求设备处于解锁状态：锁屏期间运行的任务同样需要读取。
 */
class SecretVault(private val directory: File) {
    /** 没有该条目，或密文已无法用当前密钥解密时返回 `null`；后一种情况同时删除该条目。 */
    @Synchronized
    fun read(name: String): ByteArray? {
        val file = file(name)
        val stored = try {
            file.readFully()
        } catch (_: FileNotFoundException) {
            return null
        }
        val key = key()
        if (key == null || stored.size <= IV_BYTES) return discard(name, file)
        return try {
            Cipher.getInstance(TRANSFORMATION).run {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, stored, 0, IV_BYTES))
                updateAAD(name.toByteArray())
                doFinal(stored, IV_BYTES, stored.size - IV_BYTES)
            }
        } catch (_: AEADBadTagException) {
            discard(name, file)
        }
    }

    /** 返回时内容已落盘。Keystore 不可用时抛出，原有内容不变。 */
    @Synchronized
    fun write(name: String, value: ByteArray) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // IV 由 Keystore 生成，不接受调用方指定。
        cipher.init(Cipher.ENCRYPT_MODE, key() ?: createKey())
        check(cipher.iv.size == IV_BYTES)
        cipher.updateAAD(name.toByteArray())
        val sealed = cipher.iv + cipher.doFinal(value)
        directory.mkdirs()
        val file = file(name)
        val out = file.startWrite()
        try {
            out.write(sealed)
        } catch (error: Exception) {
            file.failWrite(out)
            throw error
        }
        file.finishWrite(out)
    }

    @Synchronized
    fun delete(name: String) = file(name).delete()

    private fun file(name: String) = AtomicFile(File(directory, name))

    private fun discard(name: String, file: AtomicFile): ByteArray? {
        Log.w(Host.TAG, "凭据 $name 无法解密，已删除")
        file.delete()
        return null
    }

    private fun key(): SecretKey? = try {
        KeyStore.getInstance(PROVIDER).apply { load(null) }.getKey(ALIAS, null) as SecretKey?
    } catch (_: UnrecoverableKeyException) {
        null
    }

    private fun createKey(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).run {
        init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        generateKey()
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "qywork.host.secrets"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
