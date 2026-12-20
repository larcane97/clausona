import { existsSync, constants as fsConstants, rmSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants, homedir, tmpdir } from "node:os";
import path from "node:path";

import { isOtherAccount } from "../core/account.js";
import { checkBaseUrl, hasBareUserinfo, isAnthropicHost, sendsKeyInClear } from "../core/api-url.js";
import { claudeDaemonRunning } from "../core/claude-daemon.js";
import { carriesCredentialToken } from "../core/credential-token.js";
import { acquireDirLock, removeHeldDirLocks } from "../core/dir-lock.js";
import { countIssues, evaluateApiHealth, evaluateSymlinkHealth, missingEndpointRemedy } from "../core/doctor.js";
import { acquireFileLock } from "../core/file-lock.js";
import { isKnownSecretSource, keySharersElsewhere } from "../core/key-source.js";
import { invalidateLaunchCache, launchCachePath, launchRefPath, PLUGIN_SYNC_STAMP_NAME } from "../core/launch-cache.js";
import { appDir, backupDirFor, claudeJsonPathForConfigDir } from "../core/paths.js";
import {
  describeDifferences,
  isEmptyInstalls,
  loadableInstalls,
  mergeInstalls,
  type PluginInstalls,
  type PluginRecord,
  parseInstalls,
  relocateInstallPath,
  relocateInstalls,
} from "../core/plugin-installs.js";
import { spawnCommand } from "../core/process.js";
import { cachedQuotas, collectQuotas, forgetQuota, type QuotaTarget } from "../core/quota-store.js";
import { isV1Registry, migrateRegistryV1toV2, setActiveProfile } from "../core/registry.js";
import { codexProcessesFor } from "../core/running-codex.js";
import { createSharedLink, inspectSharedLink } from "../core/shared-links.js";
import { isPosixEnvName, renderShellInit, type ShellInitPaths } from "../core/shell.js";
import { overlongSocketPath, socketPathLimit } from "../core/socket-path.js";
import { tomlRootValue } from "../core/toml.js";
import { seedSeenSessions } from "../core/track-usage.js";
import { summarizeUsage } from "../core/usage.js";
import { validateEnvEntry } from "../tools/claude-env-catalog.js";
import { ALL_TOOLS, allAdapters, getAdapter } from "../tools/registry.js";
import type { ToolAdapter } from "../tools/types.js";
import type {
  ApiEndpoint,
  DiscoveredAccount,
  DoctorIssue,
  DoctorProfileResult,
  Profile,
  ProfileListItem,
  QuotaSnapshot,
  Registry,
  RegistryV1,
  SecretSource,
  ToolName,
  UsagePeriod,
  UsageStore,
} from "../types.js";
import { signedInAsOther, toolProduct } from "./format.js";
import {
  buildProfileEnv,
  CREDENTIAL_ENV_KEYS,
  envKeyCaseTwin,
  envKeyCaseTwinError,
  envMapOf,
  invalidEnvMapMessage,
  isSecretEnvName,
  nonStringEnvKeys,
  nonStringEnvValueMessage,
  profileModel,
  ROUTING_ENV_KEYS,
  shownKind,
  shownLabel,
} from "./profile-env.js";
import { foldProfileName, initProfileNames, parseProfileRef, profileId, validateProfileName } from "./profile-ref.js";
import { redactProfile } from "./redact.js";
import { deleteSecret, resolveSecret, storeSecret } from "./secrets.js";

/** Files inside plugins/ that contain absolute paths and must be per-profile */
const PLUGINS_PATH_FILES = new Set(["known_marketplaces.json", "installed_plugins.json"]);

/**
 * clausona's copy of a profile's plugins/installed_plugins.json, beside it: the list as the
 * last sync wrote it there or read it, its paths under the primary's config dir. What the list
 * holds that this does not was installed or updated there since, and what this holds that the
 * list does not was uninstalled. The primary's also holds the shared list, `shared`: what every
 * profile is given, records whose folder is not on disk included. Each describes its own
 * profile's list, so setupPluginsDir never links the primary's into a profile - nor a write of
 * one in progress, `<name>.tmp.<pid>`.
 */
const INSTALLS_RECORD_NAME = ".clausona-installed-plugins.json";
const INSTALLS_RECORD_NOTE =
  "Written by clausona each time it syncs installed_plugins.json beside it: that list as clausona last wrote or read it, to tell what Claude Code changed in it since.";

/**
 * True when a known_marketplaces.json entry describes a marketplace clausona manages —
 * a directory under the profile's plugins/marketplaces.
 *
 * Claude Code also registers marketplaces straight from a path the user picked, and
 * those keep that path as their installLocation. They are the user's own registrations:
 * clausona never created them and has nowhere to relocate them to, so they are neither
 * drift to report nor state to rewrite. Treating them as managed made every profile
 * holding one permanently unhealthy, and made the suggested repair delete them.
 */
function isManagedMarketplace(entry: unknown, configDir: string): boolean {
  const location = (entry as Record<string, unknown> | null | undefined)?.installLocation;
  // An entry with no location at all is malformed rather than user-registered, so it
  // stays in scope and gets reported and rewritten as before.
  if (typeof location !== "string") return true;
  return location.startsWith(path.join(configDir, "plugins", "marketplaces") + path.sep);
}

/**
 * Whether a known_marketplaces.json entry has the `source` object Claude Code requires. Over one
 * with a string there, or nothing, it rejects the whole file, and no marketplace can be added.
 */
function hasSourceObject(entry: unknown): entry is Record<string, unknown> & { source: Record<string, unknown> } {
  const source = (entry as { source?: unknown } | null | undefined)?.source;
  return typeof source === "object" && source !== null && !Array.isArray(source);
}

/**
 * Whether an entry's marketplace is a folder or file of the user's own, which Claude Code reads
 * where it is rather than cloning it under plugins/marketplaces.
 */
function isLocalMarketplace(entry: unknown): entry is { source: { source: string; path: string } } {
  if (!hasSourceObject(entry)) return false;
  const { source, path: location } = entry.source;
  return (source === "directory" || source === "file") && typeof location === "string";
}

const CLAUSONA_DIR = path.join(homedir(), ".clausona");
const REGISTRY_PATH = path.join(CLAUSONA_DIR, "profiles.json");
const USAGE_PATH = path.join(CLAUSONA_DIR, "usage.json");
const REGISTRY_LOCK_PATH = path.join(CLAUSONA_DIR, "locks", "registry.lock");

// The registry lock only ever covers re-reading, changing and saving one small file, so
// a lock this old was left by a process that died holding it. Waiting longer than that
// lets a writer queued behind such a process take over rather than fail.
const REGISTRY_LOCK_STALE_MS = 5_000;
const REGISTRY_LOCK_WAIT_MS = 10_000;

// Held while a plugin sync reads every Claude profile's plugin list and writes the shared one,
// so two profiles launched at once do not each fold in half of what changed. That is a few
// small files per profile, milliseconds, so a lock this old was left by a process that died.
// A launch waits a second and a half at most, since a lock a killed sync left behind is in the
// way of every launch until it goes stale: a sync that gives up is not stamped, and runs again
// at the next launch.
const PLUGIN_INSTALLS_LOCK_PATH = path.join(CLAUSONA_DIR, "locks", "plugin-installs.lock");
const PLUGIN_INSTALLS_LOCK = { staleMs: 15_000, waitMs: 1_500 };

// An add holds its name's lock throughout, sign-in included, and a sign-in can take minutes.
// So the lock is kept alive by refreshing it rather than by a long stale time: a holder that
// died stops refreshing, and another add can have the name half a minute later. Refreshing
// three times per stale period lets a refresh or two run late without losing the lock.
const ADD_LOCK = { staleMs: 30_000, updateMs: 10_000 };

/**
 * Written into a directory `add` creates, before the login starts, and removed once the
 * profile is registered. A directory that still carries it was left by an add whose
 * process died mid-login, so the next add can run the login into it again rather than
 * refuse it. A directory without it is never reused or removed: it predates the marker
 * or it is the user's own.
 */
const ADD_PENDING_MARKER = ".clausona-pending";
const ADD_PENDING_NOTE =
  "Created by `clausona add`, which has not finished setting up this directory.\n" +
  "Running the same add again reuses it.\n";

// The ways a login can be ended from outside that clausona can still react to: SIGHUP
// when the terminal closes during the browser sign-in, SIGTERM from `kill` or a
// supervisor. Ctrl+C is not among them — see runLoginRemovingDirOnTermination.
const TERMINATION_SIGNALS: NodeJS.Signals[] = ["SIGHUP", "SIGTERM"];
// Kept well inside the ~10s Windows allows a process after its console window closes.
const LOGIN_EXIT_GRACE_MS = 2_000;

async function exists(targetPath: string) {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * A profile's settings.json for the doctor: the parsed object, `{}` when there is no such
 * file, and null when there is one that cannot be used.
 *
 * `readJson`'s single fallback cannot tell those last two apart, and here they mean opposite
 * things: no file means nothing is configured, while a file that does not parse means the
 * apiKeyHelper check could not run - which is not the same as finding no helper.
 */
async function readSettings(targetPath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(targetPath, "utf8");
  } catch (error) {
    // A broken shared link reads as ENOENT too; it has its own finding already.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function readJson<T>(targetPath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(targetPath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function warn(message: string): void {
  process.stderr.write(`  warn: ${message}\n`);
}

/**
 * `mode` is for clausona's own files only. Claude Code's files go through here too, and
 * they keep whatever mode Claude Code gave them.
 */
async function writeJson(targetPath: string, value: unknown, mode?: number) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  await writeFile(
    tmpPath,
    `${JSON.stringify(value, null, 2)}\n`,
    mode === undefined ? "utf8" : { encoding: "utf8", mode },
  );
  await rename(tmpPath, targetPath);
  // writeFile applies the mode only to a file it creates, so it is asserted again after the
  // rename rather than assumed, as writeSecretsFile does.
  if (mode !== undefined) await chmod(targetPath, mode).catch(() => {});
}

async function execCommand(
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; quiet?: boolean; interactive?: boolean },
) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    if (options?.interactive) {
      const child = spawnCommand(command, args, {
        env: { ...process.env, ...options.env },
        stdio: "inherit",
      });
      child.on("close", (code) => resolve({ code: code ?? 1, stdout: "", stderr: "" }));
      child.on("error", () => resolve({ code: 1, stdout: "", stderr: "" }));
      return;
    }

    const child = spawnCommand(command, args, {
      env: { ...process.env, ...options?.env },
      stdio: ["inherit", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!options?.quiet) {
        process.stdout.write(chunk);
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
      if (!options?.quiet) {
        process.stderr.write(chunk);
      }
    });

    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on("error", () => {
      resolve({ code: 1, stdout, stderr });
    });
  });
}

async function ensureStorage() {
  await mkdir(CLAUSONA_DIR, { recursive: true });
}

function shouldSkipShare(adapter: ToolAdapter, name: string, mergeSessions: boolean): boolean {
  // The marker describes the one directory it sits in, for either tool — never state to
  // share, back up, or hold against a profile in doctor.
  if (name === ADD_PENDING_MARKER) return true;
  // A tool that names the only entries it shares keeps every other one for the profile.
  if (adapter.sharedAllow) return !adapter.sharedAllow(name, mergeSessions);
  if (adapter.sharedSkipSet?.(mergeSessions).has(name)) return true;
  if (adapter.shouldSkipName?.(name, mergeSessions)) return true;
  return false;
}

async function mergeSessionFiles(sourceDir: string, primarySource: string) {
  const srcProjects = path.join(sourceDir, "projects");
  const dstProjects = path.join(primarySource, "projects");

  const srcStats = await lstat(srcProjects).catch(() => null);
  if (!srcStats || srcStats.isSymbolicLink()) return 0;
  if (!(await exists(dstProjects))) return 0;

  const slugs = await readdir(srcProjects, { withFileTypes: true });
  let merged = 0;

  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    const srcSlug = path.join(srcProjects, slug.name);
    const dstSlug = path.join(dstProjects, slug.name);
    await mkdir(dstSlug, { recursive: true });

    const items = await readdir(srcSlug, { withFileTypes: true });
    for (const item of items) {
      if (item.name === "sessions-index.json") continue;
      const dstItem = path.join(dstSlug, item.name);
      if (await exists(dstItem)) continue;
      try {
        await cp(path.join(srcSlug, item.name), dstItem, { recursive: true });
        merged++;
      } catch (e) {
        warn(`mergeSessionFiles: could not copy ${item.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    await rm(path.join(dstSlug, "sessions-index.json"), { force: true });
  }

  return merged;
}

/**
 * Move session-keyed record directories (`jobs/`, `teams/`) into the primary.
 *
 * Unlike `projects/`, these hold one self-contained directory per session id and no
 * index to rebuild, so a merge is a plain per-record move. Records are addressed by the
 * session id (`jobs/` uses its first 8 characters), which makes collisions across
 * accounts effectively impossible; where one does occur the primary's copy wins rather
 * than being overwritten.
 */
async function mergeRecordDirs(sourceDir: string, primarySource: string, kind: "jobs" | "teams") {
  const src = path.join(sourceDir, kind);
  const dst = path.join(primarySource, kind);

  const srcStats = await lstat(src).catch(() => null);
  if (!srcStats || srcStats.isSymbolicLink()) return 0;
  if (!(await exists(dst))) return 0;

  const entries = await readdir(src, { withFileTypes: true });
  let merged = 0;

  for (const entry of entries) {
    // Loose files at this level (jobs/pins.json) are whole-store state, not records;
    // merging them would mean merging their contents, so the primary's copy stands.
    if (!entry.isDirectory()) continue;

    const target = path.join(dst, entry.name);
    if (await exists(target)) continue;
    try {
      await cp(path.join(src, entry.name), target, { recursive: true });
      if (kind === "jobs") await rebaseJobTranscriptPath(target, sourceDir, primarySource);
      merged++;
    } catch (e) {
      warn(`mergeRecordDirs(${kind}): could not copy ${entry.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return merged;
}

/**
 * A job record stores the absolute path of its transcript, written against the config
 * dir it was created under. That path still resolves while the profile exists — its
 * `projects/` is a shared link to the primary — but it breaks the moment the profile
 * directory goes away, so the merged copy is rebased onto the primary.
 */
async function rebaseJobTranscriptPath(jobDir: string, sourceDir: string, primarySource: string) {
  const statePath = path.join(jobDir, "state.json");
  const state = await readJson<Record<string, unknown>>(statePath, {});
  const recorded = state.linkScanPath;
  if (typeof recorded !== "string") return;

  const prefix = sourceDir.endsWith(path.sep) ? sourceDir : sourceDir + path.sep;
  if (!recorded.startsWith(prefix)) return;

  state.linkScanPath = path.join(primarySource, recorded.slice(prefix.length));
  await writeJson(statePath, state);
}

/**
 * Fold a profile's own session state into the primary ahead of replacing it with shared
 * links. `setupSharedLinks` moves a local directory into a backup, and a backup under
 * ~/.clausona is invisible to the tool — so anything not merged here is gone from the
 * user's session and background lists.
 */
export async function mergeSessionState(sourceDir: string, primarySource: string) {
  await mergeSessionFiles(sourceDir, primarySource);
  await mergeRecordDirs(sourceDir, primarySource, "jobs");
  await mergeRecordDirs(sourceDir, primarySource, "teams");
}

/**
 * Whether `configDir` is `primarySource` itself: the same directory by where each resolves,
 * or by identity for another spelling of it. A profile there has nothing to share. Every
 * entry setupSharedLinks would link in it is the primary's own, so linking replaces each one
 * with a link to itself - and the skip-set pass, comparing each file with itself, takes it for
 * a shared link and deletes it: auth.json, the state databases, everything (#73).
 */
async function isPrimaryDir(configDir: string, primarySource: string): Promise<boolean> {
  const resolve = (dir: string) => realpath(dir).catch(() => path.resolve(dir));
  if ((await resolve(configDir)) === (await resolve(primarySource))) return true;
  return sameDirectory(configDir, primarySource);
}

/**
 * Why a profile registered on its tool's primary directory is left alone, and the registry
 * change that settles it. doctor reports it; repair and the session-mode toggle refuse with
 * it. With the primary registered under another id, the entry is a duplicate to remove. With
 * none, it is the primary profile missing only the mark that says so: removing it instead
 * would hand the tool's launches to another of its profiles.
 */
function primaryDirProblem(registry: Registry, id: string, profile: Profile): string {
  const home = homedir();
  const shown = profile.configDir.replace(home, "~");
  const registeredPrimary = Object.entries(registry.profiles).find(
    ([other, entry]) => other !== id && entry?.tool === profile.tool && entry.isPrimary,
  )?.[0];
  const fix = registeredPrimary
    ? `'${registeredPrimary}' already registers it as the primary, so remove this duplicate with 'clausona remove ${id}': that drops only the entry and leaves ${shown} as it is.`
    : `To keep it as ${profile.tool}'s primary profile, set "isPrimary": true on '${id}' in ${REGISTRY_PATH.replace(home, "~")}.`;
  return `'${id}' is registered on ${shown}, ${profile.tool}'s primary config directory itself, so clausona neither links nor repairs it. ${fix}`;
}

/** The timestamp in a backup's name: ISO 8601 with each `:` and `.` made `-`, which Windows refuses in a name. */
function backupStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** `<name>.<backupStamp()>`, with `-<n>` for a second backup of the name made in the same millisecond. */
const STAMPED_BACKUP = /^(.+)\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?$/;

/** A path in `backupDir` for a new backup of `name`, which nothing is at yet. */
async function freshBackupPath(backupDir: string, name: string): Promise<string> {
  await mkdir(backupDir, { recursive: true });
  const stamp = backupStamp();
  for (let n = 0; ; n++) {
    const candidate = path.join(backupDir, `${name}.${stamp}${n === 0 ? "" : `-${n}`}`);
    if (!(await exists(candidate))) return candidate;
  }
}

/**
 * Renames `source` to `dest`, or copies it there and removes it when the two are on different
 * filesystems. The copy is made under a name of its own beside `dest` and renamed into place
 * once whole, so one cut short is never taken for the entry itself.
 */
async function moveTo(source: string, dest: string) {
  try {
    await rename(source, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const partial = `${dest}.clausona-move-${process.pid}`;
    await rm(partial, { force: true, recursive: true });
    try {
      await cp(source, partial, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      if (await exists(dest)) throw Object.assign(new Error(`${dest} already exists`), { code: "EEXIST" });
      await rename(partial, dest);
    } catch (copyError) {
      await rm(partial, { force: true, recursive: true }).catch(() => {});
      throw copyError;
    }
    await rm(source, { force: true, recursive: true });
  }
}

/**
 * Moves `target` into a backup of its own, `<backupDir>/<name>.<timestamp>`. Every
 * replacement gets one: repair used to keep only the first backup of a name and then delete,
 * so a second repair lost what the profile had made since (#73). Resolves to the backup's path.
 */
async function setAside(target: string, backupDir: string, name: string): Promise<string> {
  const backup = await freshBackupPath(backupDir, name);
  await moveTo(target, backup);
  return backup;
}

/**
 * The backups in `backupDir` by the name of the entry each was set aside from, oldest first:
 * one from before backups were timestamped carries the entry's own name and counts as the
 * oldest, then each `<name>.<timestamp>` in the order they were made.
 */
async function backupsByName(backupDir: string): Promise<Map<string, string[]>> {
  const entries = (await readdir(backupDir).catch((): string[] => [])).map((entry) => {
    const match = STAMPED_BACKUP.exec(entry);
    return match
      ? { entry, name: match[1], stamp: match[2], count: Number(match[3] ?? 0) }
      : { entry, name: entry, stamp: "", count: 0 };
  });
  entries.sort((a, b) => (a.stamp === b.stamp ? a.count - b.count : a.stamp < b.stamp ? -1 : 1));
  const byName = new Map<string, string[]>();
  for (const { entry, name } of entries) byName.set(name, [...(byName.get(name) ?? []), path.join(backupDir, entry)]);
  return byName;
}

/**
 * Brings back each skip-set entry the profile no longer has from its newest backup: one the
 * profile kept for itself until it was shared (projects/ while sessions were merged) and now
 * keeps for itself again. A backup that is only a link to the primary's entry holds nothing
 * of the profile's own and is passed over. Copied, so the backup stays. A tool that names the
 * only entries it shares has settleUnshared instead.
 */
async function restoreSkippedFromBackup(
  adapter: ToolAdapter,
  configDir: string,
  primarySource: string,
  backupDir: string,
  mergeSessions: boolean,
) {
  if (!(await exists(backupDir))) return;
  const backups = await backupsByName(backupDir);
  for (const itemName of adapter.sharedSkipSet?.(mergeSessions) ?? []) {
    const target = path.join(configDir, itemName);
    if (await exists(target)) continue;
    for (const backupItem of [...(backups.get(itemName) ?? [])].reverse()) {
      if (await isLinkToPrimaryEntry(backupItem, primarySource, itemName)) continue;
      // Links as written: resolved, a relative one would point into the backup directory.
      await cp(backupItem, target, { recursive: true, verbatimSymlinks: true });
      break;
    }
  }
}

/**
 * restoreSkippedFromBackup for a tool that names the only entries it shares. Each entry the
 * profile keeps for itself and has none of comes back from its newest backup of the profile's
 * own: a database an older clausona set aside to link the primary's in its place, say, which
 * repair has just unlinked. Moved, not copied, as remove moves them: the profile holds it
 * again, and a second copy would be one more to clear from the backups. A SQLite database
 * comes back only with what putBackNewest finds of its companions. `only` limits it to those
 * names: init and add put back what they have just unlinked, and nothing else.
 */
async function restoreUnsharedFromBackup(
  adapter: ToolAdapter,
  configDir: string,
  primarySource: string,
  backupDir: string,
  mergeSessions: boolean,
  only?: ReadonlySet<string>,
) {
  if (!(await exists(backupDir))) return;
  const backups = await backupsByName(backupDir);
  for (const [name, copies] of backups) {
    if (only && !only.has(name)) continue;
    if (name === ADD_PENDING_MARKER || SQLITE_COMPANION.test(name)) continue;
    if (!shouldSkipShare(adapter, name, mergeSessions)) continue;
    if (await exists(path.join(configDir, name))) continue;
    const own = await ownBackups(copies, primarySource, name);
    if (own.length === 0) continue;
    await putBackNewest({ backups, name, own, configDir, primarySource, backupDir });
  }
}

/**
 * The files SQLite keeps beside a database. Each belongs to the one copy of the database it
 * was written beside: SQLite reads a write-ahead log or a hot journal into whatever database
 * it finds next to it, and one written beside another copy corrupts it.
 */
const SQLITE_COMPANION_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const SQLITE_COMPANION = /\.sqlite-(?:wal|shm|journal)$/;

/**
 * How far apart two backups set aside in one pass of setupSharedLinks can be. A pass renames
 * each entry in turn and takes milliseconds; this leaves room for a slow disk, and is far
 * shorter than the time between two repairs.
 */
const SAME_PASS_MS = 10_000;

/** When a backup was set aside, in ms; undefined for one from before backups were timestamped. */
function backupTime(backup: string): number | undefined {
  const stamp = STAMPED_BACKUP.exec(path.basename(backup))?.[2];
  return stamp ? Date.parse(stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z")) : undefined;
}

/**
 * Whether two backups were set aside in the same pass: both timestamped, and close enough in
 * time, or both from before backups were timestamped - that layout says nothing finer.
 */
function setAsideTogether(a: string, b: string): boolean {
  const [at, bt] = [backupTime(a), backupTime(b)];
  if (at === undefined || bt === undefined) return at === bt;
  return Math.abs(at - bt) <= SAME_PASS_MS;
}

/** The backups among `copies` that hold something of the profile's own, oldest first. */
async function ownBackups(copies: string[], primarySource: string, name: string): Promise<string[]> {
  const own: string[] = [];
  for (const copy of copies) {
    if (!(await isLinkToPrimaryEntry(copy, primarySource, name))) own.push(copy);
  }
  return own;
}

type PutBack = {
  backups: Map<string, string[]>;
  /** The entry, whose spot in `configDir` is empty. */
  name: string;
  /** Its backups of the profile's own, oldest first: the newest is the one put back. */
  own: string[];
  configDir: string;
  primarySource: string;
  /** Where anything in the way is set aside. */
  backupDir: string;
};

/**
 * Moves the newest of `own` back to `name`'s empty spot, and resolves to whether it did.
 *
 * A SQLite database is put back only with what can be told of its companions:
 *
 * - A companion's backup set aside in the same pass as the database comes back with it.
 * - A companion's backup set aside with no copy of the database, which the newest one could
 *   have been written with or not, makes it a guess: then nothing is put back, the database
 *   and its companions stay in the backups together, and it is said.
 * - A companion already beside the spot goes into a backup of its own when one set aside with
 *   the database comes back in its place, or when it was written after the database was set
 *   aside - for another copy, then, such as the primary's through a hard link. One untouched
 *   since then was left with it, and is kept, and said.
 *
 * Should a move fail part way, everything moved goes back where it was - the database and the
 * companions into the backups, what was in the way beside the spot - so a later repair finds
 * them as this one did.
 */
async function putBackNewest({ backups, name, own, configDir, primarySource, backupDir }: PutBack): Promise<boolean> {
  const newest = own.at(-1);
  if (!newest) return false;
  const target = path.join(configDir, name);
  if (!name.endsWith(".sqlite")) {
    await moveTo(newest, target);
    return true;
  }

  const shown = configDir.replace(homedir(), "~");
  // An untimestamped backup was copied when it was set aside, so its own time says when.
  const setAsideAt = backupTime(newest) ?? (await lstat(newest)).mtimeMs;
  const bring: Array<{ from: string; to: string }> = [];
  const inTheWay: Array<{ at: string; name: string }> = [];
  const keptBeside: string[] = [];
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    const companionName = `${name}${suffix}`;
    const companionTarget = path.join(configDir, companionName);
    const companions = await ownBackups(backups.get(companionName) ?? [], primarySource, companionName);
    const withIt = companions.filter((companion) => setAsideTogether(companion, newest)).at(-1);
    if (!withIt && companions.some((companion) => !own.some((copy) => setAsideTogether(companion, copy)))) {
      warn(
        `${name} was not put back into ${shown}: a backup of its ${suffix} was set aside on its own, and could belong to it or not. The copies are still in ${backupDir.replace(homedir(), "~")}; Codex starts a new ${name} meanwhile.`,
      );
      return false;
    }
    const present = await lstat(companionTarget).catch(() => null);
    if (present) {
      if (withIt || present.isSymbolicLink() || present.mtimeMs > setAsideAt) {
        inTheWay.push({ at: companionTarget, name: companionName });
      } else {
        keptBeside.push(companionName);
        continue;
      }
    }
    if (withIt) bring.push({ from: withIt, to: companionTarget });
  }

  // Each move done so far, to undo in reverse should a later one fail.
  const done: Array<{ from: string; to: string }> = [];
  try {
    for (const { at, name: companionName } of inTheWay) {
      done.push({ from: at, to: await setAside(at, backupDir, companionName) });
    }
    await moveTo(newest, target);
    done.push({ from: newest, to: target });
    for (const companion of bring) {
      await moveTo(companion.from, companion.to);
      done.push(companion);
    }
  } catch (error) {
    for (const { from, to } of done.reverse()) await moveTo(to, from).catch(() => {});
    throw error;
  }
  for (const companionName of keptBeside) {
    warn(
      `${name} was put back into ${shown} beside the ${companionName} already there, which has not changed since ${name} was set aside, so it is taken for that copy's. If Codex reports ${name} as damaged, move both aside.`,
    );
  }
  return true;
}

/**
 * Moves the profile's own -wal, -shm and -journal of `name` into backups, once `name` is a link
 * to the primary's database. They belong to the copy the link replaced, and were set aside in
 * the same pass so they come back with it. A link to the primary's companion holds nothing of
 * its own, and goes.
 */
async function setAsideCompanions(profileDir: string, primarySource: string, name: string, backupDir: string) {
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    const companionName = `${name}${suffix}`;
    const companion = path.join(profileDir, companionName);
    if (!(await exists(companion))) continue;
    const linkInfo = await inspectSharedLink(companion, path.join(primarySource, companionName));
    if (linkInfo.isSharedLink && linkInfo.pointsToSource && (await holdsNothingOfItsOwn(companion))) {
      await rm(companion, { force: true });
      continue;
    }
    await setAside(companion, backupDir, companionName);
  }
}

/**
 * The entries of `profileDir` that are links to the primary's entry of their name, holding
 * nothing of their own, which the profile is not to share: what setupSharedLinks takes out.
 */
async function unsharedLinks(
  adapter: ToolAdapter,
  profileDir: string,
  primarySource: string,
  mergeSessions: boolean,
): Promise<string[]> {
  const found: string[] = [];
  for (const { name } of await readdir(profileDir, { withFileTypes: true }).catch(() => [])) {
    if (!shouldSkipShare(adapter, name, mergeSessions)) continue;
    const target = path.join(profileDir, name);
    const linkInfo = await inspectSharedLink(target, path.join(primarySource, name));
    if (linkInfo.isSharedLink && linkInfo.pointsToSource && (await holdsNothingOfItsOwn(target))) found.push(name);
  }
  return found;
}

/**
 * What linking `configDir` and settling it will move that a running Codex has open: links to
 * the primary's entries the profile is to keep for itself, which go; the profile's own
 * databases a link to the primary's is to replace; and backups of its own that come back - all
 * of them for repair and the toggle, only those of what is unlinked for init and add. Nothing
 * for a tool that names what it does not share.
 */
async function codexStateToMove(
  adapter: ToolAdapter,
  configDir: string,
  primarySource: string,
  backupDir: string,
  mergeSessions: boolean,
  { restoreAll }: { restoreAll: boolean },
): Promise<{ unlinked: string[]; moving: string[] }> {
  if (!adapter.sharedAllow) return { unlinked: [], moving: [] };
  const unlinked = await unsharedLinks(adapter, configDir, primarySource, mergeSessions);
  const moving = new Set(unlinked);
  for (const { name } of await readdir(primarySource, { withFileTypes: true }).catch(() => [])) {
    if (!name.endsWith(".sqlite") || shouldSkipShare(adapter, name, mergeSessions)) continue;
    const target = path.join(configDir, name);
    if (!(await exists(target))) continue;
    if (!(await inspectSharedLink(target, path.join(primarySource, name))).pointsToSource) moving.add(name);
  }
  if (await exists(backupDir)) {
    for (const [name, copies] of await backupsByName(backupDir)) {
      if (!restoreAll && !unlinked.includes(name)) continue;
      if (name === ADD_PENDING_MARKER || SQLITE_COMPANION.test(name)) continue;
      if (!shouldSkipShare(adapter, name, mergeSessions)) continue;
      if (await exists(path.join(configDir, name))) continue;
      if ((await ownBackups(copies, primarySource, name)).length > 0) moving.add(name);
    }
  }
  return { unlinked, moving: [...moving].sort() };
}

/**
 * Refuses, unless `force`, to move `moving` in a Codex home where Codex is running: it has those
 * files open, and moved under it they split - its open copy goes on being written while the
 * profile's name leads to another. `retry` is the command that goes ahead anyway. A look that
 * timed out is no answer, and refuses the same: Codex may be running.
 */
async function refuseWhileCodexRuns(configDir: string, moving: string[], retry: string, force = false) {
  if (force || moving.length === 0) return;
  const running = await codexProcessesFor(configDir);
  if (running?.length === 0) return;
  const shown = configDir.replace(homedir(), "~");
  if (running === null) {
    throw new Error(
      `The check for a running Codex in ${shown} timed out: pgrep and ps did not answer in time. This would move files a running Codex has open: ${moving.join(", ")}. Nothing was changed. Run this again, or, with Codex quit in this profile, go ahead without the check: ${retry}`,
    );
  }
  throw new Error(
    `Codex is running in ${shown} (pid ${running.join(", ")}), and this would move files it has open: ${moving.join(", ")}. Quit Codex in this profile and stop its app-server daemon with 'CODEX_HOME=${shown} codex app-server daemon stop', then run this again. Nothing was changed. To go ahead while it runs: ${retry}`,
  );
}

/**
 * Refuses, unless `force`, to link `configDir` while Claude Code's background daemon runs there,
 * when that would take out the profile's link to the primary's `daemon/`. The daemon keeps its
 * control key, roster and session tokens in the directory the link leads to: taken out under it,
 * the profile's next client finds none of them and cannot reach it. `retry` is the command that
 * goes ahead anyway. A look that got no answer refuses the same: the daemon may be running. The
 * look never goes through the link, whose far end is the primary's daemon (claudeDaemonRunning).
 */
async function refuseWhileClaudeDaemonRuns(
  adapter: ToolAdapter,
  configDir: string,
  primarySource: string,
  mergeSessions: boolean,
  retry: string,
  force = false,
) {
  if (force || adapter.name !== "claude") return;
  if (!(await unsharedLinks(adapter, configDir, primarySource, mergeSessions)).includes("daemon")) return;
  const look = await claudeDaemonRunning(configDir);
  if (look.running === false) return;
  const shown = configDir.replace(homedir(), "~");
  if (look.running === null) {
    throw new Error(
      `The look for Claude Code's background daemon in ${shown} got no answer: its control socket neither took the connection nor refused it. This would take out the link to the primary's daemon/ a running daemon keeps its control key, roster and session tokens in. Nothing was changed. Run this again, or, with the daemon stopped in this profile, go ahead without the look: ${retry}`,
    );
  }
  // PowerShell on Windows, where an assignment before a command is not a thing; quoted, with a
  // quote in the path doubled, so the path is taken as it is. The variable is cleared after:
  // left set, every later `claude` in that window would run as this profile, since the shell
  // hook steps aside while CLAUDE_CONFIG_DIR is set.
  const stop =
    process.platform === "win32"
      ? `in PowerShell with \`$env:CLAUDE_CONFIG_DIR='${configDir.replaceAll("'", "''")}'; claude daemon stop; Remove-Item Env:CLAUDE_CONFIG_DIR\``
      : `with 'CLAUDE_CONFIG_DIR=${shown} claude daemon stop'`;
  throw new Error(
    `Claude Code's background daemon is running in ${shown}${look.pid === undefined ? "" : ` (pid ${look.pid})`}, and this would take out the link to the primary's daemon/ it keeps its control key, roster and session tokens in. Stop it ${stop}, then run this again. Nothing was changed. To go ahead while it runs: ${retry}`,
  );
}

/**
 * After setupSharedLinks, for a tool that names the only entries it shares: brings back from
 * the backups what the profile keeps for itself and has none of - only of `unlinked` unless
 * `restoreAll` - and says which of `unlinked`, the links setupSharedLinks took out, came back as
 * nothing, so none of them goes without a word. An entry the profile starts from a copy of
 * (copiedWhenUnlinked) is copied from the primary's in place of a link to it, and only then:
 * anywhere else the profile goes without, and is told the primary has one.
 */
async function settleUnshared(
  adapter: ToolAdapter,
  configDir: string,
  primarySource: string,
  backupDir: string,
  mergeSessions: boolean,
  unlinked: string[],
  { restoreAll }: { restoreAll: boolean },
) {
  if (!adapter.sharedAllow) return;
  const only = restoreAll ? undefined : new Set(unlinked);
  await restoreUnsharedFromBackup(adapter, configDir, primarySource, backupDir, mergeSessions, only);
  const shown = configDir.replace(homedir(), "~");
  for (const name of adapter.copiedWhenUnlinked ?? []) {
    const target = path.join(configDir, name);
    if (await exists(target)) continue;
    const source = path.join(primarySource, name);
    if (!(await stat(source).catch(() => null))?.isFile()) continue;
    if (unlinked.includes(name)) {
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
      warn(`${name} in ${shown} was a link to the primary's, and is now a copy of it, which this profile can change.`);
    } else {
      warn(
        `The primary's ${name} is not shared, and ${shown} has none of its own: copy it there if this account needs what it sets.`,
      );
    }
  }
  for (const name of unlinked) {
    if (await exists(path.join(configDir, name))) continue;
    warn(
      `${name} in ${shown} was a link to the primary's and is gone, and this profile had none of its own to put back. Codex makes a new one if it needs it. The primary's is unchanged.`,
    );
  }
}

/**
 * Whether deleting `target`, which inspectSharedLink called a link to the primary's entry,
 * loses nothing: it is a symbolic link, or one of several names of a file, whose content the
 * other names keep. inspectSharedLink follows the primary's entry, so when that entry is itself
 * a link into the profile, the profile's own file - one name, the only copy - reads as shared.
 */
async function holdsNothingOfItsOwn(target: string): Promise<boolean> {
  const targetStats = await lstat(target).catch(() => null);
  if (targetStats?.isSymbolicLink()) return true;
  return Boolean(targetStats?.isFile() && targetStats.nlink >= 2);
}

/** Whether `target` is a directory itself, not a link to one. */
async function isRealDirectory(target: string): Promise<boolean> {
  return Boolean((await lstat(target).catch(() => null))?.isDirectory());
}

/** Whether a backup is only a link to the primary's entry of that name - nothing of the profile's own. */
async function isLinkToPrimaryEntry(backupItem: string, primarySource: string, itemName: string): Promise<boolean> {
  const stats = await lstat(backupItem).catch(() => null);
  return Boolean(stats?.isSymbolicLink()) && (await readlink(backupItem)) === path.join(primarySource, itemName);
}

/** Marks the name a symbolic link is tried under before a file saved whole is replaced by one. */
const PROBE_LINK = ".clausona-link-";

/**
 * Replaces what stands at `target`, a file the tool saves whole, with a symbolic link to
 * `source`, once a probe has shown that one can be made. False when it still could not, with
 * `target` as it was.
 *
 * A hard link to the primary's file holds nothing of the profile's own, so it is removed, not
 * backed up: as the newest backup of the name it is what removing the profile would put back -
 * the primary's file, over the profile's own older backup. Anything else goes into a backup
 * first. The link is then made where the target was, and symlink never replaces anything, so a
 * save that lands in between is not overwritten. If the link is not made, what was there goes
 * back - while the spot is still empty.
 */
async function replaceWithSymlink(
  source: string,
  target: string,
  { name, backupDir, hardLinked }: { name: string; backupDir: string; hardLinked: boolean },
): Promise<boolean> {
  const sameFileAsSource =
    hardLinked && (await holdsNothingOfItsOwn(target)) && (await inspectSharedLink(target, source)).pointsToSource;
  const backup = sameFileAsSource ? undefined : await setAside(target, backupDir, name);
  if (sameFileAsSource) await rm(target, { force: true });
  const putBack = async () => {
    if (await exists(target)) return;
    if (backup) await moveTo(backup, target);
    else await link(source, target);
  };
  try {
    if (await createSharedLink(source, target, { isDirectory: false, hardLink: false })) return true;
  } catch (error) {
    await putBack().catch(() => {});
    throw error;
  }
  await putBack();
  return false;
}

/**
 * Said when a file the tool saves whole could not be shared: Windows would not make a
 * symbolic link, and a hard link would split at the file's next save. doctor goes on saying it.
 */
function warnUnshared(name: string, profileDir: string, hardLinked: boolean): void {
  const held = hardLinked
    ? "is still shared by a hard link, which its next save will split"
    : "is the profile's own copy, not shared with the primary's, since a hard link would split at its next save";
  warn(
    `${name} in ${profileDir} ${held}: Windows would not make a symbolic link. Turn on Developer Mode (or grant the "Create symbolic links" privilege), then run 'clausona repair' for this profile.`,
  );
}

/**
 * Links each entry the primary shares into the profile. Whatever stands where a link goes -
 * the profile's own file or directory, or a link that leads elsewhere or nowhere - is moved
 * into a backup of its own first; nothing of the profile's is deleted. Refuses a profile
 * directory that is the primary's own, and changes nothing then.
 */
export async function setupSharedLinks(
  adapter: ToolAdapter,
  profileDir: string,
  primarySource: string,
  mergeSessions = false,
  backupDir?: string,
) {
  if (await isPrimaryDir(profileDir, primarySource)) {
    throw new Error(
      `${profileDir.replace(homedir(), "~")} is the primary config directory itself, so it has nothing to share: linking it would replace each of its entries with a link to that same entry. Nothing was changed.`,
    );
  }
  const backupFor = (target: string) => {
    if (!backupDir) {
      throw new Error(
        `${target} would be replaced by a shared link, and there is no backup directory to move it into.`,
      );
    }
    return backupDir;
  };

  // A probe link left by a run that stopped before taking it out: a symbolic link under
  // clausona's own marker, which holds nothing. Nothing else with the marker is touched.
  for (const entry of await readdir(profileDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.includes(PROBE_LINK) && entry.isSymbolicLink()) {
      await rm(path.join(profileDir, entry.name), { force: true });
    }
  }

  const items = await readdir(primarySource, { withFileTypes: true });
  let linked = 0;

  for (const item of items) {
    const source = path.join(primarySource, item.name);

    if (shouldSkipShare(adapter, item.name, mergeSessions)) {
      // Remove links to the primary for skipped items (e.g. projects/ when separated). A link
      // holds nothing of its own: the entry stays in the primary.
      const target = path.join(profileDir, item.name);
      const linkInfo = await inspectSharedLink(target, source);
      if (linkInfo.isSharedLink && linkInfo.pointsToSource && (await holdsNothingOfItsOwn(target))) {
        await rm(target, { force: true, recursive: true });
      }
      continue;
    }
    const target = path.join(profileDir, item.name);
    // A file the tool saves whole is shared by a symbolic link or not at all: see rewritesWhole.
    const symlinkOnly = !item.isDirectory() && adapter.rewritesWhole?.(item.name) === true;
    const targetExists = await exists(target);
    if (targetExists) {
      const linkInfo = await inspectSharedLink(target, source);
      // Linked, even where the primary's own entry is a broken link: that is the primary's to fix.
      // Except a hard link to a file saved whole, which lasts only until its next save: that one
      // is made a symbolic link whenever one can be made - after Developer Mode is turned on, say.
      const hardLinked =
        symlinkOnly &&
        linkInfo.isSharedLink &&
        !(await lstat(target)).isSymbolicLink() &&
        (await holdsNothingOfItsOwn(target));
      if (linkInfo.isSharedLink && linkInfo.pointsToSource && !hardLinked) {
        linked += 1;
        continue;
      }
      if (symlinkOnly) {
        // Whether Windows makes a symbolic link here at all is tried first, under a name of its
        // own, so that where it refuses, what stands here is left exactly as it was.
        const backup = backupFor(target);
        const probe = `${target}${PROBE_LINK}${process.pid}-${Date.now()}`;
        if (!(await createSharedLink(source, probe, { isDirectory: false, hardLink: false }))) {
          warnUnshared(item.name, profileDir, hardLinked);
          continue;
        }
        await rm(probe, { force: true });
        if (await replaceWithSymlink(source, target, { name: item.name, backupDir: backup, hardLinked })) {
          linked += 1;
        } else {
          warnUnshared(item.name, profileDir, hardLinked);
        }
        continue;
      }
      await setAside(target, backupFor(target), item.name);
    }

    if (await createSharedLink(source, target, { isDirectory: item.isDirectory(), hardLink: !symlinkOnly })) {
      linked += 1;
      // A database's -wal, -shm and -journal are never linked: SQLite keeps its own beside the
      // file a symbolic link leads to. The profile's go with the copy the link replaced.
      if (item.name.endsWith(".sqlite")) {
        await setAsideCompanions(profileDir, primarySource, item.name, backupFor(target));
      }
      continue;
    }
    // Nothing stood here, and no symbolic link could be made: the profile starts from a copy of
    // the primary's file, and doctor goes on saying how to share it.
    await copyFile(source, target);
    warnUnshared(item.name, profileDir, false);
  }

  // The walk above only sees what the primary still has. A link made before its entry
  // stopped being shared, to a file the primary has since lost, would otherwise outlive
  // every repair while doctor keeps reporting it.
  const primaryNames = new Set(items.map((item) => item.name));
  for (const { name } of await readdir(profileDir, { withFileTypes: true }).catch(() => [])) {
    if (primaryNames.has(name) || !shouldSkipShare(adapter, name, mergeSessions)) continue;
    const target = path.join(profileDir, name);
    const source = path.join(primarySource, name);
    const linkInfo = await inspectSharedLink(target, source);
    if (linkInfo.isSharedLink && linkInfo.pointsToSource && (await holdsNothingOfItsOwn(target))) {
      await rm(target, { force: true, recursive: true });
    }
  }

  // A shared link whose target is gone, for an entry the primary no longer has. doctor
  // reports these and leaves them; taking them out is repair's, into a backup like the rest.
  for (const entry of await readdir(profileDir, { withFileTypes: true }).catch(() => [])) {
    if (primaryNames.has(entry.name) || shouldSkipShare(adapter, entry.name, mergeSessions)) continue;
    const target = path.join(profileDir, entry.name);
    const linkInfo = await inspectSharedLink(target, path.join(primarySource, entry.name));
    if (linkInfo.isSharedLink && !linkInfo.targetExists) {
      await setAside(target, backupFor(target), entry.name);
    }
  }

  return linked;
}

/**
 * How a plugin sync went: `ok` is false when any step of it failed, and `error` then says why;
 * `changed` says whether it rewrote a file - even one that failed half way may have.
 */
export type PluginSyncResult = { ok: boolean; changed: boolean; error?: string };

/**
 * Writes `value` as writeJson does, unless the file already holds the same JSON, and resolves
 * to whether it wrote. The plugin sync's own files are on its watch list, so rewriting them
 * unchanged would make the next launch find the sync due again, every time.
 *
 * The same JSON, not the same bytes: Claude Code rewrites these files in its own layout, and
 * a byte comparison took each of its rewrites for a change and rewrote the file in clausona's.
 * A file that does not parse is rewritten.
 */
async function writeJsonIfChanged(targetPath: string, value: unknown): Promise<boolean> {
  const current = await readFile(targetPath, "utf8").catch(() => null);
  if (current !== null) {
    try {
      if (JSON.stringify(JSON.parse(current)) === JSON.stringify(value)) return false;
    } catch {
      // Not JSON: written over below.
    }
  }
  await writeJson(targetPath, value);
  return true;
}

const readKnownMarketplaces = (configDir: string) =>
  readJson<Record<string, unknown>>(path.join(configDir, "plugins", "known_marketplaces.json"), {});

/** The config dirs of the registered Claude profiles. */
function claudeConfigDirs(registry: Registry | null): string[] {
  return Object.values(registry?.profiles ?? {}).flatMap((profile) =>
    profile?.tool === "claude" && typeof profile.configDir === "string" ? [profile.configDir] : [],
  );
}

/** The `source` of the marketplace cloned into `folder`, as its .git/config tells it, or null. */
async function gitOriginSource(folder: string) {
  const gitConfig = await readFile(path.join(folder, ".git", "config"), "utf8").catch(() => "");
  const url = gitConfig.match(/\[remote "origin"\][^[]*url\s*=\s*(.+)/)?.[1]?.trim();
  if (!url) return null;
  const repo = url.match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1];
  return repo ? { source: "github", repo } : { source: "git", url };
}

/**
 * The entry the sync writes, less its installLocation, for a folder under plugins/marketplaces
 * that a profile's known_marketplaces.json lacks: as another profile registered it, else from
 * the folder's own manifest and .git/config. Null when it writes none.
 */
async function folderMarketplaceEntry(folder: string, registry: Registry | null) {
  const name = path.basename(folder);
  // Claude Code clones into `<name>..clone` first, and that folder has a manifest too.
  if (name.includes("..")) return null;
  for (const configDir of claudeConfigDirs(registry)) {
    const entry = (await readKnownMarketplaces(configDir))[name];
    // A local one of the same name is not this folder: see addLocalMarketplaces.
    if (hasSourceObject(entry) && !isLocalMarketplace(entry)) return entry;
  }
  if (!(await exists(path.join(folder, ".claude-plugin", "marketplace.json")))) return null;
  const source = await gitOriginSource(folder);
  return source && { source, lastUpdated: new Date().toISOString() };
}

/**
 * Registers each local marketplace that the profile's plugin list names and its
 * known_marketplaces.json lacks, as another profile has it. No folder under plugins/marketplaces
 * brings such a one in, while the plugin sync does bring its plugins, which Claude Code would
 * then list and fail to load. The entry is copied unchanged, its paths being the user's own.
 * Passed over: one whose path is gone, and one whose installLocation was moved under that
 * profile's plugins/marketplaces, as `add` used to do in the primary.
 */
async function addLocalMarketplaces(configDir: string, registry: Registry | null, wrote: () => void): Promise<void> {
  const { installs } = await readInstallsFile(installsPath(configDir));
  // A plugin's id is `<plugin>@<marketplace>`.
  const named = new Set(Object.keys(installs ?? {}).map((id) => id.slice(id.lastIndexOf("@") + 1)));
  const known = await readKnownMarketplaces(configDir);
  let added = false;
  for (const name of named) {
    if (Object.hasOwn(known, name)) continue;
    for (const peer of claudeConfigDirs(registry)) {
      const entry = (await readKnownMarketplaces(peer))[name];
      if (!isLocalMarketplace(entry) || isManagedMarketplace(entry, peer)) continue;
      if (!(await stat(entry.source.path).catch(() => null))) continue;
      known[name] = entry;
      added = true;
      break;
    }
  }
  if (!added) return;
  await writeJson(path.join(configDir, "plugins", "known_marketplaces.json"), known);
  wrote();
}

/**
 * Rewrites a profile's known_marketplaces.json and installed_plugins.json so every path in
 * them points into its own config dir, and drops what is no longer on disk. The plugin list is
 * also kept in step with every other Claude profile's (see syncSharedInstalls): an install,
 * update or uninstall made in any of them reaches this one, and so does a local marketplace
 * one of its plugins comes from. An entry Claude Code would reject goes too. Never rejects: it
 * runs on the way to starting Claude, and a failure must not stop that.
 */
export async function syncPluginsJson(configDir: string, primarySource: string): Promise<PluginSyncResult> {
  let changed = false;
  try {
    const knownPath = path.join(configDir, "plugins", "known_marketplaces.json");
    const knownJson = await readJson<Record<string, unknown>>(knownPath, {});

    const marketplacesDir = path.join(primarySource, "plugins", "marketplaces");
    const marketplaceDirs = await readdir(marketplacesDir, { withFileTypes: true }).catch(() => []);
    const onDisk = new Set(marketplaceDirs.filter((e) => e.isDirectory()).map((e) => e.name));

    // Sync known_marketplaces.json
    const syncedKnown: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(knownJson)) {
      // Dropped, since Claude Code rejects the whole file over it. Its folder, if it is a
      // marketplace's, is registered again below.
      if (!hasSourceObject(entry)) continue;
      if (!isManagedMarketplace(entry, configDir)) {
        syncedKnown[name] = entry; // registered by the user from their own path — carry through
        continue;
      }
      if (!onDisk.has(name)) continue; // in JSON but not on disk → drop
      syncedKnown[name] = {
        ...entry,
        installLocation: path.join(configDir, "plugins", "marketplaces", name),
      };
    }

    const registry = await loadRegistry();
    for (const name of onDisk) {
      if (syncedKnown[name]) continue; // already handled above
      const entry = await folderMarketplaceEntry(path.join(marketplacesDir, name), registry);
      if (!entry) continue;
      syncedKnown[name] = { ...entry, installLocation: path.join(configDir, "plugins", "marketplaces", name) };
    }

    if (await writeJsonIfChanged(knownPath, syncedKnown)) changed = true;

    const wrote = () => {
      changed = true;
    };
    const sharers = await installSharers(configDir, primarySource, registry);
    if (sharers === null) {
      await syncOwnInstalls(configDir, primarySource, wrote);
    } else {
      const release = await acquireFileLock(PLUGIN_INSTALLS_LOCK_PATH, PLUGIN_INSTALLS_LOCK);
      if (!release) {
        return { ok: false, changed, error: `another clausona process held ${PLUGIN_INSTALLS_LOCK_PATH}` };
      }
      try {
        await syncSharedInstalls(primarySource, sharers, wrote);
      } finally {
        await release();
      }
    }
    // After the installs, which may just have brought in a plugin from one.
    await addLocalMarketplaces(configDir, registry, wrote);
    return { ok: true, changed };
  } catch (error) {
    // Never block Claude from launching - but say it failed, so the sync is not stamped done.
    return { ok: false, changed, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A file's text, or null when there is no file. Only that: a list or record that is there but
 * cannot be read - its permissions, a directory in its place - is no list, but it is not an
 * empty one either, and the sync gives up on it rather than write over what it may hold.
 */
async function readTextIfThere(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    // Named here: a failed read, as of a directory, carries no path of its own.
    throw Object.assign(new Error(`${filePath} cannot be read (${code ?? String(error)})`), { code, path: filePath });
  }
}

const installsPath = (configDir: string) => path.join(configDir, "plugins", "installed_plugins.json");
const installsRecordPath = (configDir: string) => path.join(configDir, "plugins", INSTALLS_RECORD_NAME);

/** Whether a plugin's installPath leads to a folder that is there, through any link. */
const installPathExists = (installPath: string) =>
  realpath(installPath).then(
    () => true,
    () => false,
  );

/** The config dirs whose plugin lists are kept in step, the primary first, and the one being synced. */
type InstallSharers = { dirs: string[]; own: string | null };

/** Whether `configDir` loads plugins from the primary's cache, through the link setupPluginsDir makes. */
async function sharesPluginCache(configDir: string, primarySource: string): Promise<boolean> {
  const primaryCache = await realpath(path.join(primarySource, "plugins", "cache")).catch(() => null);
  if (primaryCache === null) return false;
  return (await realpath(path.join(configDir, "plugins", "cache")).catch(() => null)) === primaryCache;
}

/**
 * The Claude config dirs whose plugin lists are kept in step: the primary's, and every
 * registered profile's whose plugins/cache is the primary's. A profile whose cache is a
 * directory of its own - the primary had none when it was set up - loads versions no other
 * profile can reach, and cannot reach theirs, so its list is left to itself, as all lists were
 * before they were shared. Each plugins/ once, so a profile whose plugins/ is the primary's,
 * linked whole by an older clausona, is the primary. `own` is `configDir` when it is one of the
 * others, null when it is the primary. Null when `configDir` keeps its own list.
 *
 * The registry's profiles only when the registry's primary is `primarySource`: they share
 * plugins with that one and no other.
 */
async function installSharers(
  configDir: string,
  primarySource: string,
  registry: Registry | null,
): Promise<InstallSharers | null> {
  const pluginsDir = pluginsDirKey;
  const primaryPlugins = await pluginsDir(primarySource);
  if ((await pluginsDir(configDir)) === primaryPlugins) {
    return { dirs: await sharingProfiles(primarySource, registry), own: null };
  }
  if (!(await sharesPluginCache(configDir, primarySource))) return null;
  // The profile being synced under the name it was given, wherever the registry has it.
  const ownPlugins = await pluginsDir(configDir);
  const others = await sharingProfiles(primarySource, registry);
  const keys = await Promise.all(others.map(pluginsDir));
  const dirs = keys.includes(ownPlugins)
    ? others.map((dir, index) => (keys[index] === ownPlugins ? configDir : dir))
    : [...others, configDir];
  return { dirs, own: configDir };
}

/** A config dir's plugins/ as it resolves, to tell two names for one directory apart from two directories. */
function pluginsDirKey(dir: string): Promise<string> {
  return realpath(path.join(dir, "plugins")).catch(() => path.resolve(path.join(dir, "plugins")));
}

/** The primary, then each registered Claude profile that shares its plugin cache, each plugins/ once. */
async function sharingProfiles(primarySource: string, registry: Registry | null): Promise<string[]> {
  const pluginsDir = pluginsDirKey;
  const dirs = [primarySource];
  const registeredPrimary = registry?.primarySources.claude ?? path.join(homedir(), ".claude");
  if (!registry || path.resolve(registeredPrimary) !== path.resolve(primarySource)) return dirs;
  const seen = new Set([await pluginsDir(primarySource)]);
  for (const profile of Object.values(registry.profiles)) {
    if (profile?.tool !== "claude" || typeof profile.configDir !== "string") continue;
    const key = await pluginsDir(profile.configDir);
    if (seen.has(key)) continue;
    seen.add(key);
    if (await sharesPluginCache(profile.configDir, primarySource)) dirs.push(profile.configDir);
  }
  return dirs;
}

/**
 * An installed_plugins.json: what it lists, and when it was last written. `installs` is null
 * when there is no list, or one that is not JSON, which lists nothing rather than nothing
 * installed. `foreign` is a list that is JSON but not one this reads - another Claude Code
 * version's, perhaps - which the sync gives up on and leaves as it is; a file that is not JSON
 * at all is broken, and is written over like a missing one. Rejects when the file is there but
 * cannot be read.
 */
async function readInstallsFile(
  filePath: string,
): Promise<{ raw: string | null; installs: PluginInstalls | null; foreign: boolean; changedAt: number }> {
  const raw = await readTextIfThere(filePath);
  if (raw === null) return { raw, installs: null, foreign: false, changedAt: 0 };
  const changedAt = (await stat(filePath).catch(() => null))?.mtimeMs ?? Date.now();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { raw, installs: null, foreign: false, changedAt };
  }
  const installs = parseInstalls(json);
  return { raw, installs, foreign: installs === null, changedAt };
}

/**
 * The sync of a profile that keeps its own list (see installSharers): the list, or a copy of
 * the primary's when it has none, with every path moved into the profile's config dir and every
 * record whose installPath is gone dropped.
 */
async function syncOwnInstalls(configDir: string, primarySource: string, wrote: () => void): Promise<void> {
  const own = await readInstallsFile(installsPath(configDir));
  if (own.foreign) throw new Error(`${installsPath(configDir)} is not a list this version reads`);
  const installs =
    own.installs ?? (await readInstallsFile(installsPath(primarySource))).installs ?? ({} as PluginInstalls);
  const synced: PluginInstalls = {};
  for (const [id, records] of Object.entries(installs)) {
    const kept: PluginRecord[] = [];
    for (const record of records) {
      if (typeof record.installPath !== "string") {
        kept.push(record);
        continue;
      }
      if (!(await installPathExists(record.installPath))) continue;
      kept.push({ ...record, installPath: relocateInstallPath(record.installPath, configDir) });
    }
    if (kept.length > 0) synced[id] = kept;
  }
  if (await writeJsonIfChanged(installsPath(configDir), { version: 2, plugins: synced })) wrote();
}

/** A file the plugin sync gives up on at every launch, whose profile it is, and whose sync it stops. */
type SyncBlocker = { owner: string; filePath: string; problem: string; fix: string; everyone: boolean };

/**
 * Each file that makes the plugin sync give up at every launch, among the profiles that share
 * the primary's plugins (see syncSharedInstalls). Every sync reads every one of their lists and
 * records, so one that is there but cannot be read holds up all of them, and so does the
 * primary's list in a form this version does not read. Another profile's list in such a form
 * holds up only that profile's own sync: the others pass over it.
 */
async function pluginSyncBlockers(primarySource: string, registry: Registry): Promise<SyncBlocker[]> {
  const blockers: SyncBlocker[] = [];
  const unreadable = (owner: string, filePath: string, error: unknown): SyncBlocker => ({
    owner,
    filePath,
    problem: `cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)})`,
    fix: "Make it readable, or move it aside.",
    everyone: true,
  });
  for (const owner of await sharingProfiles(primarySource, registry)) {
    const list = installsPath(owner);
    const record = installsRecordPath(owner);
    try {
      if ((await readInstallsFile(list)).foreign) {
        blockers.push({
          owner,
          filePath: list,
          problem: "is not a list this version of clausona reads",
          fix: "A newer Claude Code may have written it: update clausona with 'clausona update'.",
          everyone: owner === primarySource,
        });
      }
    } catch (error) {
      blockers.push(unreadable(owner, list, error));
    }
    await readInstallsRecord(record).catch((error: unknown) => blockers.push(unreadable(owner, record, error)));
  }
  return blockers;
}

/**
 * What doctor says about a non-primary Claude profile's plugin list: only what its next launch
 * will not put right on its own. A list that differs from the primary's because a plugin was
 * installed, updated or uninstalled in one of them since this profile was last synced is not
 * among it - that is every profile but one after each `claude plugin update`, and the next
 * launch of each brings it in step.
 *
 * - `plugins_cache_not_shared`: the profile does not reach the primary's plugin cache, so its
 *   list is not kept in step at all. repair links the cache.
 * - `plugin_sync_blocked`: a list or record the sync gives up on every time (see
 *   pluginSyncBlockers), which only fixing that file settles. Said on the profile whose file it
 *   is, and on every other profile it holds up.
 * - `installed_plugins_differ`: the lists differ although this profile's sync has run since
 *   either of them, or its record, last changed. repair runs the sync again.
 */
async function pluginInstallsIssues(
  configDir: string,
  primarySource: string,
  blockers: () => Promise<SyncBlocker[]>,
): Promise<DoctorIssue[]> {
  const home = homedir();
  // With no cache in the primary there is nothing to link, and nothing installed to share.
  if ((await realpath(path.join(primarySource, "plugins", "cache")).catch(() => null)) === null) return [];
  if (!(await sharesPluginCache(configDir, primarySource))) {
    const cache = path.join(configDir, "plugins", "cache");
    const message = (await exists(cache))
      ? `plugins/cache is not the primary's plugin cache, so plugins installed here and in the other profiles do not reach each other. Repair links it and sets what is there aside in the profile's backup; a plugin only that cache held has to be installed again.`
      : `plugins/ has no cache linked to the primary's, so plugins installed in the other profiles do not reach this one. Repair links it.`;
    return [{ kind: "plugins_cache_not_shared", severity: "warning", message }];
  }

  const all = await blockers();
  const mine = all.find((blocker) => blocker.owner === configDir);
  const everyone = all.find((blocker) => blocker.everyone);
  if (mine) {
    const reach = mine.everyone
      ? "the plugin sync of every profile gives up at every launch, not only this one's, and no profile's plugins follow the others'"
      : "this profile's plugin sync gives up at every launch, and its plugins do not follow the others'";
    const message = `${mine.filePath.replace(home, "~")} ${mine.problem}, so ${reach}. ${mine.fix}`;
    return [{ kind: "plugin_sync_blocked", severity: "warning", message }];
  }
  if (everyone) {
    const message = `The plugin sync of every profile is held up by ${everyone.filePath.replace(home, "~")}, which ${everyone.problem}, so this profile's plugins do not follow the others' either. ${everyone.fix}`;
    return [{ kind: "plugin_sync_blocked", severity: "warning", message }];
  }

  let own: Awaited<ReturnType<typeof readInstallsFile>>;
  let primary: Awaited<ReturnType<typeof readInstallsFile>>;
  try {
    [own, primary] = await Promise.all([installsPath(configDir), installsPath(primarySource)].map(readInstallsFile));
  } catch {
    return []; // Unreadable only since the blockers were looked for: the next doctor says so.
  }

  // Synced since the lists last changed - the stamp is taken before a sync reads anything - and
  // by this version, which leaves a record: then the next launch has nothing more to do.
  const mtime = async (filePath: string) => (await stat(filePath).catch(() => null))?.mtimeMs;
  const stamp = await mtime(path.join(configDir, "plugins", PLUGIN_SYNC_STAMP_NAME));
  const record = await mtime(installsRecordPath(configDir));
  if (stamp === undefined || record === undefined) return [];
  for (const changed of [own.changedAt, primary.changedAt, record]) if (changed >= stamp) return [];
  const differences = describeDifferences(
    relocateInstalls(own.installs ?? {}, primarySource),
    relocateInstalls(primary.installs ?? {}, primarySource),
    home,
  );
  if (differences.length === 0) return [];
  const shown = differences.slice(0, 3).join("; ");
  const more = differences.length > 3 ? `; and ${differences.length - 3} more` : "";
  return [
    {
      kind: "installed_plugins_differ",
      severity: "warning",
      message: `plugins/installed_plugins.json differs from the primary's (${shown}${more}), although its plugin sync has run since either changed.`,
    },
  ];
}

/**
 * A profile's record (see INSTALLS_RECORD_NAME): `plugins`, the list as clausona last wrote it
 * there or read it, and on the primary's, `shared`, the shared list, which also holds what
 * `plugins` was written without because its folder was not on disk. Null when there is none,
 * or what is there is not a record, as for a profile never synced. Rejects when it is there but
 * cannot be read: taken for none, it would make every plugin the profile lists an install.
 */
async function readInstallsRecord(
  filePath: string,
): Promise<{ plugins: PluginInstalls; shared: PluginInstalls | null; changedAt: number } | null> {
  const raw = await readTextIfThere(filePath);
  if (raw === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const plugins = parseInstalls(json);
  if (plugins === null) return null;
  const sharedJson = (json as { shared?: unknown }).shared;
  const shared = sharedJson === undefined ? null : parseInstalls({ version: 2, plugins: sharedJson });
  const changedAt = (await stat(filePath).catch(() => null))?.mtimeMs ?? 0;
  return { plugins, shared, changedAt };
}

/**
 * The sync of a profile whose plugin list is kept in step with the others (see installSharers
 * and mergeInstalls): what each of them changed since its record is folded into the shared
 * list, kept in the primary's record, and that goes to the primary's list and to `own`'s, the
 * profile being synced - less each record whose folder is not on disk. Such a record stays in
 * the shared list, and is back in every list once its folder is.
 *
 * Every other profile's list is left as it is until its own sync - Claude Code may be running
 * there - but its record moves on to the list just read from it, so what it changed is folded
 * in once. Left behind, the record would bring an install back after another profile
 * uninstalled it.
 *
 * Gives up, writing nothing, on a list or record that is there but cannot be read, and on the
 * primary's or `own`'s list in a form this does not read.
 */
async function syncSharedInstalls(primarySource: string, sharers: InstallSharers, wrote: () => void): Promise<void> {
  const lists = await Promise.all(
    sharers.dirs.map(async (dir) => {
      const file = await readInstallsFile(installsPath(dir));
      const record = await readInstallsRecord(installsRecordPath(dir));
      return {
        dir,
        file,
        record,
        // Under the primary's config dir, where the shared list keeps its paths.
        current: file.installs && relocateInstalls(file.installs, primarySource),
      };
    }),
  );
  const [primary] = lists;
  const own = sharers.own === null ? primary : lists.find((list) => list.dir === sharers.own);
  // The two lists this writes, in a form it does not read: written over, they would lose what
  // they hold, and read around, every plugin in the primary's would read as uninstalled.
  for (const list of [primary, own]) {
    if (!list) throw new Error(`no plugin list to sync for ${sharers.own ?? primarySource}`);
    if (list.file.foreign) throw new Error(`${installsPath(list.dir)} is not a list this version reads`);
  }
  if (!primary) return;

  // The shared list as the last sync left it. With no record anywhere this is the first sync,
  // which takes every profile's list as it is; once there are records, a profile without one -
  // never synced, or linked to the primary's cache only now - is mostly an old copy of the
  // shared list, and only what it changed since the last sync counts.
  //
  // A primary with neither its record nor a list this can read has lost the shared list, and
  // that is no empty one: every other profile's list matches its own record then, and would add
  // nothing, so each of them would be emptied in turn. It is rebuilt as the first sync builds
  // it, from every profile's list, the most recently updated record of each place.
  const recorded = lists.flatMap((list) => (list.record ? [list.record] : []));
  const rebuild = recorded.length === 0 || (primary.record === null && primary.current === null);
  const start = rebuild ? null : (primary.record?.shared ?? primary.record?.plugins ?? primary.current);
  const joinedAfter = rebuild ? undefined : Math.max(...recorded.map((record) => record.changedAt));

  // Whether each installPath is still there, asked once per path. Every list here is under the
  // primary's config dir, and every profile here reaches the primary's cache, so once is enough.
  const paths = new Set<string>();
  for (const installs of [start, ...lists.map((list) => list.current)]) {
    for (const records of Object.values(installs ?? {})) {
      for (const record of records) if (typeof record.installPath === "string") paths.add(record.installPath);
    }
  }
  const onDisk = new Set<string>();
  await Promise.all(
    [...paths].map(async (installPath) => {
      if (await installPathExists(installPath)) onDisk.add(installPath);
    }),
  );
  const loads = (record: PluginRecord) => typeof record.installPath !== "string" || onDisk.has(record.installPath);

  const shared = mergeInstalls(
    start,
    lists.map((list) => ({
      current: list.current,
      // Rebuilding, each list counts whole, as on a first sync, records or not.
      base: rebuild ? null : (list.record?.plugins ?? null),
      changedAt: list.file.changedAt,
    })),
    { loads, joinedAfter },
  );
  const loadable = loadableInstalls(shared, loads);

  const writeList = async (dir: string, installs: PluginInstalls) => {
    if (await writeJsonIfChanged(installsPath(dir), { version: 2, plugins: installs })) wrote();
  };
  // Not watched, so writing one is no change to report. None and an empty one read the same,
  // so a profile with nothing installed is given none.
  const writeRecord = async (dir: string, installs: PluginInstalls, sharedList?: PluginInstalls) => {
    const empty = isEmptyInstalls(installs) && (sharedList === undefined || isEmptyInstalls(sharedList));
    if (empty && !(await exists(installsRecordPath(dir)))) return;
    await writeJsonIfChanged(installsRecordPath(dir), {
      note: INSTALLS_RECORD_NOTE,
      version: 2,
      plugins: installs,
      ...(sharedList === undefined ? {} : { shared: sharedList }),
    });
  };

  // Claude Code may be running in the primary, or in another session of this profile, and
  // rewrite its list while this one was merging. Written over, that install or uninstall would
  // be lost; so the sync gives up instead, unstamped, and the next launch finds the list changed.
  // This narrows the window to the moment between this read and the write; it cannot close it.
  for (const list of new Set([primary, own])) {
    if (list && (await readTextIfThere(installsPath(list.dir))) !== list.file.raw) {
      throw new Error(`${installsPath(list.dir)} changed while it was synced`);
    }
  }

  // A primary with no list and nothing to list is given none, as before lists were shared.
  if (!isEmptyInstalls(loadable) || primary.file.raw !== null) await writeList(primarySource, loadable);
  await writeRecord(primarySource, loadable, shared);
  if (sharers.own !== null) {
    await writeList(sharers.own, relocateInstalls(loadable, sharers.own));
    await writeRecord(sharers.own, loadable);
  }
  for (const list of lists.slice(1)) {
    if (list.dir === sharers.own || list.current === null) continue;
    await writeRecord(list.dir, list.current);
  }
}

async function mergePluginFiles(profilePluginsDir: string, primaryPluginsDir: string): Promise<void> {
  // 1. Merge marketplaces dirs
  try {
    const srcMarketplaces = path.join(profilePluginsDir, "marketplaces");
    const dstMarketplaces = path.join(primaryPluginsDir, "marketplaces");
    const marketplaceDirs = await readdir(srcMarketplaces, { withFileTypes: true }).catch(() => []);
    for (const entry of marketplaceDirs) {
      if (!entry.isDirectory()) continue;
      const dst = path.join(dstMarketplaces, entry.name);
      if (await exists(dst)) continue;
      try {
        await cp(path.join(srcMarketplaces, entry.name), dst, { recursive: true });
      } catch {
        // best-effort
      }
    }
  } catch {
    // best-effort
  }

  // 2. Merge cache items
  try {
    const srcCache = path.join(profilePluginsDir, "cache");
    const dstCache = path.join(primaryPluginsDir, "cache");
    const cacheItems = await readdir(srcCache, { withFileTypes: true }).catch(() => []);
    for (const entry of cacheItems) {
      const dst = path.join(dstCache, entry.name);
      if (await exists(dst)) continue;
      try {
        await cp(path.join(srcCache, entry.name), dst, { recursive: true });
      } catch {
        // best-effort
      }
    }
  } catch {
    // best-effort
  }

  // 3. Merge known_marketplaces.json entries
  try {
    const srcKnown = await readJson<Record<string, unknown>>(
      path.join(profilePluginsDir, "known_marketplaces.json"),
      {},
    );
    const dstKnownPath = path.join(primaryPluginsDir, "known_marketplaces.json");
    const dstKnown = await readJson<Record<string, unknown>>(dstKnownPath, {});
    let changed = false;
    for (const [name, entry] of Object.entries(srcKnown)) {
      if (dstKnown[name] || !hasSourceObject(entry)) continue;
      // A local marketplace's installLocation is the user's own path, not one to move.
      dstKnown[name] = isLocalMarketplace(entry)
        ? entry
        : { ...entry, installLocation: path.join(primaryPluginsDir, "marketplaces", name) };
      changed = true;
    }
    if (changed) await writeJson(dstKnownPath, dstKnown);
  } catch {
    // best-effort
  }

  // 4. Merge installed_plugins.json entries (v2 format: { version, plugins: { name: [entries] } })
  try {
    type PluginEntry = Record<string, unknown> & { installPath?: string };
    type InstalledPlugins = { version?: number; plugins?: Record<string, PluginEntry[]> };
    const srcInstalled = await readJson<InstalledPlugins>(path.join(profilePluginsDir, "installed_plugins.json"), {
      plugins: {},
    });
    const dstInstalledPath = path.join(primaryPluginsDir, "installed_plugins.json");
    const dstInstalled = await readJson<InstalledPlugins>(dstInstalledPath, { version: 2, plugins: {} });
    const dstPlugins = dstInstalled.plugins ?? {};
    let changed = false;
    for (const [pluginName, entries] of Object.entries(srcInstalled.plugins ?? {})) {
      if (dstPlugins[pluginName]) continue;
      dstPlugins[pluginName] = entries.map((entry) => {
        if (entry.installPath) {
          const pluginsIdx = entry.installPath.indexOf("/plugins/");
          const newInstallPath =
            pluginsIdx !== -1
              ? path.join(primaryPluginsDir, entry.installPath.slice(pluginsIdx + "/plugins/".length))
              : entry.installPath;
          return { ...entry, installPath: newInstallPath };
        }
        return entry;
      });
      changed = true;
    }
    if (changed) await writeJson(dstInstalledPath, { version: dstInstalled.version ?? 2, plugins: dstPlugins });
  } catch {
    // best-effort
  }
}

/**
 * Links each entry of the primary's plugins/ into the profile's own plugins/. What stands
 * where a link goes is moved into one backup for the run, `<backupDir>/plugins.<timestamp>/`,
 * under its own name, with a copy of the two JSON files the sync is about to rewrite.
 * Removing the profile moves each item back into its plugins/ wherever the profile has none
 * of it by then; the rest stays in the backup, and is named.
 *
 * Resolves to how the plugin sync it ends with went, or undefined when the primary has no
 * plugins/ and there was nothing to set up.
 */
async function setupPluginsDir(
  profileDir: string,
  primarySource: string,
  backupDir: string,
): Promise<PluginSyncResult | undefined> {
  // setupSharedLinks refuses this first; checked again because what follows deletes the same way.
  if (await isPrimaryDir(profileDir, primarySource)) {
    throw new Error(
      `${profileDir.replace(homedir(), "~")} is the primary config directory itself. Nothing was changed.`,
    );
  }
  const primaryPlugins = path.join(primarySource, "plugins");
  if (!(await exists(primaryPlugins))) return;

  const profilePlugins = path.join(profileDir, "plugins");

  // Migration: remove wholesale symlink if present
  const profilePluginsStats = await lstat(profilePlugins).catch(() => null);
  if (profilePluginsStats?.isSymbolicLink()) {
    await rm(profilePlugins);
  }

  await mkdir(profilePlugins, { recursive: true });

  const items = await readdir(primaryPlugins, { withFileTypes: true });
  let setAsideDir: string | undefined;
  for (const item of items) {
    if (PLUGINS_PATH_FILES.has(item.name)) continue; // syncPluginsJson handles these
    // The primary's own plugin sync stamp, or one being written. Linked, every profile's stamp
    // would be the primary's, and a sync of one would mark them all done.
    if (item.name.startsWith(PLUGIN_SYNC_STAMP_NAME)) continue;
    // Nor clausona's record of the primary's plugin list: linked, a profile's sync would write
    // its own over it, and the primary's next one would read installs and uninstalls into that.
    if (item.name.startsWith(INSTALLS_RECORD_NAME)) continue;

    const source = path.join(primaryPlugins, item.name);
    const target = path.join(profilePlugins, item.name);
    const targetExists = await exists(target);
    if (targetExists) {
      const linkInfo = await inspectSharedLink(target, source);
      if (linkInfo.isSharedLink && linkInfo.pointsToSource) continue;
      if (!setAsideDir) {
        setAsideDir = await freshBackupPath(backupDir, "plugins");
        await mkdir(setAsideDir);
        // The sync below drops each entry whose directory is no longer on disk, so the two
        // files go into the backup as they are now, beside what is set aside.
        for (const name of PLUGINS_PATH_FILES) {
          await cp(path.join(profilePlugins, name), path.join(setAsideDir, name)).catch(() => {});
        }
      }
      await moveTo(target, path.join(setAsideDir, item.name));
    }
    await createSharedLink(source, target, { isDirectory: item.isDirectory() });
  }

  return syncPluginsJson(profileDir, primarySource);
}

/**
 * Whether Windows refuses this user a file symlink - no Developer Mode, no "Create symbolic
 * links" privilege - tried once on a file of its own in a temp directory. False off Windows,
 * and when the try fails for any other reason: then nothing says the privilege is what is missing.
 */
async function fileSymlinksRefused(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "clausona-symlink-probe-"));
    const source = path.join(dir, "source");
    await writeFile(source, "");
    return !(await createSharedLink(source, path.join(dir, "link"), { isDirectory: false, hardLink: false }));
  } catch {
    return false;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux" };

/**
 * What to know about a profile's config directory that does not stop it working: that it is
 * too long a path for a Unix socket the tool binds inside it. A socket path has to fit in
 * sun_path, and the tool does not say when it does not. Said by add, add --from and init as
 * a warning - nothing is refused for it - and by doctor.
 *
 * Measured from the directory's real path, since that is where the socket is bound.
 */
export async function configDirWarnings(
  tool: ToolName,
  configDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const sockets = getAdapter(tool).unixSockets ?? [];
  if (sockets.length === 0 || socketPathLimit(platform) === undefined) return [];
  const resolved = await realpath(configDir).catch(() => path.resolve(configDir));
  const warnings: string[] = [];
  for (const socket of sockets) {
    const overlong = overlongSocketPath(resolved, socket.path, platform);
    if (!overlong) continue;
    const system = PLATFORM_NAMES[platform] ?? platform;
    warnings.push(
      `${configDir} is too long a path for ${toolProduct(tool)}: ${socket.purpose} binds a socket at ${overlong.socketPath}, which is ${overlong.bytes} bytes where ${system} allows ${overlong.limit}, so it fails without saying so - keep the directory's real path to ${overlong.dirLimit} bytes or fewer`,
    );
  }
  return warnings;
}

/**
 * Codex settings that put this profile's SQLite state - threads, memories, logs - somewhere
 * other than its own CODEX_HOME, and with it every other profile's that has the same setting:
 * `sqlite_home` in the config.toml the profile reads, normally the primary's through a shared
 * link, or CODEX_SQLITE_HOME in the environment doctor runs in, which a profile started from
 * the same shell inherits. The key wins over the variable, so only one is reported. A value
 * the profile's own env map gives the variable is the profile's alone, and is left be.
 */
async function sqliteHomeIssues(
  profile: Profile,
  primarySource: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorIssue[]> {
  const configPath = path.join(profile.configDir, "config.toml");
  const config = await readFile(configPath, "utf8").catch(() => "");
  if (tomlRootValue(config, "sqlite_home") !== undefined) {
    const shared =
      !profile.isPrimary &&
      primarySource !== undefined &&
      (await inspectSharedLink(configPath, path.join(primarySource, "config.toml"))).pointsToSource;
    return [
      {
        kind: "shared_sqlite_home",
        severity: "warning",
        message: `sqlite_home is set in ${configPath}${shared ? " (shared with the primary)" : ""}, so Codex keeps this profile's SQLite state - threads, memories, logs - in the directory it names, along with every other profile that reads it - remove it to keep each account's state in its own CODEX_HOME`,
      },
    ];
  }
  const ownValue = envMapOf(profile.env)?.CODEX_SQLITE_HOME;
  if (env.CODEX_SQLITE_HOME?.trim() && ownValue === undefined) {
    return [
      {
        kind: "shared_sqlite_home",
        severity: "warning",
        message:
          "CODEX_SQLITE_HOME is set in this environment, so every Codex profile started from it keeps its SQLite state - threads, memories, logs - in that one directory rather than in its own CODEX_HOME - unset it to keep each account's state apart",
      },
    ];
  }
  return [];
}

export async function validateConfigDir(
  inputPath: string,
  registeredDirs: string[],
): Promise<{ error: string } | { account: { tool: ToolName; configDir: string; email: string; orgName?: string } }> {
  const configDir = inputPath.replace(/^~(?=$|[\\/])/, homedir());
  if (!(await exists(configDir))) {
    return { error: "Directory not found" };
  }
  if (registeredDirs.includes(configDir)) {
    return { error: "This directory is already registered" };
  }

  for (const adapter of allAdapters()) {
    const account = await adapter.readAccountInfo(configDir);
    if (account) {
      return { account: { tool: adapter.name, configDir, email: account.email, orgName: account.orgName } };
    }
  }

  return { error: "No valid Claude or Codex account found at this path" };
}

export async function discoverAccounts(): Promise<DiscoveredAccount[]> {
  const home = homedir();
  const out: DiscoveredAccount[] = [];

  const entries = await readdir(home, { withFileTypes: true });
  for (const adapter of allAdapters()) {
    const matchingDirs = entries
      .filter((e) => e.isDirectory() && adapter.configDirPattern.test(e.name))
      .map((e) => path.join(home, e.name))
      .sort();

    for (const configDir of matchingDirs) {
      const account = await adapter.readAccountInfo(configDir);
      if (!account) continue;

      const resolvedConfig = await realpath(configDir).catch(() => configDir);
      const resolvedPrimary = await realpath(adapter.defaultConfigDir(home)).catch(() =>
        adapter.defaultConfigDir(home),
      );
      const isPrimary = resolvedConfig === resolvedPrimary;

      // Per-tool credential gate (Claude on macOS: the Keychain, or the plaintext file
      // Claude Code falls back to when the Keychain refuses its write)
      if (adapter.keychainServiceName && adapter.hasKeychainCredential) {
        const service = adapter.keychainServiceName({ homeDir: home, configDir: resolvedConfig });
        if (
          process.platform === "darwin" &&
          !(await adapter.hasKeychainCredential(service)) &&
          !(await adapter.hasFallbackCredential?.(configDir))
        ) {
          continue;
        }
      }

      const jsonPath =
        adapter.name === "claude"
          ? claudeJsonPathForConfigDir({ homeDir: home, configDir })
          : path.join(configDir, "auth.json");

      out.push({
        tool: adapter.name,
        configDir,
        jsonPath,
        email: account.email,
        orgName: account.orgName,
        keychainService: adapter.keychainServiceName?.({ homeDir: home, configDir: resolvedConfig }) ?? "",
        isPrimary,
      });
    }
  }

  return out;
}

/**
 * Why profiles.json cannot be used, as one line with its remedy, or null when it can - or
 * is not there at all, which is a clausona that has not been set up.
 *
 * `loadRegistry` reads a file it cannot use exactly as it reads no file, and the other
 * commands are content with that. The doctor is not: it printed an empty report, which
 * says nothing is wrong. JSON.parse's own message is not passed on - it quotes the text
 * around the error, and the file can hold a key command's command line.
 */
export async function registryProblem(): Promise<string | null> {
  let reason: string;
  try {
    const parsed: unknown = JSON.parse(await readFile(REGISTRY_PATH, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return null;
    reason = "it is not a JSON object";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    reason = error instanceof SyntaxError ? "it is not valid JSON" : `it could not be opened (${code ?? "unknown"})`;
  }
  // There is no copy of it under ~/.clausona/backups to point at: that holds each
  // profile's own files, never the registry.
  return `${REGISTRY_PATH.replace(homedir(), "~")} could not be read: ${reason}. Fix it by hand, or move it aside and run 'clausona init' to set clausona up again.`;
}

/**
 * The error for a command that needs the registry and got none from `loadRegistry`. A file
 * that is there but cannot be read is reported as that, with its remedy: "not initialized"
 * sent the user to `init`, which replaced the file and every API profile in it.
 */
export async function noRegistryError(): Promise<Error> {
  return new Error((await registryProblem()) ?? "clausona is not initialized. Run `clausona init` first.");
}

/** Reads the registry, migrating a v1 file in place. Only call it holding the registry lock. */
async function readRegistryLocked(): Promise<Registry | null> {
  const raw = await readJson<unknown>(REGISTRY_PATH, null);
  if (raw === null) return null;
  if (!isV1Registry(raw)) return raw as Registry;

  // Migrate v1 → v2 in place with backups

  // 1. Backup the v1 profiles.json (only if backup doesn't already exist)
  const regBak = `${REGISTRY_PATH}.v1.bak`;
  if (!(await exists(regBak))) {
    await cp(REGISTRY_PATH, regBak).catch((e) =>
      warn(`migration: could not backup profiles.json: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  const v1 = raw as RegistryV1;
  const migrated = migrateRegistryV1toV2(v1);
  await writeJson(REGISTRY_PATH, migrated);
  // A registry write like any other, so it takes the launch scripts rendered from the old
  // file with it, as saveRegistry does - and, like it, under the lock.
  await invalidateLaunchCache(CLAUSONA_DIR);

  // 2. Backup directory layout migration: backups/<name>/ → backups/claude/<name>/
  const backupsDir = path.join(CLAUSONA_DIR, "backups");
  const backupEntries = await readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of backupEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "claude" || entry.name === "codex") continue; // already-new layout
    const src = path.join(backupsDir, entry.name);
    const dst = path.join(backupsDir, "claude", entry.name);
    await mkdir(path.dirname(dst), { recursive: true });
    await rename(src, dst).catch((e) =>
      warn(`migration: could not move backup ${entry.name}: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  // 3. Usage store key rename: <name> → claude:<name>
  const usageRaw = await readJson<Record<string, unknown> | null>(USAGE_PATH, null);
  if (usageRaw && Object.keys(usageRaw).some((k) => !k.includes(":"))) {
    const usageBak = `${USAGE_PATH}.v1.bak`;
    if (!(await exists(usageBak))) {
      await cp(USAGE_PATH, usageBak).catch((e) =>
        warn(`migration: could not backup usage.json: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    const renamed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(usageRaw)) {
      renamed[k.includes(":") ? k : `claude:${k}`] = v;
    }
    await writeJson(USAGE_PATH, renamed);
  }

  process.stderr.write(
    "  clausona migrated registry to v2 (codex support enabled). Open a new terminal to activate the codex() wrapper.\n",
  );
  return migrated;
}

export async function loadRegistry(): Promise<Registry | null> {
  const raw = await readJson<unknown>(REGISTRY_PATH, null);
  if (raw === null || !isV1Registry(raw)) return raw as Registry | null;
  // Migrating rewrites the file, which makes it a registry write like any other.
  return withRegistryLock(readRegistryLocked);
}

/** Writes the registry as given. Only updateRegistry calls it, holding the registry lock. */
async function saveRegistry(registry: Registry) {
  // Owner-only: it holds each API profile's command: key source, whose command line can
  // carry a vault token, and every env map in plain text.
  await writeJson(REGISTRY_PATH, registry, 0o600);
  // Every launch script in the cache was rendered from the file just replaced. They go after
  // the rename and before the lock does: a launch rendering meanwhile sees profiles.json
  // change under it and writes nothing, and a hook that looks in between finds its script
  // older than profiles.json and does not read it.
  await invalidateLaunchCache(CLAUSONA_DIR);
}

/**
 * Runs `fn` holding the registry lock, or resolves to undefined without running it while
 * another process holds the lock. For work worth doing only when it costs the caller nothing:
 * writing the launch cache, which a launch must never wait for, and which is better skipped
 * while someone else is changing the registry the script was rendered from.
 */
export async function tryWithRegistryLock<T>(fn: () => Promise<T>): Promise<T | undefined> {
  const release = await acquireFileLock(REGISTRY_LOCK_PATH, { staleMs: REGISTRY_LOCK_STALE_MS, waitMs: 0 });
  if (!release) return undefined;
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function withRegistryLock<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(REGISTRY_LOCK_PATH, {
    staleMs: REGISTRY_LOCK_STALE_MS,
    waitMs: REGISTRY_LOCK_WAIT_MS,
  });
  if (!release) {
    throw new Error(
      `Timed out waiting for another clausona process to release ${REGISTRY_LOCK_PATH}. If none is running, delete that file and try again.`,
    );
  }

  try {
    return await fn();
  } finally {
    await release();
  }
}

/**
 * Changes the registry as it stands when the change is written, not as it stood when
 * the caller started. `update` gets a copy read under the lock and returns the registry
 * to save, or null to leave the file untouched.
 *
 * Every writer goes through here because loading early and saving late silently
 * reverts whatever was written in between: `add` holds its copy across an interactive
 * login that takes minutes, and used to drop profiles other adds registered meanwhile.
 * Keep slow work out of `update` — every other writer waits for it.
 */
export async function updateRegistry<R extends Registry | null>(
  update: (current: Registry | null) => R | Promise<R>,
): Promise<R> {
  return withRegistryLock(async () => {
    const next = await update(await readRegistryLocked());
    if (next) await saveRegistry(next);
    return next;
  });
}

export async function loadUsageStore() {
  return readJson<UsageStore>(USAGE_PATH, {});
}

export async function initializeRegistry(options: {
  accounts: DiscoveredAccount[];
  profileNames: Record<string, string>;
  /** A bare claude profile name the user picked; leave it out when nobody chose one. */
  defaultProfile?: string;
  mergeSessions?: boolean;
  mergeSessionsMap?: Record<string, boolean>;
  /** Goes ahead in a Codex profile where Codex is running, as repair's `force` does. */
  force?: boolean;
}) {
  // A profiles.json that cannot be read loads as no registry, and a registry rebuilt from
  // that replaces the file - with every API profile in it, which discovery cannot find again.
  const problem = await registryProblem();
  if (problem) throw new Error(problem);
  const existing = await loadRegistry();
  // API profiles are not discovered, so a registry rebuilt from what init found would drop
  // them, and with them the only reference to their stored key, config dir and backup.
  // They are carried over exactly as they are.
  const carried = Object.entries(existing?.profiles ?? {}).filter(([, profile]) => profile.kind === "api");
  const carriedDirs = new Set(carried.map(([, profile]) => path.resolve(profile.configDir)));
  // An account found in an API profile's own directory is that profile, not a new one.
  const accounts = options.accounts.filter((account) => !carriedDirs.has(path.resolve(account.configDir)));
  // An account the caller left unnamed is named exactly as the init command names it.
  const names = await proposeInitProfileNames(accounts, existing, options.profileNames);

  // Every name is checked before anything is written. A new name gets the same rules as
  // `add`: the name rule, and no two ids of one tool that differ only by case - they would
  // share a backup directory on a case-insensitive filesystem. An account re-registered
  // under the name it already has creates nothing, so a name from before the rules keeps
  // working: renaming it would strand its backup and everything keyed by its id.
  const planned: Array<{ account: DiscoveredAccount; id: string; backupDir: string | null; kept: boolean }> = [];
  const initIds = new Map<string, { id: string; kept: boolean; api?: boolean }>(
    carried.map(([id]) => [foldProfileName(id), { id, kept: false, api: true }]),
  );
  for (const account of accounts) {
    const name = names[account.configDir];
    const id = profileId(account.tool, name);
    const registered = existing?.profiles[id];
    const kept =
      registered?.tool === account.tool && path.resolve(registered.configDir) === path.resolve(account.configDir);
    if (!kept) {
      const nameCheck = validateProfileName(name);
      if (!nameCheck.ok) throw new Error(nameCheck.error);
    }
    const clash = initIds.get(foldProfileName(id));
    if (clash?.api) throw new Error(`'${clash.id}' is an API profile, which init keeps. Give '${id}' another name.`);
    if (clash?.id === id) throw new Error(`Two accounts are both named '${id}'. Give each account its own name.`);
    if (clash && !(clash.kept && kept)) {
      throw new Error(
        `'${clash.id}' and '${id}' name the same profile (names are compared without case). Give each account its own name.`,
      );
    }
    initIds.set(foldProfileName(id), { id, kept });
    // An account on the tool's own directory is the primary, whatever the caller marked it:
    // set up as a profile of its own, it would be linked to itself (#73).
    const toolPrimary = getAdapter(account.tool).defaultConfigDir(homedir());
    if (!account.isPrimary && (await isPrimaryDir(account.configDir, toolPrimary))) {
      throw new Error(
        `Cannot set up ${account.configDir.replace(homedir(), "~")} as '${id}': it is ${account.tool}'s primary config directory, which every profile shares. Register it as the primary profile instead.`,
      );
    }
    // Resolved now, so a kept name the containment guard refuses stops init before it writes.
    const backupDir = account.isPrimary ? null : backupDirFor(CLAUSONA_DIR, account.tool, name);
    // A re-registered profile goes on using its own backup. A new name gets the add paths'
    // rule: a directory already there that holds something belongs to someone else. Derived
    // names are steered around those, so only a name the caller chose can land on one.
    if (backupDir && !kept && (await backupDirOccupied(backupDir))) throw backupDirTaken(backupDir, id);
    // Before anything is written: what setting the profile up would move under a running Codex.
    if (backupDir) {
      const merge = options.mergeSessionsMap?.[account.configDir] ?? options.mergeSessions ?? false;
      const adapter = getAdapter(account.tool);
      const { moving } = await codexStateToMove(adapter, account.configDir, toolPrimary, backupDir, merge, {
        restoreAll: false,
      });
      await refuseWhileCodexRuns(account.configDir, moving, "clausona init --auto --force", options.force);
      await refuseWhileClaudeDaemonRuns(
        adapter,
        account.configDir,
        toolPrimary,
        merge,
        "clausona init --auto --force",
        options.force,
      );
    }
    planned.push({ account, id, backupDir, kept });
  }

  await ensureStorage();

  const home = homedir();
  // Build per-tool primary sources from the adapter defaults; only include tools with at least one profile
  const primarySources: Registry["primarySources"] = {};
  for (const { tool } of [...accounts, ...carried.map(([, profile]) => profile)]) {
    if (!primarySources[tool]) {
      primarySources[tool] = getAdapter(tool).defaultConfigDir(home);
    }
  }

  const registry: Registry = {
    version: 2,
    primarySources,
    activeProfiles: {},
    profiles: {},
  };

  for (const { account, id, backupDir, kept } of planned) {
    const mergeSessions = account.isPrimary
      ? undefined
      : (options.mergeSessionsMap?.[account.configDir] ?? options.mergeSessions ?? false);
    registry.profiles[id] = {
      tool: account.tool,
      configDir: account.configDir,
      email: account.email,
      orgName: account.orgName,
      isPrimary: account.isPrimary,
      mergeSessions,
    };

    if (backupDir) {
      const merge = mergeSessions ?? false;
      if (!kept) {
        await claimBackupDir(backupDir, id);
      } else if (!(await exists(backupDir))) {
        await mkdir(backupDir, { recursive: true });
      }
      // Per-item backup happens inside setupSharedLinks; no need to copy the full dir.
      const adapter = getAdapter(account.tool);
      const primary = primarySources[account.tool];
      if (!primary) {
        throw new Error(`primarySource for ${account.tool} not set — registry build invariant violated`);
      }
      if (merge && account.tool === "claude") {
        await mergeSessionState(account.configDir, primary);
      }
      const unlinked = await unsharedLinks(adapter, account.configDir, primary, merge);
      await setupSharedLinks(adapter, account.configDir, primary, merge, backupDir);
      // What init unlinked comes back from the backups now, before Codex starts a fresh one in
      // its place; nothing else in them, which is repair's to weigh.
      await settleUnshared(adapter, account.configDir, primary, backupDir, merge, unlinked, { restoreAll: false });
      if (account.tool === "claude") {
        await mergePluginFiles(path.join(account.configDir, "plugins"), path.join(primary, "plugins"));
        await setupPluginsDir(account.configDir, primary, backupDir);
      }
    }
  }

  // Init replaces the registry, but what it keeps of the old one - the API profiles, and the
  // active profiles - is taken from the registry as it is when init writes, not as it was when
  // init began: an API profile added, changed or removed while the accounts above were being
  // set up stays that way. An account's id wins over one registered in that time.
  const saved = await updateRegistry((current) => {
    for (const [id, profile] of Object.entries(current?.profiles ?? {})) {
      if (profile.kind !== "api" || registry.profiles[id]) continue;
      registry.profiles[id] = profile;
      registry.primarySources[profile.tool] ??= getAdapter(profile.tool).defaultConfigDir(home);
    }

    // A default the user picked wins for the tool it names - a bare name, so claude. A tool
    // nobody chose for keeps the profile that was active, API or subscription, while it is still
    // registered, and otherwise gets its first account. `init --auto` never chooses, so running
    // it again leaves the active profiles as they were.
    const picked = options.defaultProfile === undefined ? undefined : profileId("claude", options.defaultProfile);
    for (const tool of ALL_TOOLS) {
      const active = current?.activeProfiles[tool];
      const next =
        (tool === "claude" && picked && registry.profiles[picked] ? picked : undefined) ??
        (active && registry.profiles[active]?.tool === tool ? active : undefined) ??
        planned.find((p) => p.account.tool === tool)?.id;
      if (next) registry.activeProfiles[tool] = next;
    }
    return registry;
  });
  // A name that now means something else - gone, new, or on another directory or account - must
  // not go on showing the reading it had. One init found as it was keeps its reading: running init
  // again is no reason to ask every usage endpoint over, and an API profile's reading holds what
  // its budget counts from.
  for (const id of new Set([...Object.keys(existing?.profiles ?? {}), ...Object.keys(saved.profiles)])) {
    const before = existing?.profiles[id];
    const after = saved.profiles[id];
    if (before?.configDir !== after?.configDir || before?.email !== after?.email) await forgetQuota(id);
  }
  // A directory init found can be an interrupted add's, holding the account it signed in
  // to. Registered, it is that profile's, as a --from import makes it.
  for (const { account } of planned) {
    await rm(path.join(account.configDir, ADD_PENDING_MARKER), { force: true }).catch(() => {});
  }
  await writeJson(USAGE_PATH, {});

  // Seed seenSessions for each registered profile (claude only — codex usage tracking is v1 OOS).
  // usage.json was just reset, so a carried API profile needs it as much as any other.
  for (const [id, { tool, configDir }] of Object.entries(saved.profiles)) {
    if (tool === "claude") {
      await seedSeenSessions(id, configDir);
    }
  }

  return registry;
}

export type ListProfilesOptions = {
  /** Attach plan quota from each tool's usage endpoint. Off for callers that must stay offline. */
  quota?: boolean;
  /** Bypass the quota cache and re-fetch. */
  refresh?: boolean;
  /** Renew lapsed access tokens instead of reporting them as expired. Default on. */
  renew?: boolean;
  /**
   * Attach the endpoint block and the env map.
   *
   * Off by default, and deliberately: `list --json` is JSON.stringify of exactly this
   * array, and neither belongs in a listing that gets piped into a file or a log. The api
   * block holds a reference rather than a key, but a reference names an environment
   * variable or a whole command line, and the env map is free-form.
   *
   * The TUI asks for it because its preview panel is a screen rather than a pipe, and
   * "what is this profile" is the question the panel exists to answer. Both come through
   * `redactProfile`, so it still shows where the key is read from and never what it is.
   */
  detail?: boolean;
};

/**
 * The plan of a profile's subscription by name, as its tool keeps it with the sign-in (`readPlan`),
 * or undefined: an API profile has none, and a tool may keep none. Read from disk, never asked for.
 */
export async function profilePlan(profile: Pick<Profile, "tool" | "kind" | "configDir">): Promise<string | undefined> {
  if (profile.kind === "api") return undefined;
  // A hand-edited registry can name a tool there is no adapter for; its row lists without a plan.
  const adapter = getAdapter(profile.tool) as ReturnType<typeof getAdapter> | undefined;
  return adapter?.readPlan?.(profile.configDir).catch(() => undefined);
}

export async function listProfiles(options: ListProfilesOptions = {}): Promise<ProfileListItem[]> {
  const registry = await loadRegistry();
  if (!registry) {
    return [];
  }

  const usage = await loadUsageStore();
  const now = new Date().toISOString(); // summarizeUsage interprets cutoffs in the runtime's local timezone

  const entries = Object.entries(registry.profiles);

  let quotas: Record<string, QuotaSnapshot> = {};
  if (options.quota) {
    // An API profile has no plan limits and no OAuth credential. Left in, readCredential
    // returns null and the row renders as `missing`, which reads like an expired account.
    const targets: QuotaTarget[] = entries
      .filter(([, profile]) => profile.kind !== "api")
      .map(([id, profile]) => ({
        id,
        tool: profile.tool,
        configDir: profile.configDir,
        account: profile.email,
      }));
    // Its spend is shown as it was last read, by `route budget` or a routed run: reading it here
    // would send its key to its provider on every list.
    const api = entries.filter(([, profile]) => profile.kind === "api").map(([id]) => id);
    const [plans, spend] = await Promise.all([
      collectQuotas(targets, { refresh: options.refresh, renew: options.renew }),
      cachedQuotas(api),
    ]);
    quotas = { ...shownSpend(spend), ...plans };
  }
  const planNames = await Promise.all(entries.map(([, profile]) => profilePlan(profile)));

  return entries.map(([id, profile], at) => {
    const plan = planNames[at];
    const records = usage[id]?.records ?? [];
    const model = profileModel(profile);
    // Redacted like every other path that prints a profile: the dashboard draws these.
    const shown = options.detail ? redactProfile(profile) : undefined;
    return {
      name: id,
      tool: profile.tool,
      kind: shownKind(profile.kind),
      email: profile.email,
      // Stored before `checkLabel` refused a key-shaped one, or by hand.
      label: shownLabel(profile.label),
      orgName: profile.orgName,
      configDir: profile.configDir,
      isPrimary: Boolean(profile.isPrimary),
      isActive: registry.activeProfiles[profile.tool] === id,
      mergeSessions: profile.mergeSessions,
      // The one value from the env map that is listed - by name, never by widening to the
      // map. Absent rather than undefined, so a profile without one gains no key.
      ...(model === undefined ? {} : { model }),
      ...(shown ? { api: shown.api, env: shown.env } : {}),
      ...(plan === undefined ? {} : { plan }),
      quota: quotas[id],
      today: summarizeUsage({ now, period: "today", records }),
      week: summarizeUsage({ now, period: "week", records }),
      month: summarizeUsage({ now, period: "month", records }),
      total: summarizeUsage({ now, period: "all", records }),
    };
  });
}

/**
 * Resolves quota for already-listed profiles. Split out from listProfiles so the TUI
 * can paint immediately and fill quota in once the network settles.
 */
export async function fetchProfileQuotas(
  items: Pick<ProfileListItem, "name" | "tool" | "kind" | "configDir" | "email">[],
  options: { refresh?: boolean; renew?: boolean } = {},
): Promise<Record<string, QuotaSnapshot>> {
  const [plans, spend] = await Promise.all([
    collectQuotas(
      // Same exclusion as listProfiles: an API profile has no plan quota to read, so
      // asking for one costs a credential lookup and answers `missing`.
      items
        .filter((item) => item.kind !== "api")
        .map((item) => ({ id: item.name, tool: item.tool, configDir: item.configDir, account: item.email })),
      options,
    ),
    // Its spend as last read, as listProfiles shows it: the dashboard resolves no key.
    cachedQuotas(items.filter((item) => item.kind === "api").map((item) => item.name)),
  ]);
  return { ...shownSpend(spend), ...plans };
}

/**
 * API profiles' cached readings as a listing shows them: the state, when, and the `budget`
 * window. Not the spend behind it - totals and the periods' baselines - which is the cache's own
 * bookkeeping, and would reach `list --json` as if it were something to rely on.
 */
function shownSpend(snapshots: Record<string, QuotaSnapshot>): Record<string, QuotaSnapshot> {
  return Object.fromEntries(
    Object.entries(snapshots).map(([id, snapshot]): [string, QuotaSnapshot] => [
      id,
      { state: snapshot.state, fetchedAt: snapshot.fetchedAt, ...(snapshot.budget ? { budget: snapshot.budget } : {}) },
    ]),
  );
}

export async function setActiveProfileByName(id: string) {
  const next = await updateRegistry((current) => {
    if (!current?.profiles[id]) {
      throw new Error(`Profile '${id}' not found.`);
    }
    return setActiveProfile(current, id);
  });
  return next.profiles[id];
}

export async function getUsageSummary(profileId_: string | null, period: UsagePeriod) {
  const registry = await loadRegistry();
  if (!registry) {
    return null;
  }

  const usage = await loadUsageStore();
  const now = new Date().toISOString(); // summarizeUsage interprets cutoffs in the runtime's local timezone

  if (profileId_) {
    const records = usage[profileId_]?.records ?? [];
    return summarizeUsage({ now, period, records });
  }

  return Object.fromEntries(
    Object.keys(registry.profiles).map((id) => [
      id,
      summarizeUsage({ now, period, records: usage[id]?.records ?? [] }),
    ]),
  );
}

/** The account id an account file names; undefined where it names none, or does not parse. */
async function accountIdIn(file: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { oauthAccount?: { accountUuid?: unknown } } | null;
    const id = parsed?.oauthAccount?.accountUuid;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Copies of other accounts' account files in the primary's `backups/`, one finding per account.
 * Claude Code saves a copy of `.claude.json` there as `.claude.json.backup.<ms>`, and while a
 * profile linked the primary's `backups/`, the profile's copies landed there too. When the
 * primary's `.claude.json` is lost, Claude Code suggests restoring the newest copy, which could be
 * another account's. Each is named by the profile whose account it is, or as another account's;
 * nothing from inside the files is said. Nothing is deleted: the finding says how.
 */
async function foreignAccountBackups(registry: Registry, primaryId: string, configDir: string): Promise<DoctorIssue[]> {
  const home = homedir();
  const own = await accountIdIn(claudeJsonPathForConfigDir({ homeDir: home, configDir }));
  if (!own) return [];
  const dir = path.join(configDir, "backups");
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) =>
    name.startsWith(".claude.json.backup."),
  );
  if (names.length === 0) return [];

  const profiles = new Map<string, string>();
  for (const [id, other] of Object.entries(registry.profiles)) {
    if (id === primaryId || other.tool !== "claude" || other.kind === "api" || typeof other.configDir !== "string")
      continue;
    const account = await accountIdIn(claudeJsonPathForConfigDir({ homeDir: home, configDir: other.configDir }));
    if (account && account !== own && !profiles.has(account)) profiles.set(account, id);
  }
  // By the profile each is of, "" for another account's.
  const byProfile = new Map<string, string[]>();
  for (const name of names.sort()) {
    const account = await accountIdIn(path.join(dir, name));
    if (!account || account === own) continue;
    const profile = profiles.get(account) ?? "";
    byProfile.set(profile, [...(byProfile.get(profile) ?? []), name]);
  }

  const shownDir = dir.replace(home, "~");
  return [...byProfile.entries()]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([profile, files]) => {
      const copies = files.length === 1 ? "1 copy" : `${files.length} copies`;
      // Each name quoted whole, a sync tool's "(1)" or a quote in it included: after the `~` on
      // POSIX, so the shell still expands it; in PowerShell, where `del` takes one path, as a list.
      const remove =
        process.platform === "win32"
          ? `Remove-Item -LiteralPath ${files.map((name) => `'${path.join(dir, name).replaceAll("'", "''")}'`).join(",")}`
          : `rm ${files.map((name) => path.join(shownDir, `'${name.replaceAll("'", "'\\''")}'`)).join(" ")}`;
      return {
        kind: "foreign_account_backup",
        severity: "warning",
        // "Probably": a primary once signed in to that account keeps its own older copies of it too.
        message: `${shownDir} holds ${copies} of ${profile ? `${profile}'s` : "another account's"} .claude.json (${files.join(", ")}), probably saved there by ${profile ? "that profile while it" : "a profile that"} linked this folder. When .claude.json is lost, Claude Code suggests restoring the newest copy here, which could put that account in place of this one. Claude Code keeps the five newest copies, so ${files.length === 1 ? "this one goes" : "these go"} once it has saved five newer ones. ${files.length === 1 ? "It" : "They"} can be deleted now: ${remove}`,
      } satisfies DoctorIssue;
    });
}

/**
 * doctor's finding for a profile entry linked to the primary's that the profile is to keep for
 * itself, which repair unlinks: what the link does, where the tool says, and the repair. An
 * entry the tool says nothing about is a link made before it joined the skip set.
 */
function unsharedLinkIssue(adapter: ToolAdapter, name: string, id: string): DoctorIssue {
  const risk = adapter.unsharedRisk?.(name);
  if (!risk) return { kind: "stale_symlink", message: `${name} is symlinked to primary but should not be shared` };
  return {
    kind: risk.risk === "wrong_account" ? "wrong_account_link" : "shared_account_state",
    message: `${name} links to the primary's, ${risk.why}. \`clausona repair ${id}\` removes the link.`,
  };
}

/**
 * How long doctor's key check lets a key command, or the Keychain, take. The command keeps the
 * terminal doctor was run from, where it can ask for a PIN or a passphrase, and the Keychain can
 * ask in a dialog, so the limit is generous; past it, the read is ended and the key reported
 * unavailable, rather than doctor waiting on it for good.
 */
const KEY_CHECK_LIMIT_MS = 60_000;

export async function doctorProfiles(
  options: {
    /**
     * Resolve each API profile's key, which for a `command:` source runs the command. The
     * dashboard turns it off: it reads doctor on open and after every change, and a vault
     * round-trip or a touch-ID prompt there held the whole screen on Loading.
     */
    resolveSecrets?: boolean;
    /**
     * `false` reads each key without the terminal, in a group of its own, as a spend read does:
     * the Health check screen holds the terminal in raw mode, and a key command's prompt there
     * would compete with it for input.
     */
    terminal?: boolean;
  } = {},
): Promise<DoctorProfileResult[]> {
  const { resolveSecrets = true, terminal = true } = options;
  const registry = await loadRegistry();
  if (!registry) {
    return [];
  }

  const results: DoctorProfileResult[] = [];
  const home = homedir();
  const codexProfiles = Object.values(registry.profiles).filter((profile) => profile.tool === "codex").length;
  // Tried at most once a run, and only when a profile holds a copy it would explain.
  let refused: Promise<boolean> | undefined;
  const symlinksRefused = () => {
    refused ??= fileSymlinksRefused();
    return refused;
  };
  // Looked for at most once a run too: every profile that shares plugins reads the same files.
  let blockers: Promise<SyncBlocker[]> | undefined;
  const syncBlockers = (primarySource: string) => () => {
    blockers ??= pluginSyncBlockers(primarySource, registry);
    return blockers;
  };

  for (const [id, profile] of Object.entries(registry.profiles)) {
    const issues: DoctorIssue[] = [];

    // Any kind. A list or a string where the env map belongs is applied as nothing, and
    // printed as `<hidden>`, so this is where it is found. `null` and `[]` are not: they
    // apply exactly what `{}` does.
    const envMap = envMapOf(profile.env);
    if (envMap === undefined) {
      issues.push({ kind: "invalid_env_map", message: invalidEnvMapMessage(id) });
    } else {
      // A map with a number, a boolean or null in it: launch drops those entries.
      for (const key of nonStringEnvKeys(envMap)) {
        issues.push({ kind: "invalid_env_map", message: nonStringEnvValueMessage(id, key) });
      }
    }
    // Any kind but the two there are - a hand edit - is read as a subscription everywhere,
    // which a profile meant as an API one is not. Not quoted: it can carry anything.
    if (profile.kind !== undefined && profile.kind !== "subscription" && profile.kind !== "api") {
      issues.push({
        kind: "invalid_profile_kind",
        message: `the profile's kind in ~/.clausona/profiles.json is not subscription or api, so clausona treats it as a subscription profile - remove it with 'clausona remove ${id}' and add it again under a new name, since remove keeps the config directory and the old name stays taken`,
      });
    }

    const primarySource = registry.primarySources[profile.tool];
    const adapter = getAdapter(profile.tool);

    /**
     * An API profile pointing at a directory that is not there. Everything the shared-link
     * and plugins checks would say about it is a consequence of that one absence, and each
     * of those findings carries "run 'clausona repair'" in its own text - a command that
     * fails with ENOENT in exactly this state, because it symlinks into a directory it does
     * not create. So they are skipped and the profile is left with the one instruction that
     * works.
     *
     * Only for an API profile, and deliberately: a subscription profile in the same state
     * reports the same findings it always has, because a registry without API profiles has
     * to produce the report it produced before they existed. The same misleading advice is
     * reachable there; closing it is a change to subscription behaviour, and belongs to
     * whoever can decide that.
     */
    const configDirMissing = profile.kind === "api" && !(await exists(profile.configDir));

    if (profile.kind === "api") {
      // An API profile has no account JSON and no Claude Code credential, by design, so
      // the checks below would report every healthy one as broken. These take their place.
      const settingsPath = path.join(profile.configDir, "settings.json");
      issues.push(
        ...evaluateApiHealth({
          id,
          profile,
          configDirExists: !configDirMissing,
          // The outcome, and nothing else. resolveSecret returns the key itself: it is
          // awaited and dropped in the same expression so no binding ever holds it.
          // Not for a source clausona does not know, which evaluateApiHealth reports itself,
          // and not when the caller asked for no key to be resolved: then it goes unchecked.
          secret:
            resolveSecrets && profile.api && isKnownSecretSource(profile.api.secret)
              ? await resolveSecret(id, profile.api.secret, undefined, {
                  limitMs: KEY_CHECK_LIMIT_MS,
                  ...(terminal ? {} : { terminal: false }),
                })
                  .then(() => ({ ok: true }) as const)
                  .catch((error: unknown) => ({
                    ok: false as const,
                    error: error instanceof Error ? error.message : String(error),
                  }))
              : undefined,
          settings: await readSettings(settingsPath),
          settingsPath: settingsPath.replace(home, "~"),
          // Whether the helper the profile reads is the primary's or its own, which is the
          // difference between "someone else's helper also runs here" and "this profile has
          // one". A local override is reported separately, by its own check.
          settingsShared: primarySource
            ? (await inspectSharedLink(settingsPath, path.join(primarySource, "settings.json"))).pointsToSource
            : false,
          credentialEnvKeys: CREDENTIAL_ENV_KEYS,
          routingEnvKeys: ROUTING_ENV_KEYS,
          secretEnvName: isSecretEnvName,
          keySharers: profile.api
            ? keySharersElsewhere(id, profile.api.secret, profile.api.baseUrl, registry.profiles)
            : [],
        }),
      );
    } else {
      // Run tool-aware account/keychain checks
      const accountInfo = await adapter.readAccountInfo(profile.configDir);
      if (!accountInfo) {
        issues.push({
          kind: "missing_json",
          message:
            profile.tool === "claude"
              ? ".claude.json is missing or missing oauthAccount.emailAddress"
              : "auth.json is missing or id_token is unparseable",
        });
      } else if (profile.email && isOtherAccount(profile.email, accountInfo.email)) {
        // A sign-in clausona did not start - Claude Code's own /login in a session on the
        // profile's dir, say - stores whichever account the browser had, and the profile then
        // runs on that account's plan.
        issues.push({ kind: "other_account", message: signedInAsOther(accountInfo.email, profile.email) });
      }

      // The Keychain only exists on macOS, and the probe returns false everywhere else
      // no matter what the profile holds — so running it unconditionally reported every
      // Linux and Windows profile as broken while never saying anything about the store
      // those platforms actually use. Check whichever store the platform keeps tokens in.
      // On macOS that is the Keychain plus the plaintext file Claude Code falls back to
      // when the Keychain refuses its write, so only an empty pair is a missing credential.
      if (adapter.keychainServiceName && adapter.hasKeychainCredential) {
        if (process.platform === "darwin") {
          const resolvedDir = await realpath(profile.configDir).catch(() => profile.configDir);
          const keychainService = adapter.keychainServiceName({ homeDir: homedir(), configDir: resolvedDir });
          if (
            !(await adapter.hasKeychainCredential(keychainService)) &&
            !(await adapter.hasFallbackCredential?.(profile.configDir))
          ) {
            // The account is named because an item filed under another one - visible in
            // Keychain Access under the same service - is one the tool does not read.
            const account = adapter.keychainAccount?.();
            issues.push({
              kind: "missing_keychain",
              message: `${keychainService}${account ? ` (account ${account})` : ""} not found in Keychain, and .credentials.json is missing or has no access token`,
            });
          }
        } else if (adapter.readCredential && !(await adapter.readCredential(profile.configDir))) {
          issues.push({
            kind: "missing_oauth",
            message: ".credentials.json is missing or has no access token - sign in from this profile",
          });
        }
      }
    }

    // A profile registered on its tool's primary directory: every shared-link finding below
    // would compare the directory with itself, and what settles it is in the registry (#73).
    // With no primary source recorded for the tool, its default directory, as repair, remove
    // and the session-mode toggle take it.
    const onPrimaryDir =
      !profile.isPrimary &&
      typeof profile.configDir === "string" &&
      (await isPrimaryDir(profile.configDir, primarySource ?? adapter.defaultConfigDir(home)));
    if (onPrimaryDir) {
      issues.push({ kind: "primary_config_dir", message: primaryDirProblem(registry, id, profile) });
    }

    if (primarySource && !configDirMissing && !onPrimaryDir) {
      const primaryDirents = await readdir(primarySource, { withFileTypes: true }).catch(() => []);
      const primaryEntries = new Set(primaryDirents.map((entry) => entry.name));

      const dirEntries = await readdir(profile.configDir, { withFileTypes: true }).catch(() => []);
      const isSkipped = (n: string) => shouldSkipShare(adapter, n, profile.mergeSessions ?? false);
      const sharedLinkItems: Array<{
        name: string;
        isSharedLink: boolean;
        pointsToPrimary: boolean;
        targetExists: boolean;
        existsInPrimary: boolean;
      }> = [];
      for (const entry of dirEntries) {
        const targetPath = path.join(profile.configDir, entry.name);
        const sourcePath = path.join(primarySource, entry.name);
        const linkInfo = await inspectSharedLink(targetPath, sourcePath);
        const pointsToPrimary = linkInfo.pointsToSource;

        if (isSkipped(entry.name)) {
          // Items in skip set should NOT be symlinked to primary. Only what repair takes out is
          // reported: not the profile's own file that a primary entry links to.
          if (!profile.isPrimary && pointsToPrimary && (await holdsNothingOfItsOwn(targetPath))) {
            issues.push(unsharedLinkIssue(adapter, entry.name, id));
          }
          continue;
        }

        // A link to the primary's entry that is broken because that entry is itself a broken
        // link: the break is the primary's, which repair does not touch, so it is reported
        // with the path to fix rather than as this profile's broken_symlink.
        if (
          !profile.isPrimary &&
          linkInfo.isSharedLink &&
          pointsToPrimary &&
          !linkInfo.targetExists &&
          (await lstat(sourcePath).catch(() => null))?.isSymbolicLink()
        ) {
          const shownSource = sourcePath.replace(home, "~");
          issues.push({
            kind: "primary_broken_link",
            message: `${entry.name} links to the primary's ${shownSource}, which is itself a broken link. clausona does not change the primary: fix ${shownSource} there, or remove it.`,
          });
          continue;
        }

        // A link whose target is gone is reported and left where it is: doctor only reads,
        // and the link can be the one trace of what went missing. repair takes it out, into
        // a backup (#73).
        sharedLinkItems.push({
          name: entry.name,
          isSharedLink: linkInfo.isSharedLink,
          pointsToPrimary,
          targetExists: linkInfo.targetExists,
          existsInPrimary: primaryEntries.has(entry.name),
        });
      }

      // The loop above can only see what the profile already has, so a directory the
      // primary gained after this profile was set up is invisible to it — the case that
      // let split background-session state read as healthy. Walk the primary too.
      const missingSharedDirs: string[] = [];
      if (!profile.isPrimary) {
        for (const entry of primaryDirents) {
          if (!entry.isDirectory()) continue;
          if (isSkipped(entry.name)) continue;
          if (await exists(path.join(profile.configDir, entry.name))) continue;
          missingSharedDirs.push(entry.name);
        }
      }

      // Shared files the tool saves whole, held by something a save does not leave in place.
      // A regular file with the primary's identity is a hard link. A regular file without it
      // is the profile's own copy, which is what a profile gets where Windows refuses a
      // symbolic link - so there, and only there, it is said with what would make one. Where
      // a symbolic link can be made, the copy is an override like any other.
      const symlinkNeeded: Array<{ name: string; held: "hard_link" | "copy" }> = [];
      if (!profile.isPrimary && adapter.rewritesWhole) {
        for (const entry of dirEntries) {
          if (!entry.isFile() || !adapter.rewritesWhole(entry.name) || isSkipped(entry.name)) continue;
          if (!primaryEntries.has(entry.name)) continue;
          const own = path.join(profile.configDir, entry.name);
          const linkInfo = await inspectSharedLink(own, path.join(primarySource, entry.name));
          if (linkInfo.pointsToSource) {
            // Not the profile's only copy that a primary entry links to: that one is not a hard link.
            if (await holdsNothingOfItsOwn(own)) symlinkNeeded.push({ name: entry.name, held: "hard_link" });
          } else if (await symlinksRefused()) {
            symlinkNeeded.push({ name: entry.name, held: "copy" });
          }
        }
      }

      issues.push(
        ...evaluateSymlinkHealth({
          isPrimary: Boolean(profile.isPrimary),
          items: sharedLinkItems,
          missingSharedDirs,
          symlinkNeeded,
        }),
      );
    }

    if (profile.isPrimary && profile.tool === "claude" && typeof profile.configDir === "string") {
      issues.push(...(await foreignAccountBackups(registry, id, profile.configDir)));
    }

    // Check plugins/ consistency for non-primary claude profiles with a real plugins/ dir
    if (!profile.isPrimary && !onPrimaryDir && profile.tool === "claude" && !configDirMissing) {
      const profilePlugins = path.join(profile.configDir, "plugins");
      const pluginsStats = await lstat(profilePlugins).catch(() => null);
      if (pluginsStats && !pluginsStats.isSymbolicLink()) {
        const knownJson = await readJson<Record<string, unknown>>(
          path.join(profilePlugins, "known_marketplaces.json"),
          {},
        );
        const marketplaceDirs = await readdir(path.join(profilePlugins, "marketplaces"), { withFileTypes: true }).catch(
          () => [],
        );
        const onDisk = new Set(marketplaceDirs.filter((e) => e.isDirectory()).map((e) => e.name));

        let pluginsOutOfSync = false;
        for (const name of onDisk) {
          if (knownJson[name]) continue;
          // Only a folder the sync would register: not a clone in progress, say.
          if (await folderMarketplaceEntry(path.join(profilePlugins, "marketplaces", name), registry)) {
            pluginsOutOfSync = true;
            break;
          }
        }
        if (!pluginsOutOfSync) {
          for (const [name, entry] of Object.entries(knownJson)) {
            if (!isManagedMarketplace(entry, profile.configDir)) continue;
            if (!onDisk.has(name)) {
              pluginsOutOfSync = true;
              break;
            }
            const e = entry as Record<string, unknown>;
            if (e.installLocation !== path.join(profile.configDir, "plugins", "marketplaces", name)) {
              pluginsOutOfSync = true;
              break;
            }
          }
        }

        if (pluginsOutOfSync) {
          issues.push({
            kind: "plugins_out_of_sync",
            message: "plugins/ marketplaces and known_marketplaces.json are out of sync",
          });
        }

        if (primarySource) {
          issues.push(...(await pluginInstallsIssues(profile.configDir, primarySource, syncBlockers(primarySource))));
        }
      }
    }

    if (!configDirMissing) {
      for (const message of await configDirWarnings(profile.tool, profile.configDir)) {
        issues.push({ kind: "socket_path_too_long", severity: "warning", message });
      }
    }
    // One Codex profile has no other to share its SQLite state with.
    if (profile.tool === "codex" && codexProfiles > 1) {
      issues.push(...(await sqliteHomeIssues(profile, primarySource)));
    }

    results.push({
      name: id,
      // The fields `list --json` gives a profile: an API profile's `email` is empty and its
      // label is under `label`. The report's title is `displayName` of these, as before. A
      // subscription profile has neither `kind` nor `label`, so its JSON is what it was.
      kind: shownKind(profile.kind),
      email: profile.email,
      label: shownLabel(profile.label),
      configDir: profile.configDir,
      isPrimary: Boolean(profile.isPrimary),
      // Warnings do not make a profile unhealthy: it works, and saying otherwise would
      // send a user to `repair` or `login` for something neither command can change.
      healthy: countIssues(issues).errors === 0,
      issues,
    });
  }

  return results;
}

/**
 * `force` goes ahead in a Codex profile where Codex is running, which repair otherwise refuses
 * when it has something Codex holds open to move.
 */
export async function repairProfile(id: string, options: { force?: boolean } = {}) {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) {
    throw new Error(`Profile '${id}' not found.`);
  }

  const profile = registry.profiles[id];
  if (profile.isPrimary) {
    return { repaired: 0 };
  }

  const profileAdapter = getAdapter(profile.tool);
  const primarySource = registry.primarySources[profile.tool] ?? profileAdapter.defaultConfigDir(homedir());
  if (await isPrimaryDir(profile.configDir, primarySource)) {
    throw new Error(primaryDirProblem(registry, id, profile));
  }
  const { name } = parseProfileRef(id, registry);
  const backupDir = backupDirFor(CLAUSONA_DIR, profile.tool, name);
  const mergeSessions = profile.mergeSessions ?? false;

  // A profile that shares sessions may hold session state the primary has never seen —
  // that is the whole point of repairing a profile whose links predate a directory the
  // tool added later. Fold it in before setupSharedLinks moves it into a backup.
  if (mergeSessions && profile.tool === "claude") {
    await mergeSessionState(profile.configDir, primarySource);
  }

  const { unlinked, moving } = await codexStateToMove(
    profileAdapter,
    profile.configDir,
    primarySource,
    backupDir,
    mergeSessions,
    { restoreAll: true },
  );
  await refuseWhileCodexRuns(profile.configDir, moving, `clausona repair ${id} --force`, options.force);
  await refuseWhileClaudeDaemonRuns(
    profileAdapter,
    profile.configDir,
    primarySource,
    mergeSessions,
    `clausona repair ${id} --force`,
    options.force,
  );

  const repaired = await setupSharedLinks(profileAdapter, profile.configDir, primarySource, mergeSessions, backupDir);
  let pluginSync: PluginSyncResult | undefined;
  if (profile.tool === "claude") {
    // mergePluginFiles is not run here, unlike add and init: repair runs again and again, and
    // would copy the profile's own marketplaces, cache and registrations - stale ones too - into
    // the primary each time. What setupPluginsDir replaces is backed up instead, the two JSON
    // files with it. The profile's plugin list still reaches the shared one, through the sync
    // setupPluginsDir ends with, which takes only what changed since that list's record.
    pluginSync = await setupPluginsDir(profile.configDir, primarySource, backupDir);
  }

  // Restore skip-set items from backup if they were stale symlinks that got removed
  if (profileAdapter.sharedAllow) {
    await settleUnshared(profileAdapter, profile.configDir, primarySource, backupDir, mergeSessions, unlinked, {
      restoreAll: true,
    });
  } else {
    await restoreSkippedFromBackup(profileAdapter, profile.configDir, primarySource, backupDir, mergeSessions);
  }

  // Said once everything else is done: the links are repaired either way, and only the plugin
  // list is left as it was.
  if (pluginSync && !pluginSync.ok) {
    throw new Error(
      `The shared links of '${id}' are repaired, but its plugin list could not be synced: ${pluginSync.error ?? "unknown error"}. Its next launch tries again, and so does another repair.`,
    );
  }
  return { repaired };
}

/** `force` is repairProfile's: it goes ahead where Codex is running in the profile. */
export async function updateProfileConfig(id: string, options: { mergeSessions: boolean; force?: boolean }) {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) {
    throw new Error(`Profile '${id}' not found.`);
  }
  const profile = registry.profiles[id];
  if (profile.isPrimary) {
    throw new Error("Cannot change session mode for the primary profile.");
  }
  const primarySource = registry.primarySources[profile.tool] ?? getAdapter(profile.tool).defaultConfigDir(homedir());
  if (await isPrimaryDir(profile.configDir, primarySource)) {
    throw new Error(primaryDirProblem(registry, id, profile));
  }

  const prev = profile.mergeSessions ?? false;
  const next = options.mergeSessions;
  if (prev === next) return { name: id, mergeSessions: next, changed: false };

  // Resolved before the registry changes, so a name backupDirFor refuses changes nothing.
  const { name } = parseProfileRef(id, registry);
  const backupDir = backupDirFor(CLAUSONA_DIR, profile.tool, name);
  const updateAdapter = getAdapter(profile.tool);
  // Before anything changes, the registry included: refused, the toggle leaves the mode as it was.
  const { unlinked, moving } = await codexStateToMove(
    updateAdapter,
    profile.configDir,
    primarySource,
    backupDir,
    next,
    {
      restoreAll: true,
    },
  );
  await refuseWhileCodexRuns(
    profile.configDir,
    moving,
    `clausona config ${id} ${next ? "--merge-sessions" : "--separate-sessions"} --force`,
    options.force,
  );
  await refuseWhileClaudeDaemonRuns(
    updateAdapter,
    profile.configDir,
    primarySource,
    next,
    `clausona config ${id} ${next ? "--merge-sessions" : "--separate-sessions"} --force`,
    options.force,
  );

  // separated → merged: merge session files before symlinking
  if (next && profile.tool === "claude") {
    await mergeSessionState(profile.configDir, primarySource);
  }

  await updateRegistry((current) => {
    if (!current?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
    current.profiles[id].mergeSessions = next;
    return current;
  });

  await setupSharedLinks(updateAdapter, profile.configDir, primarySource, next, backupDir);
  if (profile.tool === "claude") {
    await setupPluginsDir(profile.configDir, primarySource, backupDir);
  }

  // Restore skip-set items from backup, whichever way the mode went, as repair does: the session
  // state when sessions are separated again, and either way what the profile keeps for itself
  // in every mode and had a link to the primary's in place of until now. A tool that names the
  // only entries it shares has just had every other one unlinked whichever way it went too.
  if (updateAdapter.sharedAllow) {
    await settleUnshared(updateAdapter, profile.configDir, primarySource, backupDir, next, unlinked, {
      restoreAll: true,
    });
  } else {
    await restoreSkippedFromBackup(updateAdapter, profile.configDir, primarySource, backupDir, next);
  }

  return { name: id, mergeSessions: next, changed: true };
}

/**
 * A blank ANTHROPIC_MODEL, by any route that writes it. `list` and the preview read a blank
 * one as "none pinned" (see `profileModel`), but launch exports it as it is - so letting one
 * in would make what `list` says differ from what Claude Code gets. `--model ""` was already
 * refused; `--set`, `--edit` and `add --api --set` are the other doors.
 *
 * Worded by where it was written, not by which flag: at `add` there is nothing yet to clear.
 */
export function checkModelEntry(key: string, value: string, context: "add" | "config"): void {
  if (key !== "ANTHROPIC_MODEL") return;
  // Not echoed, and refused rather than stored: `--model "$KEY"` with the wrong variable would
  // put the key in list's MODEL column and send it to the endpoint as the model's name.
  if (carriesCredentialToken(value)) {
    throw new Error(
      `Give the model's id as your endpoint names it, such as z-ai/glm-5.3, and the key through ${KEY_SOURCE_ROUTES}. This value for ANTHROPIC_MODEL looks like an API key, so it was not stored. If it is the model's id, pick it for one session with \`claude --model\` instead.`,
    );
  }
  if (value.trim() !== "") return;
  throw new Error(
    context === "add"
      ? "A model id cannot be blank. To pin none, leave the model out."
      : "A model id cannot be blank. To pin none, clear it with clausona config <profile> --unset ANTHROPIC_MODEL.",
  );
}

/**
 * `replace` saves `set` as the whole map, which is what `--edit` does: it opened the map as it
 * was, so what it saves is the map as it is to be.
 */
export async function updateProfileEnv(
  id: string,
  changes: { set?: Record<string, string>; unset?: string[]; replace?: boolean },
) {
  // All of it under the registry lock: the change applies to the map as it is saved, so it is
  // checked against that map too.
  const saved = await updateRegistry((registry) => {
    if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
    const profile = registry.profiles[id];
    const current = envMapOf(profile.env);
    // Spread, a list or a string turns its content into index keys - `0` holding a whole entry,
    // or one character per key - which is then a map: printed on every path, and no longer
    // reported. `--edit` is the one change that can start from it, because it replaces it.
    if (current === undefined && !changes.replace) {
      const message = invalidEnvMapMessage(id);
      throw new Error(`${message[0].toUpperCase()}${message.slice(1)}.`);
    }
    const env = changes.replace ? {} : { ...current };

    for (const [key, value] of Object.entries(changes.set ?? {})) {
      // The model's own words first, for a key given as the model.
      checkModelEntry(key, value, "config");
      const result = validateEnvEntry(key, value, profile.kind);
      if (!result.ok) throw new Error(result.error);
      env[key] = value;
    }
    for (const key of changes.unset ?? []) delete env[key];
    // Checked against the map as it will be saved, so a rename in case within one call works.
    for (const key of Object.keys(changes.set ?? {})) {
      if (!Object.hasOwn(env, key)) continue;
      const twin = envKeyCaseTwin(key, Object.keys(env), profile.kind);
      if (twin !== undefined) throw new Error(envKeyCaseTwinError(key, twin));
    }

    registry.profiles[id] = { ...profile, env };
    return registry;
  });
  return saved.profiles[id];
}

/**
 * The endpoint block a change to an API profile works on, or why there is none. Two
 * different answers: a subscription profile is not an API profile at all, while one marked
 * `api` with no block - a hand edit - is an API profile to doctor and `list`, and has a
 * remedy, the one doctor gives for it.
 */
export function requireEndpoint(id: string, profile: Profile): ApiEndpoint {
  if (profile.kind !== "api") throw new Error(`Profile '${id}' is not an API profile.`);
  if (!profile.api) {
    throw new Error(
      `Profile '${id}' has no endpoint in ~/.clausona/profiles.json, so there is nothing for config to change - ${missingEndpointRemedy(id)}.`,
    );
  }
  return profile.api;
}

/** Resolves with whether a key clausona had stored was deleted, which the CLI says. */
export async function updateProfileSecret(
  id: string,
  secret: SecretSource,
  value?: string,
): Promise<{ deletedStoredKey: boolean }> {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
  requireEndpoint(id, registry.profiles[id]);
  const { source, toStore } = checkSecretSource(secret, value);

  // Ordered so the registry never names a credential that is not there: a new value is
  // stored before the registry points at it, and an old one is deleted only after the
  // registry has stopped pointing at it. Both can wait on the credential store, so they stay
  // outside the registry lock, and only the change of source is made under it.
  if (toStore !== null) await storeSecret(id, toStore);
  await updateRegistry((current) => {
    const profile = current?.profiles[id];
    if (!current || !profile) throw new Error(`Profile '${id}' not found.`);
    current.profiles[id] = { ...profile, api: { ...requireEndpoint(id, profile), secret: source } };
    return current;
  });
  if (toStore !== null) return { deletedStoredKey: false };
  // Leaving a stored value behind after switching to an env or command source would keep
  // a credential alive that nothing reads any more.
  return { deletedStoredKey: await deleteSecret(id).catch(() => false) };
}

/**
 * The scheme `add --api` picks for a host when `--auth` is not given: Anthropic's own API
 * reads X-Api-Key, and gateways, proxies and self-hosted servers overwhelmingly take a Bearer
 * token. One rule for `add` and for `config --base-url`, which is what keeps the two from
 * producing different profiles for the same URL.
 */
export function defaultAuthScheme(hostname: string): ApiEndpoint["authScheme"] {
  return isAnthropicHost(hostname) ? "api-key" : "bearer";
}

export type ProfileApiUpdate = {
  profile: Profile;
  /** The host the key went to before, and goes to now. Undefined for a URL that does not parse. */
  previousHost?: string;
  host?: string;
  /** What `add`'s defaults moved with a new base URL, because they were still the old host's. */
  followed: { label: boolean; auth: boolean };
  /**
   * The scheme the new host would default to, when a base URL change to another host kept a
   * scheme that differs from it: one that was chosen, or one there was no old host to judge by.
   */
  hostDefaultAuth?: ApiEndpoint["authScheme"];
  /** The new base URL sends the key unencrypted to somewhere off this machine, and did not before. */
  cleartext: boolean;
  /**
   * The other API profiles whose key comes from the same variable or command, and that send
   * it somewhere other than the new endpoint. Changing what that source gives changes their
   * key too, and they still send it to their own host. One already on the new endpoint wants
   * the same key, so it is not counted.
   */
  sharedWith: string[];
};

/**
 * Changes what `add --api` set besides the key: the endpoint, how the key is presented, and
 * the label. Every value goes through the rule `addApiProfile` applies, and all of them are
 * checked before anything is written, so a call that is refused changes nothing. The key
 * and where it is read from are `updateProfileSecret`'s, and are left alone.
 *
 * `add`'s two defaults move with a new base URL while they are still the old host's: the
 * label, which is the host, and the auth scheme, which the host decides. Left behind, `list`
 * names a host the profile no longer talks to, and the key goes in a header the new host
 * does not read - a 401 with nothing to explain it. One that was chosen stays; a scheme that
 * stays and differs from the new host's default is reported, so the caller can say so. With
 * a stored URL too broken to have a host there is nothing to compare, and both stay.
 */
export async function updateProfileApi(
  id: string,
  changes: { baseUrl?: string; authScheme?: string; label?: string },
): Promise<ProfileApiUpdate> {
  let update: ProfileApiUpdate | undefined;
  // All of it under the registry lock, so the change is worked out from the endpoint as it is
  // saved rather than as it was read before.
  await updateRegistry((registry) => {
    if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
    const profile = registry.profiles[id];
    const api = requireEndpoint(id, profile);

    const baseUrl = changes.baseUrl?.trim() ?? api.baseUrl;
    const url = changes.baseUrl === undefined ? undefined : parseBaseUrl(baseUrl);
    const chosenAuth = changes.authScheme === undefined ? undefined : checkAuthScheme(changes.authScheme);
    const chosenLabel = changes.label === undefined ? undefined : checkLabel(changes.label);

    const before = checkBaseUrl(api.baseUrl);
    const previous = before.ok ? before.url : undefined;
    const followLabel =
      chosenLabel === undefined && url !== undefined && previous !== undefined && profile.label === previous.host;
    const followAuth =
      chosenAuth === undefined &&
      url !== undefined &&
      previous !== undefined &&
      api.authScheme === defaultAuthScheme(previous.hostname) &&
      defaultAuthScheme(url.hostname) !== api.authScheme;
    const label = followLabel && url ? url.host : (chosenLabel ?? profile.label);
    const authScheme = chosenAuth ?? (followAuth && url ? defaultAuthScheme(url.hostname) : api.authScheme);
    const hostDefault = url ? defaultAuthScheme(url.hostname) : undefined;

    registry.profiles[id] = { ...profile, label, api: { ...api, baseUrl, authScheme } };
    update = {
      profile: registry.profiles[id],
      previousHost: previous?.host,
      host: url?.host ?? previous?.host,
      followed: { label: followLabel, auth: followAuth },
      // Only when the host changes: on the same host the scheme was already kept, and said.
      hostDefaultAuth:
        chosenAuth === undefined &&
        hostDefault !== undefined &&
        hostDefault !== authScheme &&
        url?.host !== previous?.host
          ? hostDefault
          : undefined,
      cleartext:
        url !== undefined && sendsKeyInClear(url) && !(previous?.protocol === "http:" && previous.host === url.host),
      sharedWith: keySharersElsewhere(id, api.secret, baseUrl, registry.profiles),
    };
    return registry;
  });
  // updateRegistry either ran the update above, which set it, or threw.
  return update as ProfileApiUpdate;
}

async function cleanupProfile(
  name: string,
  profile: Profile,
  primarySource: string,
  options: { keepBackup?: boolean } = {},
) {
  if (profile.isPrimary) return;

  // Resolved before anything is touched: for a name that is not a directory of its own
  // under the backups, backupDirFor throws, and the profile should be left exactly as it was.
  const backupDir = backupDirFor(CLAUSONA_DIR, profile.tool, name);

  // The directory stays the user's once the entry goes, never an interrupted add's leftover:
  // an add of the same name would sign in to it, and delete it with its sessions if that
  // login failed. So the marker goes first, and one that cannot be removed stops the
  // removal while the profile is still registered.
  await rm(path.join(profile.configDir, ADD_PENDING_MARKER), { force: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTDIR") throw error;
  });

  // The registry entry is about to go; a credential outliving it is a credential nothing
  // will ever clean up. Only an API profile can own one, and gating on that keeps removing
  // a subscription profile from reaching into the credential store at all. An endpoint block
  // that says the key is stored owns one whatever the kind says: a hand-edited kind is read
  // as a subscription, and its key was left behind.
  if (profile.kind === "api" || profile.api?.secret?.source === "keychain") {
    await deleteSecret(profileId(profile.tool, name)).catch(() => {});
  }

  // On the primary's own directory every file reads as a link to the primary - it is the
  // primary's file - so the stripping below would delete them all, and the restore would
  // then copy the backup over the primary and delete the backup (#73).
  if (await isPrimaryDir(profile.configDir, primarySource)) return;

  // 1a. Strip inner symlinks from plugins/ dir (real dir with inner symlinks)
  const profilePlugins = path.join(profile.configDir, "plugins");
  const pluginsStats = await lstat(profilePlugins).catch(() => null);
  if (pluginsStats && !pluginsStats.isSymbolicLink()) {
    const pluginEntries = await readdir(profilePlugins, { withFileTypes: true }).catch(() => []);
    for (const entry of pluginEntries) {
      const p = path.join(profilePlugins, entry.name);
      const source = path.join(primarySource, "plugins", entry.name);
      const linkInfo = await inspectSharedLink(p, source);
      if (linkInfo.isSharedLink && (await holdsNothingOfItsOwn(p))) {
        await rm(p, { force: true, recursive: true });
      }
    }
  }

  // 1b. Strip all symlinks from profile directory
  const entries = await readdir(profile.configDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const p = path.join(profile.configDir, entry.name);
    const source = path.join(primarySource, entry.name);
    const linkInfo = await inspectSharedLink(p, source);
    if (linkInfo.isSharedLink && (await holdsNothingOfItsOwn(p))) {
      await rm(p, { force: true, recursive: true });
    }
  }

  // 2. Restore backup if available (original files before clausona setup), unless the
  // caller found another profile keeping its backup in the same directory. Never into a
  // config directory that is gone: that would bring back a directory the user deleted, with
  // only the backup in it, and keep the name taken - add refuses a name whose directory
  // exists. An empty backup goes with it; one that holds something is left, and said.
  // An entry the profile has none of gets its newest backup back, under its own name. One it
  // has again is newer than any backup of it - put back over it, a backup would revert it -
  // so its backups stay. Nothing leaves the backup except onto an empty spot.
  if (!options.keepBackup && (await exists(backupDir))) {
    if (await exists(profile.configDir)) {
      const notPutBack: string[] = [];
      const backups = await backupsByName(backupDir);
      for (const [itemName, copies] of backups) {
        const target = path.join(profile.configDir, itemName);
        // A link into the primary, which repair set aside dangling, holds nothing of the
        // profile's: brought back, it would be the very link removing the profile strips. Kept,
        // it would hold the backup directory, and the name, for nothing. It is deleted - the
        // one kind of backup that is: a link, with no content of its own.
        const own: string[] = [];
        for (const copy of copies) {
          if (await isLinkToPrimaryEntry(copy, primarySource, itemName)) await rm(copy, { force: true });
          else own.push(copy);
        }
        const newest = own.at(-1);
        if (!newest) continue;
        // Put back with its database, by putBackNewest, or not at all.
        if (SQLITE_COMPANION.test(itemName)) continue;
        if (!(await exists(target))) {
          await putBackNewest({ backups, name: itemName, own, configDir: profile.configDir, primarySource, backupDir });
          continue;
        }
        // plugins/ is the profile's own directory, never a link, so it is always there by now.
        // setupPluginsDir set its items aside one by one, and they go back the same way.
        if (itemName === "plugins" && (await isRealDirectory(target)) && (await isRealDirectory(newest))) {
          for (const inner of await readdir(newest)) {
            const innerTarget = path.join(target, inner);
            if (await exists(innerTarget)) {
              notPutBack.push(path.join(itemName, inner));
              continue;
            }
            await moveTo(path.join(newest, inner), innerTarget);
          }
          await rmdir(newest).catch(() => {});
          continue;
        }
        notPutBack.push(itemName);
      }
      if (await backupDirOccupied(backupDir)) {
        const home = homedir();
        const shownDir = profile.configDir.replace(home, "~");
        const kept = notPutBack.length
          ? ` ${shownDir} has its own ${notPutBack.sort().join(", ")} again, newer than any backup, so ${notPutBack.length === 1 ? "that was" : "those were"} not put back.`
          : "";
        warn(
          `${shownDir} has the newest backup of each entry it was missing back.${kept} What clausona set aside and did not put back is still in ${backupDir.replace(home, "~")}: move it somewhere else, or delete it once nothing in it is needed.`,
        );
      } else {
        await rmdir(backupDir).catch(() => {});
      }
    } else if (await backupDirOccupied(backupDir)) {
      const home = homedir();
      warn(
        `${profile.configDir.replace(home, "~")} no longer exists, so nothing was restored into it. What clausona set aside from it is still in ${backupDir.replace(home, "~")}: move it somewhere else, or delete it once nothing in it is needed.`,
      );
    } else {
      await rmdir(backupDir).catch(() => {});
    }
  }
}

/**
 * A new profile's id must differ from every existing one by more than case. Its backup
 * directory is backups/<tool>/<name>, and on a case-insensitive filesystem - macOS and
 * Windows by default - `Work` names the directory `work` already owns.
 *
 * `signingIn` is for an add that signs a new profile in. Re-running it is the natural retry
 * when a profile's sign-in looks wrong, but add never touches an existing profile, so the
 * refusal names the command that does, for a profile that has a sign-in to redo.
 */
function assertProfileIdAvailable(registry: Registry, id: string, { signingIn = false } = {}) {
  const relogin = (existing: string) =>
    signingIn && registry.profiles[existing]?.kind !== "api"
      ? ` Run \`clausona login ${existing}\` to sign in again.`
      : "";
  if (registry.profiles[id]) throw new Error(`Profile '${id}' already exists.${relogin(id)}`);
  const clash = profileIdClash(registry, id);
  if (clash) throw new Error(`Profile '${clash}' already exists (names are compared without case).${relogin(clash)}`);
}

/** The registered profile whose id is `id` once case is set aside, if there is one. */
function profileIdClash(registry: Registry, id: string): string | undefined {
  const folded = foldProfileName(id);
  return Object.keys(registry.profiles).find((existing) => foldProfileName(existing) === folded);
}

/**
 * A new profile's backup directory must not exist yet. Whatever is there belongs to someone
 * else - a profile whose name differs only by case on a case-insensitive filesystem, or one
 * that outlived its registry entry and may hold the user's original files - and the add
 * paths used to clear it before use.
 */
function backupDirTaken(backupDir: string, id: string): Error {
  return new Error(
    `${backupDir.replace(homedir(), "~")} already exists, so '${id}' cannot use it as its backup directory. It may hold another profile's original files: move it somewhere else (or delete it once you are sure nothing in it is needed), then try again.`,
  );
}

/**
 * Clears the way for a new profile's backup directory. An empty directory left there holds
 * nothing to lose, and rmdir removes a directory only while it is empty; anything else at
 * that path - a directory with something in it, or not a directory at all - is refused.
 */
async function clearBackupDir(backupDir: string, id: string) {
  await rmdir(backupDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    // POSIX allows EEXIST as well as ENOTEMPTY for a directory that is not empty.
    if (error.code === "ENOTEMPTY" || error.code === "EEXIST" || error.code === "ENOTDIR") {
      throw backupDirTaken(backupDir, id);
    }
    throw error;
  });
}

/**
 * Removes `dir` and every directory under it that holds nothing once its own empty
 * directories are gone. rmdir alone, so nothing that holds a file or a link goes.
 */
async function removeEmptyDirs(dir: string): Promise<void> {
  const stats = await lstat(dir).catch(() => null);
  if (!stats?.isDirectory()) return;
  for (const entry of await readdir(dir)) await removeEmptyDirs(path.join(dir, entry));
  await rmdir(dir).catch(() => {});
}

/** Whether a backup directory holds anything - or is something other than a directory. */
async function backupDirOccupied(backupDir: string): Promise<boolean> {
  const stats = await lstat(backupDir).catch(() => null);
  if (!stats) return false;
  if (!stats.isDirectory()) return true;
  return (await readdir(backupDir)).length > 0;
}

/**
 * The names init proposes for these accounts: initProfileNames, with derived names kept clear
 * of every backup directory that already holds something. Taking one would make it the new
 * profile's backup, and an item it already has would then be deleted from the account
 * without being saved.
 */
export async function proposeInitProfileNames(
  accounts: DiscoveredAccount[],
  registry: Registry | null,
  chosen: Record<string, string> = {},
): Promise<Record<string, string>> {
  const occupied = new Set<string>();
  for (const tool of ALL_TOOLS) {
    const base = path.join(CLAUSONA_DIR, "backups", tool);
    for (const name of await readdir(base).catch((): string[] => [])) {
      if (await backupDirOccupied(path.join(base, name))) occupied.add(foldProfileName(profileId(tool, name)));
    }
  }
  return initProfileNames(accounts, registry, chosen, occupied);
}

/** Creates a new profile's backup directory, and refuses rather than reuse one that holds anything. */
async function claimBackupDir(backupDir: string, id: string) {
  await clearBackupDir(backupDir, id);
  await mkdir(path.dirname(backupDir), { recursive: true });
  // Not recursive: one that appeared since it was cleared is refused, not adopted.
  await mkdir(backupDir).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "EEXIST" ? backupDirTaken(backupDir, id) : error;
  });
}

/** True when `child` is `parent` or lies inside it. Both are absolute, normalized paths. */
function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Another registered profile whose backup directory is this profile's, holds it, or lies
 * inside it. Which files in a shared directory belong to which profile cannot be told apart,
 * so it is not this profile's alone to restore from and delete. A registry can hold such a
 * pair from before the name rule: names that differ only by case (one directory on a
 * case-insensitive filesystem), a name that normalizes to this one (`work/`) or nests under
 * it (`work/x`), or one that reaches into another tool's backups (`claude:../codex/work`).
 *
 * Each other profile's directory is worked out with the plain path math that placed it -
 * joined onto its own tool's backups, as backupDirFor did before it refused such names -
 * and not through backupDirFor: an entry that is malformed or refused must not make this
 * profile's removal fail.
 */
function backupDirSharer(registry: Registry, id: string, tool: ToolName, name: string): string | undefined {
  const backups = path.join(CLAUSONA_DIR, "backups");
  const where = (entryTool: string, entryName: string) =>
    foldProfileName(path.resolve(path.join(backups, entryTool, entryName)));
  const own = where(tool, name);
  return Object.entries(registry.profiles).find(([other, profile]) => {
    if (other === id || typeof profile !== "object" || profile === null || profile.isPrimary) return false;
    const separator = other.indexOf(":");
    if (separator < 0 || typeof profile.tool !== "string") return false;
    const theirs = where(profile.tool, other.slice(separator + 1));
    return isWithin(own, theirs) || isWithin(theirs, own);
  })?.[0];
}

/**
 * `add --from` moves each entry the primary shares into a backup and links it to the
 * primary's. Run on the primary itself, that replaces each entry with a link to itself; run
 * on another profile's directory, it gives two profiles one directory; run on a directory
 * that holds one of those - the home directory holds the primary and its `.claude.json` -
 * it replaces that directory's own entries with links. All are compared by where they
 * resolve, so a trailing separator or a link cannot slip past.
 */
async function assertImportable(registry: Registry, tool: ToolName, configDir: string, primarySource: string) {
  const home = homedir();
  const resolve = (dir: string) => realpath(dir).catch(() => path.resolve(dir));
  const target = await resolve(configDir);
  const shown = configDir.replace(home, "~");
  if (target === (await resolve(primarySource))) {
    throw new Error(`Cannot add ${shown}: it is ${tool}'s primary config directory, which every profile shares.`);
  }
  for (const [id, profile] of Object.entries(registry.profiles)) {
    if (target === (await resolve(profile.configDir))) {
      throw new Error(`Cannot add ${shown}: it is already registered as '${id}'.`);
    }
  }
  if (target === (await resolve(home))) {
    throw new Error(`Cannot add ${shown}: it is the home directory, not a config directory.`);
  }
  for (const managed of [primarySource, ...Object.values(registry.profiles).map((profile) => profile.configDir)]) {
    if (isWithin(target, await resolve(managed))) {
      throw new Error(`Cannot add ${shown}: it holds ${managed.replace(home, "~")}, which clausona already manages.`);
    }
  }
}

/** An add whose id was taken while it was setting up, by init or by another add. */
type ProfileTaken = {
  /** What the add's first check would have said, had the id been taken then. */
  refusal: Error;
  /** The profile that took it under a name differing only by case, when none has the id itself. */
  caseClash?: string;
  /** A registered profile uses the add's config directory, which is then that profile's. */
  dirRegistered: boolean;
};

/**
 * Whether two paths name one directory. Compared by device and inode, so that another
 * spelling of it - a link to it, or its name in another case on a case-insensitive
 * filesystem - still counts as the same directory. Where either cannot be read, as when it
 * is gone, or the filesystem reports no inode (some Windows network drives do), the resolved
 * paths are compared instead. Read as bigints: a Windows file index is 64 bits, which a
 * number cannot always hold exactly.
 */
async function sameDirectory(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([
    stat(a, { bigint: true }).catch(() => null),
    stat(b, { bigint: true }).catch(() => null),
  ]);
  if (first?.ino && second?.ino) return first.dev === second.dev && first.ino === second.ino;
  return path.resolve(a) === path.resolve(b);
}

/**
 * Whether an add that found `id` free can still register it for `configDir`. An add checks
 * before it starts, but it can be minutes of login later that it registers. The add lock
 * keeps every other add of the name out meanwhile, but not `init`, and not an add that took
 * the lock over after this one stalled past its stale time - a suspended process refreshes
 * nothing. Either can take the id, and even register this same directory.
 *
 * Whether one did decides whether the add may remove the directory, so it is answered by the
 * directory's identity rather than by how its path is spelled.
 */
async function profileTaken(registry: Registry, id: string, configDir: string): Promise<ProfileTaken | undefined> {
  try {
    assertProfileIdAvailable(registry, id);
    return undefined;
  } catch (refusal) {
    const registeredDirs = Object.values(registry.profiles)
      .map((other) => other?.configDir)
      .filter((dir): dir is string => typeof dir === "string");
    const matches = await Promise.all(registeredDirs.map((dir) => sameDirectory(dir, configDir)));
    return {
      refusal: refusal as Error,
      caseClash: registry.profiles[id] ? undefined : profileIdClash(registry, id),
      dirRegistered: matches.includes(true),
    };
  }
}

/**
 * Records a profile an add has finished setting up, and returns the registry as saved. The id
 * is checked again, by the same rule as when the add began, against the registry as it is now.
 * If it was taken in the meantime, nothing is written, and what comes back says why.
 */
async function registerProfile(
  id: string,
  profile: Profile,
  primarySource: string,
): Promise<{ saved: Registry } | { taken: ProfileTaken }> {
  let taken: ProfileTaken | undefined;
  const saved = await updateRegistry(async (current) => {
    if (!current) throw await noRegistryError();
    taken = await profileTaken(current, id, profile.configDir);
    if (taken) return null;

    current.profiles[id] = profile;
    if (!current.primarySources[profile.tool]) {
      current.primarySources[profile.tool] = primarySource;
    }
    return current;
  });
  // The update writes nothing only when it found the id taken, and it said so above.
  if (!saved) return { taken: taken as ProfileTaken };
  // Whatever the cache still holds under this name is of whoever had it before: left by an entry
  // removed by hand, or written back by a read that was under way during the remove. Its numbers
  // would sit beside the new registration for up to five minutes.
  await forgetQuota(id);
  return { saved };
}

/**
 * The refusal for an add whose id another clausona process - another add, or init -
 * registered while this add was signing in, or with `--from` setting up. The first check's
 * "already exists" reads as a mistyped name, when what the user loses is the sign-in or
 * setup they have just been through. So this says that, and what became of the config
 * directory: a new one is removed and an imported one kept, unless the profile that took
 * the id registered it.
 *
 * `undone` is whether that undoing finished: the new directory is gone, or the import's
 * links came out again. The cleanup swallows its failures so that this refusal still
 * comes, and the refusal then says what is left rather than claim a directory is gone
 * that is still there. It goes unread for a directory the other profile registered, which
 * is left alone.
 */
function takenDuringAdd(
  id: string,
  taken: ProfileTaken,
  configDir: string,
  { imported = false, undone }: { imported?: boolean; undone: boolean },
): Error {
  const home = homedir();
  const shown = configDir.replace(home, "~");
  const byCase = taken.caseClash ? " (names are compared without case)" : "";
  const lost = imported
    ? `while this import was being set up${byCase}, so the import was not saved`
    : `while this sign-in was in progress${byCase}, so this sign-in was not saved`;
  let dir: string;
  if (taken.dirRegistered) {
    dir = `${shown} is now that profile's.`;
  } else if (imported) {
    dir = undone
      ? `${shown} was kept, and the links this import made in it were undone.`
      : `${shown} was kept, but undoing this import did not finish, so it may still hold links to the primary: remove them before using it again.`;
  } else {
    dir = undone
      ? `${shown} was removed.`
      : `${shown} could not be removed: delete it with \`${removeDirCommand(configDir, home)}\`.`;
  }
  return new Error(
    `Profile '${taken.caseClash ?? id}' was registered by another clausona process ${lost}. ${dir} Run \`clausona list\` to see that profile.`,
  );
}

/** A command that deletes `dir`, for the shell clausona's installer targets on this platform. */
function removeDirCommand(dir: string, home: string): string {
  if (process.platform === "win32") {
    return `Remove-Item -LiteralPath '${dir.replace(/'/g, "''")}' -Recurse -Force`;
  }
  // The name rule keeps a profile's directory to one shell word today. It is quoted anyway:
  // this is pasted into a shell, and an unquoted space would make `rm -rf` delete something
  // else entirely.
  const quote = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
  return dir.startsWith(home + path.sep) ? `rm -rf ~/${quote(dir.slice(home.length + 1))}` : `rm -rf ${quote(dir)}`;
}

/**
 * Whether a new profile's config dir is already there as a leftover of an interrupted add,
 * to be taken back: false when nothing is at the path, true for a leftover, and a refusal
 * for anything else there.
 *
 * `add` has to create the directory before the login and can only remove it once the
 * login returns, so a process killed in between leaves it behind. Refusing every
 * existing directory made that permanent: the retry was refused, and the suggested
 * `--from` could not import a directory that never got an account.
 */
async function isLeftoverToReuse(
  adapter: ToolAdapter,
  registry: Registry,
  configDir: string,
  primarySource: string,
  home: string,
): Promise<boolean> {
  if (!(await exists(configDir))) return false;
  // Whatever clausona already manages is never taken back, marker or not: a failed login
  // deletes the directory it ran into. The same test `--from` applies, by where each resolves.
  await assertImportable(registry, adapter.name, configDir, primarySource);
  if (await exists(path.join(configDir, ADD_PENDING_MARKER))) return true;

  const shown = configDir.replace(home, "~");
  if (await adapter.readAccountInfo(configDir)) {
    throw new Error(`${shown} already exists. Use --from ${shown} to import it instead.`);
  }
  // Not necessarily a leftover: a removed profile keeps its directory, and one with no
  // account (an API profile, or one signed out) still holds its sessions.
  throw new Error(
    `${shown} already exists but has no signed-in account to import. If it is a leftover from an ` +
      `interrupted add and holds nothing you need, remove it with \`${removeDirCommand(configDir, home)}\` ` +
      `and run the add again; otherwise choose another profile name.`,
  );
}

/** Creates a new profile's config dir, marked as an add's until the profile is registered. */
async function createPendingDir(configDir: string) {
  await mkdir(configDir, { recursive: true });
  try {
    await writeFile(path.join(configDir, ADD_PENDING_MARKER), ADD_PENDING_NOTE, "utf8");
  } catch (error) {
    // Unmarked, the directory would read as the user's own and block every retry.
    await rm(configDir, { force: true, recursive: true }).catch(() => {});
    throw error;
  }
}

/** Removes the directory an add is setting up, if it still carries the marker. */
function removePendingDir(configDir: string): void {
  // Synchronous, because nothing asynchronous gets to run once endBySignal raises the
  // signal again. Only a directory still marked is removed: this run created it or took
  // it back as its own leftover, and nothing has registered it since.
  try {
    if (existsSync(path.join(configDir, ADD_PENDING_MARKER))) {
      rmSync(configDir, { force: true, recursive: true });
    }
  } catch {
    // The marker keeps the directory reusable, which is all a retry needs.
  }
}

/**
 * Ends the process by `signal`, as it would have ended without clausona intervening. The
 * directory locks it holds, an add's own among them, are removed first: a signal's default
 * action runs no exit listener, and a lock left behind would turn away a retry of the add
 * until it went stale.
 */
function endBySignal(signal: NodeJS.Signals): void {
  removeHeldDirLocks();
  if (process.platform === "win32") {
    // Nothing to re-raise here: SIGHUP is Node's emulation of the console window
    // closing, after which Windows ends the process regardless, SIGTERM never comes from
    // the OS, and process.kill cannot send SIGHUP at all. SIGINT is Node's emulation of
    // Ctrl+C, which would have ended the process with STATUS_CONTROL_C_EXIT. Exit with the
    // status a shell reports for the signal instead.
    process.exit(128 + (constants.signals[signal] ?? 0));
  }
  // With the handlers gone the signal's default action applies again, so the process
  // still ends by the signal and a parent sees exactly what it would have before.
  process.kill(process.pid, signal);
}

/**
 * Runs the login into a directory an add is setting up, and removes that directory if
 * the process is told to terminate meanwhile. Best effort only: a directory this misses
 * still carries the marker, so the next add reuses it.
 *
 * A closing terminal signals the login child as well, and the child may still be
 * writing its config while it exits — removing the directory under it could leave a
 * fresh, unmarked one behind. So the directory is removed only once the login has
 * returned. A login that has not returned within LOGIN_EXIT_GRACE_MS is still running
 * (a SIGTERM aimed at clausona alone, which the child never saw), so the process then
 * ends by the signal without touching the directory, and leaves it marked for the next
 * add to take back. A second signal meanwhile ends the process at once. When the child's
 * exit happens to be seen before the signal is, the handlers are gone by the time the
 * signal arrives, and the add ends through the ordinary failed-login path instead —
 * which removes the directory just the same.
 *
 * SIGINT is left alone on purpose. Claude Code puts the terminal in raw mode and reads
 * Ctrl+C itself, then exits non-zero, which the ordinary failed-login path already
 * cleans up after; clausona handling it too would change how Ctrl+C ends the add. Where
 * Ctrl+C does reach clausona (a login reading the terminal in cooked mode), the add
 * ends at once as it always has - withAddLock only removes its lock on the way - and the
 * marker lets the next add reuse the directory.
 */
async function runLoginRemovingDirOnTermination(adapter: ToolAdapter, configDir: string): Promise<boolean> {
  const received: { signal?: NodeJS.Signals; grace?: NodeJS.Timeout } = {};
  const release = () => {
    for (const signal of TERMINATION_SIGNALS) process.removeListener(signal, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    release();
    received.signal = signal;
    received.grace = setTimeout(() => endBySignal(signal), LOGIN_EXIT_GRACE_MS);
  };
  for (const signal of TERMINATION_SIGNALS) process.on(signal, onSignal);

  try {
    return await adapter.runLogin(configDir);
  } finally {
    release();
    if (received.signal) {
      clearTimeout(received.grace);
      removePendingDir(configDir);
      endBySignal(received.signal);
    }
  }
}

/**
 * Runs `add` holding the add lock for `tool:name`, and refuses at once while another add of
 * that name holds it. The marker cannot tell an add that died mid-login from one still
 * signing in, so a second add of the name used to take the first one's directory back while
 * it was in use: both logins ran into one directory, and either add's cleanup could remove
 * the directory or the backup directory the other one registered.
 *
 * The lock is named after the folded name, because names that differ only by case are one
 * directory on a case-insensitive filesystem. The name rule already keeps a name safe as a
 * path segment, and folding keeps it so.
 *
 * It goes on every way out of `add`, and with the process: on exit through dir-lock's own
 * listener, through endBySignal when a signal ends the login, and on SIGINT (Ctrl+C) through
 * the listener here, which then lets the signal end the process as it would have anyway.
 * Anything else that ends the process - a crash, SIGKILL, a SIGHUP or SIGTERM outside the
 * login - leaves it to go stale.
 */
async function withAddLock<T>(tool: ToolName, name: string, add: () => Promise<T>): Promise<T> {
  const lockPath = path.join(CLAUSONA_DIR, "locks", `add-${tool}-${foldProfileName(name)}.lock`);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const release = await acquireDirLock(lockPath, ADD_LOCK);
  if (!release) {
    // A holder that died without releasing - a crash, SIGKILL, a closed terminal outside the
    // login - looks the same from here until its lock goes stale, hence the second clause.
    throw new Error(
      `Another \`clausona add\` of '${profileId(tool, name)}' (or of the same name in another case) is in progress. Wait for it to finish; if it was interrupted, try again in ${ADD_LOCK.staleMs / 1000} seconds.`,
    );
  }
  const onInterrupt = (signal: NodeJS.Signals) => {
    process.off("SIGINT", onInterrupt);
    endBySignal(signal);
  };
  process.on("SIGINT", onInterrupt);
  try {
    return await add();
  } finally {
    process.off("SIGINT", onInterrupt);
    await release();
  }
}

type AddProfileOptions = {
  tool: ToolName;
  name: string;
  fromPath?: string;
  mergeSessions?: boolean;
};

export async function addProfile(options: AddProfileOptions) {
  const nameCheck = validateProfileName(options.name);
  if (!nameCheck.ok) throw new Error(nameCheck.error);

  const registry = await loadRegistry();
  if (!registry) throw await noRegistryError();

  const id = profileId(options.tool, options.name);
  assertProfileIdAvailable(registry, id, { signingIn: !options.fromPath });

  // Before anything is changed: clearing the backup directory, creating the config directory,
  // or taking one back as a leftover is only safe with no other add of the name under way.
  return withAddLock(options.tool, options.name, () => addProfileHoldingLock(options, id));
}

async function addProfileHoldingLock(options: AddProfileOptions, id: string) {
  // Read again now that the lock is held: an add of the name that finished between the check
  // above and the lock has registered it, which every decision from here on has to see.
  const registry = await loadRegistry();
  if (!registry) throw await noRegistryError();
  assertProfileIdAvailable(registry, id, { signingIn: !options.fromPath });

  const adapter = getAdapter(options.tool);
  const home = homedir();
  const primarySource = registry.primarySources[options.tool] ?? adapter.defaultConfigDir(home);

  if (options.fromPath) {
    const configDir = options.fromPath.replace(/^~(?=$|[\\/])/, home);
    await assertImportable(registry, options.tool, configDir, primarySource);
    const accountInfo = await adapter.readAccountInfo(configDir);
    if (!accountInfo) throw new Error("Could not read account info from config dir.");

    const backupDir = backupDirFor(CLAUSONA_DIR, options.tool, options.name);
    await claimBackupDir(backupDir, id);
    // Per-item backup happens inside setupSharedLinks; no need to copy the full dir.
    const mergeSessions = options.mergeSessions ?? false;
    try {
      if (mergeSessions && options.tool === "claude") {
        await mergeSessionState(configDir, primarySource);
      }
      const unlinked = await unsharedLinks(adapter, configDir, primarySource, mergeSessions);
      await setupSharedLinks(adapter, configDir, primarySource, mergeSessions, backupDir);
      await settleUnshared(adapter, configDir, primarySource, backupDir, mergeSessions, unlinked, {
        restoreAll: false,
      });
      if (options.tool === "claude") {
        await mergePluginFiles(path.join(configDir, "plugins"), path.join(primarySource, "plugins"));
        await setupPluginsDir(configDir, primarySource, backupDir);
      }
    } catch (error) {
      await cleanupProfile(
        options.name,
        { tool: options.tool, configDir, email: "", isPrimary: false },
        primarySource,
      ).catch(() => {});
      throw new Error(
        `Failed to set up profile '${options.name}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const registration = await registerProfile(
      id,
      { tool: options.tool, configDir, email: accountInfo.email, orgName: accountInfo.orgName, mergeSessions },
      primarySource,
    );
    if ("taken" in registration) {
      // Another add took the id during the setup above. Undone the way a failed setup is -
      // unless a registered profile now uses this directory, which then belongs to it.
      let undone = false;
      if (!registration.taken.dirRegistered) {
        undone = await cleanupProfile(
          options.name,
          { tool: options.tool, configDir, email: "", isPrimary: false },
          primarySource,
        ).then(
          () => true,
          () => false,
        );
      }
      throw takenDuringAdd(id, registration.taken, configDir, { imported: true, undone });
    }
    // An interrupted add's directory can be imported once it holds an account. From here
    // on it is this profile's, so a later add must not treat it as a leftover to reuse.
    await rm(path.join(configDir, ADD_PENDING_MARKER), { force: true }).catch(() => {});
    if (options.tool === "claude") await seedSeenSessions(id, configDir);
    const warnings = await configDirWarnings(options.tool, configDir);
    return { name: options.name, email: accountInfo.email, configDir, backupDir, warnings };
  }

  // New profile with no --from: create a fresh config dir and run login
  const dirSuffix = options.tool === "claude" ? ".claude" : ".codex";
  const configDir = path.join(home, `${dirSuffix}-${options.name}`);
  const reusing = await isLeftoverToReuse(adapter, registry, configDir, primarySource, home);
  // Cleared here as well as where it is created, so a refusal does not come after a sign-in -
  // and before the config dir is created, so it leaves nothing new behind. A leftover being
  // reused keeps its marker, and a later add can take it back.
  const backupDir = backupDirFor(CLAUSONA_DIR, options.tool, options.name);
  await clearBackupDir(backupDir, id);
  if (!reusing) await createPendingDir(configDir);

  // Check if credentials already exist for this dir — a reclaimed leftover can already
  // hold the sign-in its interrupted add was waiting for.
  let alreadyAuthenticated = false;
  if (options.tool === "claude") {
    const resolvedDir = await realpath(configDir).catch(() => configDir);
    const service = adapter.keychainServiceName?.({ homeDir: home, configDir: resolvedDir });
    // On macOS Claude Code also signs in from the plaintext file it falls back to.
    const existing =
      (service && adapter.hasKeychainCredential ? await adapter.hasKeychainCredential(service) : false) ||
      (process.platform === "darwin" && !!(await adapter.hasFallbackCredential?.(configDir)));
    const existingAccount = await adapter.readAccountInfo(configDir);
    alreadyAuthenticated = !!(existingAccount && existing);
  } else {
    const existingAccount = await adapter.readAccountInfo(configDir);
    alreadyAuthenticated = !!existingAccount;
  }

  let credentialUnconfirmed: string | undefined;
  if (!alreadyAuthenticated) {
    const loggedIn = await runLoginRemovingDirOnTermination(adapter, configDir);
    if (!loggedIn) {
      await rm(configDir, { force: true, recursive: true });
      throw new Error(`${options.tool} login failed.`);
    }
    // Undone as a failed login is: registering it would leave a profile with no credential
    // that a second `add` then refuses as already existing.
    const unconfirmed = await unconfirmedSignIn(adapter, configDir);
    if (unconfirmed?.reason === "signed_out") {
      await rm(configDir, { force: true, recursive: true });
      throw noCredentialError(options.tool, id, unconfirmed.detail, `clausona add ${id}`);
    }
    credentialUnconfirmed = unconfirmed?.detail;
  }

  // Merge onboarding state for Claude (skip for codex — no equivalent)
  if (options.tool === "claude") {
    const primaryJsonPath = claudeJsonPathForConfigDir({ homeDir: home, configDir: primarySource });
    const jsonPath = path.join(configDir, ".claude.json");
    const primaryJson = await readJson<Record<string, unknown>>(primaryJsonPath, {});
    const profileJson = await readJson<Record<string, unknown>>(jsonPath, {});
    const onboardingKeys = ["hasCompletedOnboarding", "lastOnboardingVersion"] as const;
    let needsWrite = false;
    for (const key of onboardingKeys) {
      if (primaryJson[key] !== undefined && profileJson[key] === undefined) {
        profileJson[key] = primaryJson[key];
        needsWrite = true;
      }
    }
    if (needsWrite) await writeJson(jsonPath, profileJson);
  }

  const accountInfo = await adapter.readAccountInfo(configDir);
  if (!accountInfo) {
    await rm(configDir, { force: true, recursive: true });
    throw new Error("Login succeeded but account metadata is missing.");
  }

  await claimBackupDir(backupDir, id).catch(async (error) => {
    // Refused after the login most often because another clausona process registered this
    // name during it: init, or an add that took this one's lock over. Then that is what is
    // said, and the directory stays if that profile registered it.
    const now = await loadRegistry().catch(() => null);
    const taken = now ? await profileTaken(now, id, configDir) : undefined;
    if (!taken?.dirRegistered) await rm(configDir, { force: true, recursive: true });
    if (!taken) throw error;
    throw takenDuringAdd(id, taken, configDir, { undone: !(await exists(configDir)) });
  });
  // Per-item backup happens inside setupSharedLinks; no need to copy the full dir.

  const mergeSessions = options.mergeSessions ?? false;
  try {
    await setupSharedLinks(adapter, configDir, primarySource, mergeSessions, backupDir);
    await settleUnshared(adapter, configDir, primarySource, backupDir, mergeSessions, [], { restoreAll: false });
    if (options.tool === "claude") {
      await setupPluginsDir(configDir, primarySource, backupDir);
    }
  } catch (error) {
    await cleanupProfile(
      options.name,
      { tool: options.tool, configDir, email: "", isPrimary: false },
      primarySource,
    ).catch(() => {});
    await rm(configDir, { force: true, recursive: true }).catch(() => {});
    throw new Error(
      `Failed to set up profile '${options.name}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const registration = await registerProfile(
    id,
    { tool: options.tool, configDir, email: accountInfo.email, orgName: accountInfo.orgName, mergeSessions },
    primarySource,
  );
  if ("taken" in registration) {
    // As with --from above, and the directory this add created goes too.
    if (!registration.taken.dirRegistered) {
      await cleanupProfile(
        options.name,
        { tool: options.tool, configDir, email: "", isPrimary: false },
        primarySource,
      ).catch(() => {});
      await rm(configDir, { force: true, recursive: true }).catch(() => {});
    }
    throw takenDuringAdd(id, registration.taken, configDir, { undone: !(await exists(configDir)) });
  }
  // A registered profile is no longer a leftover a later add may take back. A marker
  // that fails to go stays inert while the profile is registered, because
  // isLeftoverToReuse checks registration before it looks for the marker, and removing
  // the profile drops it before the entry goes.
  await rm(path.join(configDir, ADD_PENDING_MARKER), { force: true }).catch(() => {});
  if (options.tool === "claude") await seedSeenSessions(id, configDir);
  const warnings = await configDirWarnings(options.tool, configDir);
  return { name: options.name, email: accountInfo.email, configDir, credentialUnconfirmed, warnings };
}

/**
 * Checks a key source before anything is stored or persisted. Returns the reference to
 * persist - rebuilt from its known fields, so nothing else a caller attached to the object
 * reaches profiles.json - and the value to store, which only the keychain source has.
 * No error here carries a key.
 */
function checkSecretSource(
  secret: SecretSource,
  value: string | undefined,
): { source: SecretSource; toStore: string | null } {
  switch (secret.source) {
    case "keychain":
      if (value === undefined || value.trim() === "") throw new Error("no API key supplied for the keychain source");
      // A pasted key often brings a newline along, and the file backend reads back what it stored.
      return { source: { source: "keychain" }, toStore: value.trim() };
    case "env":
      // Not echoed: a key pasted where the variable name belongs would land in the error. A
      // key can be a valid name - `hf_…`, `gsk_…`, `sk_live_…` are letters, digits and
      // underscores - so the name rule alone would store one, and every surface that names
      // the variable would print it. The shape check comes first, for the message that fits.
      if (typeof secret.name === "string" && carriesCredentialToken(secret.name)) {
        throw new Error(
          "Pass the name of the variable that holds the key - export GW_KEY=… in the shell that runs claude, then --key-from env:GW_KEY. What followed env: looks like an API key rather than a name, so it was not stored. If it is a variable's name, copy the variable to a plainer name the same way and pass that.",
        );
      }
      if (typeof secret.name !== "string" || !isPosixEnvName(secret.name)) {
        throw new Error(
          "Invalid key variable name: use letters, digits and underscores, starting with a letter or underscore. Pass the variable's name, not the key.",
        );
      }
      return { source: { source: "env", name: secret.name }, toStore: null };
    case "command":
      if (typeof secret.run !== "string" || secret.run.trim() === "") {
        throw new Error("The key command is empty.");
      }
      return { source: { source: "command", run: secret.run }, toStore: null };
    default:
      throw new Error("Unknown key source: use keychain, env or command.");
  }
}

/** Where a key goes instead of wherever it was just refused, said the same way each time. */
const KEY_SOURCE_ROUTES = "the key source - the prompt or --key, or --key-from env:NAME";

/**
 * Exported so the CLI can apply this rule before it asks for a key, rather than after -
 * a rejected base URL should not cost the user a typed key. It is the definition, not a
 * copy: `addApiProfile` calls the same function, and the caller gets the same message.
 */
export function parseBaseUrl(baseUrl: string): URL {
  // The rules live in core/api-url.ts, which the doctor reads too; only the wording is
  // here. Neither message repeats the URL: profiles.json holds references to secrets,
  // never secrets, and a password in the URL would be persisted and exported with it.
  const checked = checkBaseUrl(baseUrl);
  if (!checked.ok) {
    switch (checked.problem.reason) {
      case "empty":
      case "unparseable":
        throw new Error("Invalid base URL: must be an absolute http:// or https:// URL.");
      case "scheme":
        // With no `//`, `user:pass@host` parses with the username as its "scheme": naming it
        // would print a token pasted there. It is userinfo, and is refused as userinfo.
        if (hasBareUserinfo(baseUrl)) {
          throw new Error(
            "Invalid base URL: it must not carry credentials. Supply the key through the key source instead.",
          );
        }
        if (checked.problem.scheme === undefined) {
          throw new Error("Invalid base URL: it has no http:// or https:// scheme.");
        }
        throw new Error(`Invalid base URL: the scheme must be http or https, not '${checked.problem.scheme}'.`);
      case "credentials":
        throw new Error(
          "Invalid base URL: it must not carry credentials. Supply the key through the key source instead.",
        );
      case "key-shaped":
        // The way out first. The shape check can be wrong about a URL - a long random-looking
        // path segment is one - and there is no flag to overrule it, so the one way to use
        // such an endpoint is said too: by hand, which doctor then reports without blocking.
        throw new Error(
          `Invalid base URL: give the endpoint without the key, and the key through ${KEY_SOURCE_ROUTES}. Part of this URL looks like an API key, so it was not stored. If none of it is one, write the URL into api.baseUrl in ~/.clausona/profiles.json by hand (for a new profile, after adding it with any other URL).`,
        );
      case "key-parameter":
        throw new Error(
          `Invalid base URL: give the endpoint without its '${checked.problem.parameter}' parameter, and the key through ${KEY_SOURCE_ROUTES}. A query parameter by that name carries a credential, so the URL was not stored.`,
        );
      default: {
        const unhandled: never = checked.problem;
        throw new Error(`unhandled base URL problem: ${JSON.stringify(unhandled)}`);
      }
    }
  }
  return checked.url;
}

/**
 * The label rule, for `add --api` and `config --label` alike. Exported so the CLI can apply
 * it before asking for a key, as it does `parseBaseUrl`.
 *
 * A blank label would render the profile as an empty row in `list`, since an API profile
 * has no account email for `displayName` to fall back on.
 */
export function checkLabel(label: string, context: "add" | "config" = "config"): string {
  const trimmed = label.trim();
  // Not echoed: a label is printed wherever the profile is named, so a key given as one would
  // be on every `list`.
  if (carriesCredentialToken(trimmed)) {
    throw new Error(
      `Choose a label that reads as a name, such as --label "OpenRouter GLM", and pass the key through ${KEY_SOURCE_ROUTES}. This label looks like an API key, so it was not stored.`,
    );
  }
  if (trimmed === "") {
    // At add, leaving the label out gets the endpoint's host; at config there is no such
    // default to fall back on, only the label the profile already has.
    const hint = context === "add" ? " Leave --label out to use the endpoint's host." : "";
    throw new Error(`Label cannot be blank: it is the name \`clausona list\` shows for this profile.${hint}`);
  }
  return trimmed;
}

function checkAuthScheme(scheme: string): ApiEndpoint["authScheme"] {
  // Not echoed: arguments passed in the wrong order would put the key here.
  if (scheme !== "bearer" && scheme !== "api-key") {
    throw new Error("Invalid auth scheme: must be 'bearer' or 'api-key'.");
  }
  return scheme;
}

/**
 * API profiles are Claude Code's alone in this version. Exported so the CLI refuses a Codex
 * one before its key prompt, as it does with `parseBaseUrl`, rather than after the key is typed.
 */
export function checkApiTool(tool: ToolName): void {
  if (tool !== "claude") throw new Error("API profiles are Claude Code only in this version.");
}

/**
 * Where a new API profile's config directory goes, once the name is free: no profile has its
 * id, and nothing is at the directory yet. addApiProfile's own check, exported so the CLI
 * makes it before the key prompt - a name it is going to refuse should not cost a typed key.
 */
export async function freeApiConfigDir(registry: Registry, tool: ToolName, name: string): Promise<string> {
  assertProfileIdAvailable(registry, profileId(tool, name));
  const home = homedir();
  const configDir = path.join(home, `.claude-${name}`);
  if (await exists(configDir)) {
    throw new Error(`${configDir.replace(home, "~")} already exists. Choose another profile name.`);
  }
  return configDir;
}

export async function addApiProfile(options: {
  tool: ToolName;
  name: string;
  baseUrl: string;
  authScheme: "bearer" | "api-key";
  secret: SecretSource;
  /** Present only for the keychain source: the value to store. */
  secretValue?: string;
  label?: string;
  env?: Record<string, string>;
  mergeSessions?: boolean;
}) {
  // Every input is checked before the first side effect, so a rejection leaves no config
  // directory, stored credential, or registry entry behind.
  const nameCheck = validateProfileName(options.name);
  if (!nameCheck.ok) throw new Error(nameCheck.error);
  checkApiTool(options.tool);
  const baseUrl = options.baseUrl.trim();
  const url = parseBaseUrl(baseUrl);
  checkAuthScheme(options.authScheme);
  // Absent means "use the host".
  const label = options.label === undefined ? url.host : checkLabel(options.label, "add");
  const { source: secret, toStore } = checkSecretSource(options.secret, options.secretValue);
  const env = { ...options.env };
  for (const [key, value] of Object.entries(env)) {
    checkModelEntry(key, value, "add");
    const result = validateEnvEntry(key, value, "api");
    if (!result.ok) throw new Error(result.error);
    const twin = envKeyCaseTwin(key, Object.keys(env), "api");
    if (twin !== undefined) throw new Error(envKeyCaseTwinError(key, twin));
  }

  const registry = await loadRegistry();
  if (!registry) throw await noRegistryError();

  const id = profileId(options.tool, options.name);
  await freeApiConfigDir(registry, options.tool, options.name);

  // Taken, and the registry read again under it, for the reasons addProfile has. An API
  // profile has no sign-in to wait for, but an add of the name running meanwhile would still
  // share its backup directory and config directory.
  return withAddLock(options.tool, options.name, async () => {
    const current = await loadRegistry();
    if (!current) throw await noRegistryError();
    const configDir = await freeApiConfigDir(current, options.tool, options.name);

    const adapter = getAdapter(options.tool);
    const home = homedir();
    const primarySource = current.primarySources[options.tool] ?? adapter.defaultConfigDir(home);

    const mergeSessions = options.mergeSessions ?? false;
    const backupDir = backupDirFor(CLAUSONA_DIR, options.tool, options.name);
    // The first side effect, so a backup directory that is already there changes nothing.
    await claimBackupDir(backupDir, id);
    let taken: ProfileTaken | undefined;
    let saved: Registry;
    try {
      await mkdir(configDir, { recursive: true });
      // Carry the primary's onboarding state across. An API profile has no login step, so an
      // onboarding wizard on first launch is even more jarring than it is for a new account.
      const primaryJsonPath = claudeJsonPathForConfigDir({ homeDir: home, configDir: primarySource });
      const jsonPath = path.join(configDir, ".claude.json");
      const primaryJson = await readJson<Record<string, unknown>>(primaryJsonPath, {});
      const profileJson = await readJson<Record<string, unknown>>(jsonPath, {});
      for (const key of ["hasCompletedOnboarding", "lastOnboardingVersion"] as const) {
        if (primaryJson[key] !== undefined && profileJson[key] === undefined) profileJson[key] = primaryJson[key];
      }
      await writeJson(jsonPath, profileJson);

      await setupSharedLinks(adapter, configDir, primarySource, mergeSessions, backupDir);
      await setupPluginsDir(configDir, primarySource, backupDir);
      if (toStore !== null) await storeSecret(id, toStore);

      // Inside the try: neither a registry write that fails nor an id another add took meanwhile
      // may strand the credential above.
      const registration = await registerProfile(
        id,
        {
          tool: options.tool,
          kind: "api",
          configDir,
          email: "",
          label,
          mergeSessions,
          api: { baseUrl, authScheme: options.authScheme, secret },
          env,
        },
        primarySource,
      );
      if ("taken" in registration) {
        taken = registration.taken;
        throw taken.refusal;
      }
      saved = registration.saved;
    } catch (error) {
      // Unless the add that took the id registered this same directory: then the directory, and
      // the key stored under the id, are that profile's.
      if (!taken?.dirRegistered) {
        await cleanupProfile(
          options.name,
          { tool: options.tool, kind: "api", configDir, email: "", isPrimary: false },
          primarySource,
        ).catch(() => {});
        await rm(configDir, { force: true, recursive: true }).catch(() => {});
      }
      // A taken id is refused in the words of the check before the setup.
      if (taken) throw taken.refusal;
      throw new Error(
        `Failed to set up profile '${options.name}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await seedSeenSessions(id, configDir);
    // The profiles this one now shares its key's variable or command with, on other endpoints:
    // the state doctor reports, which `add` is the first to see.
    return { name: options.name, configDir, sharedWith: keySharersElsewhere(id, secret, baseUrl, saved.profiles) };
  });
}

/**
 * After a login that reported success: why the tool does not confirm a stored credential for
 * `configDir`, or null when it does or has no way to check (#24). The check runs with every
 * variable that could authenticate or route the tool without that credential cleared.
 *
 * Only `signed_out` - the tool's own answer that it holds nothing - proves the sign-in was
 * lost, and only it is fatal. `unknown` is a check that gave no such answer: a timeout,
 * output that could not be read, or another sign-in method (an apiKeyHelper in settings or
 * managed settings, say) outranking the stored token. Callers report it and carry on.
 */
async function unconfirmedSignIn(adapter: ToolAdapter, configDir: string) {
  const check = await adapter
    .verifySignIn?.(configDir, { clearEnvKeys: [...CREDENTIAL_ENV_KEYS, ...ROUTING_ENV_KEYS] })
    .catch((error: unknown) => ({
      ok: false as const,
      reason: "unknown" as const,
      detail: error instanceof Error ? error.message : String(error),
    }));
  return check && !check.ok ? check : null;
}

/** The error for `signed_out`. `retry` is the command the user is told to run again. */
function noCredentialError(tool: ToolName, id: string, detail: string, retry: string): Error {
  const next =
    process.platform === "darwin"
      ? `Check that the login Keychain is unlocked, then run '${retry}' again.`
      : `Run '${retry}' again.`;
  return new Error(
    `The sign-in finished, but ${toolProduct(tool)} stored no credential for ${id} (${detail}). ${next}`,
  );
}

export type LoginResult = (
  | { status: "ok"; profile: Profile }
  | { status: "other_account"; profile: Profile; signedInAs: string }
  /** Nothing could be read back where clausona reads the account, so it is not known. */
  | { status: "unverified"; profile: Profile }
) & {
  /**
   * Why the tool could not confirm that it stored a credential, when it could not without
   * saying it has none (`unconfirmedSignIn`'s `unknown`). Reported alongside the account
   * check rather than instead of it: a wrong browser account is worth telling apart either way.
   */
  credentialUnconfirmed?: string;
};

export async function loginProfile(id: string): Promise<LoginResult> {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
  const profile = registry.profiles[id];
  if (profile.kind === "api") {
    throw new Error(`'${id}' is an API profile. Change its key with 'clausona config ${id} --key'.`);
  }
  const adapter = getAdapter(profile.tool);
  const loggedIn = await adapter.runLogin(profile.configDir);
  if (!loggedIn) throw new Error(`${profile.tool} login failed.`);
  // The cached reading is the sign-in this one replaced: `other account` or `expired` for up to
  // five minutes more, on the list and the dashboard. Forgotten, they read the new one.
  await forgetQuota(id);
  const unconfirmed = await unconfirmedSignIn(adapter, profile.configDir);
  if (unconfirmed?.reason === "signed_out") {
    throw noCredentialError(profile.tool, id, unconfirmed.detail, `clausona login ${id}`);
  }
  const caveat = unconfirmed ? { credentialUnconfirmed: unconfirmed.detail } : {};

  // Which account signs in is decided by the browser session, not by this profile, so
  // a successful login is not proof that the registered account is the one now stored.
  // Reported rather than thrown: the sign-in completed and is what the profile now uses,
  // and a profile whose account legitimately changed would otherwise fail every time.
  const signedInAs = (await adapter.readAccountInfo(profile.configDir))?.email;
  if (!signedInAs) return { status: "unverified", profile, ...caveat };
  if (isOtherAccount(profile.email, signedInAs)) return { status: "other_account", profile, signedInAs, ...caveat };
  return { status: "ok", profile, ...caveat };
}

export async function removeProfile(id: string) {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);

  // Every value the removal uses is read and checked here, before its first side effect.
  // cleanupProfile deletes a stored key before it touches anything else, then strips the links
  // and restores and deletes the backup, so a bad value it met on the way would leave the
  // removal half done with the entry still registered. profiles.json can be edited by hand,
  // so nothing in it is taken on trust.
  const home = homedir();
  const shownRegistry = REGISTRY_PATH.replace(home, "~");
  const unremovable = (reason: string) =>
    new Error(`Profile '${id}' ${reason}, so it cannot be removed. Remove its entry from ${shownRegistry} by hand.`);
  const profile = registry.profiles[id];
  if (typeof profile !== "object") throw unremovable("is not a profile entry");
  if (profile.isPrimary) throw new Error("Cannot remove the primary profile.");
  if (!ALL_TOOLS.includes(profile.tool)) throw unremovable("has no known tool (claude or codex)");
  // The tool decides whose stored key and backup directory this removal deletes.
  if (!id.startsWith(`${profile.tool}:`)) throw unremovable(`is not listed as '${profile.tool}:<name>'`);
  if (typeof profile.configDir !== "string" || !path.isAbsolute(profile.configDir)) {
    throw unremovable("has no config directory path");
  }
  // Recognising which links lead to the primary depends on this, so a value that is not a path
  // is refused rather than replaced by the default: a wrong guess would strip the wrong links.
  const adapter = getAdapter(profile.tool);
  const recorded: unknown = registry.primarySources?.[profile.tool];
  if (recorded !== undefined && (typeof recorded !== "string" || !path.isAbsolute(recorded))) {
    throw new Error(
      `primarySources.${profile.tool} in ${shownRegistry} is not a path, so '${id}' cannot be removed: clausona needs it to tell the profile's links to the primary apart. Set it to the ${profile.tool} primary config directory (${adapter.defaultConfigDir(home).replace(home, "~")}) and run the command again.`,
    );
  }
  const primarySource = (recorded as string | undefined) ?? adapter.defaultConfigDir(home);
  const { name } = parseProfileRef(id, registry);
  const backupDir = backupDirFor(CLAUSONA_DIR, profile.tool, name);
  const sharer = backupDirSharer(registry, id, profile.tool, name);
  // A profile registered on the primary's own directory: cleanupProfile leaves that directory
  // and the backup alone, so removing it drops the entry and nothing else (#73).
  const onPrimaryDir = await isPrimaryDir(profile.configDir, primarySource);
  const shownDir = profile.configDir.replace(home, "~");
  const notice = onPrimaryDir
    ? `${id}: ${shownDir} is ${profile.tool}'s primary config directory itself, so only its entry was removed. ${shownDir} was left as it is${(await backupDirOccupied(backupDir)) ? `, and so was ${backupDir.replace(home, "~")}, which holds what clausona set aside from it` : ""}.`
    : sharer
      ? `${id}: left ${backupDir.replace(home, "~")} in place because '${sharer}' keeps its backup there too. Nothing from it was restored into ${shownDir}; copy back anything you need from it by hand.`
      : undefined;

  await cleanupProfile(name, profile, primarySource, { keepBackup: sharer !== undefined || onPrimaryDir });
  if (notice) warn(notice);

  await updateRegistry((current) => {
    // Already removed by another process - nothing left to write.
    if (!current?.profiles[id]) return null;

    // The profiles of this tool that remain, counting only entries clausona could have written:
    // the next active profile is picked from these.
    const remaining = Object.keys(current.profiles).filter((key) => {
      const other = current.profiles[key];
      return (
        key !== id &&
        key.startsWith(`${profile.tool}:`) &&
        other?.tool === profile.tool &&
        typeof other.configDir === "string" &&
        path.isAbsolute(other.configDir)
      );
    });
    const profiles = { ...current.profiles };
    delete profiles[id];
    const activeProfiles = { ...current.activeProfiles };
    if (activeProfiles[profile.tool] === id) {
      if (remaining.length > 0) activeProfiles[profile.tool] = remaining[0];
      else delete activeProfiles[profile.tool];
    }
    const primarySources = { ...current.primarySources };
    if (remaining.length === 0) delete primarySources[profile.tool];
    return { ...current, profiles, activeProfiles, primarySources };
  });
  // After the entry goes: a removal that stops before then leaves a profile whose reading is
  // still its own.
  await forgetQuota(id);
}

/**
 * Deletes a variable from an environment copy. Windows treats environment names
 * case-insensitively - `anthropic_api_key` is ANTHROPIC_API_KEY to the tool - and a spread
 * of process.env keeps whatever spelling the variable was created with, so there every
 * spelling goes, except one the profile set itself. On POSIX a differently cased name is a
 * different variable.
 */
function deleteEnvVar(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform, keep: Record<string, string>) {
  if (platform !== "win32") {
    delete env[key];
    return;
  }
  const upper = key.toUpperCase();
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === upper && !Object.hasOwn(keep, name)) delete env[name];
  }
}

export async function resolveProfileEnv(
  id: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ tool: ToolName; binary: string; configDir: string; env: NodeJS.ProcessEnv }> {
  const registry = await loadRegistry();
  if (!registry?.profiles[id]) throw new Error(`Profile '${id}' not found.`);
  const profile = registry.profiles[id];
  const adapter = getAdapter(profile.tool);
  const { env: profileEnv, unset, warnings } = await buildProfileEnv(id, profile);
  for (const warning of warnings) warn(warning);
  const env: NodeJS.ProcessEnv = { ...process.env };
  // On Windows an inherited `my_flag` is the profile's `My_Flag` under another spelling, and
  // with both in the env the child would get whichever sorts first - so the profile's own
  // spelling replaces every inherited one.
  for (const key of Object.keys(profileEnv)) deleteEnvVar(env, key, platform, {});
  Object.assign(env, profileEnv);
  // buildProfileEnv omits the config variable for a primary profile; an inherited value
  // from the surrounding shell would otherwise survive and point at the wrong profile.
  if (!Object.hasOwn(profileEnv, adapter.configEnvVar)) {
    deleteEnvVar(env, adapter.configEnvVar, platform, profileEnv);
  }
  // A credential the caller exported for something else, which the tool would otherwise
  // send to this profile's endpoint alongside the profile's own, or a provider switch that
  // would route around it. The shell hooks unset the same list.
  for (const key of unset) deleteEnvVar(env, key, platform, profileEnv);
  if (profile.tool === "claude") {
    const primary = registry.primarySources.claude ?? adapter.defaultConfigDir(homedir());
    await syncPluginsJson(profile.configDir, primary).catch((e) =>
      warn(`syncPluginsJson: ${e instanceof Error ? e.message : String(e)}`),
    );
  }
  return { tool: profile.tool, binary: adapter.binary, configDir: profile.configDir, env };
}

/**
 * Where this version's launch scripts live, and the registry the hook compares them with.
 * `shell-init` bakes both into the hook as absolute paths, so the common path starts no
 * process to find them, and `_launch` writes to the same places.
 */
export function launchPaths(): ShellInitPaths {
  return {
    cachePath: (tool, format) => launchCachePath(CLAUSONA_DIR, tool, format, __CLAUSONA_VERSION__),
    refPath: (tool) => launchRefPath(CLAUSONA_DIR, tool, __CLAUSONA_VERSION__),
    registryPath: REGISTRY_PATH,
    home: homedir(),
  };
}

export function shellInit() {
  return renderShellInit(process.platform, launchPaths());
}

export async function uninstallClausona() {
  const removed: string[] = [];
  const home = homedir();

  // 1. Strip symlinks, restore backups for all non-primary profiles
  const registry = await loadRegistry();
  if (registry) {
    for (const [id, profile] of Object.entries(registry.profiles)) {
      if (profile.isPrimary) continue;
      try {
        const { name } = parseProfileRef(id, registry);
        const primarySource =
          registry.primarySources[profile.tool] ?? getAdapter(profile.tool).defaultConfigDir(homedir());
        const shownDir = profile.configDir.replace(home, "~");
        // cleanupProfile leaves a profile on the primary's own directory alone (#73).
        const onPrimaryDir = await isPrimaryDir(profile.configDir, primarySource);
        await cleanupProfile(name, profile, primarySource);
        removed.push(
          onPrimaryDir
            ? `profile: ${id} (${shownDir} is ${profile.tool}'s primary config directory itself, so it was left as it is)`
            : `profile: ${id} (symlinks stripped, data preserved at ${shownDir})`,
        );
      } catch (e) {
        warn(`uninstall: could not clean up profile ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 2. Remove shell integration from rc files
  const rcFiles = [
    path.join(home, ".zshrc"),
    path.join(home, ".bashrc"),
    path.join(home, "Documents", "WindowsPowerShell", "profile.ps1"),
    path.join(home, "Documents", "PowerShell", "profile.ps1"),
  ];
  for (const rcFile of rcFiles) {
    try {
      const content = await readFile(rcFile, "utf8");
      const filtered = content
        .split("\n")
        .filter((line) => !line.includes("clausona shell-init"))
        .join("\n");
      if (filtered !== content) {
        await writeFile(rcFile, filtered, "utf8");
        removed.push(`shell-init: ${rcFile}`);
      }
    } catch {
      // file doesn't exist or not readable
    }
  }

  // 3. Remove ~/.clausona/ (registry, usage, caches). Not the backups cleanup could not put
  // back - older copies, entries the profile has again, a profile on the primary's own
  // directory - which can be the only copy of a profile's data (#73). Those stay, and are said.
  if (await exists(CLAUSONA_DIR)) {
    const backupsDir = path.join(CLAUSONA_DIR, "backups");
    await removeEmptyDirs(backupsDir);
    if (await backupDirOccupied(backupsDir)) {
      for (const entry of await readdir(CLAUSONA_DIR)) {
        if (entry !== "backups") await rm(path.join(CLAUSONA_DIR, entry), { force: true, recursive: true });
      }
      removed.push(`data: ${CLAUSONA_DIR} (all but its backups)`);
      removed.push(
        `backups kept: ${backupsDir.replace(home, "~")} holds what clausona set aside and could not put back. Move it somewhere else, or delete it once nothing in it is needed.`,
      );
    } else {
      await rm(CLAUSONA_DIR, { force: true, recursive: true });
      removed.push(`data: ${CLAUSONA_DIR}`);
    }
  }

  // 4. Remove app directory - the one the installer wrote to, which `clausona update` replaces in.
  const appDirectory = appDir({ platform: process.platform, env: process.env, homeDir: home });
  if (await exists(appDirectory)) {
    await rm(appDirectory, { force: true, recursive: true });
    removed.push(`app: ${appDirectory}`);
  }

  // 5. Remove launcher binaries
  if (process.platform === "win32") {
    for (const launcherName of ["clausona.cmd", "csn.cmd"]) {
      const launcherPath = path.join(home, ".local", "bin", launcherName);
      if (await exists(launcherPath)) {
        try {
          await rm(launcherPath, { force: true });
          removed.push(`launcher: ${launcherPath}`);
        } catch {
          removed.push(`launcher: ${launcherPath} (manual removal required — file is in use)`);
        }
      }
    }
  } else {
    const which = await execCommand("which", ["clausona"], { quiet: true });
    const launcherPath = which.stdout.trim();
    if (launcherPath && (await exists(launcherPath))) {
      try {
        await rm(launcherPath, { force: true });
        removed.push(`launcher: ${launcherPath}`);
      } catch {
        // may need sudo — report to user
        removed.push(`launcher: ${launcherPath} (manual removal required — needs sudo)`);
      }
    }
  }

  return { removed };
}
