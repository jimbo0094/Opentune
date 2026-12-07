package com.opentune.cast

import android.content.Context
import android.net.ConnectivityManager
import android.net.wifi.WifiManager
import com.opentune.data.DebugLog as Log
import java.io.ByteArrayOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Direct active mDNS (RFC 6762 / RFC 1035) AirPlay & RAOP discoverer over UDP 5353 (`224.0.0.251`).
 *
 * Sends active PTR query bursts (`_airplay._tcp.local` and `_raop._tcp.local`) at
 * 0 ms, 300 ms, 800 ms, and 1500 ms and parses PTR, SRV, TXT, and A/AAAA records
 * straight from incoming packets without blocking on Android's single-flight
 * `NsdManager.resolveService()` queue.
 */
object MdnsDiscovery {
    private const val TAG = "MdnsDiscovery"

    const val MDNS_GROUP = "224.0.0.251"
    const val MDNS_PORT = 5353
    const val SERVICE_AIRPLAY = "_airplay._tcp.local"
    const val SERVICE_RAOP = "_raop._tcp.local"

    const val TYPE_A = 1
    const val TYPE_PTR = 12
    const val TYPE_TXT = 16
    const val TYPE_AAAA = 28
    const val TYPE_SRV = 33

    private const val CLASS_IN = 0x0001
    private const val CLASS_QU_BIT = 0x8000

    private val BURST_OFFSETS_MS = longArrayOf(0L, 300L, 800L, 1_500L)

    data class PtrRecord(val serviceLabels: List<String>, val instanceLabels: List<String>) {
        val serviceKey: String get() = labelsKey(serviceLabels)
        val instanceKey: String get() = labelsKey(instanceLabels)
    }

    data class SrvRecord(val instanceLabels: List<String>, val port: Int, val hostLabels: List<String>) {
        val instanceKey: String get() = labelsKey(instanceLabels)
        val hostKey: String get() = labelsKey(hostLabels)
    }

    data class TxtRecord(val instanceLabels: List<String>, val attributes: Map<String, String>) {
        val instanceKey: String get() = labelsKey(instanceLabels)
    }

    data class AddressRecord(val hostLabels: List<String>, val ip: String, val isIpv4: Boolean) {
        val hostKey: String get() = labelsKey(hostLabels)
    }

    data class ParsedPacket(
        val ptrs: List<PtrRecord>,
        val srvs: List<SrvRecord>,
        val txts: List<TxtRecord>,
        val addresses: List<AddressRecord>,
    )

    /** Builds an mDNS query asking for `PTR` records of [serviceTypes] (e.g. `_airplay._tcp.local`). */
    fun buildPtrQuery(
        serviceTypes: List<String> = listOf(SERVICE_AIRPLAY, SERVICE_RAOP),
        unicastResponse: Boolean = true,
    ): ByteArray {
        val out = ByteArrayOutputStream(128)
        // 12-byte DNS header: ID=0, Flags=0 (standard query), QDCOUNT=serviceTypes.size
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        writeShortBE(out, serviceTypes.size)
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        val qClass = if (unicastResponse) (CLASS_IN or CLASS_QU_BIT) else CLASS_IN
        for (service in serviceTypes) {
            writeDomainName(out, service)
            writeShortBE(out, TYPE_PTR)
            writeShortBE(out, qClass)
        }
        return out.toByteArray()
    }

    /** Builds a targeted mDNS query asking for specific RR [qTypes] (e.g. SRV+TXT or A) of [qNameLabels]. */
    fun buildRecordQuery(
        qNameLabels: List<String>,
        qTypes: List<Int>,
        unicastResponse: Boolean = true,
    ): ByteArray {
        val out = ByteArrayOutputStream(128)
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        writeShortBE(out, qTypes.size)
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        writeShortBE(out, 0)
        val qClass = if (unicastResponse) (CLASS_IN or CLASS_QU_BIT) else CLASS_IN
        for (qType in qTypes) {
            writeDomainLabels(out, qNameLabels)
            writeShortBE(out, qType)
            writeShortBE(out, qClass)
        }
        return out.toByteArray()
    }

    /** Parses PTR, SRV, TXT, A, and AAAA records from a raw mDNS UDP payload. */
    fun parsePacket(data: ByteArray, length: Int = data.size): ParsedPacket? {
        if (length < 12 || length > data.size) return null
        val qdCount = readU16(data, 4)
        val anCount = readU16(data, 6)
        val nsCount = readU16(data, 8)
        val arCount = readU16(data, 10)
        val totalRecords = anCount + nsCount + arCount
        if (totalRecords == 0) return null

        var pos = 12
        // Skip question section.
        for (i in 0 until qdCount) {
            val (_, next) = readDomainLabels(data, pos, length) ?: return null
            if (next + 4 > length) return null
            pos = next + 4
        }

        val ptrs = ArrayList<PtrRecord>()
        val srvs = ArrayList<SrvRecord>()
        val txts = ArrayList<TxtRecord>()
        val addresses = ArrayList<AddressRecord>()

        for (i in 0 until totalRecords) {
            if (pos >= length) break
            val (nameLabels, afterName) = readDomainLabels(data, pos, length) ?: break
            if (afterName + 10 > length) break
            val type = readU16(data, afterName)
            // Mask off cache-flush bit (0x8000).
            val rrClass = readU16(data, afterName + 2) and 0x7FFF
            val ttl = readU32(data, afterName + 4)
            val rdLength = readU16(data, afterName + 8)
            val rdataStart = afterName + 10
            val rdataEnd = rdataStart + rdLength
            if (rdataEnd > length) break
            pos = rdataEnd

            if (rrClass != CLASS_IN || ttl == 0L) continue

            when (type) {
                TYPE_PTR -> {
                    val (targetLabels, _) = readDomainLabels(data, rdataStart, length) ?: continue
                    if (targetLabels.isNotEmpty()) {
                        ptrs.add(PtrRecord(nameLabels, targetLabels))
                    }
                }
                TYPE_SRV -> {
                    if (rdLength < 6) continue
                    val port = readU16(data, rdataStart + 4)
                    val (hostLabels, _) = readDomainLabels(data, rdataStart + 6, length) ?: continue
                    if (hostLabels.isNotEmpty()) {
                        srvs.add(SrvRecord(nameLabels, port, hostLabels))
                    }
                }
                TYPE_TXT -> {
                    val attrs = parseTxtRdata(data, rdataStart, rdataEnd)
                    txts.add(TxtRecord(nameLabels, attrs))
                }
                TYPE_A -> {
                    if (rdLength == 4) {
                        val ip = "${data[rdataStart].toInt() and 0xFF}." +
                            "${data[rdataStart + 1].toInt() and 0xFF}." +
                            "${data[rdataStart + 2].toInt() and 0xFF}." +
                            "${data[rdataStart + 3].toInt() and 0xFF}"
                        addresses.add(AddressRecord(nameLabels, ip, isIpv4 = true))
                    }
                }
                TYPE_AAAA -> {
                    if (rdLength == 16) {
                        val raw = data.copyOfRange(rdataStart, rdataEnd)
                        val ip = runCatching { InetAddress.getByAddress(raw).hostAddress }.getOrNull()
                        if (!ip.isNullOrBlank()) {
                            addresses.add(AddressRecord(nameLabels, ip, isIpv4 = false))
                        }
                    }
                }
            }
        }
        return ParsedPacket(ptrs, srvs, txts, addresses)
    }

    /**
     * Accumulates mDNS records across packets and emits resolved AirPlay [CastTarget]s immediately
     * when `SRV` + `A`/`AAAA` (and optionally `TXT`) are available, plus follow-up queries for
     * responders that omit Additional Section records.
     */
    class Accumulator {
        private val knownInstances = LinkedHashMap<String, List<String>>()
        private val srvs = LinkedHashMap<String, SrvRecord>()
        private val txts = LinkedHashMap<String, Map<String, String>>()
        private val ipv4s = LinkedHashMap<String, String>()
        private val ipv6s = LinkedHashMap<String, String>()
        private val requestedSrvTxt = HashSet<String>()
        private val requestedHost = HashSet<String>()

        data class UpdateResult(
            val targets: List<CastTarget>,
            val followUpQueries: List<ByteArray>,
        )

        fun ingest(packet: ParsedPacket): UpdateResult {
            val touchedInstances = LinkedHashSet<String>()
            val followUps = ArrayList<ByteArray>()

            for (ptr in packet.ptrs) {
                if (!isAirPlayOrRaopService(ptr.serviceLabels) && !isAirPlayOrRaopInstance(ptr.instanceLabels)) continue
                knownInstances[ptr.instanceKey] = ptr.instanceLabels
                touchedInstances.add(ptr.instanceKey)
            }
            for (srv in packet.srvs) {
                if (!isAirPlayOrRaopInstance(srv.instanceLabels)) continue
                knownInstances.putIfAbsent(srv.instanceKey, srv.instanceLabels)
                srvs[srv.instanceKey] = srv
                touchedInstances.add(srv.instanceKey)
            }
            for (txt in packet.txts) {
                if (!isAirPlayOrRaopInstance(txt.instanceLabels)) continue
                knownInstances.putIfAbsent(txt.instanceKey, txt.instanceLabels)
                txts[txt.instanceKey] = txt.attributes
                touchedInstances.add(txt.instanceKey)
            }
            for (addr in packet.addresses) {
                if (addr.isIpv4) {
                    ipv4s[addr.hostKey] = addr.ip
                } else {
                    ipv6s.putIfAbsent(addr.hostKey, addr.ip)
                }
                for ((instKey, srv) in srvs) {
                    if (srv.hostKey == addr.hostKey) touchedInstances.add(instKey)
                }
            }

            // Generate follow-up queries for any PTR missing SRV/TXT or SRV missing A.
            for ((instKey, instLabels) in knownInstances) {
                val srv = srvs[instKey]
                if (srv == null || instKey !in txts) {
                    if (requestedSrvTxt.add(instKey)) {
                        followUps.add(buildRecordQuery(instLabels, listOf(TYPE_SRV, TYPE_TXT), unicastResponse = true))
                    }
                }
                if (srv != null && srv.hostKey !in ipv4s && srv.hostKey !in ipv6s) {
                    if (requestedHost.add(srv.hostKey)) {
                        followUps.add(buildRecordQuery(srv.hostLabels, listOf(TYPE_A), unicastResponse = true))
                    }
                }
            }

            val emitted = ArrayList<CastTarget>()
            for (instKey in touchedInstances) {
                buildTarget(instKey)?.let(emitted::add)
            }
            return UpdateResult(emitted, followUps)
        }

        private fun buildTarget(instanceKey: String): CastTarget? {
            val srv = srvs[instanceKey] ?: return null
            val host = ipv4s[srv.hostKey] ?: ipv6s[srv.hostKey] ?: return null
            val labels = knownInstances[instanceKey] ?: srv.instanceLabels
            if (labels.size < 4) return null
            val serviceName = labels[0]
            val serviceKind = labels[1].lowercase(Locale.US)
            val txt = txts[instanceKey].orEmpty()

            return when (serviceKind) {
                "_raop" -> {
                    val port = srv.port.takeIf { it > 0 } ?: AirPlay.DEFAULT_RAOP_PORT
                    val mac = AirPlayDevice.extractMacFromServiceName(serviceName)
                        ?: AirPlayDevice.extractMac(txt["deviceid"])
                    val device = AirPlayDevice.parseTxt(txt, raopPort = port, macAddress = mac)
                    val (id, displayName) = AirPlayDevice.parseServiceName(serviceName)
                    CastTarget(
                        id = id,
                        name = displayName,
                        kind = CastTarget.Kind.AIRPLAY,
                        host = host,
                        port = port,
                        model = device.model,
                        airplay = device,
                    )
                }
                "_airplay" -> {
                    val port = srv.port.takeIf { it > 0 } ?: AirPlay.AIRPLAY_PORT
                    val mac = AirPlayDevice.extractMac(txt["deviceid"])
                    val device = AirPlayDevice.parseAirPlayTxt(txt, airplayPort = port, macAddress = mac)
                    val id = if (mac != null) "raop:$mac" else "raop:host:$host"
                    val displayName = serviceName.trim().ifBlank { host }
                    CastTarget(
                        id = id,
                        name = displayName,
                        kind = CastTarget.Kind.AIRPLAY,
                        host = host,
                        port = port,
                        model = device.model,
                        airplay = device,
                    )
                }
                else -> null
            }
        }
    }

    /**
     * Runs active mDNS discovery on UDP 5353 (`224.0.0.251`) for [durationMs], sending query bursts
     * at 0 ms, 300 ms, 800 ms, and 1500 ms and invoking [onFound] as each AirPlay/RAOP target resolves.
     */
    suspend fun discoverAirPlay(
        durationMs: Long,
        onFound: (CastTarget) -> Unit,
    ) = coroutineScope {
        val group = InetAddress.getByName(MDNS_GROUP)
        val wifiIface = findMulticastWifiInterface()
        val socket = openMdnsSocket(group, wifiIface) ?: return@coroutineScope
        val accumulator = Accumulator()
        val queryQu = buildPtrQuery(listOf(SERVICE_AIRPLAY, SERVICE_RAOP), unicastResponse = true)
        val queryQm = buildPtrQuery(listOf(SERVICE_AIRPLAY, SERVICE_RAOP), unicastResponse = false)

        val senderJob = launch(Dispatchers.IO) {
            var prevOffset = 0L
            for ((idx, offset) in BURST_OFFSETS_MS.withIndex()) {
                val wait = offset - prevOffset
                if (wait > 0L) delay(wait)
                prevOffset = offset
                if (!isActive) break
                val payload = if (idx < 2) queryQu else queryQm
                runCatching {
                    socket.send(DatagramPacket(payload, payload.size, group, MDNS_PORT))
                }.onFailure {
                    Log.w(TAG, "mDNS query burst $idx failed", it)
                }
            }
        }

        try {
            val buf = ByteArray(4096)
            val deadline = System.currentTimeMillis() + durationMs
            while (isActive && System.currentTimeMillis() < deadline) {
                val pkt = DatagramPacket(buf, buf.size)
                try {
                    socket.receive(pkt)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (e: Exception) {
                    if (isActive) Log.w(TAG, "mDNS receive error", e)
                    break
                }
                val parsed = parsePacket(pkt.data, pkt.length) ?: continue
                val update = accumulator.ingest(parsed)
                for (followUp in update.followUpQueries) {
                    runCatching {
                        socket.send(DatagramPacket(followUp, followUp.size, group, MDNS_PORT))
                    }
                }
                for (target in update.targets) {
                    onFound(target)
                }
            }
        } finally {
            senderJob.cancel()
            runCatching {
                if (socket is MulticastSocket) {
                    if (wifiIface != null) {
                        socket.leaveGroup(InetSocketAddress(group, MDNS_PORT), wifiIface)
                    } else {
                        @Suppress("DEPRECATION")
                        socket.leaveGroup(group)
                    }
                }
            }
            runCatching { socket.close() }
        }
    }

    private fun openMdnsSocket(group: InetAddress, wifiIface: NetworkInterface?): DatagramSocket? {
        // Prefer MulticastSocket bound to 5353 so we receive multicast responses & Bonjour Sleep Proxy replies.
        val multicast = runCatching {
            MulticastSocket(null).apply {
                reuseAddress = true
                soTimeout = 250
                timeToLive = 255
                bind(InetSocketAddress(MDNS_PORT))
                if (wifiIface != null) {
                    runCatching { networkInterface = wifiIface }
                    joinGroup(InetSocketAddress(group, MDNS_PORT), wifiIface)
                } else {
                    @Suppress("DEPRECATION")
                    joinGroup(group)
                }
            }
        }.onFailure {
            Log.w(TAG, "MulticastSocket(5353) bind failed; falling back to unicast-response socket", it)
        }.getOrNull()
        if (multicast != null) return multicast

        return runCatching {
            DatagramSocket(null).apply {
                reuseAddress = true
                soTimeout = 250
                bind(InetSocketAddress(0))
            }
        }.onFailure {
            Log.w(TAG, "Failed to open fallback mDNS socket", it)
        }.getOrNull()
    }

    private fun findMulticastWifiInterface(): NetworkInterface? = runCatching {
        val all = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
            .filter { iface ->
                runCatching {
                    iface.isUp && !iface.isLoopback && iface.supportsMulticast() &&
                        iface.inetAddresses.toList().any { it is Inet4Address && !it.isLoopbackAddress }
                }.getOrDefault(false)
            }
        all.firstOrNull { it.name.startsWith("wlan", ignoreCase = true) }
            ?: all.firstOrNull { it.name.startsWith("eth", ignoreCase = true) || it.name.startsWith("en", ignoreCase = true) }
            ?: all.firstOrNull()
    }.getOrNull()

    private fun isAirPlayOrRaopService(labels: List<String>): Boolean =
        labels.size >= 3 &&
            (labels[0].equals("_airplay", ignoreCase = true) || labels[0].equals("_raop", ignoreCase = true)) &&
            labels[1].equals("_tcp", ignoreCase = true)

    private fun isAirPlayOrRaopInstance(labels: List<String>): Boolean =
        labels.size >= 4 &&
            (labels[1].equals("_airplay", ignoreCase = true) || labels[1].equals("_raop", ignoreCase = true)) &&
            labels[2].equals("_tcp", ignoreCase = true)

    private fun labelsKey(labels: List<String>): String =
        labels.joinToString(".") { it.lowercase(Locale.US) }

    private fun parseTxtRdata(data: ByteArray, start: Int, end: Int): Map<String, String> {
        val attrs = LinkedHashMap<String, String>()
        var pos = start
        while (pos < end) {
            val sLen = data[pos++].toInt() and 0xFF
            if (sLen == 0) continue
            if (pos + sLen > end) break
            val entry = String(data, pos, sLen, Charsets.UTF_8)
            pos += sLen
            val eq = entry.indexOf('=')
            if (eq > 0) {
                attrs[entry.substring(0, eq).lowercase(Locale.US)] = entry.substring(eq + 1)
            } else if (eq < 0 && entry.isNotEmpty()) {
                attrs[entry.lowercase(Locale.US)] = ""
            }
        }
        return attrs
    }

    internal fun readDomainLabels(data: ByteArray, startOffset: Int, length: Int): Pair<List<String>, Int>? {
        val labels = ArrayList<String>(4)
        var pos = startOffset
        var endOffset = -1
        var jumps = 0
        while (pos < length) {
            val len = data[pos].toInt() and 0xFF
            if (len == 0) {
                if (endOffset < 0) endOffset = pos + 1
                break
            }
            when (len and 0xC0) {
                0xC0 -> {
                    if (pos + 1 >= length) return null
                    val ptr = ((len and 0x3F) shl 8) or (data[pos + 1].toInt() and 0xFF)
                    if (ptr >= length) return null
                    if (endOffset < 0) endOffset = pos + 2
                    pos = ptr
                    if (++jumps > 32) return null
                }
                0x00 -> {
                    pos++
                    if (pos + len > length) return null
                    labels.add(String(data, pos, len, Charsets.UTF_8))
                    pos += len
                }
                else -> return null
            }
        }
        if (endOffset < 0) endOffset = pos
        return labels to endOffset
    }

    private fun writeDomainName(out: ByteArrayOutputStream, name: String) {
        writeDomainLabels(out, name.split('.').filter { it.isNotEmpty() })
    }

    private fun writeDomainLabels(out: ByteArrayOutputStream, labels: List<String>) {
        for (label in labels) {
            val bytes = label.toByteArray(Charsets.UTF_8)
            if (bytes.isEmpty() || bytes.size > 63) continue
            out.write(bytes.size)
            out.write(bytes)
        }
        out.write(0)
    }

    private fun writeShortBE(out: ByteArrayOutputStream, value: Int) {
        out.write((value ushr 8) and 0xFF)
        out.write(value and 0xFF)
    }

    private fun readU16(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xFF) shl 8) or (data[offset + 1].toInt() and 0xFF)

    private fun readU32(data: ByteArray, offset: Int): Long =
        ((data[offset].toLong() and 0xFF) shl 24) or
            ((data[offset + 1].toLong() and 0xFF) shl 16) or
            ((data[offset + 2].toLong() and 0xFF) shl 8) or
            (data[offset + 3].toLong() and 0xFF)
}

/**
 * Wake-on-LAN (WoL) UDP magic packet sender (port 9) for waking standby AirPlay TVs and AVRs.
 */
object WakeOnLan {
    private const val TAG = "WakeOnLan"
    const val DEFAULT_PORT = 9
    const val MAGIC_PACKET_BYTES = 102

    /** Parses a MAC address (with or without `:`/`-`) into 6 raw bytes, or null if invalid. */
    fun parseMac(raw: String?): ByteArray? {
        val hex = AirPlayDevice.extractMac(raw) ?: return null
        return ByteArray(6) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    /** Builds a standard 102-byte WoL magic packet (`6 × 0xFF` + `16 × 6-byte MAC`). */
    fun buildMagicPacket(mac: String): ByteArray? {
        val macBytes = parseMac(mac) ?: return null
        val packet = ByteArray(MAGIC_PACKET_BYTES)
        for (i in 0 until 6) packet[i] = 0xFF.toByte()
        for (rep in 0 until 16) {
            System.arraycopy(macBytes, 0, packet, 6 + rep * 6, 6)
        }
        return packet
    }

    /**
     * Broadcasts a WoL magic packet on UDP [port] (default 9) to the LAN broadcast address(es)
     * and optionally directly to [targetHost] (unicast WoL for TVs with cached ARP).
     */
    fun send(
        mac: String,
        targetHost: String? = null,
        port: Int = DEFAULT_PORT,
        overrideAddress: InetAddress? = null,
    ): Boolean {
        val payload = buildMagicPacket(mac) ?: return false
        val destinations = if (overrideAddress != null) {
            listOf(overrideAddress)
        } else {
            buildDestinationAddresses(targetHost)
        }
        var sentAny = false
        runCatching {
            DatagramSocket().use { socket ->
                socket.broadcast = true
                repeat(2) {
                    for (addr in destinations) {
                        runCatching {
                            socket.send(DatagramPacket(payload, payload.size, addr, port))
                            sentAny = true
                        }
                    }
                }
            }
        }.onFailure {
            Log.w(TAG, "Wake-on-LAN send failed for MAC $mac", it)
        }
        if (sentAny) {
            Log.i(TAG, "Wake-on-LAN magic packet sent for MAC $mac on UDP port $port")
        }
        return sentAny
    }

    private fun buildDestinationAddresses(targetHost: String?): List<InetAddress> {
        val out = LinkedHashSet<InetAddress>()
        // 1. Real broadcast addresses from active IPv4 network interfaces.
        runCatching {
            NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
                .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) }
                .forEach { iface ->
                    iface.interfaceAddresses.forEach { ia ->
                        val bcast = ia.broadcast
                        if (bcast is Inet4Address) out.add(bcast)
                    }
                }
        }
        // 2. /24 subnet broadcast derived from targetHost if IPv4.
        if (!targetHost.isNullOrBlank()) {
            val parts = targetHost.split('.')
            if (parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 }) {
                runCatching { out.add(InetAddress.getByName("${parts[0]}.${parts[1]}.${parts[2]}.255")) }
            }
            // 3. Unicast target host (some TVs wake directly on unicast port 9).
            runCatching { out.add(InetAddress.getByName(targetHost)) }
        }
        // 4. Limited broadcast fallback.
        runCatching { out.add(InetAddress.getByName("255.255.255.255")) }
        return out.toList()
    }
}

/**
 * Persists previously discovered AirPlay devices per Wi-Fi network in [android.content.SharedPreferences]
 * so standby TVs and Denon/Marantz AVRs show up immediately even before answering mDNS.
 */
object AirPlayDeviceCache {
    private const val PREFS_NAME = "opentune_airplay_cache"
    private const val KEY_PREFIX = "net:"
    private const val MAX_DEVICES_PER_NETWORK = 24
    private const val MAX_AGE_MS = 30L * 24L * 60L * 60L * 1000L

    /**
     * Computes a stable Wi-Fi/LAN identifier without requiring runtime Location permission
     * (combines IPv4 default gateway + subnet prefix from [ConnectivityManager], plus SSID if available).
     */
    fun currentNetworkKey(context: Context): String {
        val parts = ArrayList<String>(3)
        runCatching {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val lp = cm?.getLinkProperties(cm.activeNetwork)
            val gateway = lp?.routes
                ?.firstOrNull { it.isDefaultRoute && it.gateway is Inet4Address }
                ?.gateway?.hostAddress
            if (!gateway.isNullOrBlank()) parts.add("gw=$gateway")

            val ipv4Link = lp?.linkAddresses?.firstOrNull { it.address is Inet4Address && !it.address.isLoopbackAddress }
            if (ipv4Link != null) {
                val subnet = ipv4SubnetOf(ipv4Link.address.address, ipv4Link.prefixLength)
                parts.add("sub=$subnet/${ipv4Link.prefixLength}")
            }
        }
        runCatching {
            @Suppress("DEPRECATION")
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            @Suppress("DEPRECATION")
            val rawSsid = wm?.connectionInfo?.ssid?.trim()?.removeSurrounding("\"")
            if (!rawSsid.isNullOrBlank() &&
                !rawSsid.equals("<unknown ssid>", ignoreCase = true) &&
                !rawSsid.equals("0x", ignoreCase = true)
            ) {
                parts.add("ssid=$rawSsid")
            }
        }
        if (parts.isEmpty()) {
            // Fallback to first non-loopback IPv4 interface subnet (works in unit tests / Ethernet).
            runCatching {
                val addr = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
                    .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) }
                    .flatMap { it.interfaceAddresses }
                    .firstOrNull { it.address is Inet4Address && !it.address.isLoopbackAddress }
                if (addr != null) {
                    val subnet = ipv4SubnetOf(addr.address.address, addr.networkPrefixLength.toInt())
                    parts.add("sub=$subnet/${addr.networkPrefixLength}")
                }
            }
        }
        return if (parts.isEmpty()) "default" else parts.joinToString("|")
    }

    fun load(context: Context, networkKey: String, nowMs: Long = System.currentTimeMillis()): List<CastTarget> = runCatching {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_PREFIX + networkKey, null) ?: return emptyList()
        decodeTargets(raw, nowMs)
    }.getOrDefault(emptyList())

    fun save(context: Context, networkKey: String, target: CastTarget, nowMs: Long = System.currentTimeMillis()) {
        if (target.kind != CastTarget.Kind.AIRPLAY) return
        runCatching {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val existing = prefs.getString(KEY_PREFIX + networkKey, null)?.let { decodeTargets(it, nowMs) }.orEmpty()
            val merged = Cast.mergeTargetIntoList(existing, target).take(MAX_DEVICES_PER_NETWORK)
            prefs.edit().putString(KEY_PREFIX + networkKey, encodeTargets(merged, nowMs)).apply()
        }
    }

    internal fun encodeTargets(targets: List<CastTarget>, nowMs: Long = System.currentTimeMillis()): String {
        val arr = JSONArray()
        for (t in targets) {
            if (t.kind != CastTarget.Kind.AIRPLAY) continue
            val d = t.airplay ?: AirPlayDevice()
            val obj = JSONObject()
                .put("id", t.id)
                .put("name", t.name)
                .put("host", t.host)
                .put("port", t.port)
                .put("lastSeenMs", nowMs)
                .put("codecs", d.codecs.joinToString(","))
                .put("et", d.encryptionTypes.joinToString(","))
                .put("md", d.metadataCaps.joinToString(","))
                .put("pw", d.passwordRequired)
                .put("sr", d.sampleRate)
                .put("ss", d.sampleSize)
                .put("ch", d.channels)
                .put("tp", d.transport)
                .put("ft", d.features)
                .put("sf", d.statusFlags)
                .put("vv", d.protocolVersion)
                .put("hasRaop", d.hasRaopRecord)
            t.model?.let { obj.put("model", it) }
            d.raopVersion?.let { obj.put("vs", it) }
            d.manufacturer?.let { obj.put("manufacturer", it) }
            d.publicKey?.let { obj.put("pk", it) }
            d.raopPort?.let { obj.put("raopPort", it) }
            d.airplayPort?.let { obj.put("airplayPort", it) }
            d.macAddress?.let { obj.put("mac", it) }
            arr.put(obj)
        }
        return arr.toString()
    }

    internal fun decodeTargets(json: String, nowMs: Long = System.currentTimeMillis()): List<CastTarget> {
        val arr = runCatching { JSONArray(json) }.getOrNull() ?: return emptyList()
        val out = ArrayList<CastTarget>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val lastSeen = obj.optLong("lastSeenMs", nowMs)
            if (nowMs - lastSeen > MAX_AGE_MS) continue
            val id = obj.optString("id").takeIf { it.isNotBlank() } ?: continue
            val name = obj.optString("name").takeIf { it.isNotBlank() } ?: continue
            val host = obj.optString("host").takeIf { it.isNotBlank() } ?: continue
            val port = obj.optInt("port", AirPlay.DEFAULT_RAOP_PORT)
            val model = obj.optString("model").takeIf { it.isNotBlank() }
            val mac = obj.optString("mac").takeIf { it.isNotBlank() }
                ?: AirPlayDevice.extractMacFromId(id)
            val raopPort = if (obj.has("raopPort")) obj.optInt("raopPort").takeIf { it > 0 } else null
            val airplayPort = if (obj.has("airplayPort")) obj.optInt("airplayPort").takeIf { it > 0 } else null
            val device = AirPlayDevice(
                codecs = parseIntSet(obj.optString("codecs"), setOf(AirPlayDevice.CODEC_ALAC)),
                encryptionTypes = parseIntSet(obj.optString("et"), emptySet()),
                metadataCaps = parseIntSet(obj.optString("md"), setOf(AirPlayDevice.META_TEXT, AirPlayDevice.META_ARTWORK, AirPlayDevice.META_PROGRESS)),
                passwordRequired = obj.optBoolean("pw", false),
                sampleRate = obj.optInt("sr", AirPlayAudioPipeline.TARGET_RATE),
                sampleSize = obj.optInt("ss", 16),
                channels = obj.optInt("ch", AirPlayAudioPipeline.CHANNELS),
                transport = obj.optString("tp", "UDP").ifBlank { "UDP" },
                model = model,
                raopVersion = obj.optString("vs").takeIf { it.isNotBlank() },
                features = obj.optLong("ft", 0L),
                statusFlags = obj.optLong("sf", 0L),
                manufacturer = obj.optString("manufacturer").takeIf { it.isNotBlank() },
                publicKey = obj.optString("pk").takeIf { it.isNotBlank() },
                protocolVersion = obj.optInt("vv", 1),
                hasRaopRecord = obj.optBoolean("hasRaop", raopPort != null),
                raopPort = raopPort,
                airplayPort = airplayPort,
                macAddress = mac,
            )
            out.add(
                CastTarget(
                    id = id,
                    name = name,
                    kind = CastTarget.Kind.AIRPLAY,
                    host = host,
                    port = raopPort ?: port,
                    model = model,
                    airplay = device,
                ),
            )
        }
        return out
    }

    private fun parseIntSet(raw: String, default: Set<Int>): Set<Int> {
        if (raw.isBlank()) return default
        return raw.split(',').mapNotNull { it.trim().toIntOrNull() }.toSet().ifEmpty { default }
    }

    private fun ipv4SubnetOf(bytes: ByteArray, prefixLength: Int): String {
        if (bytes.size != 4) return "0.0.0.0"
        val mask = if (prefixLength <= 0) 0 else (-1 shl (32 - prefixLength.coerceAtMost(32)))
        val ip = ((bytes[0].toInt() and 0xFF) shl 24) or
            ((bytes[1].toInt() and 0xFF) shl 16) or
            ((bytes[2].toInt() and 0xFF) shl 8) or
            (bytes[3].toInt() and 0xFF)
        val net = ip and mask
        return "${(net ushr 24) and 0xFF}.${(net ushr 16) and 0xFF}.${(net ushr 8) and 0xFF}.${net and 0xFF}"
    }
}
