import { isBuiltin } from "node:module";

/**
 * `node:sqlite` ships with Node 22.5 and later. CI also runs the suite on Node 20.19 (the package's
 * minimum), where the SQLite race tests skip instead of failing to load the module.
 */
export const hasNodeSqlite = isBuiltin("node:sqlite");
