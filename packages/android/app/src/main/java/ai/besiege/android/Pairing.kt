package ai.besiege.android

import java.net.URI
import java.net.URLDecoder

data class PairingLink(val baseUrl: String, val code: String)

/** Parses the `besiege://pair?url=…&code=…` link in the desktop app's QR code. */
fun parsePairingLink(text: String): PairingLink? {
    val uri = runCatching { URI(text.trim()) }.getOrNull() ?: return null
    if (uri.scheme != "besiege" || uri.host != "pair") return null
    val params = uri.rawQuery.orEmpty().split('&').associate {
        it.substringBefore('=') to URLDecoder.decode(it.substringAfter('=', ""), "UTF-8")
    }
    val code = params["code"]?.takeIf { it.isNotEmpty() } ?: return null
    val url = params["url"]?.trimEnd('/') ?: return null
    return if (isTailnetUrl(url)) PairingLink(url, code) else null
}

/**
 * The token travels over plain HTTP, which only WireGuard makes private, so a
 * link pointing anywhere but the tailnet must not be followed.
 */
fun isTailnetUrl(url: String): Boolean {
    val uri = runCatching { URI(url) }.getOrNull() ?: return false
    if (uri.scheme != "http" && uri.scheme != "https" || uri.rawUserInfo != null) return false
    val host = uri.host?.lowercase() ?: return false
    if (host.endsWith(".ts.net")) return true
    if (host.startsWith("[fd7a:115c:a1e0:")) return true
    val octets = host.split('.').map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } ?: return false }
    // 100.64.0.0/10, the range Tailscale assigns from.
    return octets.size == 4 && octets[0] == 100 && octets[1] in 64..127
}
