// Antigravity (agy) PreInvocation hook entrypoint — agy's closest analog to
// Claude Code's SessionStart, injecting via injectSteps/ephemeralMessage.
// Despite the name, an ephemeralMessage persists in the conversation, while
// PreInvocation fires before every model call and invocationNum restarts at 0
// each user turn. So the transcript, not invocationNum, decides whether the
// rules still need injecting.
// Fails open: any error here must never block a turn from proceeding.
import { readFile } from "node:fs/promises";
import { getJson, postJson, readStdin } from "./client.js";

interface AgyPreInvocationInput {
  invocationNum?: number;
  workspacePaths?: string[];
  transcriptPath?: string;
}

interface AgyTranscriptStep {
  source?: string;
  type?: string;
  content?: string;
}

// A CHECKPOINT step is agy's compaction marker: anything before it has been
// summarized away, so rules injected earlier no longer count.
async function isAlreadyInjected(input: AgyPreInvocationInput, context: string): Promise<boolean> {
  let transcript: string;
  try {
    if (!input.transcriptPath) throw new Error("no transcript path");
    transcript = await readFile(input.transcriptPath, "utf8");
  } catch {
    return (input.invocationNum ?? 0) > 0;
  }

  let injected = false;
  for (const line of transcript.split("\n")) {
    let step: AgyTranscriptStep;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step.type === "CHECKPOINT") injected = false;
    else if (step.source === "SYSTEM_SDK" && step.content?.includes(context)) injected = true;
  }
  return injected;
}

async function main() {
  const raw = await readStdin();

  // Same proof-of-wiring signal as session-start.ts, see hook-health.ts.
  const besiegeSessionId = process.env.BESIEGE_SESSION_ID;
  if (besiegeSessionId) {
    postJson(`/terminal-sessions/by-agent-session/${encodeURIComponent(besiegeSessionId)}/hook-confirm`, {}).catch(
      () => {},
    );
  }

  let input: AgyPreInvocationInput;
  try {
    input = JSON.parse(raw);
  } catch {
    console.log("{}");
    return;
  }

  const cwd = input.workspacePaths?.[0];
  if (!cwd) {
    console.log("{}");
    return;
  }

  try {
    const besiegeSession = besiegeSessionId ? "1" : "0";
    const { context } = await getJson<{ context: string }>(
      `/config/resolve?cwd=${encodeURIComponent(cwd)}&besiegeSession=${besiegeSession}`,
    );
    if (!context || (await isAlreadyInjected(input, context))) {
      console.log("{}");
      return;
    }
    console.log(JSON.stringify({ injectSteps: [{ ephemeralMessage: context }] }));
  } catch {
    // Daemon unreachable — fail open rather than block the turn.
    console.log("{}");
  }
}

main();
