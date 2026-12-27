package ai.besiege.android

import android.app.Application
import android.os.Build
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import java.io.IOException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException

private const val POLL_MS = 3000L

class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val store = CredentialStore(app)

    var client by mutableStateOf(store.load()?.let(::DaemonClient))
        private set

    /** Null until the first answer. */
    var sessions by mutableStateOf<List<Session>?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var pairing by mutableStateOf(false)
        private set
    var openSessionId by mutableStateOf<Int?>(null)

    var starting by mutableStateOf(false)

    /** Scanned or opened, waiting for the user to agree. */
    var pendingLink by mutableStateOf<PairingLink?>(null)
        private set

    fun offerLink(text: String) {
        pendingLink = parsePairingLink(text)
        error = if (pendingLink == null) "That isn't a Besiege pairing code for a tailnet address" else null
    }

    fun dismissLink() {
        pendingLink = null
    }

    fun acceptLink() {
        val link = pendingLink ?: return
        pendingLink = null
        pairing = true
        error = null
        viewModelScope.launch {
            try {
                val credentials = pair(link, deviceName())
                store.save(credentials)
                sessions = null
                openSessionId = null
                starting = false
                client = DaemonClient(credentials)
            } catch (_: RevokedException) {
                // Pairing sends no token; a daemon that asks for one doesn't know about phones.
                error = "Besiege on the control plane is too old to pair phones. Update it first."
            } catch (e: RefusedException) {
                error = "Couldn't pair: ${e.message}"
            } catch (_: IOException) {
                error = "Can't reach ${link.baseUrl}. Is Tailscale connected?"
            } finally {
                pairing = false
            }
        }
    }

    private fun deviceName(): String =
        Settings.Global.getString(getApplication<Application>().contentResolver, Settings.Global.DEVICE_NAME)
            ?: Build.MODEL

    fun unpair(reason: String? = null) {
        store.clear()
        client = null
        sessions = null
        openSessionId = null
        starting = false
        error = reason
    }

    /** Runs for as long as the app is on screen. */
    suspend fun poll(client: DaemonClient) {
        while (true) {
            try {
                sessions = client.sessions().sortedByUrgency()
                error = null
            } catch (e: RevokedException) {
                unpair(e.message)
                return
            } catch (e: IOException) {
                error = "Can't reach Besiege: ${e.message}"
            } catch (_: SerializationException) {
                error = "Besiege answered something this version of the app doesn't understand"
            }
            delay(POLL_MS)
        }
    }

    /** Drops a terminated session without waiting for the next poll. */
    fun forget(sessionId: Int) {
        sessions = sessions?.filterNot { it.id == sessionId }
    }

    fun acknowledge(notificationId: Int) {
        val client = client ?: return
        viewModelScope.launch {
            try {
                client.acknowledge(notificationId)
            } catch (_: IOException) {
                // Stays open, and is acknowledged the next time the session is.
            }
        }
    }
}
