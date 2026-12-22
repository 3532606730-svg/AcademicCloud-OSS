import handbook from "./handbook-directory.json" with { type: "json" };
import { validateDirectory } from "./directory-provider.js";

export { validateDirectory } from "./directory-provider.js";
export type { DatabaseDirectory, DirectoryEntry, DirectoryPlace } from "./directory-model.js";
export const DATABASE_DIRECTORY = validateDirectory(handbook);
