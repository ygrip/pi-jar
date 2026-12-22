import { VERSION } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Pi 1.11 stopped consuming a leading @ and normalizing Unicode spaces for file tools.
// Older supported Pi releases do both before placing paths. The guard and read cache must
// follow the installed native implementation, not the extension's own package version.
const version = /^(\d+)\.(\d+)/.exec(VERSION);
export const literalToolPaths = !!version && (Number(version[1]) > 1 || Number(version[2]) >= 11);
const UNICODE_SPACES = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

function place(cwd: string, path: string): string {
  if (process.platform === "win32" && !path.includes("\\") && !path.startsWith("//")) {
    const drive = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) path = drive[1]!.toUpperCase() + ":\\" + (drive[2]?.replaceAll("/", "\\") ?? "");
  }
  if (path === "~") path = homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
  if (path.startsWith("file://")) path = fileURLToPath(path);
  if (!path || path.includes("\0")) throw new Error("invalid path");
  return resolve(cwd, path);
}

function legacySpelling(path: string): string {
  const normalized = path.replace(UNICODE_SPACES, " ");
  return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

function variants(path: string): string[] {
  const nfd = path.normalize("NFD");
  return [path, path.replace(/ (AM|PM)\./gi, "\u202f$1."), nfd, path.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")];
}

function forms(path: string): string[] {
  return [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];
}

function literalSpellings(path: string): string[] {
  if (!path.startsWith("file://")) return forms(path);
  const url = new URL(path);
  const names = url.pathname.split("/").map(name => forms(decodeURIComponent(name)));
  const candidates = [path];
  for (let i = 1; i < names[0]!.length; i++) {
    if (names.every(name => name[i] === name[0])) continue;
    const copy = new URL(url);
    copy.pathname = names.map(name => encodeURIComponent(name[i]!).replace(/%3A/gi, ":")).join("/");
    candidates.push(copy.href);
  }
  return candidates;
}

/** Exact path placed by native write, or the first candidate native read/edit checks. */
export function toolPath(cwd: string, value: string): string | undefined {
  try { return place(cwd, literalToolPaths ? value : legacySpelling(value)); }
  catch { return undefined; }
}

/** All candidate placements of an existing-entry tool, in native lookup order.
 * A boundary checker must validate even missing candidates: they may be dangling links, or
 * earlier candidates may disappear before native execution. A malformed path fails closed.
 */
export function toolPathCandidates(cwd: string, value: string, existing: boolean): string[] | undefined {
  try {
    const first = place(cwd, literalToolPaths ? value : legacySpelling(value));
    if (!existing) return [first];
    return [...new Set(literalToolPaths ? literalSpellings(value).map(path => place(cwd, path)) : variants(first))];
  } catch { return undefined; }
}
