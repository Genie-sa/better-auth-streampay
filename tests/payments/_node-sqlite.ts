import { isBuiltin } from "node:module";

/** `node:sqlite` ships with Node 22.5+; on Node 20 (CI's minimum) the SQLite race tests skip. */
export const hasNodeSqlite = isBuiltin("node:sqlite");
