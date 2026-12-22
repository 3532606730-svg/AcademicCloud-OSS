import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";

/** Only exact, active bindings may be sent to the host or matched against its grants.
 * ends(project,kind,id) is either a single endpoint or the endpoints of the selected links. */
const bindings = `
  SELECT s.file_id resourceId,s.source_id sourceId,s.library_id libraryId,1 holdingOnly
  FROM ends JOIN research_project_sources s ON ends.kind='holding' AND ends.id=s.file_id AND ends.project=s.project_id
  WHERE s.account_id=@account AND s.archived_at IS NULL AND s.kind='library_holding'
  UNION ALL
  SELECT s.file_id,s.source_id,s.library_id,0
  FROM ends JOIN personal_page_notes n ON ends.kind='page_note' AND ends.id=n.id
  JOIN research_project_sources s ON n.account_id=s.account_id AND n.file_id=s.file_id AND n.source_id=s.source_id AND s.project_id=ends.project
  WHERE s.account_id=@account AND s.archived_at IS NULL AND s.kind='library_holding' AND n.deleted_at IS NULL
  UNION ALL
  SELECT e.file_id,e.source_id,e.library_id,0
  FROM ends JOIN research_project_evidence e ON ends.kind='evidence_card' AND ends.id=e.id
  WHERE e.account_id=@account AND (ends.project IS NULL OR e.project_id=ends.project) AND e.archived_at IS NULL
    AND EXISTS (SELECT 1 FROM research_projects p WHERE p.id=e.project_id AND p.account_id=e.account_id AND p.archived_at IS NULL AND p.status<>'archived')
    AND (e.project_source_id IS NULL OR EXISTS (SELECT 1 FROM research_project_sources s WHERE s.account_id=e.account_id
      AND s.project_id=e.project_id AND s.id=e.project_source_id AND s.archived_at IS NULL AND (s.kind='fileless_bibliography'
        OR (s.file_id=e.file_id AND s.source_id=e.source_id AND s.library_id=e.library_id))))
  UNION ALL
  SELECT t.file_id,t.source_id,t.library_id,0
  FROM ends JOIN classical_transcriptions t ON ends.kind='transcription' AND ends.id=t.id
  WHERE t.account_id=@account AND (ends.project IS NULL OR t.project_id=ends.project) AND t.archived_at IS NULL
    AND (t.project_id IS NULL OR EXISTS (SELECT 1 FROM research_projects p WHERE p.id=t.project_id AND p.account_id=t.account_id
      AND p.archived_at IS NULL AND p.status<>'archived'))`;

type Target = {resourceId:string;sourceId:string;libraryId:string;holdingOnly:number};
type Binding = {[K in keyof Target]:Target[K] | null};

export function deviceLinkBindings(db:SqliteDatabase,account:string,project:string,kind:string,id:string) {
  return cachedPrepare(db)<Record<string,string>,Binding>(
    `WITH ends(project,kind,id) AS (VALUES (@project,@kind,@id)) ${bindings}`
  ).all({account,project,kind,id});
}

export function deviceGraphTargets(db:SqliteDatabase,account:string,project:string|null,input:Record<string,unknown>) {
  const writing = typeof input.fromKind === "string";
  const entity = typeof input.entityKind === "string" && typeof input.entityId === "string";
  const field = (value:unknown) => typeof value === "string" ? value.trim() : null;
  return cachedPrepare(db)<Record<string,unknown>,Target>(`
    WITH edges AS (
      SELECT project_id,from_kind,from_id,to_kind,to_id FROM scholarly_links
      WHERE account_id=@account AND (@project IS NULL OR project_id=@project) AND @writing=0 AND
        (@kind IS NULL OR (from_kind=@kind AND from_id=@id) OR (to_kind=@kind AND to_id=@id))
      UNION ALL SELECT @project,@fromKind,@fromId,@toKind,@toId WHERE @writing=1
    ), endpoints(project,kind,id) AS (
      SELECT project_id,from_kind,from_id FROM edges UNION SELECT project_id,to_kind,to_id FROM edges
    ), ends AS (
      SELECT * FROM endpoints WHERE project IS NULL OR EXISTS (SELECT 1 FROM research_projects p
        WHERE p.id=endpoints.project AND p.account_id=@account AND p.archived_at IS NULL AND p.status<>'archived')
    ), targets AS (${bindings})
    SELECT resourceId,sourceId,libraryId,min(holdingOnly) holdingOnly FROM targets
    WHERE resourceId IS NOT NULL AND sourceId IS NOT NULL AND libraryId IS NOT NULL
    GROUP BY resourceId,sourceId,libraryId
  `).all({account,project,writing:Number(writing),kind:entity ? input.entityKind : null,id:entity ? input.entityId : null,
    fromKind:field(input.fromKind),fromId:field(input.fromId),toKind:field(input.toKind),toId:field(input.toId)});
}
