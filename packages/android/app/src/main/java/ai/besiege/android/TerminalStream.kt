package ai.besiege.android

import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

private const val MAX_RETRY_MS = 10_000L

/**
 * One session's terminal connection. Reconnects until the session ends. Main
 * thread only; socket callbacks are posted there.
 */
class TerminalStream(private val client: DaemonClient, private val sessionId: Int) {
    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var size: Pair<Int, Int>? = null
    private var retries = 0

    var connected by mutableStateOf(false)
        private set
    var ended by mutableStateOf(false)
        private set

    /** Called with fresh = true when the output replaces what was shown. */
    var onOutput: (data: String, fresh: Boolean) -> Unit = { _, _ -> }

    fun start() {
        if (socket != null || ended) return
        var fresh = true
        socket = client.openTerminal(
            sessionId,
            object : WebSocketListener() {
                private fun post(webSocket: WebSocket, block: () -> Unit) {
                    main.post { if (socket === webSocket) block() }
                }

                override fun onOpen(webSocket: WebSocket, response: Response) = post(webSocket) {
                    connected = true
                    size?.let { (cols, rows) -> resize(cols, rows) }
                }

                override fun onMessage(webSocket: WebSocket, text: String) = post(webSocket) {
                    val message = runCatching { daemonJson.parseToJsonElement(text).jsonObject }.getOrNull()
                    when (message?.text("type")) {
                        "output" -> {
                            retries = 0
                            onOutput(message.text("data").orEmpty(), fresh)
                            fresh = false
                        }
                        "exit", "error" -> ended = true
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    lost(webSocket)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost(webSocket)

                private fun lost(webSocket: WebSocket) = post(webSocket) {
                    connected = false
                    socket = null
                    if (!ended) main.postDelayed(retry, (1000L shl retries.coerceAtMost(4)).coerceAtMost(MAX_RETRY_MS))
                    retries++
                }
            },
        )
    }

    private val retry = Runnable { start() }

    /** Has the daemon send everything again, for a display that lost it. */
    fun replay() {
        if (socket == null) return
        stop()
        start()
    }

    fun stop() {
        main.removeCallbacks(retry)
        socket?.close(1000, null)
        socket = null
        connected = false
    }

    fun input(data: String) = send { put("type", "input"); put("data", data) }

    fun resize(cols: Int, rows: Int) {
        size = cols to rows
        send { put("type", "resize"); put("cols", cols); put("rows", rows) }
    }

    private fun send(build: JsonObjectBuilder.() -> Unit) {
        if (connected) socket?.send(buildJsonObject(build).toString())
    }

    private fun JsonObject.text(key: String) = get(key)?.jsonPrimitive?.contentOrNull
}
