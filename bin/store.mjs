// Note store: read notes from every memory root, move a note to the archive (restorable), restore it.
// One line = one note. Archive lines are never searched or consolidated.
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync, readdirSync, statSync } from "node:fs";
import { join, dirname, basename, relative, resolve, isAbsolute } from "node:path";

export const ARCHIVE_NAME = "archive.md";
const isArchiveFile = (p) => basename(p).toLowerCase() === ARCHIVE_NAME || /\.bak[-.]/.test(basename(p)) || basename(p).startsWith(".");
const NOTE = /^-\s+(\d{4}-\d{2}-\d{2})\s+\[(\w+)\]\s+/;

// Rel path of `p` under the closest root (forward slashes), else undefined.
export function relOf(roots, p) {
  const norm = (s) => resolve(s).replaceAll("\\", "/").toLowerCase();
  let best;
  for (const r of roots) { const rel = relative(resolve(r), resolve(p)); if (!rel.startsWith("..") && !isAbsolute(rel)) { if (!best || rel.length < best.rel.length) best = { home: resolve(r), rel: rel.replaceAll("\\", "/") }; } }
  return best;
}

export function parseNote(raw) {
  const m = String(raw).match(NOTE);
  if (!m) return null;
  const [, date, type] = m;
  let rest = raw.slice(m[0].length);
  const kwm = rest.match(/ \(kw: ([^)]*)\)/);
  const kw = kwm ? kwm[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
  const metaAt = rest.indexOf(" · ");
  const meta = metaAt >= 0 ? rest.slice(metaAt + 3) : "";
  let text = (metaAt >= 0 ? rest.slice(0, metaAt) : rest).replace(/ \(kw: [^)]*\)$/, "").trim();
  const field = (k) => { const f = meta.split(" | ").find((x) => x.startsWith(`${k}: `)); return f ? f.slice(k.length + 2).trim() : ""; };
  return { date, type, text, kw, meta, by: field("by"), via: field("via"), repo: field("repo"), ref: field("ref"), from: field("from") };
}

// Every note line in every root, in file order. `rel` is relative to its root; `index` is the 1-based line in the file.
export function listNotes(cfg) {
  const out = [];
  for (const home of cfg.roots) {
    const add = (f) => {
      if (!existsSync(f)) return;
      const r = relOf(cfg.roots, f); if (!r) return;
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const n = parseNote(lines[i]);
        if (n) out.push({ ...n, raw: lines[i], file: f, rel: r.rel, index: i + 1, home: r.home });
      }
    };
    add(join(home, "MEMORY.md"));
    const md = join(home, "memory");
    if (!existsSync(md)) continue;
    const walk = (d) => { for (const e of readdirSync(d)) { if (e === "node_modules" || e === ".git") continue; const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else if (e.endsWith(".md") && !isArchiveFile(p)) add(p); } };
    walk(md);
  }
  return out;
}

// All archived entries (not notes: kept only for restore), oldest first.
export function listArchive(cfg) {
  const out = [];
  for (const home of cfg.roots) {
    const f = join(home, "memory", ARCHIVE_NAME);
    if (!existsSync(f)) continue;
    const lines = readFileSync(f, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const a = l.indexOf("~~"), b = l.lastIndexOf("~~");
      const m = l.match(/^-\s+(\d{4}-\d{2}-\d{2})\s+\[archived\]\s+/);
      if (!m || a < 0 || b <= a) continue;
      const meta = l.slice(b + 2).replace(/^\s*·\s*/, "");
      const field = (k) => { const f2 = meta.split(" | ").find((x) => x.startsWith(`${k}: `)); return f2 ? f2.slice(k.length + 2).trim() : ""; };
      out.push({ file: f, home, rel: "memory/" + ARCHIVE_NAME, index: i + 1, archivedAt: m[1], original: l.slice(a + 2, b), target: field("file"), reason: field("reason"), by: field("by") });
    }
  }
  return out;
}

const writeAtomic = (f, data) => { mkdirSync(dirname(f), { recursive: true }); const t = `${f}.${process.pid}.tmp`; writeFileSync(t, data); renameSync(t, f); };

// Move one note line (by exact text, so a stale line number cannot delete the wrong note) into the archive.
export function archiveNote(cfg, note, reason, by = "") {
  if (!existsSync(note.file)) return { archived: false, reason: "file missing" };
  const lines = readFileSync(note.file, "utf8").split(/\r?\n/);
  let at = lines.findIndex((l, i) => l === note.raw && i + 1 === note.index);
  if (at < 0) at = lines.findIndex((l) => l === note.raw);
  if (at < 0) return { archived: false, reason: "line not found" };
  const rel = relOf(cfg.roots, note.file);
  const file = join(note.home ?? rel?.home ?? cfg.roots[0], "memory", ARCHIVE_NAME);
  lines.splice(at, 1);
  writeAtomic(note.file, lines.join("\n"));
  const today = new Date().toISOString().slice(0, 10);
  const entry = `- ${today} [archived] ~~${note.raw.replace(/^-\s+/, "")}~~ · archived: ${today} | reason: ${reason}${by ? ` | by: ${by}` : ""} | file: ${rel?.rel ?? note.rel}`;
  if (!existsSync(file) || !readFileSync(file, "utf8").trim()) writeAtomic(file, `# Archive\n\n${entry}\n`);
  else appendFileSync(file, `${readFileSync(file, "utf8").endsWith("\n") ? "" : "\n"}${entry}\n`);
  return { archived: true, archive: file, entry };
}

// Put an archived note back into its original file and drop the archive line.
export function restoreNote(cfg, archive, target = archive.target || "memory/inbox.md") {
  const file = join(archive.home, target || "");
  const r = relOf(cfg.roots, file);
  if (!r || target.includes("..") || isAbsolute(target)) return { restored: false, reason: "bad target" };
  const lines = readFileSync(archive.file, "utf8").split(/\r?\n/);
  if (lines[archive.index - 1] !== undefined && !lines[archive.index - 1].includes("~~")) return { restored: false, reason: "archive line changed" };
  if (lines[archive.index - 1] !== undefined) { lines.splice(archive.index - 1, 1); writeAtomic(archive.file, lines.join("\n")); }
  const raw = `- ${archive.original}`;
  const dest = file.endsWith(".md") ? file : join(archive.home, "memory", "inbox.md");
  mkdirSync(dirname(dest), { recursive: true });
  appendFileSync(dest, `${existsSync(dest) && !readFileSync(dest, "utf8").endsWith("\n") ? "\n" : ""}${raw}\n`);
  return { restored: true, file: dest, raw };
}

export function appendNote(cfg, raw) {
  const f = join(cfg.roots[0], cfg.inbox);
  mkdirSync(dirname(f), { recursive: true });
  appendFileSync(f, `${existsSync(f) && !readFileSync(f, "utf8").endsWith("\n") ? "\n" : ""}${raw}\n`);
  return f;
}

export function removeNotesFromFile(cfg, file, raws) {
  const keep = new Set(raws);
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !keep.has(l));
  writeAtomic(file, lines.join("\n"));
}
