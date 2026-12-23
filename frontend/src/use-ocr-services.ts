import { useEffect, useState } from "react";
import { chosenOcrService, ocrServiceChoice, type DesktopOcrEngineChoice, type OcrServiceView } from "@academiccloud/compute-contracts";
import { desktopSettingsChanged, useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";
import type { OcrServicesApi } from "./ocr-services-api.ts";

export interface OcrServicesConnection { api: OcrServicesApi; accountId: string }

const preference = (accountId: string | undefined) => `ocr-engine:${accountId ?? ""}`;
export const usualOcrEngine = (value: string): DesktopOcrEngineChoice => chosenOcrService(value) ? value as DesktopOcrEngineChoice : "auto";
export function useUsualOcrEngine(accountId: string | undefined): [DesktopOcrEngineChoice, (engine: DesktopOcrEngineChoice) => void] {
  const value = useDesktopPreference(preference(accountId), "auto");
  return [usualOcrEngine(value), engine => writeDesktopPreference(preference(accountId), engine)];
}

/** The services that can read a page now. Null until the first answer. A service added in the settings window appears at once. */
export function useOcrServices(connection: OcrServicesConnection | undefined, visible: boolean): OcrServiceView[] | null {
  const api = connection?.api;
  const [services, setServices] = useState<OcrServiceView[] | null>(null);
  useEffect(() => {
    if (!api) { setServices([]); return; }
    if (!visible) return;
    let request = new AbortController();
    const load = () => {
      request.abort();
      request = new AbortController();
      const { signal } = request;
      void api.list(signal).then(value => { if (!signal.aborted) setServices(value.services.filter(service => service.ready)); },
        () => { if (!signal.aborted) setServices(current => current ?? []); });
    };
    const changed = (event: StorageEvent) => { if (event.key === desktopSettingsChanged) load(); };
    load();
    window.addEventListener("storage", changed);
    return () => { request.abort(); window.removeEventListener("storage", changed); };
  }, [api, visible]);
  return services;
}

/** The service that a choice names, or undefined for recognition on this computer and for a service that no longer exists. */
export const ocrServiceOf = (engine: DesktopOcrEngineChoice, services: OcrServiceView[] | null) =>
  services?.find(service => ocrServiceChoice(service.id) === engine);
