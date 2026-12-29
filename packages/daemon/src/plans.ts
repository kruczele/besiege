import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export const PLAN_STATUSES = ["planned", "in_progress", "blocked", "done", "dropped"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export interface PlanProgressEntry {
  at: string;
  sessionId?: string | null;
  note: string;
}

export interface ProjectArea {
  name: string;
  keywords: string[];
}

export interface ProjectMap {
  project: string;
  areas: ProjectArea[];
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "target",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
]);

const CONTAINER_DIRS = new Set(["packages", "apps", "services", "libs", "modules", "src", "lib", "internal", "cmd"]);

const STOP_WORDS = new Set([
  "index",
  "main",
  "types",
  "utils",
  "util",
  "helpers",
  "helper",
  "common",
  "shared",
  "constants",
  "config",
  "test",
  "tests",
  "spec",
  "readme",
  "package",
  "tsconfig",
]);

export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "plan";
}

function parseRemoteProject(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/, "");
  // git@github.com:org/repo or https://github.com/org/repo
  const m = /[:/]([^/:]+\/[^/:]+)$/.exec(trimmed);
  if (m) return m[1].toLowerCase();
  const last = trimmed.split("/").pop();
  return last ? last.toLowerCase() : null;
}

export function detectProject(cwd: string): string {
  if (!cwd) return "unknown";
  try {
    const out = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const parsed = parseRemoteProject(out);
    if (parsed) return parsed;
  } catch {
    // Not a git repo or no origin remote — fall back to directory name.
  }
  return basename(cwd).toLowerCase() || "unknown";
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function collectKeywords(dir: string, depth: number): string[] {
  const words = new Set<string>();
  const entries = safeReaddir(dir);
  for (const entry of entries) {
    if (entry.startsWith(".") || IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (isDir(full)) {
      for (const tok of tokenize(entry)) words.add(tok);
      if (depth > 0) {
        for (const w of collectKeywords(full, depth - 1)) words.add(w);
      }
    } else {
      const stem = entry.replace(/\.[^.]+$/, "");
      for (const tok of tokenize(stem)) words.add(tok);
    }
  }
  return [...words];
}

// Statically builds a functional-area map of a repository without using an LLM.
// Supports an optional `.besiege-map.json` (shape: `{ "areas": { "auth": ["login", "oauth"] } }`)
// merged with directory-derived areas from packages/*, apps/*, src/*, etc.
export function buildProjectMap(cwd: string, projectOverride?: string): ProjectMap {
  const project = projectOverride ?? detectProject(cwd);
  const areaMap = new Map<string, Set<string>>();
  const addArea = (name: string, keywords: string[]) => {
    const key = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    if (!key || STOP_WORDS.has(key)) return;
    let set = areaMap.get(key);
    if (!set) {
      set = new Set<string>();
      areaMap.set(key, set);
    }
    for (const tok of tokenize(key)) set.add(tok);
    for (const kw of keywords) {
      for (const tok of tokenize(kw)) set.add(tok);
    }
  };

  if (cwd && existsSync(cwd) && isDir(cwd)) {
    // 1. Optional explicit static map in repo root
    const explicitPath = join(cwd, ".besiege-map.json");
    if (existsSync(explicitPath)) {
      try {
        const parsed = JSON.parse(readFileSync(explicitPath, "utf8")) as { areas?: Record<string, string[]> };
        if (parsed.areas && typeof parsed.areas === "object") {
          for (const [area, kws] of Object.entries(parsed.areas)) {
            if (Array.isArray(kws)) addArea(area, kws.map(String));
          }
        }
      } catch {
        // Ignore malformed map file
      }
    }

    // 2. Static directory scan (up to 2 levels under container dirs)
    for (const entry of safeReaddir(cwd)) {
      if (entry.startsWith(".") || IGNORED_DIRS.has(entry)) continue;
      const full = join(cwd, entry);
      if (!isDir(full)) continue;

      if (CONTAINER_DIRS.has(entry)) {
        for (const sub of safeReaddir(full)) {
          if (sub.startsWith(".") || IGNORED_DIRS.has(sub)) continue;
          const subFull = join(full, sub);
          if (!isDir(subFull)) continue;
          addArea(sub, collectKeywords(subFull, 2));
          // Also inspect `<pkg>/src/*` for monorepo packages
          const pkgSrc = join(subFull, "src");
          if (isDir(pkgSrc)) {
            for (const mod of safeReaddir(pkgSrc)) {
              if (mod.startsWith(".") || IGNORED_DIRS.has(mod)) continue;
              const modFull = join(pkgSrc, mod);
              if (isDir(modFull)) {
                addArea(mod, collectKeywords(modFull, 1));
              }
            }
          }
        }
      } else {
        addArea(entry, collectKeywords(full, 1));
      }
    }
  }

  return {
    project,
    areas: [...areaMap.entries()].map(([name, kws]) => ({ name, keywords: [...kws] })),
  };
}

// Matches plan text against a static ProjectMap and returns the top matching
// functional area names, sorted by relevance.
export function autoTagPlan(map: ProjectMap, text: string, maxTags = 8): string[] {
  const tokens = new Set(tokenize(text));
  if (tokens.size === 0) return [];

  const scored: { name: string; score: number }[] = [];
  for (const area of map.areas) {
    let score = 0;
    const nameTokens = tokenize(area.name);
    for (const nt of nameTokens) {
      if (tokens.has(nt)) score += 3;
    }
    for (const kw of area.keywords) {
      if (tokens.has(kw)) score += 1;
    }
    if (score > 0) scored.push({ name: area.name, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxTags)
    .map((s) => s.name);
}
