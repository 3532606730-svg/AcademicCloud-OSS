import { useEffect, useState } from "react";
import { LOCAL_OCR_BOOK_FEATURE } from "@academiccloud/compute-contracts";
import { preferredOcrDevice } from "./desktop-preference-state.ts";
import type { LocalOcrApi, LocalOcrDevice, CloudOcrEngineOption } from "./local-ocr-api.ts";

type Inventory = { api: LocalOcrApi; accountId: string; devices: LocalOcrDevice[]; clouds: CloudOcrEngineOption[]; failed: boolean };

export function useReaderOcrEngines(api: LocalOcrApi, accountId: string, visible: boolean, book: boolean) {
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [revision, setRevision] = useState(0);
  const [choice, setChoice] = useState<{ accountId: string; id: string } | null>(null);
  useEffect(() => {
    setInventory(null);
    if (!visible) return;
    let pending: AbortController | undefined;
    let timer: number | undefined;
    const stop = () => {
      pending?.abort();
      pending = undefined;
      window.clearTimeout(timer);
    };
    const read = async () => {
      const request = new AbortController();
      pending = request;
      try {
        const [devices, clouds] = await Promise.all([
          api.devices(request.signal),
          api.cloudEngines?.(request.signal).catch(() => []) ?? [],
        ]);
        if (!request.signal.aborted) setInventory({ api, accountId, devices, clouds, failed: false });
      } catch {
        if (!request.signal.aborted) setInventory({ api, accountId, devices: [], clouds: [], failed: true });
      } finally {
        if (!request.signal.aborted) timer = window.setTimeout(read, 10_000);
      }
    };
    const onVisibility = () => {
      stop();
      if (document.visibilityState === "hidden") setInventory(null);
      else void read();
    };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onVisibility);
    };
  }, [api, accountId, visible, revision]);
  const current = visible && inventory?.api === api && inventory.accountId === accountId ? inventory : null;
  const devices = current?.devices ?? [];
  const cloudEngines = current?.clouds ?? [];
  const manual = choice?.accountId === accountId ? choice.id : undefined;
  const selected = manual ?? preferredOcrDevice(accountId);
  const eligible = devices.filter(device => !device.revokedAt && (!book || Date.parse(device.tokenExpiresAt) > Date.now()));
  const online = eligible.filter(device => device.online);
  const selectable = book && !manual ? online : eligible;
  const deviceId = selectable.some(device => device.id === selected) || cloudEngines.some(cloud => cloud.deviceId === selected)
    ? selected
    : ((book ? online.find(device => device.transportFeatures?.includes(LOCAL_OCR_BOOK_FEATURE))?.id : undefined)
      ?? online[0]?.id ?? cloudEngines[0]?.deviceId ?? (book ? "" : eligible[0]?.id) ?? "");
  return { devices, cloudEngines, deviceId, ready: current !== null, failed: current?.failed === true,
    setDeviceId: (id: string) => setChoice({ accountId, id }), refresh: () => setRevision(value => value + 1) };
}
