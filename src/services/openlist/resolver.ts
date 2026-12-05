import { OpenListClient } from './client.js';
import { AppConfig } from '../../config.js';
import {
  MatchTarget,
  matchPlayableCandidate,
  FileItem,
  parseSeasonFromText,
  isExtrasDirectory
} from '../matcher/file-matcher.js';

export function normalizeDriveName(drive: string): string {
  const lower = drive.toLowerCase();
  if (lower === 'pikpak') return 'PikPak';
  if (lower === '115') return '115';
  return drive;
}

interface CachedPlayUrl {
  url: string;
  expiresAt: number;
}

interface PlayableCandidateItem {
  fullPath: string;
  file: FileItem;
}

interface InFlightEntry {
  promise: Promise<string>;
  subscribers: Set<symbol>;
  abortUnderlying: (() => void) | null;
}

// Module-level caches shared across resolver instances
const playUrlCache = new Map<string, CachedPlayUrl>();
const inFlightResolutions = new Map<string, InFlightEntry>();
const recentOfflineTasks = new Map<string, number>(); // infoHash -> timestamp

export function clearPlayUrlCache(): void {
  playUrlCache.clear();
  inFlightResolutions.clear();
  recentOfflineTasks.clear();
}

function buildCacheKey(infoHash: string, target: MatchTarget): string {
  const h = infoHash.toLowerCase().trim();
  const f = target.fileIdx !== undefined ? target.fileIdx : 'def';
  const effectiveSeason =
    target.season ??
    (target.filename ? parseSeasonFromText(target.filename) : undefined) ??
    (target.title ? parseSeasonFromText(target.title) : undefined);
  const s = effectiveSeason !== undefined ? effectiveSeason : 'na';
  const e = target.episode !== undefined ? target.episode : 'na';
  return `${h}:${f}:${s}:${e}`;
}

async function scanCandidatesRecursive(
  client: OpenListClient,
  dirPath: string,
  refresh: boolean,
  skipExtras = true,
  depth = 0,
  maxDepth = 3
): Promise<{ hasEntries: boolean; candidates: PlayableCandidateItem[] }> {
  if (depth > maxDepth) return { hasEntries: false, candidates: [] };
  const listResult = await client.list(dirPath, refresh).catch(() => ({ content: [] }));
  const rawItems = listResult.content || [];
  if (rawItems.length === 0) return { hasEntries: false, candidates: [] };

  const items = [...rawItems].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  const candidates: PlayableCandidateItem[] = [];
  const subDirs: FileItem[] = [];

  for (const item of items) {
    if (item.is_dir) {
      if (skipExtras && isExtrasDirectory(item.name)) {
        continue;
      }
      subDirs.push(item);
    } else {
      const cleanDir = dirPath.replace(/\/+$/, '');
      candidates.push({
        fullPath: `${cleanDir}/${item.name}`,
        file: item
      });
    }
  }

  if (subDirs.length > 0 && depth < maxDepth) {
    const subPromises = subDirs.map((sd) => {
      const subPath = `${dirPath.replace(/\/+$/, '')}/${sd.name}`;
      return scanCandidatesRecursive(client, subPath, refresh, skipExtras, depth + 1, maxDepth);
    });
    const nested = await Promise.all(subPromises);
    for (const nestedResult of nested) {
      candidates.push(...nestedResult.candidates);
    }
  }

  return { hasEntries: true, candidates };
}

export class PlaybackResolver {
  constructor(private client: OpenListClient, private config: AppConfig) {}

  private getDrivePath(drive: string, infoHash: string): string {
    const actualDriveName = normalizeDriveName(drive);
    return `/${actualDriveName}/StremList/${infoHash}`;
  }

  async resolvePlayUrl(
    infoHash: string,
    target: MatchTarget,
    onAbort?: (abortHandler: () => void) => void
  ): Promise<string> {
    const cacheKey = buildCacheKey(infoHash, target);
    const now = Date.now();

    // 1. Check in-memory URL cache (10 minutes TTL) to prevent hammering OpenList & PikPak
    const cachedEntry = playUrlCache.get(cacheKey);
    if (cachedEntry && cachedEntry.expiresAt > now) {
      console.log(
        `[Resolver] ⚡ Returning cached play URL for ${infoHash} (expires in ${Math.round((cachedEntry.expiresAt - now) / 1000)}s)`
      );
      return cachedEntry.url;
    }

    // 2. Coalesce concurrent in-flight resolutions with reference-counted abort
    let entry = inFlightResolutions.get(cacheKey);
    const subId = Symbol('play-subscriber');
    let abortedByThisClient = false;

    if (entry) {
      console.log(
        `[Resolver] ⏳ Attaching to in-flight resolution for ${infoHash} (active subscribers: ${entry.subscribers.size + 1})...`
      );
      entry.subscribers.add(subId);
    } else {
      const subscribers = new Set<symbol>([subId]);
      let abortUnderlying: (() => void) | null = null;
      const resolutionPromise = this.doResolvePlayUrl(infoHash, target, (fn) => {
        abortUnderlying = fn;
        if (entry) {
          entry.abortUnderlying = fn;
          if (entry.subscribers.size === 0) {
            fn();
          }
        }
      });
      entry = {
        promise: resolutionPromise,
        subscribers,
        abortUnderlying
      };
      inFlightResolutions.set(cacheKey, entry);

      resolutionPromise
        .then((resolvedUrl) => {
          playUrlCache.set(cacheKey, {
            url: resolvedUrl,
            expiresAt: Date.now() + 10 * 60 * 1000
          });
        })
        .catch(() => {})
        .finally(() => {
          inFlightResolutions.delete(cacheKey);
        });
    }

    const currentEntry = entry;
    const clientAbortPromise = new Promise<never>((_resolve, reject) => {
      if (onAbort) {
        onAbort(() => {
          abortedByThisClient = true;
          currentEntry.subscribers.delete(subId);
          if (currentEntry.subscribers.size === 0) {
            console.log(`[Resolver] 🛑 Last client disconnected, aborting resolution for ${infoHash}`);
            currentEntry.abortUnderlying?.();
          } else {
            console.log(
              `[Resolver] ℹ️ Secondary client disconnected for ${infoHash}; keeping resolution alive for ${currentEntry.subscribers.size} remaining subscriber(s)`
            );
          }
          reject(new Error('CLIENT_ABORTED'));
        });
      }
    });

    try {
      return await Promise.race([currentEntry.promise, clientAbortPromise]);
    } finally {
      if (!abortedByThisClient) {
        currentEntry.subscribers.delete(subId);
      }
    }
  }

  private async scanPlayableInPath(
    dirPath: string,
    target: MatchTarget,
    refresh = false
  ): Promise<{ hasEntries: boolean; matched: { fullPath: string; file: FileItem } | null }> {
    const skipExtras = !(target.type === 'series' && target.season === 0);
    const { hasEntries, candidates } = await scanCandidatesRecursive(
      this.client,
      dirPath,
      refresh,
      skipExtras,
      0,
      3
    );
    if (candidates.length === 0) {
      return { hasEntries, matched: null };
    }

    const matched = matchPlayableCandidate(candidates, target);
    return { hasEntries, matched: matched || null };
  }

  private async findPlayableInPath(
    dirPath: string,
    target: MatchTarget,
    refresh = false
  ): Promise<{ fullPath: string; file: FileItem } | null> {
    const { matched } = await this.scanPlayableInPath(dirPath, target, refresh);
    return matched;
  }

  private async findPlayableByTitleInDir(
    dirPath: string,
    target: MatchTarget,
    refresh = false
  ): Promise<{ fullPath: string; file: FileItem } | null> {
    if (!target.title) return null;
    const listResult = await this.client.list(dirPath, refresh).catch(() => ({ content: [] }));
    const items = listResult.content || [];
    const cleanTarget = target.title.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
    const keywords = cleanTarget.split(/\s+/).filter((w) => w.length > 2);
    if (keywords.length === 0) return null;

    const subDirs = items.filter((i) => i.is_dir);
    for (const subDir of subDirs) {
      const dirNameClean = subDir.name.toLowerCase().replace(/[^a-z0-9]/g, ' ');
      const matches = keywords.slice(0, Math.min(3, keywords.length)).every((kw) => dirNameClean.includes(kw));
      if (matches) {
        const subPath = `${dirPath.replace(/\/+$/, '')}/${subDir.name}`;
        const found = await this.findPlayableInPath(subPath, target, refresh);
        if (found) return found;
      }
    }
    return null;
  }

  private async doResolvePlayUrl(
    infoHash: string,
    target: MatchTarget,
    onAbort?: (abortHandler: () => void) => void
  ): Promise<string> {
    const mountedDrives = await this.client.getMountedDrives();
    const primaryDrive = normalizeDriveName(this.config.defaultDrive || '115');

    // Ensure primaryDrive is checked first, followed by all other mounted drives
    const candidateDrives = [
      primaryDrive,
      ...mountedDrives.map(normalizeDriveName).filter((d) => d.toLowerCase() !== primaryDrive.toLowerCase())
    ];

    console.log(`[Resolver] 🔍 Checking cache for hash ${infoHash} across drives: [${candidateDrives.join(', ')}]...`);

    const normHash = infoHash.toLowerCase().trim();

    let existingHashDrive: string | null = null;
    const RECENT_TASK_TTL_MS = 15 * 60 * 1000; // 15 minutes deduplication window
    const lastSubmitted = recentOfflineTasks.get(normHash);
    const nowTs = Date.now();
    const isRecentTask = Boolean(lastSubmitted && nowTs - lastSubmitted < RECENT_TASK_TTL_MS);
    if (lastSubmitted && !isRecentTask) {
      recentOfflineTasks.delete(normHash);
    }

    // 1. Fast Cache Check: Check /<Drive>/StremList/<hash> for each mounted drive
    for (const drive of candidateDrives) {
      const drivePath = this.getDrivePath(drive, infoHash);
      const parentDir = `/${drive}/StremList`;
      // Quick check using local OpenList index first
      const cachedScan = await this.scanPlayableInPath(drivePath, target, false);
      let matched = cachedScan.matched;
      let hashDirExists = cachedScan.hasEntries;

      if (!matched && !hashDirExists && !isRecentTask) {
        const parentListing = await this.client.list(parentDir, false).catch(() => ({ content: [] }));
        hashDirExists = (parentListing.content || []).some(
          (item) => item.is_dir && item.name.toLowerCase().trim() === normHash
        );
      }

      // Force live refresh if the hash directory already exists in OpenList (e.g. partial/stale cache)
      // or if an offline download task was recently submitted
      if (!matched && (hashDirExists || isRecentTask)) {
        console.log(
          `[Resolver] 🔄 Target file not found in cached listing for "${drive}". Forcing live refresh on ${drivePath}...`
        );
        if (!hashDirExists) {
          await this.client.list(parentDir, true).catch(() => {});
        }
        const liveScan = await this.scanPlayableInPath(drivePath, target, true);
        matched = liveScan.matched;
        if (liveScan.hasEntries) {
          hashDirExists = true;
        }
      }

      if (hashDirExists && !existingHashDrive) {
        existingHashDrive = drive;
      }

      if (matched) {
        console.log(`[Resolver] ⚡ Cache HIT in drive "${drive}"! Found: ${matched.file.name}`);
        const rawUrl = await this.client.getRawUrl(matched.fullPath);
        if (rawUrl) {
          console.log(`[Resolver] 🚀 Direct URL retrieved: ${rawUrl}`);
          return rawUrl;
        }
      }
    }

    // 2. Smart Title Cache Check in /<Drive>/StremList/ (cached index only, skip slow root scan if missing)
    if (target.title && !existingHashDrive) {
      for (const drive of candidateDrives) {
        const parentDir = `/${drive}/StremList`;
        const titleCached = await this.findPlayableByTitleInDir(parentDir, target, false);
        if (titleCached) {
          console.log(`[Resolver] ⚡ Cache HIT in drive "${drive}" by title match! Found: ${titleCached.file.name}`);
          const rawUrl = await this.client.getRawUrl(titleCached.fullPath);
          if (rawUrl) {
            console.log(`[Resolver] 🚀 Direct URL retrieved: ${rawUrl}`);
            return rawUrl;
          }
        }
      }
    }

    // 3. Cache Miss vs Existing Incomplete Folder:
    // If the hash folder already exists on a drive, never submit a duplicate offline task.
    const isExistingFolderRetry = Boolean(existingHashDrive);
    const targetDrive = existingHashDrive || primaryDrive;
    const targetPath = this.getDrivePath(targetDrive, infoHash);
    const parentPrimary = `/${targetDrive}/StremList`;

    if (isExistingFolderRetry) {
      console.log(
        `[Resolver] 🔄 Hash folder already exists on "${targetDrive}" (${targetPath}), skipping duplicate offline download and polling for missing target file...`
      );
    } else {
      console.log(`[Resolver] ⏳ Cache MISS across all drives. Starting offline download on DEFAULT_DRIVE "${targetDrive}"...`);
      // Ensure parent /StremList directory exists
      await this.client.mkdir(parentPrimary).catch(() => {});

      if (isRecentTask && lastSubmitted) {
        const elapsedAgo = Math.round((nowTs - lastSubmitted) / 1000);
        console.log(
          `[Resolver] ⏳ Offline task for ${infoHash} was already submitted ${elapsedAgo}s ago. Skipping duplicate submission to cloud drive and proceeding to poll...`
        );
      } else {
        let magnetUrl = `magnet:?xt=urn:btih:${infoHash}`;
        if (target.title) {
          const cleanTitle = target.title.replace(/[\r\n\t]/g, ' ').trim();
          if (cleanTitle) {
            magnetUrl += `&dn=${encodeURIComponent(cleanTitle)}`;
          }
        }

        recentOfflineTasks.set(normHash, nowTs);
        const taskAdded = await this.client.addOfflineDownload(targetPath, [magnetUrl], targetDrive);
        if (!taskAdded) {
          console.warn(`[Resolver] ⚠️ Warning: addOfflineDownload API reported failure. Will still poll in case it queued.`);
          recentOfflineTasks.delete(normHash);
        }
      }
    }

    // 5. Synchronous Polling Loop with Abort Detection & Timeout
    const fullTimeoutMs = (this.config.pollTimeout || 40) * 1000;
    const timeoutMs = isExistingFolderRetry && !isRecentTask ? Math.min(fullTimeoutMs, 10000) : fullTimeoutMs;
    const timeoutErrorCode =
      isExistingFolderRetry && !isRecentTask ? 'EPISODE_NOT_FOUND' : 'OFFLINE_DOWNLOAD_TIMEOUT';
    const intervalMs = this.config.pollInterval || 1500;
    const startTime = Date.now();
    let pollAttempts = 0;
    let hashDirSeenInParent = isExistingFolderRetry;

    return new Promise<string>((resolve, reject) => {
      let isAborted = false;
      let timer: NodeJS.Timeout | null = null;

      if (onAbort) {
        onAbort(() => {
          isAborted = true;
          if (timer) clearTimeout(timer);
          reject(new Error('CLIENT_ABORTED'));
        });
      }

      const poll = async () => {
        if (isAborted) return;
        pollAttempts++;
        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

        if (Date.now() - startTime >= timeoutMs) {
          if (timeoutErrorCode === 'EPISODE_NOT_FOUND') {
            console.error(
              `[Resolver] ❌ Target episode/file not found in existing folder ${targetPath} after ${elapsedSec}s`
            );
          } else {
            console.error(`[Resolver] ⏱️ Offline download polling timed out after ${elapsedSec}s for ${infoHash}`);
          }
          reject(new Error(timeoutErrorCode));
          return;
        }

        console.log(`[Resolver] 🔄 Polling ${targetPath} (attempt #${pollAttempts}, elapsed ${elapsedSec}s)...`);

        try {
          // CRITICAL: Refresh parent /<Drive>/StremList first until OpenList's VFS cache
          // sees the newly created <infoHash> directory from PikPak/115.
          if (!hashDirSeenInParent) {
            const parentListing = await this.client.list(parentPrimary, true).catch(() => ({ content: [] }));
            hashDirSeenInParent = (parentListing.content || []).some(
              (item) => item.is_dir && item.name.toLowerCase().trim() === normHash
            );
          }

          // Now force-refresh the target hash directory (and its nested folders)
          let readyFile = (await this.scanPlayableInPath(targetPath, target, true)).matched;

          // If targetPath is still empty on every 3rd attempt, re-refresh parentPrimary in case
          // the cloud drive recreated the folder or dropped the file directly in parentPrimary
          if (!readyFile && pollAttempts % 3 === 0) {
            hashDirSeenInParent = false;
            if (target.title && !isExistingFolderRetry) {
              readyFile = await this.findPlayableByTitleInDir(parentPrimary, target, true);
            }
          }

          if (readyFile) {
            this.client.markHashCached?.(infoHash);
            console.log(
              `[Resolver] 🎉 File ready! "${readyFile.file.name}" (${(readyFile.file.size / (1024 * 1024 * 1024)).toFixed(2)} GB)`
            );
            const rawUrl = await this.client.getRawUrl(readyFile.fullPath);
            if (rawUrl) {
              console.log(`[Resolver] 🚀 302 Redirect URL ready: ${rawUrl}`);
              resolve(rawUrl);
              return;
            }
          }
        } catch (err: any) {
          console.warn(`[Resolver] Polling transient error: ${err.message}`);
        }

        if (!isAborted) {
          timer = setTimeout(poll, intervalMs);
        }
      };

      // Start first poll iteration
      timer = setTimeout(poll, intervalMs);
    });
  }
}
