package ai.besiege.android

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener

@Serializable
data class OpenNotification(val id: Int, val message: String)

@Serializable
data class Report(val summary: String)

@Serializable
data class Session(
    val id: Int,
    val label: String? = null,
    val agentAdapterName: String? = null,
    val campaignName: String,
    val campaignArchived: Boolean = false,
    val hostId: String,
    val activity: String,
    val createdAt: String,
    val lastOutputAt: String? = null,
    val notification: OpenNotification? = null,
    val lastReport: Report? = null,
) {
    val title get() = label ?: agentAdapterName ?: "Terminal #$id"
    val lastActiveAt get() = lastOutputAt ?: createdAt
}

@Serializable
data class Campaign(val id: Int, val name: String, val defaultDir: String? = null)

@Serializable
data class Agent(val name: String, val yoloFlag: String? = null)

@Serializable
private data class Host(val hostId: String, val status: String)

@Serializable
private data class Fleet(val hosts: List<Host>)

@Serializable
private data class Started(val id: Int)

/** What a new session can be started with. */
data class LaunchChoices(val campaigns: List<Campaign>, val agents: List<Agent>, val hosts: List<String>)

private val URGENCY = listOf("waiting", "working", "starting", "idle")

fun List<Session>.sortedByUrgency(): List<Session> = sortedWith(
    compareBy<Session> { URGENCY.indexOf(it.activity).takeIf { i -> i >= 0 } ?: URGENCY.size }
        .thenByDescending { it.lastActiveAt },
)

@Serializable
data class Credentials(val baseUrl: String, val token: String)

/** The daemon was reached and said no. */
open class RefusedException(message: String) : IOException(message)

/** The token is unknown to the daemon: this phone was revoked. */
class RevokedException : RefusedException("This phone is no longer paired")

val daemonJson = Json { ignoreUnknownKeys = true }

private val http = OkHttpClient.Builder()
    .connectTimeout(5, TimeUnit.SECONDS)
    .readTimeout(10, TimeUnit.SECONDS)
    // A token must never follow a redirect off the tailnet.
    .followRedirects(false)
    // Notices a connection that died while the phone changed networks.
    .pingInterval(15, TimeUnit.SECONDS)
    .build()

private val JSON_TYPE = "application/json".toMediaType()

private suspend fun execute(request: Request): String = withContext(Dispatchers.IO) {
    http.newCall(request).execute().use { response ->
        val body = response.body.string()
        if (response.code == 401) throw RevokedException()
        if (!response.isSuccessful) {
            val reason = runCatching {
                daemonJson.parseToJsonElement(body).jsonObject["error"]?.jsonPrimitive?.content
            }.getOrNull()
            throw RefusedException(reason ?: "Besiege answered ${response.code}")
        }
        body
    }
}

suspend fun pair(link: PairingLink, deviceName: String): Credentials {
    val body = buildJsonObject {
        put("code", link.code)
        put("name", deviceName)
    }
    val answer = execute(
        Request.Builder().url("${link.baseUrl}/devices/pair").post(body.toString().toRequestBody(JSON_TYPE)).build(),
    )
    val token = daemonJson.parseToJsonElement(answer).jsonObject.getValue("token").jsonPrimitive.content
    return Credentials(link.baseUrl, token)
}

class DaemonClient(private val credentials: Credentials) {
    private fun request(path: String) = Request.Builder()
        .url(credentials.baseUrl + path)
        .header("Authorization", "Bearer ${credentials.token}")

    suspend fun sessions(): List<Session> =
        daemonJson.decodeFromString<List<Session>>(execute(request("/terminal-sessions").build()))
            .filterNot { it.campaignArchived }

    suspend fun launchChoices(): LaunchChoices = coroutineScope {
        val campaigns = async { execute(request("/campaigns").build()) }
        val agents = async { execute(request("/agents").build()) }
        val fleet = async { execute(request("/fleet/hosts").build()) }
        LaunchChoices(
            // A session starts in its campaign's directory.
            daemonJson.decodeFromString<List<Campaign>>(campaigns.await()).filter { it.defaultDir != null },
            daemonJson.decodeFromString(agents.await()),
            daemonJson.decodeFromString<Fleet>(fleet.await()).hosts.filter { it.status == "online" }.map { it.hostId },
        )
    }

    /** Null [agent] is a plain shell, null [host] leaves the choice to the fleet. */
    suspend fun startSession(campaignId: Int, agent: String?, host: String?, yolo: Boolean): Int {
        val body = buildJsonObject {
            agent?.let { put("agentAdapterName", it) }
            host?.let { put("host", it) }
            put("yolo", yolo)
            put("openTab", true)
        }
        val answer = execute(
            request("/campaigns/$campaignId/terminals").post(body.toString().toRequestBody(JSON_TYPE)).build(),
        )
        return daemonJson.decodeFromString<Started>(answer).id
    }

    suspend fun acknowledge(notificationId: Int) {
        execute(request("/notifications/$notificationId/ack").post(ByteArray(0).toRequestBody()).build())
    }

    /** Ends the process. The session stays in its campaign on the computer, as exited. */
    suspend fun terminate(sessionId: Int) {
        execute(request("/terminals/$sessionId/kill").post(ByteArray(0).toRequestBody()).build())
    }

    fun openTerminal(sessionId: Int, listener: WebSocketListener): WebSocket =
        http.newWebSocket(request("/terminals/$sessionId/stream").build(), listener)
}
