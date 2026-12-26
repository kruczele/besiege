package ai.besiege.android

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.io.IOException
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException

private const val SHELL = "Shell"
private const val AUTO = "Auto"

@Composable
fun NewSessionScreen(model: MainViewModel, client: DaemonClient) {
    var choices by remember { mutableStateOf<LaunchChoices?>(null) }
    var campaignId by rememberSaveable { mutableStateOf<Int?>(null) }
    var agent by rememberSaveable { mutableStateOf<String?>(null) }
    var host by rememberSaveable { mutableStateOf(AUTO) }
    var yolo by rememberSaveable { mutableStateOf(false) }
    var launching by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun attempt(action: suspend () -> Unit) {
        problem = null
        try {
            action()
        } catch (e: RevokedException) {
            model.unpair(e.message)
        } catch (e: RefusedException) {
            problem = e.message
        } catch (_: IOException) {
            problem = "Can't reach Besiege"
        } catch (_: SerializationException) {
            problem = "Besiege answered something this version of the app doesn't understand"
        }
    }

    BackHandler { model.starting = false }
    LaunchedEffect(client) {
        attempt {
            choices = client.launchChoices().also {
                campaignId = campaignId ?: it.campaigns.singleOrNull()?.id
                agent = agent ?: it.agents.firstOrNull()?.name ?: SHELL
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton({ model.starting = false }, Modifier.semantics { contentDescription = "Back to sessions" }) {
                Text("←")
            }
            Text("New session", style = MaterialTheme.typography.titleLarge)
        }
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val loaded = choices
            if (loaded == null) {
                if (problem == null) Text("Loading…")
            } else {
                if (loaded.campaigns.isEmpty()) {
                    Text("No campaign has a default directory. Set one in Besiege on your computer first.")
                }
                Choice("Campaign", loaded.campaigns.map { it.name }, loaded.campaigns.find { it.id == campaignId }?.name) { name ->
                    campaignId = loaded.campaigns.first { it.name == name }.id
                }
                Choice("Agent", loaded.agents.map { it.name } + SHELL, agent) { agent = it }
                if (loaded.hosts.size > 1) Choice("Machine", listOf(AUTO) + loaded.hosts, host) { host = it }
                if (loaded.agents.find { it.name == agent }?.yoloFlag != null) {
                    Row(
                        Modifier.toggleable(yolo, role = Role.Switch) { yolo = it },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("YOLO", style = MaterialTheme.typography.titleSmall)
                            Text(
                                "The agent never asks for permission",
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        Switch(yolo, onCheckedChange = null)
                    }
                }
            }
            problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
        Button(
            onClick = {
                launching = true
                scope.launch {
                    attempt {
                        model.openSessionId = client.startSession(
                            campaignId = campaignId!!,
                            agent = agent.takeIf { it != SHELL },
                            host = host.takeIf { it != AUTO },
                            yolo = yolo && choices?.agents?.find { it.name == agent }?.yoloFlag != null,
                        )
                        model.starting = false
                    }
                    launching = false
                }
            },
            Modifier.fillMaxWidth().padding(16.dp),
            enabled = campaignId != null && agent != null && !launching,
        ) { Text(if (launching) "Starting…" else "Start") }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Choice(title: String, options: List<String>, selected: String?, onSelect: (String) -> Unit) {
    Column {
        Text(title, style = MaterialTheme.typography.titleSmall)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (option in options) FilterChip(option == selected, { onSelect(option) }, { Text(option) })
        }
    }
}
