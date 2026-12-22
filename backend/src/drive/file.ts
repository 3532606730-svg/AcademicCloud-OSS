import { STORED_FILE_STATES, type StoredFileState } from "../contracts/transfer.js";

export { STORED_FILE_STATES, type StoredFileState };

export interface StoredFile {
  id: string;
  ownerId: string;
  folderId: string | null;
  displayName: string;
  storageProvider: string;
  objectKey: string;
  mediaType: string | null;
  sizeBytes: number | null;
  checksumAlgorithm: string | null;
  checksum: string | null;
  state: StoredFileState;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  activatedAt: Date | null;
  deletedAt: Date | null;
  purgedAt: Date | null;
}

export type NewStoredFile = StoredFile;
