import { FOLDER_STATES, type FolderState } from "../contracts/transfer.js";

export { FOLDER_STATES, type FolderState };

export interface Folder {
  id: string;
  ownerId: string;
  parentId: string | null;
  name: string;
  state: FolderState;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type NewFolder = Folder;
