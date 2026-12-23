/**
 * CONTRACT-CORE01: Single repository-native source of stable API and transport
 * error codes plus correlation header and error envelope shapes.
 *
 * Pure zero-dependency TypeScript — safe for both Node.js backend and browser
 * frontend bundles. Runtime validation remains server-authoritative.
 */
export const REQUEST_ID_HEADER = "x-request-id" as const;

export const WORKSTATION_PROTOCOL_HEADER = "x-ac-workstation-protocol";

export const STABLE_ERROR_CODES = [
  "authentication_required",
  "catalog_results_invalid",
  "plan_expired",
  "plan_too_large",
  "invalid_credentials",
  "authentication_busy",
  "invalid_invitation",
  "invalid_credential_reset",
  "credential_reset_busy",
  "login_unavailable",
  "forbidden",
  "permission_denied",
  "member_limit",
  "invalid_target",
  "invalid_announcement",
  "password_mismatch",
  "invalid_current_password",
  "password_change_conflict",
  "password_unchanged",
  "password_change_busy",
  "invalid_origin",
  "invalid_request",
  "invalid_input",
  "unsupported_media_type",
  "payload_too_large",
  "rate_limit_exceeded",
  "name_conflict",
  "folder_not_empty",
  "invalid_move",
  "invalid_state",
  "concurrent_change",
  "incompatible_type_transition",
  "conflict",
  "upload_incomplete",
  "upload_metadata_mismatch",
  "upload_unavailable",
  "upload_unreachable",
  "upload_timed_out",
  "upload_stalled",
  "upload_rejected",
  "upload_session_expired",
  "storage_unavailable",
  "source_unavailable",
  "processing_failed",
  "preview_unavailable",
  "preview_too_large",
  "metadata_suggestion_internal_error",
  "not_found",
  "service_unreachable",
  "server_upgrade_required",
  "device_operation_unavailable",
  "device_core_unavailable",
  "device_core_busy",
  "device_upgrade_space",
  "device_upgrade_temp_space",
  "device_upgrade_in_progress",
  "device_upgrade_backup_failed",
  "service_unavailable",
  "request_failed",
  "internal_error",
] as const;

export type StableErrorCode = (typeof STABLE_ERROR_CODES)[number];

export interface RecycledAttachment {
  fileId: string;
  fileName: string;
  recordLabel: string;
  version: string;
  canDetach: boolean;
}

export interface ApiErrorEnvelope {
  readonly recycledAttachment?: RecycledAttachment;
  /** What an outside service answered, for the researcher who is connecting it. */
  readonly detail?: string;
  readonly error: StableErrorCode | string;
}
