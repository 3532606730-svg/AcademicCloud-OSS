import {ACTIVE_LIBRARY_HOLDINGS} from "../persistence/sqlite/library-holdings.js";
import { DOCUMENT_SOURCE_IDENTITIES } from "../persistence/sqlite/document-source-identity.js";

export const READABLE_LIBRARY_SOURCES = `
  SELECT m.account_id, libraries.id AS library_id, s.file_id, s.source_id, s.legacy_version_id
  ${ACTIVE_LIBRARY_HOLDINGS}
  JOIN (${DOCUMENT_SOURCE_IDENTITIES}) s ON s.file_id = files.id AND s.owner_domain_id = libraries.owner_domain_id
  JOIN library_memberships m ON m.library_id = libraries.id
  JOIN accounts a ON a.id = m.account_id AND a.state = 'active' AND a.archived_at IS NULL`;

const projectHoldings = (sources: string) => `
  SELECT ps.id, ps.project_id, ps.account_id, src.library_id, src.file_id, src.source_id, src.legacy_version_id
  FROM research_project_sources ps
  JOIN research_projects p ON p.id=ps.project_id AND p.account_id=ps.account_id AND p.archived_at IS NULL AND p.status<>'archived'
  JOIN (${sources}) src ON src.account_id=ps.account_id AND src.library_id=ps.library_id AND src.file_id=ps.file_id
    AND ps.source_id IN (src.source_id,src.legacy_version_id)
  WHERE ps.archived_at IS NULL AND ps.kind='library_holding'`;
export const CURRENT_PROJECT_HOLDINGS = projectHoldings(READABLE_LIBRARY_SOURCES);

export const READABLE_TRANSCRIPTION_SOURCES = `
  SELECT account_id, library_id, file_id, source_id, legacy_version_id FROM (${READABLE_LIBRARY_SOURCES})
  UNION ALL
  SELECT a.id AS account_id, NULL AS library_id, s.file_id, s.source_id, s.legacy_version_id
  FROM (${DOCUMENT_SOURCE_IDENTITIES}) s
  JOIN accounts a ON s.owner_domain_id = 'account:' || a.id AND a.state = 'active' AND a.archived_at IS NULL`;

/** A device keeps no Library membership. Its host proves the exact originals for each request. */
export const DEVICE_TRANSCRIPTION_SOURCES = "SELECT account_id, library_id, file_id, source_id, NULL AS legacy_version_id FROM device_transcription_sources";
export const DEVICE_PROJECT_HOLDINGS = projectHoldings(DEVICE_TRANSCRIPTION_SOURCES);

/** Callers must apply readableBinding to the corresponding document. */
export function boundSourceTitle(deviceOnly: boolean, row: "t" | "m" = "t"): string {
  const title = deviceOnly
    ? `(SELECT title FROM device_transcription_sources WHERE account_id=${row}.account_id AND library_id IS ${row}.library_id AND file_id=${row}.file_id AND source_id=${row}.source_id LIMIT 1)`
    : `(SELECT display_name FROM files WHERE id=${row}.file_id)`;
  return `CASE WHEN ${row}.file_id IS NOT NULL THEN ${title} END AS ${row === "m" ? "mapping_title" : "source_title"}`;
}

/** SQL aliases are fixed by callers. A standalone translation or fileless card has no document binding. */
export function readableBinding(binding: "b" | "t" | "e", account: "h.account_id" | "t.account_id" | "e.account_id",
  kind: "document" | "transcription" | "device_transcription" | "evidence_card" | "history"): string {
  const sources = kind === "transcription" ? READABLE_TRANSCRIPTION_SOURCES : READABLE_LIBRARY_SOURCES;
  const evidence = kind === "history" || kind === "evidence_card";
  const cardCondition = kind === "history" ? "h.entity_type = 'evidence_card' AND " : "";
  const legacy = evidence ? `OR (${cardCondition}s.legacy_version_id = ${binding}.source_id)` : "";
  const privateFile = evidence ? `OR (${cardCondition}${binding}.library_id IS NULL AND EXISTS (
    SELECT 1 FROM (${DOCUMENT_SOURCE_IDENTITIES}) s
    WHERE s.file_id = ${binding}.file_id AND s.owner_domain_id = 'account:' || ${account}
      AND (s.source_id = ${binding}.source_id ${legacy})
  ))` : "";
  // A device reads its few proven originals once for the whole statement, not once for each record.
  const readable = kind === "device_transcription"
    ? `(${account}, COALESCE(${binding}.library_id, ''), ${binding}.file_id, ${binding}.source_id) IN (
      SELECT account_id, COALESCE(library_id, ''), file_id, source_id FROM device_transcription_sources)`
    : `EXISTS (SELECT 1 FROM (${sources}) s WHERE s.account_id = ${account}
      AND s.library_id IS ${binding}.library_id AND s.file_id = ${binding}.file_id AND (s.source_id = ${binding}.source_id ${legacy}))`;
  return `(${binding}.project_id IS NULL OR EXISTS (
    SELECT 1 FROM research_projects p WHERE p.id = ${binding}.project_id AND p.account_id = ${account}
      AND p.archived_at IS NULL AND p.status <> 'archived'
  )) AND (
    (${binding}.library_id IS NULL AND ${binding}.file_id IS NULL AND ${binding}.source_id IS NULL)
    OR ${readable}
    ${privateFile}
  )`;
}

/** Attached evidence follows both its exact original and its active association with the project. */
const projectEvidence = (binding: "evidence_card" | "device_transcription", live: string) => `${readableBinding("e", "e.account_id", binding)}
         AND (e.project_source_id IS NULL OR EXISTS (
           SELECT 1 FROM research_project_sources ps WHERE ps.id = e.project_source_id AND ps.account_id = e.account_id
             AND ps.project_id = e.project_id AND ps.archived_at IS NULL AND (
               ps.kind = 'fileless_bibliography' OR (ps.library_id = e.library_id AND ps.file_id = e.file_id AND ${live}))))`;
export const READABLE_PROJECT_EVIDENCE = projectEvidence("evidence_card", `EXISTS (
                 SELECT 1 FROM (${READABLE_LIBRARY_SOURCES}) live WHERE live.account_id = e.account_id
                   AND live.library_id = ps.library_id AND live.file_id = ps.file_id
                   AND ps.source_id IN (live.source_id, live.legacy_version_id))`);
export const DEVICE_PROJECT_EVIDENCE = projectEvidence("device_transcription", "ps.source_id = e.source_id");
