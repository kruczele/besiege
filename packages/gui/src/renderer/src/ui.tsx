import type { ReactNode } from "react";
import type { Activity } from "../../shared/types.js";

const ACTIVITY_LABEL: Record<Activity, string> = {
  starting: "Starting",
  working: "Working",
  waiting: "Waiting for you",
  idle: "Idle",
  unknown: "Activity unknown",
  exited: "Exited",
};

export function ActivityDot({ activity }: { activity: Activity | undefined }) {
  if (activity === undefined) return null;
  const label = ACTIVITY_LABEL[activity];
  return <span className={`activity-dot activity-${activity}`} role="img" aria-label={label} title={label} />;
}

// Children stay mounted while closed so the height can animate both ways;
// `inert` keeps them out of the tab order meanwhile.
export function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={`collapse ${open ? "open" : ""}`}>
      <div className="collapse-inner" inert={!open}>
        {children}
      </div>
    </div>
  );
}

// `icon` is an emoji, up to two characters, or an image as a data URL.
export function CampaignIcon({ icon }: { icon: string }) {
  return icon.startsWith("data:") ? (
    <img className="campaign-icon" src={icon} alt="" />
  ) : (
    <span className="campaign-icon">{icon}</span>
  );
}

function Castle() {
  return (
    <svg className="castle" viewBox="0 0 160 96" fill="none" aria-hidden="true">
      <path className="castle-ground" d="M8 88h144M22 93h40M96 93h34" />
      <path d="M30 88V42h-4V30h6v5h5v-5h6v5h5v-5h6v12h-4v46" />
      <path d="M110 88V42h-4V30h6v5h5v-5h6v5h5v-5h6v12h-4v46" />
      <path d="M50 56h6v-6h7v6h6v-6h7v6h8v-6h7v6h6v-6h7v6h6" />
      <path d="M69 88V76a11 11 0 0 1 22 0v12M76 88V67M84 88V67M69 78h22" />
      <path d="M40 54v8M120 54v8" />
      <path d="M40 30V12" />
      <path className="castle-flag" d="M40 12l15 4.5L40 21z" />
    </svg>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <Castle />
      <p className="empty-state-title">{title}</p>
      {children && <p className="empty-state-hint">{children}</p>}
    </div>
  );
}
