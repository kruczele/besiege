import type { Activity, FleetHost, FleetOverview } from "../../shared/types.js";

const WIDTH = 340;
const HEIGHT = 250;
const CENTER = { x: WIDTH / 2, y: HEIGHT / 2 - 6 };
const MAX_AGENT_DOTS = 10;

interface Placed {
  host: FleetHost;
  x: number;
  y: number;
  r: number;
}

function place(fleet: FleetOverview): { center: Placed | null; around: Placed[] } {
  const center = fleet.hosts.find((h) => h.hostId === fleet.controlPlane);
  const others = fleet.hosts.filter((h) => h !== center);
  const r = others.length > 6 ? 13 : 18;
  return {
    center: center ? { host: center, ...CENTER, r: 26 } : null,
    around: others.map((host, i) => {
      const angle = -Math.PI / 2 + Math.PI / 5 + (i * 2 * Math.PI) / others.length;
      return { host, r, x: CENTER.x + 122 * Math.cos(angle), y: CENTER.y + 82 * Math.sin(angle) };
    }),
  };
}

const shorten = (name: string) => (name.length > 16 ? `${name.slice(0, 15)}…` : name);

// The host cards below carry the same information in accessible form, so the
// drawing itself is a single labelled image.
export function FleetMap({
  fleet,
  activityById,
  onJump,
}: {
  fleet: FleetOverview;
  activityById: Record<number, Activity>;
  onJump: (campaignId: number, terminalId: number) => void;
}) {
  const { center, around } = place(fleet);
  const isWorking = (h: FleetHost) => h.agents.some((a) => activityById[a.sessionId] === "working");

  const node = ({ host, x, y, r }: Placed, isCenter: boolean) => (
    <g
      key={host.hostId}
      className={`fleet-map-host fleet-map-${host.status} ${isCenter ? "fleet-map-control" : ""}`}
      transform={`translate(${x} ${y})`}
    >
      <circle className="fleet-map-node" r={r} />
      {isCenter ? (
        <path className="fleet-map-glyph" d="M-10 9V-6l5 4 5-6 5 6 5-4V9z" />
      ) : (
        <path className="fleet-map-glyph" d="M-6-4l4 4-4 4M1 5h6" />
      )}
      <text y={r + 21}>
        {shorten(host.hostId)}
        <title>{`${host.hostId} — ${host.status}`}</title>
      </text>
      {host.agents.slice(0, MAX_AGENT_DOTS).map((a, i, shown) => {
        const angle = -Math.PI / 2 + (i - (shown.length - 1) / 2) * 0.5;
        return (
          <circle
            key={a.sessionId}
            className={`fleet-map-agent fleet-map-agent-${activityById[a.sessionId] ?? "unknown"}`}
            cx={(r + 9) * Math.cos(angle)}
            cy={(r + 9) * Math.sin(angle)}
            r={4}
            onClick={() => onJump(a.campaignId, a.sessionId)}
          >
            <title>{`${a.label ?? a.adapter} — ${activityById[a.sessionId] ?? "unknown"}`}</title>
          </circle>
        );
      })}
    </g>
  );

  return (
    <svg
      className="fleet-map"
      viewBox={around.length > 0 ? `0 0 ${WIDTH} ${HEIGHT}` : `0 40 ${WIDTH} 160`}
      role="img"
      aria-label={`Fleet map: ${fleet.hosts.length} machine${fleet.hosts.length === 1 ? "" : "s"}`}
    >
      <defs>
        <radialGradient id="fleet-map-glow">
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0.28" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx={CENTER.x} cy={CENTER.y} r={around.length > 0 ? 96 : 78} fill="url(#fleet-map-glow)" />
      {around.length > 0 && <ellipse className="fleet-map-orbit" cx={CENTER.x} cy={CENTER.y} rx={122} ry={82} />}
      {around.map(({ host, x, y }) => (
        <line
          key={host.hostId}
          className={`fleet-map-link fleet-map-${host.status} ${isWorking(host) ? "working" : ""}`}
          x1={CENTER.x}
          y1={CENTER.y}
          x2={x}
          y2={y}
        />
      ))}
      {around.map((p) => node(p, false))}
      {center && node(center, true)}
    </svg>
  );
}
