package com.opentune.cast

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Pure-Kotlin implementation of AirPlay 2 / HomeKit Accessory Protocol (HAP)
 * pairing and encrypted control channel framing:
 * - TLV8 codec (with >255-byte fragmentation)
 * - HKDF-SHA512 (RFC 5869)
 * - ChaCha20-Poly1305 AEAD (RFC 8439)
 * - Curve25519 / X25519 key agreement (RFC 7748)
 * - Ed25519 digital signatures (RFC 8032)
 * - SRP-6a 3072-bit / SHA-512 (RFC 5054)
 * - HAP Transient Pair-Setup (`POST /pair-setup` M1–M4, PIN 3939)
 * - Full HAP Pair-Setup (M1–M6) + Pair-Verify (`POST /pair-verify` M1–M4)
 * - Encrypted HAP RTSP stream framing (`HapInputStream` / `HapOutputStream`)
 */

/** HAP TLV8 encoder and decoder supporting multi-chunk values (>255 bytes). */
object HapTlv {
    const val TAG_METHOD = 0x00
    const val TAG_IDENTIFIER = 0x01
    const val TAG_SALT = 0x02
    const val TAG_PUBLIC_KEY = 0x03
    const val TAG_PROOF = 0x04
    const val TAG_ENCRYPTED_DATA = 0x05
    const val TAG_STATE = 0x06
    const val TAG_ERROR = 0x07
    const val TAG_RETRY_DELAY = 0x08
    const val TAG_CERTIFICATE = 0x09
    const val TAG_SIGNATURE = 0x0A
    const val TAG_PERMISSIONS = 0x0B
    const val TAG_FLAGS = 0x13

    const val METHOD_PAIR_SETUP = 0x00
    const val FLAG_TRANSIENT = 0x10

    const val ERROR_UNKNOWN = 0x01
    const val ERROR_AUTHENTICATION = 0x02
    const val ERROR_BACKOFF = 0x03
    const val ERROR_MAX_PEERS = 0x04
    const val ERROR_MAX_TRIES = 0x05
    const val ERROR_UNAVAILABLE = 0x06
    const val ERROR_BUSY = 0x07

    fun encode(vararg items: Pair<Int, ByteArray>): ByteArray {
        val out = ByteArrayOutputStream()
        for ((tag, value) in items) {
            if (value.isEmpty()) {
                out.write(tag and 0xFF)
                out.write(0)
            } else {
                var offset = 0
                while (offset < value.size) {
                    val chunk = minOf(255, value.size - offset)
                    out.write(tag and 0xFF)
                    out.write(chunk)
                    out.write(value, offset, chunk)
                    offset += chunk
                }
            }
        }
        return out.toByteArray()
    }

    fun decode(data: ByteArray): Map<Int, ByteArray> {
        val buckets = LinkedHashMap<Int, ByteArrayOutputStream>()
        var pos = 0
        while (pos < data.size) {
            if (pos + 2 > data.size) {
                throw IllegalArgumentException("Truncated HAP TLV8 header at offset $pos")
            }
            val tag = data[pos].toInt() and 0xFF
            val len = data[pos + 1].toInt() and 0xFF
            pos += 2
            if (pos + len > data.size) {
                throw IllegalArgumentException("Truncated HAP TLV8 value for tag 0x${tag.toString(16)}")
            }
            val bucket = buckets.getOrPut(tag) { ByteArrayOutputStream(len) }
            if (len > 0) bucket.write(data, pos, len)
            pos += len
        }
        return buckets.mapValues { it.value.toByteArray() }
    }

    fun errorName(code: Int): String = when (code) {
        ERROR_UNKNOWN -> "Unknown"
        ERROR_AUTHENTICATION -> "Authentication"
        ERROR_BACKOFF -> "Backoff"
        ERROR_MAX_PEERS -> "MaxPeers"
        ERROR_MAX_TRIES -> "MaxTries"
        ERROR_UNAVAILABLE -> "Unavailable"
        ERROR_BUSY -> "Busy"
        else -> "Code($code)"
    }
}

/** RFC 5869 HKDF using HMAC-SHA512. */
object HkdfSha512 {
    private const val HASH_LEN = 64

    fun extract(salt: ByteArray, ikm: ByteArray): ByteArray {
        val actualSalt = if (salt.isEmpty()) ByteArray(HASH_LEN) else salt
        val mac = Mac.getInstance("HmacSHA512")
        mac.init(SecretKeySpec(actualSalt, "HmacSHA512"))
        return mac.doFinal(ikm)
    }

    fun expand(prk: ByteArray, info: ByteArray, length: Int): ByteArray {
        require(length in 1..(255 * HASH_LEN)) { "Invalid HKDF output length: $length" }
        val blocks = (length + HASH_LEN - 1) / HASH_LEN
        val okm = ByteArray(blocks * HASH_LEN)
        val mac = Mac.getInstance("HmacSHA512")
        var prev = ByteArray(0)
        for (i in 1..blocks) {
            mac.init(SecretKeySpec(prk, "HmacSHA512"))
            mac.update(prev)
            mac.update(info)
            mac.update(i.toByte())
            prev = mac.doFinal()
            System.arraycopy(prev, 0, okm, (i - 1) * HASH_LEN, HASH_LEN)
        }
        return okm.copyOf(length)
    }

    fun deriveKey(ikm: ByteArray, salt: String, info: String, length: Int = 32): ByteArray =
        expand(
            prk = extract(salt.toByteArray(Charsets.UTF_8), ikm),
            info = info.toByteArray(Charsets.UTF_8),
            length = length,
        )
}

/** RFC 8439 ChaCha20-Poly1305 AEAD in pure Kotlin (works on Android API 26+ and JVM). */
object ChaCha20Poly1305 {
    const val KEY_BYTES = 32
    const val NONCE_BYTES = 12
    const val TAG_BYTES = 16

    private val POLY_P = BigInteger.ONE.shiftLeft(130).subtract(BigInteger.valueOf(5L))

    /** Encrypts [plaintext] with [aad], returning `ciphertext || tag (16 bytes)`. */
    fun encrypt(key: ByteArray, nonce: ByteArray, plaintext: ByteArray, aad: ByteArray = ByteArray(0)): ByteArray {
        require(key.size == KEY_BYTES) { "ChaCha20 key must be 32 bytes" }
        require(nonce.size == NONCE_BYTES) { "ChaCha20 nonce must be 12 bytes" }
        val otk = chacha20Block(key, 0, nonce).copyOf(32)
        val ciphertext = chacha20Xor(key, 1, nonce, plaintext)
        val tag = poly1305(otk, buildMacData(aad, ciphertext))
        return ByteArray(ciphertext.size + TAG_BYTES).also { out ->
            System.arraycopy(ciphertext, 0, out, 0, ciphertext.size)
            System.arraycopy(tag, 0, out, ciphertext.size, TAG_BYTES)
        }
    }

    /** Verifies and decrypts `ciphertext || tag (16 bytes)` with [aad]. */
    fun decrypt(key: ByteArray, nonce: ByteArray, ciphertextWithTag: ByteArray, aad: ByteArray = ByteArray(0)): ByteArray {
        require(key.size == KEY_BYTES) { "ChaCha20 key must be 32 bytes" }
        require(nonce.size == NONCE_BYTES) { "ChaCha20 nonce must be 12 bytes" }
        if (ciphertextWithTag.size < TAG_BYTES) {
            throw GeneralSecurityException("Ciphertext shorter than 16-byte Poly1305 tag")
        }
        val cipherLen = ciphertextWithTag.size - TAG_BYTES
        val ciphertext = ciphertextWithTag.copyOfRange(0, cipherLen)
        val tag = ciphertextWithTag.copyOfRange(cipherLen, ciphertextWithTag.size)
        val otk = chacha20Block(key, 0, nonce).copyOf(32)
        val expectedTag = poly1305(otk, buildMacData(aad, ciphertext))
        if (!MessageDigest.isEqual(expectedTag, tag)) {
            throw GeneralSecurityException("ChaCha20-Poly1305 authentication tag mismatch")
        }
        return chacha20Xor(key, 1, nonce, ciphertext)
    }

    private fun buildMacData(aad: ByteArray, ciphertext: ByteArray): ByteArray {
        val aadPad = (16 - (aad.size and 15)) and 15
        val ctPad = (16 - (ciphertext.size and 15)) and 15
        val total = aad.size + aadPad + ciphertext.size + ctPad + 16
        val out = ByteArray(total)
        var pos = 0
        System.arraycopy(aad, 0, out, pos, aad.size)
        pos += aad.size + aadPad
        System.arraycopy(ciphertext, 0, out, pos, ciphertext.size)
        pos += ciphertext.size + ctPad
        writeLongLE(out, pos, aad.size.toLong())
        writeLongLE(out, pos + 8, ciphertext.size.toLong())
        return out
    }

    internal fun chacha20Block(key: ByteArray, counter: Int, nonce: ByteArray): ByteArray {
        val state = IntArray(16)
        state[0] = 0x61707865
        state[1] = 0x3320646E
        state[2] = 0x79622D32
        state[3] = 0x6B206574
        for (i in 0 until 8) {
            state[4 + i] = readIntLE(key, i * 4)
        }
        state[12] = counter
        state[13] = readIntLE(nonce, 0)
        state[14] = readIntLE(nonce, 4)
        state[15] = readIntLE(nonce, 8)

        val x = state.copyOf()
        repeat(10) {
            quarterRound(x, 0, 4, 8, 12)
            quarterRound(x, 1, 5, 9, 13)
            quarterRound(x, 2, 6, 10, 14)
            quarterRound(x, 3, 7, 11, 15)
            quarterRound(x, 0, 5, 10, 15)
            quarterRound(x, 1, 6, 11, 12)
            quarterRound(x, 2, 7, 8, 13)
            quarterRound(x, 3, 4, 9, 14)
        }
        val out = ByteArray(64)
        for (i in 0 until 16) {
            writeIntLE(out, i * 4, x[i] + state[i])
        }
        return out
    }

    private fun quarterRound(x: IntArray, a: Int, b: Int, c: Int, d: Int) {
        x[a] += x[b]; x[d] = (x[d] xor x[a]).rotateLeft(16)
        x[c] += x[d]; x[b] = (x[b] xor x[c]).rotateLeft(12)
        x[a] += x[b]; x[d] = (x[d] xor x[a]).rotateLeft(8)
        x[c] += x[d]; x[b] = (x[b] xor x[c]).rotateLeft(7)
    }

    private fun chacha20Xor(key: ByteArray, initialCounter: Int, nonce: ByteArray, input: ByteArray): ByteArray {
        val out = ByteArray(input.size)
        var counter = initialCounter
        var offset = 0
        while (offset < input.size) {
            val block = chacha20Block(key, counter++, nonce)
            val chunk = minOf(64, input.size - offset)
            for (i in 0 until chunk) {
                out[offset + i] = (input[offset + i].toInt() xor block[i].toInt()).toByte()
            }
            offset += chunk
        }
        return out
    }

    private fun poly1305(otk: ByteArray, msg: ByteArray): ByteArray {
        val rBytes = otk.copyOfRange(0, 16)
        rBytes[3] = (rBytes[3].toInt() and 0x0F).toByte()
        rBytes[7] = (rBytes[7].toInt() and 0x0F).toByte()
        rBytes[11] = (rBytes[11].toInt() and 0x0F).toByte()
        rBytes[15] = (rBytes[15].toInt() and 0x0F).toByte()
        rBytes[4] = (rBytes[4].toInt() and 0xFC).toByte()
        rBytes[8] = (rBytes[8].toInt() and 0xFC).toByte()
        rBytes[12] = (rBytes[12].toInt() and 0xFC).toByte()

        val r = fromLittleEndianUnsigned(rBytes)
        val s = fromLittleEndianUnsigned(otk.copyOfRange(16, 32))
        var acc = BigInteger.ZERO
        var offset = 0
        while (offset < msg.size) {
            val len = minOf(16, msg.size - offset)
            val block = ByteArray(len + 1)
            System.arraycopy(msg, offset, block, 0, len)
            block[len] = 1
            val n = fromLittleEndianUnsigned(block)
            acc = acc.add(n).multiply(r).mod(POLY_P)
            offset += len
        }
        acc = acc.add(s)
        return toLittleEndian(acc, 16)
    }
}

/** RFC 7748 Curve25519 / X25519 scalar multiplication in pure Kotlin. */
object Curve25519 {
    private val P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19L))
    private val P_MINUS_2 = P.subtract(BigInteger.valueOf(2L))
    private val A24 = BigInteger.valueOf(121665L)
    private val BASE_POINT = ByteArray(32).apply { this[0] = 9 }

    fun generatePrivateKey(random: SecureRandom = SecureRandom()): ByteArray {
        val key = ByteArray(32)
        random.nextBytes(key)
        key[0] = (key[0].toInt() and 248).toByte()
        key[31] = ((key[31].toInt() and 127) or 64).toByte()
        return key
    }

    fun publicKey(privateKey: ByteArray): ByteArray = x25519(privateKey, BASE_POINT)

    fun sharedSecret(privateKey: ByteArray, peerPublicKey: ByteArray): ByteArray {
        val secret = x25519(privateKey, peerPublicKey)
        if (secret.all { it == 0.toByte() }) {
            throw GeneralSecurityException("X25519 produced all-zero shared secret")
        }
        return secret
    }

    fun x25519(scalarBytes: ByteArray, uBytes: ByteArray): ByteArray {
        require(scalarBytes.size == 32) { "X25519 scalar must be 32 bytes" }
        require(uBytes.size == 32) { "X25519 u-coordinate must be 32 bytes" }

        val clamped = scalarBytes.copyOf()
        clamped[0] = (clamped[0].toInt() and 248).toByte()
        clamped[31] = ((clamped[31].toInt() and 127) or 64).toByte()
        val k = fromLittleEndianUnsigned(clamped)

        val uCopy = uBytes.copyOf()
        uCopy[31] = (uCopy[31].toInt() and 127).toByte()
        val x1 = fromLittleEndianUnsigned(uCopy).mod(P)

        var x2 = BigInteger.ONE
        var z2 = BigInteger.ZERO
        var x3 = x1
        var z3 = BigInteger.ONE
        var swap = 0

        for (t in 254 downTo 0) {
            val kt = if (k.testBit(t)) 1 else 0
            swap = swap xor kt
            if (swap != 0) {
                val tx = x2; x2 = x3; x3 = tx
                val tz = z2; z2 = z3; z3 = tz
            }
            swap = kt

            val a = x2.add(z2).mod(P)
            val aa = a.multiply(a).mod(P)
            val b = x2.subtract(z2).mod(P)
            val bb = b.multiply(b).mod(P)
            val e = aa.subtract(bb).mod(P)
            val c = x3.add(z3).mod(P)
            val d = x3.subtract(z3).mod(P)
            val da = d.multiply(a).mod(P)
            val cb = c.multiply(b).mod(P)
            val sum = da.add(cb).mod(P)
            val diff = da.subtract(cb).mod(P)

            x3 = sum.multiply(sum).mod(P)
            z3 = x1.multiply(diff.multiply(diff).mod(P)).mod(P)
            x2 = aa.multiply(bb).mod(P)
            z2 = e.multiply(aa.add(A24.multiply(e)).mod(P)).mod(P)
        }
        if (swap != 0) {
            val tx = x2; x2 = x3; x3 = tx
            val tz = z2; z2 = z3; z3 = tz
        }
        val result = x2.multiply(z2.modPow(P_MINUS_2, P)).mod(P)
        return toLittleEndian(result, 32)
    }
}

/** RFC 8032 Ed25519 digital signatures in pure Kotlin. */
object Ed25519 {
    private val P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19L))
    private val L = BigInteger.ONE.shiftLeft(252)
        .add(BigInteger("27742317777372353535851937790883648493"))
    private val D = BigInteger.valueOf(-121665L)
        .multiply(BigInteger.valueOf(121666L).modInverse(P)).mod(P)
    private val TWO_D = D.shiftLeft(1).mod(P)
    private val SQRT_M1 = BigInteger.valueOf(2L).modPow(P.subtract(BigInteger.ONE).shiftRight(2), P)
    private val P_MINUS_5_DIV_8 = P.subtract(BigInteger.valueOf(5L)).shiftRight(3)

    private val BX = BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202")
    private val BY = BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960")
    private val BASE = Point(BX, BY, BigInteger.ONE, BX.multiply(BY).mod(P))
    private val IDENTITY = Point(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO)

    private data class Point(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger)

    fun generatePrivateKey(random: SecureRandom = SecureRandom()): ByteArray =
        ByteArray(32).also { random.nextBytes(it) }

    fun publicKey(seed: ByteArray): ByteArray {
        require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
        val (a, _) = expandSeed(seed)
        return encodePoint(scalarMult(a, BASE))
    }

    fun sign(seed: ByteArray, message: ByteArray): ByteArray {
        require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
        val (a, prefix) = expandSeed(seed)
        val pub = encodePoint(scalarMult(a, BASE))
        val r = fromLittleEndianUnsigned(sha512(prefix, message)).mod(L)
        val rEnc = encodePoint(scalarMult(r, BASE))
        val k = fromLittleEndianUnsigned(sha512(rEnc, pub, message)).mod(L)
        val s = r.add(k.multiply(a)).mod(L)
        val sig = ByteArray(64)
        System.arraycopy(rEnc, 0, sig, 0, 32)
        System.arraycopy(toLittleEndian(s, 32), 0, sig, 32, 32)
        return sig
    }

    fun verify(publicKey: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
        if (publicKey.size != 32 || signature.size != 64) return false
        val aPoint = decodePoint(publicKey) ?: return false
        val rBytes = signature.copyOfRange(0, 32)
        val rPoint = decodePoint(rBytes) ?: return false
        val s = fromLittleEndianUnsigned(signature.copyOfRange(32, 64))
        if (s >= L) return false
        val k = fromLittleEndianUnsigned(sha512(rBytes, publicKey, message)).mod(L)
        val lhs = encodePoint(scalarMult(s, BASE))
        val rhs = encodePoint(pointAdd(rPoint, scalarMult(k, aPoint)))
        return MessageDigest.isEqual(lhs, rhs)
    }

    private fun expandSeed(seed: ByteArray): Pair<BigInteger, ByteArray> {
        val h = sha512(seed)
        val scalar = h.copyOfRange(0, 32)
        scalar[0] = (scalar[0].toInt() and 248).toByte()
        scalar[31] = ((scalar[31].toInt() and 63) or 64).toByte()
        return fromLittleEndianUnsigned(scalar) to h.copyOfRange(32, 64)
    }

    private fun pointAdd(p1: Point, p2: Point): Point {
        val a = p1.y.subtract(p1.x).multiply(p2.y.subtract(p2.x)).mod(P)
        val b = p1.y.add(p1.x).multiply(p2.y.add(p2.x)).mod(P)
        val c = p1.t.multiply(TWO_D).multiply(p2.t).mod(P)
        val d = p1.z.shiftLeft(1).multiply(p2.z).mod(P)
        val e = b.subtract(a).mod(P)
        val f = d.subtract(c).mod(P)
        val g = d.add(c).mod(P)
        val h = b.add(a).mod(P)
        return Point(
            x = e.multiply(f).mod(P),
            y = g.multiply(h).mod(P),
            z = f.multiply(g).mod(P),
            t = e.multiply(h).mod(P),
        )
    }

    private fun scalarMult(scalar: BigInteger, point: Point): Point {
        var result = IDENTITY
        var addend = point
        var s = scalar
        while (s > BigInteger.ZERO) {
            if (s.testBit(0)) result = pointAdd(result, addend)
            addend = pointAdd(addend, addend)
            s = s.shiftRight(1)
        }
        return result
    }

    private fun encodePoint(point: Point): ByteArray {
        val zInv = point.z.modInverse(P)
        val x = point.x.multiply(zInv).mod(P)
        val y = point.y.multiply(zInv).mod(P)
        val bytes = toLittleEndian(y, 32)
        if (x.testBit(0)) {
            bytes[31] = (bytes[31].toInt() or 0x80).toByte()
        }
        return bytes
    }

    private fun decodePoint(bytes: ByteArray): Point? {
        if (bytes.size != 32) return null
        val xSign = (bytes[31].toInt() ushr 7) and 1
        val copy = bytes.copyOf()
        copy[31] = (copy[31].toInt() and 0x7F).toByte()
        val y = fromLittleEndianUnsigned(copy)
        if (y >= P) return null
        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(BigInteger.ONE).mod(P)
        val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
        val v3 = v.multiply(v).mod(P).multiply(v).mod(P)
        val v7 = v3.multiply(v3).mod(P).multiply(v).mod(P)
        var x = u.multiply(v3).mod(P)
            .multiply(u.multiply(v7).mod(P).modPow(P_MINUS_5_DIV_8, P)).mod(P)
        val check = v.multiply(x).mod(P).multiply(x).mod(P)
        when {
            check == u -> Unit
            check == P.subtract(u).mod(P) -> x = x.multiply(SQRT_M1).mod(P)
            else -> return null
        }
        if (x == BigInteger.ZERO && xSign == 1) return null
        if ((if (x.testBit(0)) 1 else 0) != xSign) {
            x = P.subtract(x).mod(P)
        }
        return Point(x, y, BigInteger.ONE, x.multiply(y).mod(P))
    }
}

/**
 * RFC 5054 3072-bit SRP-6a with SHA-512 as required by Apple HomeKit / AirPlay 2.
 */
object Srp6a {
    const val MODULUS_BYTES = 384

    // RFC 5054 Appendix A — 3072-bit safe prime N, generator g = 5.
    private const val N_HEX =
        "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E08" +
            "8A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B" +
            "302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9" +
            "A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE6" +
            "49286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8" +
            "FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D" +
            "670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C" +
            "180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718" +
            "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D" +
            "04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7D" +
            "B3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D226" +
            "1AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
            "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFC" +
            "E0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF"

    internal val N = BigInteger(N_HEX, 16)
    internal val G = BigInteger.valueOf(5L)
    internal val N_BYTES = toBigEndian(N, MODULUS_BYTES)
    internal val G_PADDED = toBigEndian(G, MODULUS_BYTES)
    internal val K_MULT = BigInteger(1, sha512(N_BYTES, G_PADDED))
    private val H_N_XOR_H_G: ByteArray = run {
        val hn = sha512(N_BYTES)
        val hg = sha512(byteArrayOf(5))
        ByteArray(64) { i -> (hn[i].toInt() xor hg[i].toInt()).toByte() }
    }

    data class ClientProof(
        val publicKeyA: ByteArray,
        val proofM1: ByteArray,
        val expectedM2: ByteArray,
        val sessionKey: ByteArray,
    )

    fun computeClientProof(
        username: String,
        password: String,
        salt: ByteArray,
        serverPublicKeyB: ByteArray,
        random: SecureRandom = SecureRandom(),
    ): ClientProof {
        val bBig = BigInteger(1, serverPublicKeyB)
        if (bBig.mod(N) == BigInteger.ZERO) {
            throw GeneralSecurityException("Invalid SRP server public key (B mod N == 0)")
        }
        val bPadded = toBigEndian(bBig, MODULUS_BYTES)
        val bMin = toMinimalBigEndian(bBig)
        val x = BigInteger(1, sha512(salt, sha512("$username:$password".toByteArray(Charsets.UTF_8))))
        val gx = G.modPow(x, N)
        val base = bBig.subtract(K_MULT.multiply(gx)).mod(N)

        var aBig: BigInteger
        var aMin: ByteArray
        var sMin: ByteArray
        var attempts = 0
        do {
            val privBytes = ByteArray(32).also { random.nextBytes(it) }
            val aPriv = BigInteger(1, privBytes).max(BigInteger.ONE)
            aBig = G.modPow(aPriv, N)
            val aPadded = toBigEndian(aBig, MODULUS_BYTES)
            val u = BigInteger(1, sha512(aPadded, bPadded))
            if (u == BigInteger.ZERO) {
                aMin = ByteArray(0)
                sMin = ByteArray(0)
                attempts++
                continue
            }
            val sBig = base.modPow(aPriv.add(u.multiply(x)), N)
            aMin = toMinimalBigEndian(aBig)
            sMin = toMinimalBigEndian(sBig)
            attempts++
        } while ((aMin.size != MODULUS_BYTES || sMin.size != MODULUS_BYTES) && attempts < 16)

        val sessionKey = sha512(sMin)
        val hI = sha512(username.toByteArray(Charsets.UTF_8))
        val m1 = sha512(H_N_XOR_H_G, hI, salt, aMin, bMin, sessionKey)
        val m2 = sha512(aMin, m1, sessionKey)
        return ClientProof(
            publicKeyA = toBigEndian(aBig, MODULUS_BYTES),
            proofM1 = m1,
            expectedM2 = m2,
            sessionKey = sessionKey,
        )
    }

    /** Server-side SRP-6a helper (used by mock AirPlay 2 receiver tests). */
    internal class ServerSession(
        private val username: String,
        password: String,
        val salt: ByteArray = ByteArray(16).also { SecureRandom().nextBytes(it) },
        random: SecureRandom = SecureRandom(),
    ) {
        private val v: BigInteger
        private val bPriv: BigInteger
        val publicKeyB: ByteArray
        private val bBig: BigInteger

        init {
            val x = BigInteger(1, sha512(salt, sha512("$username:$password".toByteArray(Charsets.UTF_8))))
            v = G.modPow(x, N)
            bPriv = BigInteger(1, ByteArray(32).also { random.nextBytes(it) }).max(BigInteger.ONE)
            bBig = K_MULT.multiply(v).add(G.modPow(bPriv, N)).mod(N)
            publicKeyB = toBigEndian(bBig, MODULUS_BYTES)
        }

        fun verifyClient(clientPublicKeyA: ByteArray, clientProofM1: ByteArray): Pair<ByteArray, ByteArray>? {
            val aBig = BigInteger(1, clientPublicKeyA)
            if (aBig.mod(N) == BigInteger.ZERO) return null
            val u = BigInteger(1, sha512(toBigEndian(aBig, MODULUS_BYTES), toBigEndian(bBig, MODULUS_BYTES)))
            val sBig = aBig.multiply(v.modPow(u, N)).mod(N).modPow(bPriv, N)
            val sessionKey = sha512(toMinimalBigEndian(sBig))
            val aMin = toMinimalBigEndian(aBig)
            val bMin = toMinimalBigEndian(bBig)
            val hI = sha512(username.toByteArray(Charsets.UTF_8))
            val expectedM1 = sha512(H_N_XOR_H_G, hI, salt, aMin, bMin, sessionKey)
            if (!MessageDigest.isEqual(expectedM1, clientProofM1)) return null
            val m2 = sha512(aMin, clientProofM1, sessionKey)
            return m2 to sessionKey
        }
    }
}

/** Control-channel encryption keys derived after HAP pairing. */
data class HapSessionKeys(
    val writeKey: ByteArray,
    val readKey: ByteArray,
)

/** HAP encrypted RTSP input stream: decrypts `[2-byte LE len][ciphertext][16-byte tag]` blocks. */
class HapInputStream(
    private val raw: InputStream,
    private val readKey: ByteArray,
) : InputStream() {
    private var counter = 0L
    private var plain = ByteArray(0)
    private var pos = 0

    override fun read(): Int {
        if (pos >= plain.size && !fillBlock()) return -1
        return plain[pos++].toInt() and 0xFF
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        if (pos >= plain.size && !fillBlock()) return -1
        val count = minOf(len, plain.size - pos)
        System.arraycopy(plain, pos, b, off, count)
        pos += count
        return count
    }

    override fun close() {
        raw.close()
    }

    private fun fillBlock(): Boolean {
        val b0 = raw.read()
        if (b0 < 0) return false
        val b1 = raw.read()
        if (b1 < 0) throw EOFException("Unexpected EOF in HAP frame header")
        val aad = byteArrayOf(b0.toByte(), b1.toByte())
        val blockLen = (b0 and 0xFF) or ((b1 and 0xFF) shl 8)
        val sealed = ByteArray(blockLen + ChaCha20Poly1305.TAG_BYTES)
        var read = 0
        while (read < sealed.size) {
            val n = raw.read(sealed, read, sealed.size - read)
            if (n < 0) throw EOFException("Unexpected EOF in HAP encrypted frame")
            read += n
        }
        val nonce = hapCounterNonce(counter++)
        plain = try {
            ChaCha20Poly1305.decrypt(readKey, nonce, sealed, aad)
        } catch (e: GeneralSecurityException) {
            throw IOException("HAP decrypt failed: ${e.message}", e)
        }
        pos = 0
        return true
    }
}

/** HAP encrypted RTSP output stream: frames writes in <=1024-byte ChaCha20-Poly1305 blocks. */
class HapOutputStream(
    private val raw: OutputStream,
    private val writeKey: ByteArray,
) : OutputStream() {
    private val buf = ByteArray(MAX_BLOCK_BYTES)
    private var bufPos = 0
    private var counter = 0L

    override fun write(b: Int) {
        buf[bufPos++] = b.toByte()
        if (bufPos == MAX_BLOCK_BYTES) flushBlock()
    }

    override fun write(b: ByteArray, off: Int, len: Int) {
        var curOff = off
        var remaining = len
        while (remaining > 0) {
            val space = MAX_BLOCK_BYTES - bufPos
            val chunk = minOf(remaining, space)
            System.arraycopy(b, curOff, buf, bufPos, chunk)
            bufPos += chunk
            curOff += chunk
            remaining -= chunk
            if (bufPos == MAX_BLOCK_BYTES) flushBlock()
        }
    }

    override fun flush() {
        if (bufPos > 0) flushBlock()
        raw.flush()
    }

    override fun close() {
        runCatching { flush() }
        raw.close()
    }

    private fun flushBlock() {
        val len = bufPos
        bufPos = 0
        val chunk = buf.copyOf(len)
        val aad = byteArrayOf((len and 0xFF).toByte(), ((len ushr 8) and 0xFF).toByte())
        val nonce = hapCounterNonce(counter++)
        val sealed = ChaCha20Poly1305.encrypt(writeKey, nonce, chunk, aad)
        raw.write(aad)
        raw.write(sealed)
    }

    companion object {
        const val MAX_BLOCK_BYTES = 1024
    }
}

/**
 * AirPlay 2 HAP Pairing driver supporting both:
 * 1. Transient Pair-Setup (`POST /pair-setup` M1–M4, `Flags = 0x10`, PIN `"3939"` or user password)
 * 2. Full Pair-Setup (M1–M6) + Pair-Verify (`POST /pair-verify` M1–M4) using Ed25519 + Curve25519
 */
object AirPlayHap {
    const val TRANSIENT_PIN = "3939"
    const val SRP_USERNAME = "Pair-Setup"

    private val NONCE_PS_M5 = hapLabelNonce("PS-Msg05")
    private val NONCE_PS_M6 = hapLabelNonce("PS-Msg06")
    private val NONCE_PV_M2 = hapLabelNonce("PV-Msg02")
    private val NONCE_PV_M3 = hapLabelNonce("PV-Msg03")

    data class RtspStepResponse(
        val code: Int,
        val reason: String,
        val body: ByteArray,
    )

    class TransientRejectedException(message: String, val statusCode: Int? = null) : Exception(message)

    /** Derives HAP RTSP control-channel keys from either SRP session key `K` or X25519 shared secret. */
    fun deriveControlKeys(sharedSecret: ByteArray): HapSessionKeys = HapSessionKeys(
        writeKey = HkdfSha512.deriveKey(sharedSecret, "Control-Salt", "Control-Write-Encryption-Key", 32),
        readKey = HkdfSha512.deriveKey(sharedSecret, "Control-Salt", "Control-Read-Encryption-Key", 32),
    )

    /**
     * Runs AirPlay 2 HAP Transient Pair-Setup (`POST /pair-setup` M1–M4, `X-Apple-HKP: 4`, `Flags = 0x10`).
     * Returns [HapSessionKeys] ready to wrap the RTSP TCP stream with ChaCha20-Poly1305.
     */
    suspend fun pairSetupTransient(
        receiverName: String,
        pin: String = TRANSIENT_PIN,
        userSuppliedPassword: Boolean = false,
        sendPost: suspend (path: String, headers: Map<String, String>, body: ByteArray) -> RtspStepResponse,
    ): HapSessionKeys {
        val headers = mapOf("X-Apple-HKP" to "4")

        // M1: Method=0, State=1, Flags=0x10 (Transient)
        val m1 = HapTlv.encode(
            HapTlv.TAG_METHOD to byteArrayOf(HapTlv.METHOD_PAIR_SETUP.toByte()),
            HapTlv.TAG_STATE to byteArrayOf(0x01),
            HapTlv.TAG_FLAGS to byteArrayOf(HapTlv.FLAG_TRANSIENT.toByte(), 0x00, 0x00, 0x00),
        )
        val m2Resp = sendPost("/pair-setup", headers, m1)
        if (m2Resp.code == 400 || m2Resp.code == 403 || m2Resp.code == 404 || m2Resp.code == 470) {
            throw TransientRejectedException(
                "Transient pair-setup M1 rejected by $receiverName (RTSP ${m2Resp.code} ${m2Resp.reason})".trim(),
                m2Resp.code,
            )
        }
        if (m2Resp.code !in 200..299) {
            throw AirPlayException(
                "AirPlay 2 pair-setup M1 failed on $receiverName: RTSP ${m2Resp.code} ${m2Resp.reason}".trim(),
                m2Resp.code,
            )
        }
        val m2 = HapTlv.decode(m2Resp.body)
        m2[HapTlv.TAG_ERROR]?.firstOrNull()?.let { errByte ->
            val err = errByte.toInt() and 0xFF
            if (err == HapTlv.ERROR_AUTHENTICATION) {
                throw AirPlayAuthException(
                    wrongPassword = userSuppliedPassword,
                    message = if (userSuppliedPassword) {
                        com.opentune.i18n.Tr.f("Wrong password for {0}", receiverName)
                    } else {
                        com.opentune.i18n.Tr.f("{0} requires a password", receiverName)
                    },
                )
            }
            throw TransientRejectedException(
                "Transient pair-setup M2 returned HAP error ${HapTlv.errorName(err)} (0x${err.toString(16)}) on $receiverName",
            )
        }
        val salt = m2[HapTlv.TAG_SALT]
            ?: throw AirPlayException("AirPlay 2 pair-setup M2 missing salt from $receiverName")
        val serverPubB = m2[HapTlv.TAG_PUBLIC_KEY]
            ?: throw AirPlayException("AirPlay 2 pair-setup M2 missing SRP public key from $receiverName")

        // M3: SRP-6a client public key A + proof M1
        val srp = Srp6a.computeClientProof(SRP_USERNAME, pin, salt, serverPubB)
        val m3 = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x03),
            HapTlv.TAG_PUBLIC_KEY to srp.publicKeyA,
            HapTlv.TAG_PROOF to srp.proofM1,
        )
        val m4Resp = sendPost("/pair-setup", headers, m3)
        if (m4Resp.code == 401) {
            throw AirPlayAuthException(
                wrongPassword = userSuppliedPassword,
                message = if (userSuppliedPassword) {
                    com.opentune.i18n.Tr.f("Wrong password for {0}", receiverName)
                } else {
                    com.opentune.i18n.Tr.f("{0} requires a password", receiverName)
                },
            )
        }
        if (m4Resp.code !in 200..299) {
            throw AirPlayException(
                "AirPlay 2 pair-setup M3 failed on $receiverName: RTSP ${m4Resp.code} ${m4Resp.reason}".trim(),
                m4Resp.code,
            )
        }
        val m4 = HapTlv.decode(m4Resp.body)
        m4[HapTlv.TAG_ERROR]?.firstOrNull()?.let { errByte ->
            val err = errByte.toInt() and 0xFF
            if (err == HapTlv.ERROR_AUTHENTICATION) {
                throw AirPlayAuthException(
                    wrongPassword = userSuppliedPassword,
                    message = if (userSuppliedPassword) {
                        com.opentune.i18n.Tr.f("Wrong password for {0}", receiverName)
                    } else {
                        com.opentune.i18n.Tr.f("{0} requires a password", receiverName)
                    },
                )
            }
            throw AirPlayException(
                "AirPlay 2 pair-setup M4 failed on $receiverName: HAP error ${HapTlv.errorName(err)} (0x${err.toString(16)})",
            )
        }
        val serverM2 = m4[HapTlv.TAG_PROOF]
            ?: throw AirPlayException("AirPlay 2 pair-setup M4 missing server proof from $receiverName")
        if (!MessageDigest.isEqual(srp.expectedM2, serverM2)) {
            throw AirPlayException("AirPlay 2 pair-setup M4 server proof verification failed on $receiverName")
        }
        return deriveControlKeys(srp.sessionKey)
    }

    /**
     * Runs full HAP Pair-Setup (`POST /pair-setup` M1–M6) followed by Pair-Verify (`POST /pair-verify` M1–M4)
     * using SRP-6a + Ed25519 + Curve25519 + ChaCha20-Poly1305.
     */
    suspend fun pairSetupAndVerify(
        receiverName: String,
        pin: String = TRANSIENT_PIN,
        userSuppliedPassword: Boolean = false,
        clientId: String = UUID.randomUUID().toString().uppercase(),
        clientLtsk: ByteArray = Ed25519.generatePrivateKey(),
        sendPost: suspend (path: String, headers: Map<String, String>, body: ByteArray) -> RtspStepResponse,
    ): HapSessionKeys {
        val serverLtpk = pairSetupFull(receiverName, pin, userSuppliedPassword, clientId, clientLtsk, sendPost)
        return pairVerify(receiverName, clientId, clientLtsk, serverLtpk, sendPost)
    }

    /** Runs full HAP Pair-Setup M1–M6 (`X-Apple-HKP: 3`) and returns the receiver's Ed25519 public key. */
    suspend fun pairSetupFull(
        receiverName: String,
        pin: String = TRANSIENT_PIN,
        userSuppliedPassword: Boolean = false,
        clientId: String = UUID.randomUUID().toString().uppercase(),
        clientLtsk: ByteArray = Ed25519.generatePrivateKey(),
        sendPost: suspend (path: String, headers: Map<String, String>, body: ByteArray) -> RtspStepResponse,
    ): ByteArray {
        val headers = mapOf("X-Apple-HKP" to "3")
        val m1 = HapTlv.encode(
            HapTlv.TAG_METHOD to byteArrayOf(HapTlv.METHOD_PAIR_SETUP.toByte()),
            HapTlv.TAG_STATE to byteArrayOf(0x01),
        )
        val m2Resp = sendPost("/pair-setup", headers, m1)
        if (m2Resp.code !in 200..299) {
            throw AirPlayException(
                "HAP pair-setup M1 failed on $receiverName: RTSP ${m2Resp.code} ${m2Resp.reason}".trim(),
                m2Resp.code,
            )
        }
        val m2 = HapTlv.decode(m2Resp.body)
        checkTlvError(m2, receiverName, "pair-setup M2", userSuppliedPassword)
        val salt = m2[HapTlv.TAG_SALT] ?: throw AirPlayException("HAP pair-setup M2 missing salt from $receiverName")
        val serverPubB = m2[HapTlv.TAG_PUBLIC_KEY]
            ?: throw AirPlayException("HAP pair-setup M2 missing public key from $receiverName")

        val srp = Srp6a.computeClientProof(SRP_USERNAME, pin, salt, serverPubB)
        val m3 = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x03),
            HapTlv.TAG_PUBLIC_KEY to srp.publicKeyA,
            HapTlv.TAG_PROOF to srp.proofM1,
        )
        val m4Resp = sendPost("/pair-setup", headers, m3)
        if (m4Resp.code == 401) {
            throw AirPlayAuthException(
                wrongPassword = userSuppliedPassword,
                message = if (userSuppliedPassword) {
                    com.opentune.i18n.Tr.f("Wrong password for {0}", receiverName)
                } else {
                    com.opentune.i18n.Tr.f("{0} requires a password", receiverName)
                },
            )
        }
        if (m4Resp.code !in 200..299) {
            throw AirPlayException(
                "HAP pair-setup M3 failed on $receiverName: RTSP ${m4Resp.code} ${m4Resp.reason}".trim(),
                m4Resp.code,
            )
        }
        val m4 = HapTlv.decode(m4Resp.body)
        checkTlvError(m4, receiverName, "pair-setup M4", userSuppliedPassword)
        val serverM2 = m4[HapTlv.TAG_PROOF] ?: throw AirPlayException("HAP pair-setup M4 missing proof from $receiverName")
        if (!MessageDigest.isEqual(srp.expectedM2, serverM2)) {
            throw AirPlayException("HAP pair-setup M4 proof verification failed on $receiverName")
        }

        // M5: Encrypted Ed25519 identity exchange
        val setupEncKey = HkdfSha512.deriveKey(srp.sessionKey, "Pair-Setup-Encrypt-Salt", "Pair-Setup-Encrypt-Info", 32)
        val clientSignKey = HkdfSha512.deriveKey(srp.sessionKey, "Pair-Setup-Controller-Sign-Salt", "Pair-Setup-Controller-Sign-Info", 32)
        val clientIdBytes = clientId.toByteArray(Charsets.UTF_8)
        val clientLtpk = Ed25519.publicKey(clientLtsk)
        val clientSig = Ed25519.sign(clientLtsk, concat(clientSignKey, clientIdBytes, clientLtpk))
        val subM5 = HapTlv.encode(
            HapTlv.TAG_IDENTIFIER to clientIdBytes,
            HapTlv.TAG_PUBLIC_KEY to clientLtpk,
            HapTlv.TAG_SIGNATURE to clientSig,
        )
        val encM5 = ChaCha20Poly1305.encrypt(setupEncKey, NONCE_PS_M5, subM5)
        val m5 = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x05),
            HapTlv.TAG_ENCRYPTED_DATA to encM5,
        )
        val m6Resp = sendPost("/pair-setup", headers, m5)
        if (m6Resp.code !in 200..299) {
            throw AirPlayException(
                "HAP pair-setup M5 failed on $receiverName: RTSP ${m6Resp.code} ${m6Resp.reason}".trim(),
                m6Resp.code,
            )
        }
        val m6 = HapTlv.decode(m6Resp.body)
        checkTlvError(m6, receiverName, "pair-setup M6", userSuppliedPassword)
        val encM6 = m6[HapTlv.TAG_ENCRYPTED_DATA]
            ?: throw AirPlayException("HAP pair-setup M6 missing encrypted data from $receiverName")
        val subM6 = HapTlv.decode(ChaCha20Poly1305.decrypt(setupEncKey, NONCE_PS_M6, encM6))
        val serverId = subM6[HapTlv.TAG_IDENTIFIER]
            ?: throw AirPlayException("HAP pair-setup M6 missing accessory identifier from $receiverName")
        val serverLtpk = subM6[HapTlv.TAG_PUBLIC_KEY]
            ?: throw AirPlayException("HAP pair-setup M6 missing accessory public key from $receiverName")
        val serverSig = subM6[HapTlv.TAG_SIGNATURE]
            ?: throw AirPlayException("HAP pair-setup M6 missing accessory signature from $receiverName")
        val accessorySignKey = HkdfSha512.deriveKey(srp.sessionKey, "Pair-Setup-Accessory-Sign-Salt", "Pair-Setup-Accessory-Sign-Info", 32)
        if (!Ed25519.verify(serverLtpk, concat(accessorySignKey, serverId, serverLtpk), serverSig)) {
            throw AirPlayException("HAP pair-setup M6 accessory Ed25519 signature invalid on $receiverName")
        }
        return serverLtpk
    }

    /** Runs HAP Pair-Verify M1–M4 (`POST /pair-verify`, `X-Apple-HKP: 3`) with Curve25519 + Ed25519 + ChaCha20-Poly1305. */
    suspend fun pairVerify(
        receiverName: String,
        clientId: String,
        clientLtsk: ByteArray,
        serverLtpk: ByteArray?,
        sendPost: suspend (path: String, headers: Map<String, String>, body: ByteArray) -> RtspStepResponse,
    ): HapSessionKeys {
        val headers = mapOf("X-Apple-HKP" to "3")
        val ephSecret = Curve25519.generatePrivateKey()
        val ephPublic = Curve25519.publicKey(ephSecret)

        // M1: Client ephemeral Curve25519 public key
        val m1 = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x01),
            HapTlv.TAG_PUBLIC_KEY to ephPublic,
        )
        val m2Resp = sendPost("/pair-verify", headers, m1)
        if (m2Resp.code !in 200..299) {
            throw AirPlayException(
                "HAP pair-verify M1 failed on $receiverName: RTSP ${m2Resp.code} ${m2Resp.reason}".trim(),
                m2Resp.code,
            )
        }
        val m2 = HapTlv.decode(m2Resp.body)
        checkTlvError(m2, receiverName, "pair-verify M2", userSuppliedPassword = false)
        val serverEphPub = m2[HapTlv.TAG_PUBLIC_KEY]
            ?: throw AirPlayException("HAP pair-verify M2 missing server ephemeral key from $receiverName")
        val encM2 = m2[HapTlv.TAG_ENCRYPTED_DATA]
            ?: throw AirPlayException("HAP pair-verify M2 missing encrypted data from $receiverName")

        val sharedSecret = Curve25519.sharedSecret(ephSecret, serverEphPub)
        val verifyEncKey = HkdfSha512.deriveKey(sharedSecret, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info", 32)
        val subM2 = HapTlv.decode(ChaCha20Poly1305.decrypt(verifyEncKey, NONCE_PV_M2, encM2))
        val serverId = subM2[HapTlv.TAG_IDENTIFIER]
            ?: throw AirPlayException("HAP pair-verify M2 missing server identifier from $receiverName")
        val serverSig = subM2[HapTlv.TAG_SIGNATURE]
            ?: throw AirPlayException("HAP pair-verify M2 missing server signature from $receiverName")
        if (serverLtpk != null && !Ed25519.verify(serverLtpk, concat(serverEphPub, serverId, ephPublic), serverSig)) {
            throw AirPlayException("HAP pair-verify M2 server Ed25519 signature invalid on $receiverName")
        }

        // M3: Encrypted client Ed25519 signature
        val clientIdBytes = clientId.toByteArray(Charsets.UTF_8)
        val clientSig = Ed25519.sign(clientLtsk, concat(ephPublic, clientIdBytes, serverEphPub))
        val subM3 = HapTlv.encode(
            HapTlv.TAG_IDENTIFIER to clientIdBytes,
            HapTlv.TAG_SIGNATURE to clientSig,
        )
        val encM3 = ChaCha20Poly1305.encrypt(verifyEncKey, NONCE_PV_M3, subM3)
        val m3 = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x03),
            HapTlv.TAG_ENCRYPTED_DATA to encM3,
        )
        val m4Resp = sendPost("/pair-verify", headers, m3)
        if (m4Resp.code !in 200..299) {
            throw AirPlayException(
                "HAP pair-verify M3 failed on $receiverName: RTSP ${m4Resp.code} ${m4Resp.reason}".trim(),
                m4Resp.code,
            )
        }
        val m4 = HapTlv.decode(m4Resp.body)
        checkTlvError(m4, receiverName, "pair-verify M4", userSuppliedPassword = false)
        return deriveControlKeys(sharedSecret)
    }

    private fun checkTlvError(
        tlv: Map<Int, ByteArray>,
        receiverName: String,
        step: String,
        userSuppliedPassword: Boolean,
    ) {
        val errByte = tlv[HapTlv.TAG_ERROR]?.firstOrNull() ?: return
        val err = errByte.toInt() and 0xFF
        if (err == HapTlv.ERROR_AUTHENTICATION) {
            throw AirPlayAuthException(
                wrongPassword = userSuppliedPassword,
                message = if (userSuppliedPassword) {
                    com.opentune.i18n.Tr.f("Wrong password for {0}", receiverName)
                } else {
                    com.opentune.i18n.Tr.f("{0} requires a password", receiverName)
                },
            )
        }
        throw AirPlayException(
            "HAP $step failed on $receiverName: ${HapTlv.errorName(err)} (0x${err.toString(16)})",
        )
    }

    internal fun hapLabelNonce(label8: String): ByteArray {
        val bytes = label8.toByteArray(Charsets.US_ASCII)
        require(bytes.size == 8)
        return ByteArray(12).also { System.arraycopy(bytes, 0, it, 4, 8) }
    }
}

internal fun hapCounterNonce(counter: Long): ByteArray = ByteArray(12).also { out ->
    writeLongLE(out, 4, counter)
}

internal fun sha512(vararg parts: ByteArray): ByteArray {
    val md = MessageDigest.getInstance("SHA-512")
    for (p in parts) md.update(p)
    return md.digest()
}

internal fun concat(vararg parts: ByteArray): ByteArray {
    val total = parts.sumOf { it.size }
    val out = ByteArray(total)
    var pos = 0
    for (p in parts) {
        System.arraycopy(p, 0, out, pos, p.size)
        pos += p.size
    }
    return out
}

internal fun fromLittleEndianUnsigned(bytes: ByteArray): BigInteger =
    BigInteger(1, bytes.reversedArray())

internal fun toBigEndian(value: BigInteger, length: Int): ByteArray {
    val raw = value.toByteArray()
    val out = ByteArray(length)
    val srcOff = if (raw.size > length) raw.size - length else 0
    val copyLen = minOf(raw.size, length)
    System.arraycopy(raw, srcOff, out, length - copyLen, copyLen)
    return out
}

internal fun toMinimalBigEndian(value: BigInteger): ByteArray {
    val raw = value.toByteArray()
    var start = 0
    while (start < raw.size - 1 && raw[start] == 0.toByte()) start++
    return if (start == 0) raw else raw.copyOfRange(start, raw.size)
}

internal fun toLittleEndian(value: BigInteger, length: Int): ByteArray =
    toBigEndian(value, length).reversedArray()

internal fun readIntLE(src: ByteArray, offset: Int): Int =
    (src[offset].toInt() and 0xFF) or
        ((src[offset + 1].toInt() and 0xFF) shl 8) or
        ((src[offset + 2].toInt() and 0xFF) shl 16) or
        ((src[offset + 3].toInt() and 0xFF) shl 24)

internal fun writeIntLE(dst: ByteArray, offset: Int, value: Int) {
    dst[offset] = (value and 0xFF).toByte()
    dst[offset + 1] = ((value ushr 8) and 0xFF).toByte()
    dst[offset + 2] = ((value ushr 16) and 0xFF).toByte()
    dst[offset + 3] = ((value ushr 24) and 0xFF).toByte()
}

internal fun writeLongLE(dst: ByteArray, offset: Int, value: Long) {
    for (i in 0 until 8) {
        dst[offset + i] = ((value ushr (i * 8)) and 0xFFL).toByte()
    }
}
