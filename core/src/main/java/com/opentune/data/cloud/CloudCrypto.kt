package com.opentune.data.cloud

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Zero-Knowledge client-side cryptography for NepTune Cloud Vault.
 * Byte-for-byte wire-compatible with `web/app/src/cloud/crypto.ts` (PBKDF2-HMAC-SHA256 + AES-256-GCM
 * with 12-byte IV, 128-bit detached auth tag, and `neptune-vault:v1:<slot>` AAD).
 */
object CloudCrypto {
    private const val GCM_TAG_BITS = 128
    private const val GCM_TAG_BYTES = 16
    private const val IV_BYTES = 12
    private const val KEY_BITS = 256
    private const val MIN_ITERATIONS = 10_000
    private const val MAX_ITERATIONS = 1_500_000
    private const val DEFAULT_ITERATIONS = 600_000

    private val random = SecureRandom()

    data class SealedVaultSlot(
        val ciphertext: String,
        val iv: String,
        val tag: String,
        val aad: String,
    )

    fun encodeBase64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    fun decodeBase64(b64: String): ByteArray = Base64.getDecoder().decode(b64)

    /**
     * Derives the 256-bit VaultKey locally from the user's password and server-supplied per-user KDF salt.
     * The derived key never leaves the device.
     */
    fun deriveVaultKey(password: String, kdf: CloudKdf): ByteArray {
        val rawIterations = kdf.params.iterations ?: DEFAULT_ITERATIONS
        val iterations = rawIterations.coerceIn(MIN_ITERATIONS, MAX_ITERATIONS)
        val saltBytes = kdf.salt.toByteArray(Charsets.UTF_8)
        val spec = PBEKeySpec(password.toCharArray(), saltBytes, iterations, KEY_BITS)
        try {
            val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            return factory.generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
    }

    fun encryptSlot(rawKey: ByteArray, plaintextJson: String, slot: String): SealedVaultSlot {
        val iv = ByteArray(IV_BYTES).also { random.nextBytes(it) }
        val aad = "neptune-vault:v1:$slot"
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(rawKey, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val sealed = cipher.doFinal(plaintextJson.toByteArray(Charsets.UTF_8))
        val tagStart = sealed.size - GCM_TAG_BYTES
        val ciphertextBytes = sealed.copyOfRange(0, tagStart)
        val tagBytes = sealed.copyOfRange(tagStart, sealed.size)
        return SealedVaultSlot(
            ciphertext = encodeBase64(ciphertextBytes),
            iv = encodeBase64(iv),
            tag = encodeBase64(tagBytes),
            aad = aad,
        )
    }

    fun decryptSlot(rawKey: ByteArray, ciphertextB64: String, ivB64: String, tagB64: String, aad: String?): String {
        val iv = decodeBase64(ivB64)
        val cipherBytes = decodeBase64(ciphertextB64)
        val tagBytes = decodeBase64(tagB64)
        val combined = ByteArray(cipherBytes.size + tagBytes.size)
        System.arraycopy(cipherBytes, 0, combined, 0, cipherBytes.size)
        System.arraycopy(tagBytes, 0, combined, cipherBytes.size, tagBytes.size)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(rawKey, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
        if (!aad.isNullOrEmpty()) {
            cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        }
        val plain = cipher.doFinal(combined)
        return String(plain, Charsets.UTF_8)
    }

    fun encryptVaultSlot(slot: String, plaintextJson: String, rawKey: ByteArray): SealedVaultSlot =
        encryptSlot(rawKey, plaintextJson, slot)

    fun decryptVaultSlot(item: CloudVaultItemWire, rawKey: ByteArray): String =
        decryptSlot(rawKey, item.ciphertext, item.iv, item.tag, item.aad)
}
