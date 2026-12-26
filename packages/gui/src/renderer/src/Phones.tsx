import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";
import qrcode from "qrcode-generator";
import type { Device, Pairing } from "../../shared/types.js";

const POLL_DEVICES = 3000;
const QR_QUIET_ZONE = 4;

function QrCode({ text }: { text: string }) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const size = count + QR_QUIET_ZONE * 2;
  let path = "";
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) path += `M${col + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h1v1h-1z`;
    }
  }
  return (
    <svg className="phone-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Pairing QR code">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" shapeRendering="crispEdges" />
    </svg>
  );
}

export function Phones() {
  const [devices, setDevices] = useState<Device[]>([]);
  // `known` is who was paired when the code appeared, to notice the newcomer.
  const [pairing, setPairing] = useState<(Pairing & { known: number[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = async () => {
    const res = await window.api.listDevices();
    if (res.ok) setDevices(res.result);
  };

  useEffect(() => {
    void reload();
    const id = setInterval(() => void reload(), POLL_DEVICES);
    return () => clearInterval(id);
  }, []);

  const expired = pairing !== null && Date.now() > Date.parse(pairing.expiresAt);
  const paired = pairing !== null && devices.some((d) => !pairing.known.includes(d.id));
  useEffect(() => {
    if (expired || paired) setPairing(null);
  }, [expired, paired]);

  const pair = async () => {
    const res = await window.api.startPairing();
    setError(res.ok ? null : res.error);
    if (res.ok) setPairing({ ...res.result, known: devices.map((d) => d.id) });
  };

  const revoke = async (device: Device) => {
    if (!window.confirm(`Revoke ${device.name}? It is disconnected at once and has to be paired again.`)) return;
    const res = await window.api.revokeDevice(device.id);
    setError(res.ok ? null : res.error);
    await reload();
  };

  return (
    <div className="fleet-host">
      <div className="fleet-host-header">
        <span className="fleet-host-name">Phones</span>
      </div>
      {devices.length > 0 && (
        <ul className="fleet-rows">
          {devices.map((d) => (
            <li key={d.id} className="fleet-row">
              <div className="fleet-row-main">
                <span className="fleet-row-name">{d.name}</span>
              </div>
              <div className="fleet-row-sub">
                {d.lastSeenAt ? `last seen ${new Date(d.lastSeenAt).toLocaleString()}` : "never connected"}
              </div>
              <div className="fleet-row-actions">
                <button onClick={() => void revoke(d)}>Revoke</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {pairing ? (
        <>
          <QrCode text={pairing.uri} />
          <p className="empty-hint">
            Scan this in the Besiege app, with Tailscale connected on the phone. It works once, until{" "}
            {new Date(pairing.expiresAt).toLocaleTimeString()}.
          </p>
          <div className="fleet-row-actions">
            <button onClick={() => void navigator.clipboard.writeText(pairing.uri).catch(() => {})}>Copy link</button>
            <button onClick={() => setPairing(null)}>Hide</button>
          </div>
        </>
      ) : (
        <button className="fleet-add-button" onClick={() => void pair()}>
          <Smartphone size={12} /> Pair a phone
        </button>
      )}
      {error && <p className="status status-down">{error}</p>}
    </div>
  );
}
