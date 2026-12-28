import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

export interface CodeSymbol {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "const" | "enum" | "route";
  file: string;
  line: number;
  exported: boolean;
}

export interface CodeFileNode {
  path: string;
  lines: number;
  bytes: number;
  imports: string[];
  importedBy: string[];
  exports: string[];
  symbolCount: number;
}

export interface CodeGraph {
  generatedAt: string;
  root: string;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  files: Record<string, CodeFileNode>;
  symbols: CodeSymbol[];
}

export const PROJECT_ROOT = resolve(import.meta.dir, "..");
export const DEFAULT_CODEGRAPH_PATH = resolve(PROJECT_ROOT, "local", "codegraph.json");

const INCLUDE_DIRS = ["src", "scripts", "ui"];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".html"]);
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "bin",
  "models",
  "work",
  "out",
  "stories",
  "assets",
  "local",
  "dist",
  "coverage",
]);

function isCodeFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && CODE_EXTS.has(name.slice(dot));
}

function collectFiles(rootDir: string, out: string[]): void {
  // Root-level code files (render.ts, server.ts, export.ts, etc.)
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isFile() && isCodeFile(entry.name)) {
      out.push(resolve(rootDir, entry.name));
    }
  }
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isCodeFile(entry.name)) {
        out.push(full);
      }
    }
  };
  for (const relDir of INCLUDE_DIRS) {
    walk(resolve(rootDir, relDir));
  }
}

function resolveRelativeImport(
  rootDir: string,
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.js`,
    `${base}.cjs`,
    resolve(base, "index.ts"),
    resolve(base, "index.js"),
  ];
  for (const cand of candidates) {
    const rel = relative(rootDir, cand).replace(/\\/g, "/");
    if (knownFiles.has(rel)) return rel;
  }
  return null;
}

const DECL_RE =
  /^\s*(export\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const ROUTE_RE = /path\s*===\s*["'](\/api\/[^"']+)["']|pathname\.match\(([^)]+)\)/;

export function buildCodeGraph(rootDir: string = PROJECT_ROOT): CodeGraph {
  const absFiles: string[] = [];
  collectFiles(rootDir, absFiles);
  absFiles.sort();

  const relFiles = absFiles.map((f) => relative(rootDir, f).replace(/\\/g, "/"));
  const knownFiles = new Set(relFiles);
  const transpiler = new Bun.Transpiler({ loader: "ts" });

  const files: Record<string, CodeFileNode> = {};
  const symbols: CodeSymbol[] = [];

  for (let i = 0; i < absFiles.length; i++) {
    const abs = absFiles[i]!;
    const rel = relFiles[i]!;
    const isHtml = rel.endsWith(".html");
    const src = readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/);
    const bytes = statSync(abs).size;

    const resolvedImports = new Set<string>();
    if (!isHtml) {
      try {
        const scanned = transpiler.scanImports(src);
        for (const imp of scanned) {
          const hit = resolveRelativeImport(rootDir, abs, imp.path, knownFiles);
          if (hit) resolvedImports.add(hit);
        }
      } catch {
        const re = /(?:from|require\()\s*["'](\.[^"']+)["']/g;
        for (const m of src.matchAll(re)) {
          const hit = resolveRelativeImport(rootDir, abs, m[1]!, knownFiles);
          if (hit) resolvedImports.add(hit);
        }
      }
    } else {
      // Track script/asset links inside HTML pointing to known files
      for (const m of src.matchAll(/(?:src|href)=["'](\.?\.?\/?[^"'?#]+)["']/g)) {
        const spec = m[1]!.startsWith("/") ? `.${m[1]}` : m[1]!;
        const hit = resolveRelativeImport(rootDir, abs, spec, knownFiles);
        if (hit) resolvedImports.add(hit);
      }
    }

    const fileExports: string[] = [];
    let fileSymbolCount = 0;
    let inScript = !isHtml;

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      if (isHtml) {
        if (/<script\b/i.test(line)) {
          inScript = true;
          continue;
        }
        if (/<\/script>/i.test(line)) {
          inScript = false;
          continue;
        }
        if (!inScript) continue;
      }

      const routeMatch = !isHtml ? line.match(ROUTE_RE) : null;
      if (routeMatch && (routeMatch[1] || routeMatch[2])) {
        const rName = routeMatch[1] ?? routeMatch[2]!;
        symbols.push({ name: rName, kind: "route", file: rel, line: li + 1, exported: true });
        fileSymbolCount++;
        fileExports.push(rName);
        continue;
      }

      const m = line.match(DECL_RE);
      if (!m) continue;
      const exported = Boolean(m[1]);
      const kind = m[2] as CodeSymbol["kind"];
      const name = m[3]!;
      // Skip local throwaway consts inside indented blocks
      if (!exported && kind === "const" && /^\s{2,}/.test(line)) continue;
      symbols.push({ name, kind, file: rel, line: li + 1, exported });
      fileSymbolCount++;
      if (exported) fileExports.push(name);
    }

    files[rel] = {
      path: rel,
      lines: lines.length,
      bytes,
      imports: Array.from(resolvedImports).sort(),
      importedBy: [],
      exports: fileExports,
      symbolCount: fileSymbolCount,
    };
  }

  let edgeCount = 0;
  for (const node of Object.values(files)) {
    for (const target of node.imports) {
      if (files[target]) {
        files[target].importedBy.push(node.path);
        edgeCount++;
      }
    }
  }
  for (const node of Object.values(files)) {
    node.importedBy.sort();
  }

  return {
    generatedAt: new Date().toISOString(),
    root: rootDir,
    fileCount: Object.keys(files).length,
    symbolCount: symbols.length,
    edgeCount,
    files,
    symbols,
  };
}

export function loadOrBuildCodeGraph(
  graphPath: string = DEFAULT_CODEGRAPH_PATH,
  forceRebuild = false,
): CodeGraph {
  if (!forceRebuild && existsSync(graphPath)) {
    return JSON.parse(readFileSync(graphPath, "utf8")) as CodeGraph;
  }
  const graph = buildCodeGraph(PROJECT_ROOT);
  mkdirSync(dirname(graphPath), { recursive: true });
  writeFileSync(graphPath, JSON.stringify(graph, null, 2), "utf8");
  return graph;
}

export function findSymbols(graph: CodeGraph, query: string): CodeSymbol[] {
  const q = query.trim().toLowerCase();
  if (!q) return graph.symbols.filter((s) => s.exported).slice(0, 40);
  return graph.symbols
    .filter((s) => s.name.toLowerCase().includes(q) || s.file.toLowerCase().includes(q))
    .sort((a, b) => {
      const aExact = a.name.toLowerCase() === q ? 0 : 1;
      const bExact = b.name.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      if (a.exported !== b.exported) return a.exported ? -1 : 1;
      return a.file.localeCompare(b.file) || a.line - b.line;
    });
}

export function findReferences(
  graph: CodeGraph,
  symbol: string,
): Array<{ file: string; line: number; text: string }> {
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${esc}\\b`);
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const rel of Object.keys(graph.files)) {
    const abs = resolve(graph.root, rel);
    if (!existsSync(abs)) continue;
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) {
        hits.push({ file: rel, line: i + 1, text: lines[i]!.trim().slice(0, 140) });
      }
    }
  }
  return hits;
}

if (import.meta.main) {
  const [cmd = "build", ...rest] = process.argv.slice(2);
  const arg = rest.join(" ").trim();

  if (cmd === "build" || cmd === "init") {
    const t0 = performance.now();
    const graph = loadOrBuildCodeGraph(DEFAULT_CODEGRAPH_PATH, true);
    const ms = (performance.now() - t0).toFixed(1);
    console.log(
      `[codegraph] Indexed ${graph.fileCount} files, ${graph.symbolCount} symbols, ${graph.edgeCount} import edges in ${ms}ms -> ${relative(PROJECT_ROOT, DEFAULT_CODEGRAPH_PATH)}`,
    );
  } else if (cmd === "find" || cmd === "symbols") {
    const graph = loadOrBuildCodeGraph();
    const matches = findSymbols(graph, arg).slice(0, 30);
    if (matches.length === 0) {
      console.log(`No symbols matching '${arg}'.`);
    } else {
      for (const s of matches) {
        console.log(`${s.exported ? "export " : "       "}${s.kind.padEnd(9)} ${s.name.padEnd(32)} ${s.file}:${s.line}`);
      }
    }
  } else if (cmd === "deps" || cmd === "impact") {
    const graph = loadOrBuildCodeGraph();
    const key = Object.keys(graph.files).find((k) => k === arg || k.endsWith(arg));
    if (!key) {
      console.error(`File not found in graph: '${arg}'`);
      process.exit(1);
    }
    const node = graph.files[key]!;
    console.log(`File: ${node.path} (${node.lines} lines, ${node.exports.length} exports)`);
    console.log(`Imports (${node.imports.length}): ${node.imports.join(", ") || "none"}`);
    console.log(`Imported by (${node.importedBy.length}): ${node.importedBy.join(", ") || "none"}`);
    console.log(`Exports: ${node.exports.join(", ") || "none"}`);
  } else if (cmd === "refs") {
    if (!arg) {
      console.error("Usage: bun run scripts/codegraph.ts refs <symbol>");
      process.exit(1);
    }
    const graph = loadOrBuildCodeGraph();
    const hits = findReferences(graph, arg);
    console.log(`References to '${arg}' (${hits.length} hit(s)):`);
    for (const h of hits.slice(0, 40)) {
      console.log(`  ${h.file}:${h.line}  ${h.text}`);
    }
  } else {
    console.log("Usage: bun run scripts/codegraph.ts [build|find <q>|deps <file>|refs <symbol>]");
  }
}
