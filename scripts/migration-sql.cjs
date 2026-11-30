// Reads a numbered migration for replay in the synthetic PostgreSQL tests.
//
// Migrations 0049-0069 were written before 0073 replaced the phase2c_/phase3a_
// prefixes with domain names. The test schema is built from the current Drizzle
// declarations, so replaying an older file verbatim would create a second,
// old-named copy of each object. This returns the file with 0073's renames
// applied, so a replayed migration lands on the objects the application uses.
// The rename map is read from 0073 itself; nothing is maintained here by hand.
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "db", "supabase", "migrations");
const RENAME_MIGRATION = "0073_rename_phase_prefixed_objects.sql";
const PHASE_TOKEN = /\bphase(?:2c|3a)_[a-z0-9_]+\b/g;
// Stored values (assignment sources), not object names; 0073 keeps them.
const DATA_VALUES = new Set(["phase3a_property_priority", "phase3a_accepted_promotion"]);
// Constraint triggers that permanently keep their names (see 0073).
const KEPT = new Set(["phase2c_job_team_guard", "phase2c_working_team_guard"]);

let cached;
function renameMap() {
  if (cached) return cached;
  const sql = fs.readFileSync(path.join(dir, RENAME_MIGRATION), "utf8");
  const objects = new Map();
  const triggers = new Map();
  const add = (map, from, to) => {
    if (map.has(from) && map.get(from) !== to) throw Error(`Conflicting renames for ${from} in ${RENAME_MIGRATION}`);
    map.set(from, to);
  };
  for (const [, from, to] of sql.matchAll(/^ALTER (?:TABLE|SEQUENCE|INDEX) public\.(phase\w+) RENAME TO (\w+);$/gm)) add(objects, from, to);
  for (const [, from, to] of sql.matchAll(/^ALTER FUNCTION public\.(phase\w+)\([^)]*\) RENAME TO (\w+);$/gm)) add(objects, from, to);
  for (const [, from, to] of sql.matchAll(/^ALTER TRIGGER (phase\w+) ON public\.\w+ RENAME TO (\w+);$/gm)) add(triggers, from, to);
  for (const [, from, to] of sql.matchAll(/^ALTER TABLE public\.\w+ RENAME CONSTRAINT (phase\w+) TO (\w+);$/gm)) {
    if (triggers.has(from)) { if (triggers.get(from) !== to) throw Error(`Constraint trigger ${from} renamed inconsistently`); continue; }
    add(objects, from, to);
  }
  if (objects.size < 150 || triggers.size !== 26) throw Error(`Unexpected rename map size in ${RENAME_MIGRATION}`);
  cached = { objects, triggers };
  return cached;
}

function migrationSql(file) {
  const text = fs.readFileSync(path.join(dir, file), "utf8");
  if (Number(file.slice(0, 4)) >= 73) return text;
  const { objects, triggers } = renameMap();
  return text.replace(PHASE_TOKEN, (token, offset) => {
    if (DATA_VALUES.has(token) || KEPT.has(token)) return token;
    // A trigger and the function it runs often share an old name but not a new
    // one. In these migrations a function name is always followed by "(".
    const isCall = text[offset + token.length] === "(";
    if (triggers.has(token) && (!isCall || !objects.has(token))) return triggers.get(token);
    if (objects.has(token)) return objects.get(token);
    throw Error(`${file}: no rename for ${token} in ${RENAME_MIGRATION}`);
  });
}

module.exports = { migrationSql };
