import type { LocalResearchCapabilities, LocalResearchOutcome, LocalResearchRequest } from "@academiccloud/compute-contracts/local-research";

export class DesktopLocalResearch {
  constructor(options?: { spawnWorker?: (script: string) => unknown; timeoutMs?: number });
  capabilities(): Promise<LocalResearchCapabilities>;
  execute(request: LocalResearchRequest | unknown, options?: { signal?: AbortSignal }): Promise<LocalResearchOutcome>;
  close(): void;
}
