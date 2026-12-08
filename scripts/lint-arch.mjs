#!/usr/bin/env node
// Architecture fitness functions: the mechanical rules in this repo's
// CLAUDE.md / AGENTS.md / architecture docs, checked against the code so a
// change that breaks one fails the build instead of waiting for a reviewer.
//
// The rules live in lint/architecture.mjs, each with the doc line it encodes.
// Violations that predate a rule are counted per file in
// lint/architecture-baseline.json. A file may not go over its count, and a
// file under its count fails until the count is lowered, so the baseline
// only shrinks.
//
//   node scripts/lint-arch.mjs           check
//   node scripts/lint-arch.mjs --shrink  lower baseline counts to what is left
//                                        (the lint:arch:baseline script)
//
// --shrink never adds an entry or raises a count. Accepting a new violation
// means editing the baseline by hand, where review can see it.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "lint", "architecture.mjs");
const baselinePath = join(root, "lint", "architecture-baseline.json");

const config = (await import(pathToFileURL(configPath).href)).default;
const ts = loadTypeScript(config.typescriptFrom ?? ".");

function loadTypeScript(from) {
  const req = createRequire(join(root, from, "package.json"));
  return req("typescript");
}

// ---------------------------------------------------------------- files

const allFiles = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 1 << 28 })
  .toString("utf8")
  .split("\0")
  .filter((f) => f && existsSync(join(root, f)) && statSync(join(root, f)).isFile());

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      re += "(?:" + glob.slice(i + 1, end).split(",").map(escape).join("|") + ")";
      i = end;
    } else re += escape(c);
  }
  return new RegExp("^" + re + "$");
}
function escape(s) {
  return s.replace(/[.+^$()|[\]\\]/g, "\\$&");
}
const matcher = (globs = []) => {
  const res = [].concat(globs).map(globToRegExp);
  return (f) => res.some((r) => r.test(f));
};

// ---------------------------------------------------------------- source

const cache = new Map();
function source(file) {
  let s = cache.get(file);
  if (!s) {
    s = { text: readFileSync(join(root, file), "utf8") };
    cache.set(file, s);
  }
  return s;
}
const isCode = (f) => /\.(?:[cm]?[jt]sx?)$/.test(f);
function kindOf(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
function ast(file) {
  const s = source(file);
  s.ast ??= ts.createSourceFile(file, s.text, ts.ScriptTarget.Latest, true, kindOf(file));
  return s.ast;
}
function lineOf(text, pos) {
  let line = 1;
  for (let i = 0; i < pos && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Module specifiers a file imports, re-exports, requires or dynamically imports. */
function imports(file) {
  const s = source(file);
  if (!s.imports) {
    const info = ts.preProcessFile(s.text, true, true);
    s.imports = info.importedFiles.map((r) => ({ spec: r.fileName, line: lineOf(s.text, r.pos) }));
  }
  return s.imports;
}

/** The file's text with every comment blanked out (same length, same lines). */
function code(file) {
  const s = source(file);
  if (s.code === undefined) {
    if (!isCode(file)) return (s.code = s.text);
    const sf = ast(file);
    const ranges = new Map();
    const add = (list) => list?.forEach((r) => ranges.set(r.pos, r.end));
    const visit = (node) => {
      add(ts.getLeadingCommentRanges(s.text, node.getFullStart()));
      add(ts.getTrailingCommentRanges(s.text, node.getEnd()));
      node.getChildren(sf).forEach(visit);
    };
    visit(sf);
    const chars = s.text.split("");
    for (const [pos, end] of ranges) for (let i = pos; i < end; i++) if (chars[i] !== "\n") chars[i] = " ";
    s.code = chars.join("");
  }
  return s.code;
}

function walk(file, fn) {
  const sf = ast(file);
  const visit = (node) => {
    fn(node, sf);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const helpers = { ts, root, files: allFiles, source: (f) => source(f).text, code, imports, ast, walk, lineOf, matcher };

// ---------------------------------------------------------------- rules

/** Returns [{ line, message }] for one rule on one file. */
function check(rule, file) {
  const hits = [];
  if (rule.path) hits.push({ line: 0, message: rule.message });
  if (rule.imports) {
    for (const { spec, line } of imports(file)) {
      for (const test of [].concat(rule.imports)) {
        const bad = typeof test === "function" ? test(spec, file, helpers) : test.test(spec);
        if (bad) {
          hits.push({ line, message: `${typeof bad === "string" ? bad : rule.message} (imports "${spec}")` });
          break;
        }
      }
    }
  }
  if (rule.calls) {
    const names = new Set(rule.calls);
    walk(file, (node, sf) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? (rule.member ? `${callee.expression.getText(sf)}.${callee.name.text}` : null)
          : null;
      if (name && names.has(name)) hits.push({ line: lineOf(sf.text, node.getStart(sf)), message: `${rule.message} (${name}())` });
    });
  }
  if (rule.jsxAttributes) {
    const names = new Set(rule.jsxAttributes);
    walk(file, (node, sf) => {
      if (ts.isJsxAttribute(node) && names.has(node.name.getText(sf))) hits.push({ line: lineOf(sf.text, node.getStart(sf)), message: rule.message });
    });
  }
  if (rule.pattern) {
    const text = rule.inComments ? source(file).text : code(file);
    const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : rule.pattern.flags + "g");
    for (const m of text.matchAll(re)) hits.push({ line: lineOf(text, m.index), message: rule.message });
  }
  if (rule.require && !rule.require.test(source(file).text)) hits.push({ line: 1, message: rule.message });
  if (rule.check) for (const h of rule.check(file, helpers) ?? []) hits.push({ line: h.line ?? 0, message: h.message ?? rule.message });
  return hits;
}

function frozenHits(rule) {
  const pinned = JSON.parse(readFileSync(join(root, rule.frozen), "utf8"));
  const inScope = matcher(rule.files);
  const out = new Map();
  const add = (f, message) => out.set(f, [...(out.get(f) ?? []), { line: 0, message }]);
  for (const f of allFiles.filter(inScope)) {
    const hash = createHash("sha256").update(readFileSync(join(root, f))).digest("hex");
    if (!(f in pinned)) add(f, `${rule.message} (new file: pin it in ${rule.frozen} only if it arrived unmodified from the registry)`);
    else if (pinned[f] !== hash) add(f, `${rule.message} (changed since it was pinned in ${rule.frozen})`);
  }
  for (const f of Object.keys(pinned)) if (!existsSync(join(root, f))) add(f, `${rule.message} (pinned file is gone; restore it or unpin it in ${rule.frozen})`);
  return out;
}

/**
 * One rule over text that is not on disk, as if it were `file`: how a rule's
 * own test proves it fails on the violation it exists for. Scope applies, so
 * a file the rule does not cover answers [].
 */
export function checkText(id, file, text) {
  const rule = config.rules.find((r) => r.id === id);
  if (!rule) throw new Error(`no lint:arch rule "${id}"`);
  if (!matcher(rule.files)(file) || matcher(rule.exclude)(file)) return [];
  const saved = cache.get(file);
  cache.set(file, { text });
  try {
    return check(rule, file);
  } finally {
    if (saved) cache.set(file, saved);
    else cache.delete(file);
  }
}

export function collect() {
  /** @type {Map<string, Map<string, {line:number,message:string}[]>>} */
  const results = new Map();
  for (const rule of config.rules) {
    const byFile = new Map();
    if (rule.frozen) {
      for (const [f, h] of frozenHits(rule)) byFile.set(f, h);
    } else {
      const inScope = matcher(rule.files);
      const excluded = matcher(rule.exclude);
      for (const f of allFiles) {
        if (!inScope(f) || excluded(f)) continue;
        if (!rule.path && !rule.pattern && !rule.require && !rule.check && !isCode(f)) continue;
        const hits = check(rule, f);
        if (hits.length) byFile.set(f, hits);
      }
    }
    results.set(rule.id, byFile);
  }
  return results;
}

// ---------------------------------------------------------------- main

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const shrink = process.argv.includes("--shrink");
  let baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
  const results = collect();
  const rulesById = new Map(config.rules.map((r) => [r.id, r]));
  const problems = [];
  const stale = [];
  const next = {};

  for (const [id, byFile] of results) {
    const base = baseline[id] ?? {};
    for (const [file, hits] of byFile) {
      const allowed = base[file] ?? 0;
      if (hits.length > allowed) {
        const rule = rulesById.get(id);
        for (const h of hits) problems.push(`${file}${h.line ? ":" + h.line : ""}  ${id}  ${h.message}`);
        problems.push(`  ${file} has ${hits.length} ${id} violation(s), baseline allows ${allowed}. Rule: ${rule.doc}`);
      }
    }
    for (const [file, allowed] of Object.entries(base)) {
      const now = byFile.get(file)?.length ?? 0;
      const kept = Math.min(now, allowed);
      if (kept > 0) (next[id] ??= {})[file] = kept;
      if (now < allowed) stale.push(`${file}  ${id}  baseline says ${allowed}, found ${now}`);
    }
  }
  for (const id of Object.keys(baseline)) {
    if (!rulesById.has(id)) stale.push(`baseline has rule "${id}", which lint/architecture.mjs no longer defines`);
  }

  if (shrink) {
    const sorted = Object.fromEntries(
      Object.keys(next)
        .sort()
        .map((id) => [id, Object.fromEntries(Object.keys(next[id]).sort().map((f) => [f, next[id][f]]))]),
    );
    writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + "\n");
    console.log(`lint:arch: baseline written (${stale.length} entr${stale.length === 1 ? "y" : "ies"} lowered or removed)`);
    stale.length = 0;
    baseline = sorted;
  }

  const total = config.rules.length;
  if (problems.length || stale.length) {
    if (problems.length) console.error(`lint:arch: new architecture violations\n\n${problems.join("\n")}\n`);
    if (stale.length) console.error(`lint:arch: the baseline is out of date. Fixed violations must leave it; run the lint:arch:baseline script.\n\n${stale.join("\n")}\n`);
    process.exit(1);
  }
  const tracked = Object.values(baseline).reduce((n, files) => n + Object.values(files).reduce((a, b) => a + b, 0), 0);
  console.log(`lint:arch: ${total} rules pass${tracked ? ` (${tracked} older violation${tracked === 1 ? "" : "s"} tracked in lint/architecture-baseline.json)` : ""}`);
}
