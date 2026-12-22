import { useEffect, useMemo, useRef, useState } from "react";
import { Castle as CampaignIcon, GitPullRequest, Search, SquareTerminal } from "lucide-react";
import type { Activity, Campaign, PrGridRow, SessionOverview } from "../../shared/types.js";
import { sessionTitle } from "./sessions.js";
import { ActivityDot } from "./ui.js";

const MAX_RESULTS = 40;

interface Item {
  key: string;
  kind: "session" | "campaign" | "pr";
  label: string;
  detail: string;
  activity?: Activity;
  run: () => void;
}

const ICON = { session: SquareTerminal, campaign: CampaignIcon, pr: GitPullRequest };

// Ctrl+Shift+P works everywhere. Ctrl+K does too, except inside a terminal or
// the editor, where it is kill-line and a chord prefix respectively.
export function usePaletteShortcut(onToggle: () => void) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey) return;
      const key = e.key.toLowerCase();
      const inTextSurface =
        e.target instanceof Element && e.target.closest(".terminal-host, .pane-editor-monaco") !== null;
      const matches =
        ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "p") ||
        (!e.shiftKey && key === "k" && (e.metaKey || (e.ctrlKey && !inTextSurface)));
      if (!matches) return;
      e.preventDefault();
      e.stopPropagation();
      onToggle();
    };
    // Capture: xterm would otherwise forward the keystroke to the pty first.
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [onToggle]);
}

function score(item: Item, terms: string[]): number {
  const label = item.label.toLowerCase();
  const detail = item.detail.toLowerCase();
  let total = 0;
  for (const t of terms) {
    if (label.startsWith(t)) total += 3;
    else if (label.includes(t)) total += 2;
    else if (detail.includes(t)) total += 1;
    else return 0;
  }
  return total;
}

export function CommandPalette({
  campaigns,
  sessions,
  titles,
  onClose,
  onSelectCampaign,
  onJump,
}: {
  campaigns: Campaign[];
  sessions: SessionOverview[];
  titles: Record<number, string>;
  onClose: () => void;
  onSelectCampaign: (id: number) => void;
  onJump: (campaignId: number, terminalId: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [prs, setPrs] = useState<{ campaign: string; pr: PrGridRow }[]>([]);
  const listRef = useRef<HTMLUListElement>(null);
  const [previousFocus] = useState(() => document.activeElement);

  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      campaigns.map(async (c) => {
        const res = await window.api.listCampaignPrs(c.id, false);
        return res.ok ? res.result.map((pr) => ({ campaign: c.name, pr })) : [];
      }),
    ).then((lists) => {
      if (!cancelled) setPrs(lists.flat().filter(({ pr }) => pr.githubPrNumber !== null));
    });
    return () => {
      cancelled = true;
    };
    // Loaded once per opening; a poll replacing `campaigns` shouldn't refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const results = useMemo(() => {
    const sessionItems = [...sessions]
      .sort((a, b) => Number(b.activity === "waiting") - Number(a.activity === "waiting"))
      .map(
        (s): Item => ({
          key: `s${s.id}`,
          kind: "session",
          label: sessionTitle(s, titles),
          detail: `${s.campaignName} · ${s.hostId}`,
          activity: s.activity,
          run: () => onJump(s.campaignId, s.id),
        }),
      );
    const campaignItems = campaigns.map(
      (c): Item => ({
        key: `c${c.id}`,
        kind: "campaign",
        label: c.name,
        detail: c.description ?? "",
        run: () => onSelectCampaign(c.id),
      }),
    );
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [...sessionItems, ...campaignItems].slice(0, MAX_RESULTS);

    const prItems = prs.map(
      ({ campaign, pr }): Item => ({
        key: `p${pr.id}`,
        kind: "pr",
        label: `${pr.repoName.split("/").pop()} #${pr.githubPrNumber}`,
        detail: [pr.branchName, pr.lifecycle, campaign].filter(Boolean).join(" · "),
        run: () => void window.api.openExternal(`https://github.com/${pr.repoName}/pull/${pr.githubPrNumber}`),
      }),
    );
    return [...sessionItems, ...campaignItems, ...prItems]
      .map((item) => ({ item, score: score(item, terms) }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RESULTS)
      .map((r) => r.item);
  }, [query, sessions, campaigns, prs, titles, onJump, onSelectCampaign]);

  const selected = Math.min(index, results.length - 1);

  useEffect(() => {
    listRef.current?.children[selected]?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const cancel = () => {
    onClose();
    if (previousFocus instanceof HTMLElement) previousFocus.focus();
  };

  // Focus deliberately isn't restored here: after a jump, typing must not
  // land in the terminal the operator just left.
  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setIndex(results.length === 0 ? 0 : (selected + 1) % results.length);
    else if (e.key === "ArrowUp") setIndex(results.length === 0 ? 0 : (selected - 1 + results.length) % results.length);
    else if (e.key === "Enter" && !e.nativeEvent.isComposing) choose(results[selected]);
    else if (e.key === "Escape") cancel();
    else if (e.key !== "Tab") return;
    e.preventDefault();
  };

  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="palette-search">
          <Search size={16} />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={results[selected] ? `palette-${results[selected].key}` : undefined}
            aria-label="Search sessions, campaigns and PRs"
            placeholder="Jump to a session, campaign or PR…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="palette-results" id="palette-results" role="listbox" ref={listRef}>
          {results.map((item, i) => {
            const Icon = ICON[item.kind];
            return (
              <li
                key={item.key}
                id={`palette-${item.key}`}
                role="option"
                aria-selected={i === selected}
                className={i === selected ? "selected" : ""}
                onMouseMove={() => setIndex(i)}
                onClick={() => choose(item)}
              >
                <Icon size={15} />
                <span className="palette-label">{item.label}</span>
                <span className="palette-detail">{item.detail}</span>
                <ActivityDot activity={item.activity} />
              </li>
            );
          })}
        </ul>
        {results.length === 0 && <p className="palette-empty">{query.trim() ? "No matches." : "Nothing here yet."}</p>}
      </div>
    </div>
  );
}
