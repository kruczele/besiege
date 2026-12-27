package ai.besiege.android

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.IOException
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val AUTO_ACK_DWELL_MS = 2000L

// An agent's TUI takes an Enter arriving together with the text as part of a paste.
private const val ENTER_DELAY_MS = 150L

private val Waiting = Color(0xFFF5B544)

private val Colors = darkColorScheme(
    primary = Color(0xFFE86432),
    onPrimary = Color(0xFF151719),
    secondaryContainer = Color(0xFF25292B),
    onSecondaryContainer = Color(0xFFF2EFE8),
    background = Color(0xFF151719),
    onBackground = Color(0xFFF2EFE8),
    surface = Color(0xFF151719),
    onSurface = Color(0xFFF2EFE8),
    surfaceContainer = Color(0xFF1D2022),
    surfaceContainerHigh = Color(0xFF25292B),
    onSurfaceVariant = Color(0xFFA8A59F),
    error = Color(0xFFE5645A),
)

@Composable
fun BesiegeApp(model: MainViewModel) {
    MaterialTheme(colorScheme = Colors) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding()) {
                model.error?.let {
                    Text(it, Modifier.fillMaxWidth().padding(12.dp), color = MaterialTheme.colorScheme.error)
                }
                val client = model.client
                val openId = model.openSessionId
                when {
                    client == null -> PairScreen(model)
                    model.starting -> NewSessionScreen(model, client)
                    openId == null -> SessionList(model, client)
                    else -> SessionScreen(model, client, openId)
                }
            }
        }
        model.pendingLink?.let { PairDialog(it, model) }

        val client = model.client
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        LaunchedEffect(client, lifecycle) {
            if (client != null) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { model.poll(client) }
        }
    }
}

// A link can come from any web page, so pairing always asks.
@Composable
private fun PairDialog(link: PairingLink, model: MainViewModel) {
    AlertDialog(
        onDismissRequest = model::dismissLink,
        title = { Text("Pair with this Besiege?") },
        text = { Text(link.baseUrl + if (model.client != null) "\n\nThis replaces the current pairing." else "") },
        confirmButton = { TextButton(model::acceptLink) { Text("Pair") } },
        dismissButton = { TextButton(model::dismissLink) { Text("Cancel") } },
    )
}

@Composable
private fun PairScreen(model: MainViewModel) {
    var link by rememberSaveable { mutableStateOf("") }
    val scan = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let(model::offerLink)
    }
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
    ) {
        Text("Pair with Besiege", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Connect Tailscale on this phone, then in Besiege on your computer open Fleet and choose \"Pair a phone\".",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Button(
            onClick = {
                scan.launch(
                    ScanOptions()
                        .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                        .setBeepEnabled(false)
                        .setOrientationLocked(false)
                        .setPrompt(""),
                )
            },
            Modifier.fillMaxWidth(),
            enabled = !model.pairing,
        ) { Text(if (model.pairing) "Pairing…" else "Scan the code") }
        OutlinedTextField(link, { link = it }, Modifier.fillMaxWidth(), label = { Text("Or paste the link") }, singleLine = true)
        if (link.isNotBlank()) {
            FilledTonalButton({ model.offerLink(link) }, Modifier.fillMaxWidth(), enabled = !model.pairing) {
                Text("Use this link")
            }
        }
    }
}

@Composable
private fun SessionList(model: MainViewModel, client: DaemonClient) {
    var terminating by remember { mutableStateOf<Session?>(null) }
    var confirmUnpair by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("Sessions", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
        TextButton({ model.starting = true }) { Text("New") }
        TextButton({ confirmUnpair = true }) { Text("Unpair") }
    }
    val sessions = model.sessions
    if (sessions?.isEmpty() == true) {
        Text("No sessions running.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    LazyColumn(contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        items(sessions.orEmpty(), key = { it.id }) { session ->
            SessionCard(session, onOpen = { model.openSessionId = session.id }, onTerminate = { terminating = session })
        }
    }
    terminating?.let { TerminateDialog(it, model, client, onClose = { terminating = null }) }
    if (confirmUnpair) {
        AlertDialog(
            onDismissRequest = { confirmUnpair = false },
            title = { Text("Unpair this phone?") },
            text = { Text("The phone forgets its token. To invalidate it as well, revoke the phone in Besiege's Fleet tab.") },
            confirmButton = { TextButton({ model.unpair() }) { Text("Unpair") } },
            dismissButton = { TextButton({ confirmUnpair = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun TerminateDialog(session: Session, model: MainViewModel, client: DaemonClient, onClose: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun terminate() {
        busy = true
        problem = null
        scope.launch {
            try {
                client.terminate(session.id)
                model.forget(session.id)
                onClose()
            } catch (e: RevokedException) {
                model.unpair(e.message)
            } catch (e: RefusedException) {
                problem = e.message
            } catch (_: IOException) {
                problem = "Can't reach Besiege"
            } finally {
                busy = false
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text("Terminate this session?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${session.title} · ${session.campaignName} · ${session.hostId}")
                Text("This stops whatever it is running.")
                problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(::terminate, enabled = !busy) {
                Text(if (busy) "Terminating…" else "Terminate", color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton(onClose, enabled = !busy) { Text("Cancel") } },
    )
}

@Composable
private fun SessionCard(session: Session, onOpen: () -> Unit, onTerminate: () -> Unit) {
    var menuOpen by remember { mutableStateOf(false) }
    Box {
        SessionSummary(session, onOpen, onLongPress = { menuOpen = true })
        DropdownMenu(menuOpen, { menuOpen = false }) {
            DropdownMenuItem(
                text = { Text("Terminate", color = MaterialTheme.colorScheme.error) },
                onClick = {
                    menuOpen = false
                    onTerminate()
                },
            )
        }
    }
}

@Composable
private fun SessionSummary(session: Session, onOpen: () -> Unit, onLongPress: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    val waiting = session.activity == "waiting"
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .border(1.dp, if (waiting) Waiting else MaterialTheme.colorScheme.surfaceContainerHigh, shape)
            .combinedClickable(onLongClickLabel = "Session actions", onLongClick = onLongPress, onClick = onOpen)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ActivityDot(session.activity)
            Text(
                session.title,
                Modifier.weight(1f),
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(ago(session.lastActiveAt), style = MaterialTheme.typography.bodySmall)
        }
        Text(
            "${session.campaignName} · ${session.hostId}",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall,
        )
        (session.notification?.message ?: session.lastReport?.summary)?.let {
            Text(it, maxLines = 3, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun ActivityDot(activity: String?) {
    val color = when (activity) {
        "waiting" -> Waiting
        "working", "starting" -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Box(Modifier.size(8.dp).clip(CircleShape).background(color).semantics { contentDescription = activity.orEmpty() })
}

private fun ago(iso: String): String {
    val age = runCatching { Duration.between(Instant.parse(iso), Instant.now()) }.getOrNull() ?: return ""
    return when {
        age.toMinutes() < 1 -> "now"
        age.toHours() < 1 -> "${age.toMinutes()}m"
        age.toDays() < 1 -> "${age.toHours()}h"
        else -> "${age.toDays()}d"
    }
}

@Composable
private fun SessionScreen(model: MainViewModel, client: DaemonClient, id: Int) {
    val session = model.sessions?.find { it.id == id }
    val stream = remember(client, id) { TerminalStream(client, id) }
    val context = LocalContext.current
    val terminal = remember(stream) {
        TerminalWebView(context, onInput = stream::input, onResize = stream::resize, onLost = stream::replay)
            .also { stream.onOutput = it::write }
    }
    val scope = rememberCoroutineScope()

    BackHandler { model.openSessionId = null }
    LifecycleStartEffect(stream) {
        stream.start()
        onStopOrDispose { stream.stop() }
    }
    DisposableEffect(terminal) { onDispose { terminal.destroy() } }

    val notificationId = session?.notification?.id
    LaunchedEffect(notificationId) {
        if (notificationId == null) return@LaunchedEffect
        delay(AUTO_ACK_DWELL_MS)
        model.acknowledge(notificationId)
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(end = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TextButton({ model.openSessionId = null }, Modifier.semantics { contentDescription = "Back to sessions" }) {
                Text("←")
            }
            ActivityDot(session?.activity)
            Text(session?.title ?: "Session #$id", Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                when {
                    stream.ended -> "Ended"
                    !stream.connected -> "Connecting…"
                    else -> session?.hostId.orEmpty()
                },
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (terminal.failed) {
            Text(
                "The terminal keeps crashing. Updating Android System WebView may help.",
                Modifier.weight(1f).padding(16.dp),
                color = MaterialTheme.colorScheme.error,
            )
        } else {
            AndroidView({ terminal }, Modifier.weight(1f).fillMaxWidth())
        }
        Keys(stream, terminal)
        Prompt(enabled = stream.connected && terminal.ready) { text ->
            terminal.paste(text)
            scope.launch {
                delay(ENTER_DELAY_MS)
                stream.input("\r")
            }
        }
    }
}

private class Key(val label: String, val name: String = label, val press: (TerminalStream, TerminalWebView) -> Unit)

private fun raw(label: String, data: String, name: String = label) = Key(label, name) { stream, _ -> stream.input(data) }

private fun arrow(label: String, direction: Char, name: String) = Key(label, name) { _, view -> view.arrow(direction) }

private val KEY_ROWS = listOf(
    listOf(
        raw("Esc", "\u001b", "Escape"),
        raw("1", "1"),
        raw("2", "2"),
        raw("3", "3"),
        arrow("↑", 'A', "Up"),
        arrow("↓", 'B', "Down"),
    ),
    listOf(
        raw("⏎", "\r", "Enter"),
        arrow("←", 'D', "Left"),
        arrow("→", 'C', "Right"),
        raw("Tab", "\t"),
        raw("⇧Tab", "\u001b[Z", "Shift Tab"),
        raw("^C", "\u0003", "Control C"),
    ),
)

@Composable
private fun Keys(stream: TerminalStream, terminal: TerminalWebView) {
    Column(Modifier.padding(horizontal = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (row in KEY_ROWS) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                for (key in row) {
                    Box(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(6.dp))
                            .background(MaterialTheme.colorScheme.secondaryContainer)
                            .clickable(enabled = stream.connected) { key.press(stream, terminal) }
                            .semantics { contentDescription = key.name }
                            .padding(vertical = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) { Text(key.label, maxLines = 1, style = MaterialTheme.typography.labelLarge) }
                }
            }
        }
    }
}

@Composable
private fun Prompt(enabled: Boolean, onSend: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    Row(Modifier.padding(6.dp), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        OutlinedTextField(
            text,
            { text = it },
            Modifier.weight(1f),
            placeholder = { Text("Message this session") },
            maxLines = 5,
        )
        Button(
            onClick = {
                onSend(text)
                text = ""
            },
            enabled = enabled && text.isNotBlank(),
        ) { Text("Send") }
    }
}
