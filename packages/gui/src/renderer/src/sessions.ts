import { useEffect, useMemo, useState } from "react";
import type { Activity, SessionOverview, TerminalSession } from "../../shared/types.js";

const POLL_OVERVIEW = 3000;

export function useSessionOverview(): SessionOverview[] {
  const [sessions, setSessions] = useState<SessionOverview[]>([]);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const res = await window.api.listAllSessions();
      // On failure show nothing rather than a last-known state: a dot that
      // still pulses after the daemon died is worse than no dot.
      if (!cancelled) setSessions(res.ok ? res.result : []);
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_OVERVIEW);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return sessions;
}

export function useActivityById(sessions: SessionOverview[]): Record<number, Activity> {
  return useMemo(() => Object.fromEntries(sessions.map((s) => [s.id, s.activity])), [sessions]);
}

const URGENCY: Activity[] = ["waiting", "working", "starting", "idle"];

// What a tab or campaign holding several sessions should show.
export function mostUrgent(activities: (Activity | undefined)[]): Activity | undefined {
  return URGENCY.find((a) => activities.includes(a));
}

export function sessionTitle(
  session: Pick<TerminalSession, "id" | "label" | "agentAdapterName">,
  titles: Record<number, string>,
): string {
  return titles[session.id] ?? session.label ?? session.agentAdapterName ?? `Terminal #${session.id}`;
}
