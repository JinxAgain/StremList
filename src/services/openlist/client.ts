import axios, { AxiosInstance } from 'axios';
import { FileItem } from '../matcher/file-matcher.js';
import { OpenListApiResponse, OpenListListData, OpenListGetData } from '../../types/openlist.js';
import { saveConfigToEnv } from '../../config.js';

export type OfflineTaskState = 'running' | 'failed' | 'succeeded' | 'none' | 'unknown';

export function normalizeToolName(drive: string): string {
  const lower = drive.toLowerCase();
  if (lower === 'pikpak') return 'PikPak';
  if (lower === '115') return '115';
  return drive;
}

export function getToolCandidates(drive: string): string[] {
  const lower = drive.toLowerCase();
  if (lower.includes('115')) {
    // In OpenList, 115 Open Platform registers as '115 Open', cookie driver registers as '115'
    return ['115 Open', '115', '115 Cloud', '115Open'];
  }
  if (lower.includes('pikpak')) {
    return ['PikPak', 'pikpak'];
  }
  return [drive];
}

function cleanMountPath(value: string): string {
  return value.trim().replace(/^\/+|\/+$/g, '');
}

function parseStorageAddition(addition: unknown): Record<string, any> {
  if (!addition) return {};
  if (typeof addition === 'object') return addition as Record<string, any>;
  if (typeof addition === 'string') {
    try {
      const parsed = JSON.parse(addition);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function isPikPakStorage(storage: any): boolean {
  return Boolean(
    (storage?.driver && String(storage.driver).toLowerCase().includes('pikpak')) ||
    (storage?.mount_path && String(storage.mount_path).toLowerCase().includes('pikpak'))
  );
}

function detectActivateMountFromStorages(storages: any[]): string | null {
  const pikpakEntries = storages
    .filter((storage) => !storage?.disabled && storage?.mount_path && isPikPakStorage(storage))
    .map((storage) => {
      const addition = parseStorageAddition(storage.addition);
      const disableMediaLink = Boolean(
        storage.disable_media_link !== undefined ? storage.disable_media_link : addition.disable_media_link
      );
      return {
        mount: cleanMountPath(String(storage.mount_path)),
        disableMediaLink
      };
    })
    .filter((entry) => entry.mount.length > 0);

  if (pikpakEntries.length < 2) return null;

  const mediaEnabled = pikpakEntries.filter((entry) => !entry.disableMediaLink);
  const fetchOnly = pikpakEntries.filter((entry) => entry.disableMediaLink);
  if (mediaEnabled.length === 0 || fetchOnly.length === 0) return null;

  const preferred = fetchOnly.find((entry) => /activate|fetch|cold/i.test(entry.mount));
  return (preferred || fetchOnly[0]).mount;
}

export class OpenListClient {
  private http: AxiosInstance;
  private static proxyChecked = false;
  private static mountedDrivesCache: { drives: string[]; expiresAt: number } | null = null;
  private static lastKnownDrives: string[] | null = null;
  private static mountedDrivesInFlight: Promise<string[]> | null = null;
  private static detectedPikPakActivateMount: { mount: string | null; expiresAt: number } | null = null;
  private static activateMountConfigWarned = false;

  private static cachedHashDrivesCache: {
    map: Map<string, Set<string>>;
    expiresAt: number;
  } | null = null;
  private static lastKnownHashDrives: Map<string, Set<string>> | null = null;
  private static cachedHashDrivesInFlight: Promise<Map<string, Set<string>>> | null = null;
  private static hashDriveSubscribers = new Set<(drive: string, hashes: Set<string>) => void>();

  private static cachedContentCache = new Map<string, { hasContent: boolean; expiresAt: number }>();
  private static cachedContentInFlight = new Map<string, Promise<boolean>>();

  private static readonly MOUNTED_DRIVES_TTL_MS = 5 * 60_000;
  private static readonly HASH_DRIVES_TTL_MS = 3 * 60_000;
  private static readonly CONTENT_POSITIVE_TTL_MS = 3 * 60_000;
  private static readonly CONTENT_NEGATIVE_TTL_MS = 30_000;

  constructor(private baseUrl: string, private token: string) {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    this.http = axios.create({
      baseURL: cleanBase,
      timeout: 10000,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: token } : {})
      }
    });
  }

  private static cloneHashDrives(source: Map<string, Set<string>>): Map<string, Set<string>> {
    const copy = new Map<string, Set<string>>();
    for (const [hash, drives] of source) {
      copy.set(hash, new Set(drives));
    }
    return copy;
  }

  peekStaleCachedHashDrives(): Map<string, Set<string>> | null {
    const cache = OpenListClient.cachedHashDrivesCache;
    if (cache) return OpenListClient.cloneHashDrives(cache.map);
    if (OpenListClient.lastKnownHashDrives) {
      return OpenListClient.cloneHashDrives(OpenListClient.lastKnownHashDrives);
    }
    return null;
  }

  peekCachedContent(infoHash: string): boolean | undefined {
    const lower = infoHash.toLowerCase().trim();
    const entry = OpenListClient.cachedContentCache.get(lower);
    return entry?.hasContent;
  }

  private warnIfActivateMountMisconfigured(storages: any[], detected: string | null): void {
    if (detected || OpenListClient.activateMountConfigWarned) return;
    const pikpakEntries = storages
      .filter((storage) => !storage?.disabled && storage?.mount_path && isPikPakStorage(storage))
      .map((storage) => {
        const addition = parseStorageAddition(storage.addition);
        const disableMediaLink = Boolean(
          storage.disable_media_link !== undefined
            ? storage.disable_media_link
            : addition.disable_media_link
        );
        return {
          mount: cleanMountPath(String(storage.mount_path)),
          disableMediaLink
        };
      })
      .filter((entry) => entry.mount.length > 0);
    if (pikpakEntries.length < 2) return;
    if (pikpakEntries.some((entry) => entry.disableMediaLink)) return;
    const suspect = pikpakEntries.find((entry) => /activate|fetch|cold/i.test(entry.mount));
    if (!suspect) return;
    OpenListClient.activateMountConfigWarned = true;
    console.warn(
      `[OpenList] PikPak mount "/${suspect.mount}" has "Disable media link" turned off, so automatic archive activation is disabled and it is being scanned as a playback drive. Re-enable "Disable media link" on "/${suspect.mount}" in OpenList.`
    );
  }

  async getPikPakActivateMount(configuredMount?: string, forceRefresh = false): Promise<string | null> {
    const explicit = configuredMount ? cleanMountPath(configuredMount) : '';
    if (explicit) {
      return explicit;
    }

    const now = Date.now();
    if (
      !forceRefresh &&
      OpenListClient.detectedPikPakActivateMount &&
      OpenListClient.detectedPikPakActivateMount.expiresAt > now
    ) {
      return OpenListClient.detectedPikPakActivateMount.mount;
    }

    try {
      const res = await this.http.get('/api/admin/storage/list', { timeout: 4000 });
      if (res.data?.code === 200 && Array.isArray(res.data.data?.content)) {
        const mount = detectActivateMountFromStorages(res.data.data.content);
        this.warnIfActivateMountMisconfigured(res.data.data.content, mount);
        OpenListClient.detectedPikPakActivateMount = {
          mount,
          expiresAt: Date.now() + OpenListClient.MOUNTED_DRIVES_TTL_MS
        };
        return mount;
      }
    } catch {
      // Non-admin token or admin endpoint inaccessible
    }

    OpenListClient.detectedPikPakActivateMount = {
      mount: null,
      expiresAt: Date.now() + OpenListClient.MOUNTED_DRIVES_TTL_MS
    };
    return null;
  }

  async getMountedDrives(forceRefresh = false, configuredActivateMount?: string): Promise<string[]> {
    const now = Date.now();
    if (!forceRefresh && OpenListClient.mountedDrivesCache && OpenListClient.mountedDrivesCache.expiresAt > now) {
      return OpenListClient.mountedDrivesCache.drives;
    }

    if (!forceRefresh && OpenListClient.mountedDrivesInFlight) {
      return OpenListClient.mountedDrivesInFlight;
    }

    const fetchPromise = (async () => {
      const drives: string[] = [];
      let activateMount: string | null = null;
      const explicitActivate = cleanMountPath(configuredActivateMount ?? process.env.PIKPAK_ACTIVATE_MOUNT ?? '');

      // 1. Try /api/admin/storage/list
      try {
        const res = await this.http.get('/api/admin/storage/list', { timeout: 4000 });
        if (res.data?.code === 200 && Array.isArray(res.data.data?.content)) {
          const storages = res.data.data.content;
          const detectedActivate = detectActivateMountFromStorages(storages);
          this.warnIfActivateMountMisconfigured(storages, detectedActivate);
          activateMount = explicitActivate || detectedActivate;
          OpenListClient.detectedPikPakActivateMount = {
            mount: detectedActivate,
            expiresAt: Date.now() + OpenListClient.MOUNTED_DRIVES_TTL_MS
          };
          for (const storage of storages) {
            if (!storage.disabled && storage.mount_path) {
              const clean = cleanMountPath(storage.mount_path);
              if (clean && !drives.includes(clean)) {
                drives.push(clean);
              }
            }
          }
        }
      } catch {
        // Non-admin token or admin endpoint inaccessible
      }

      // 2. Fallback to list('/') to get top-level mount folders
      if (drives.length === 0) {
        try {
          const rootListing = await this.list('/', forceRefresh);
          for (const item of rootListing.content || []) {
            if (item.is_dir && item.name) {
              const clean = cleanMountPath(item.name);
              if (clean && !drives.includes(clean)) {
                drives.push(clean);
              }
            }
          }
        } catch {}
      }

      // Exclude auxiliary PikPak activation mount only when at least one other mount remains
      const excludeMount = activateMount || explicitActivate;
      if (excludeMount && drives.length > 1) {
        const filtered = drives.filter((d) => d.toLowerCase() !== excludeMount.toLowerCase());
        if (filtered.length > 0) {
          drives.length = 0;
          drives.push(...filtered);
        }
      }

      // 3. Fallback to last known drives before falling back to DEFAULT_DRIVE
      if (drives.length === 0 && OpenListClient.lastKnownDrives && OpenListClient.lastKnownDrives.length > 0) {
        return OpenListClient.lastKnownDrives;
      }

      // 4. Fallback to DEFAULT_DRIVE from environment
      if (drives.length === 0) {
        const envDrive = normalizeToolName(process.env.DEFAULT_DRIVE || '115');
        drives.push(envDrive);
      }

      OpenListClient.lastKnownDrives = drives;
      OpenListClient.mountedDrivesCache = { drives, expiresAt: Date.now() + OpenListClient.MOUNTED_DRIVES_TTL_MS };
      return drives;
    })();

    OpenListClient.mountedDrivesInFlight = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (OpenListClient.mountedDrivesInFlight === fetchPromise) {
        OpenListClient.mountedDrivesInFlight = null;
      }
    }
  }

  async getCachedHashDrives(
    forceRefresh = false,
    onDriveSettled?: (drive: string, hashes: Set<string>) => void
  ): Promise<Map<string, Set<string>>> {
    const now = Date.now();
    if (!forceRefresh && OpenListClient.cachedHashDrivesCache && OpenListClient.cachedHashDrivesCache.expiresAt > now) {
      const snapshot = OpenListClient.cloneHashDrives(OpenListClient.cachedHashDrivesCache.map);
      if (onDriveSettled) {
        const byDrive = new Map<string, Set<string>>();
        for (const [hash, drives] of snapshot) {
          for (const d of drives) {
            let set = byDrive.get(d);
            if (!set) {
              set = new Set<string>();
              byDrive.set(d, set);
            }
            set.add(hash);
          }
        }
        for (const [drive, hashes] of byDrive) {
          onDriveSettled(drive, hashes);
        }
      }
      return snapshot;
    }

    if (onDriveSettled) {
      OpenListClient.hashDriveSubscribers.add(onDriveSettled);
    }

    if (!forceRefresh && OpenListClient.cachedHashDrivesInFlight) {
      try {
        const map = await OpenListClient.cachedHashDrivesInFlight;
        return OpenListClient.cloneHashDrives(map);
      } finally {
        if (onDriveSettled) OpenListClient.hashDriveSubscribers.delete(onDriveSettled);
      }
    }

    const scanPromise = (async () => {
      const hashDrives = new Map<string, Set<string>>();
      const drives = await this.getMountedDrives(forceRefresh);
      let succeededDrives = 0;

      await Promise.allSettled(
        drives.map(async (drive) => {
          try {
            const stremListDir = `/${drive}/StremList`;
            const listing = await this.list(stremListDir, forceRefresh);
            succeededDrives += 1;
            const driveHashes = new Set<string>();
            for (const item of listing.content || []) {
              if (item.is_dir && item.name) {
                const lower = item.name.toLowerCase().trim();
                if (/^[a-f0-9]{40}$/.test(lower)) {
                  driveHashes.add(lower);
                  let set = hashDrives.get(lower);
                  if (!set) {
                    set = new Set<string>();
                    hashDrives.set(lower, set);
                  }
                  set.add(drive);
                }
              }
            }
            if (driveHashes.size > 0) {
              for (const cb of OpenListClient.hashDriveSubscribers) {
                try {
                  cb(drive, driveHashes);
                } catch {}
              }
            }
          } catch {
            // Ignore per-drive listing failures so healthy drives are preserved
          }
        })
      );

      if (succeededDrives > 0) {
        const saved = OpenListClient.cloneHashDrives(hashDrives);
        OpenListClient.lastKnownHashDrives = saved;
        OpenListClient.cachedHashDrivesCache = {
          map: saved,
          expiresAt: Date.now() + OpenListClient.HASH_DRIVES_TTL_MS
        };
        return hashDrives;
      }

      if (OpenListClient.lastKnownHashDrives) {
        return OpenListClient.cloneHashDrives(OpenListClient.lastKnownHashDrives);
      }
      return hashDrives;
    })();

    OpenListClient.cachedHashDrivesInFlight = scanPromise;
    try {
      const map = await scanPromise;
      return OpenListClient.cloneHashDrives(map);
    } finally {
      if (onDriveSettled) OpenListClient.hashDriveSubscribers.delete(onDriveSettled);
      if (OpenListClient.cachedHashDrivesInFlight === scanPromise) {
        OpenListClient.cachedHashDrivesInFlight = null;
      }
    }
  }

  async getAllCachedHashes(forceRefresh = false): Promise<Set<string>> {
    const map = await this.getCachedHashDrives(forceRefresh);
    return new Set(map.keys());
  }

  async hasCachedContent(infoHash: string, candidateDrives?: Iterable<string>): Promise<boolean> {
    const lower = infoHash.toLowerCase().trim();
    if (!lower) return false;

    const now = Date.now();
    const cached = OpenListClient.cachedContentCache.get(lower);
    if (cached && cached.expiresAt > now) {
      return cached.hasContent;
    }

    const inFlight = OpenListClient.cachedContentInFlight.get(lower);
    if (inFlight) {
      return inFlight;
    }

    const checkPromise = (async () => {
      const explicit = candidateDrives ? Array.from(new Set(candidateDrives)).filter(Boolean) : [];
      const drives = explicit.length > 0 ? explicit : await this.getMountedDrives();
      if (drives.length === 0) return false;

      let anySucceeded = false;
      const found = await new Promise<boolean>((resolve) => {
        let remaining = drives.length;
        let settled = false;

        for (const drive of drives) {
          this.list(`/${drive}/StremList/${lower}`, false)
            .then((res) => {
              anySucceeded = true;
              if (!settled && res.content && res.content.length > 0) {
                settled = true;
                resolve(true);
              }
            })
            .catch(() => {
              // Ignore per-drive error
            })
            .finally(() => {
              remaining -= 1;
              if (!settled && remaining === 0) {
                settled = true;
                resolve(false);
              }
            });
        }
      });

      if (found || anySucceeded) {
        OpenListClient.cachedContentCache.set(lower, {
          hasContent: found,
          expiresAt:
            Date.now() +
            (found ? OpenListClient.CONTENT_POSITIVE_TTL_MS : OpenListClient.CONTENT_NEGATIVE_TTL_MS)
        });
      }
      return found;
    })();

    OpenListClient.cachedContentInFlight.set(lower, checkPromise);
    try {
      return await checkPromise;
    } finally {
      if (OpenListClient.cachedContentInFlight.get(lower) === checkPromise) {
        OpenListClient.cachedContentInFlight.delete(lower);
      }
    }
  }

  async refreshToken(): Promise<string | null> {
    const username = process.env.OPENLIST_USERNAME;
    const password = process.env.OPENLIST_PASSWORD;
    if (!username || !password) return null;

    try {
      console.log(`[OpenList] 🔄 Session token expired (401). Auto-refreshing in background using saved credentials...`);
      const cleanBase = this.baseUrl.replace(/\/+$/, '');
      const res = await axios.post(`${cleanBase}/api/auth/login`, {
        username,
        password
      }, { timeout: 8000 });

      if (res.data?.code === 200 && res.data.data?.token) {
        let newToken = res.data.data.token;
        try {
          const settingRes = await axios.get(`${cleanBase}/api/admin/setting/get?key=token`, {
            headers: { Authorization: newToken },
            timeout: 3000
          });
          if (settingRes.data?.code === 200 && settingRes.data?.data?.value) {
            newToken = settingRes.data.data.value.trim();
          }
        } catch {}

        this.token = newToken;
        this.http.defaults.headers['Authorization'] = newToken;
        saveConfigToEnv({ OPENLIST_TOKEN: newToken });
        console.log(`[OpenList] ✅ Token auto-refreshed successfully and saved to .env!`);
        return newToken;
      }
    } catch (err: any) {
      console.error(`[OpenList] ❌ Failed to auto-refresh token: ${err.message}`);
    }
    return null;
  }

  private async request<T = any>(endpoint: string, data: any): Promise<OpenListApiResponse<T> | null> {
    const execute = async () => {
      return await this.http.post<OpenListApiResponse<T>>(endpoint, data);
    };

    try {
      const response = await execute();

      if (response.data?.code === 401) {
        // Try fallback to server token if different
        if (process.env.OPENLIST_TOKEN && process.env.OPENLIST_TOKEN.trim() !== this.token) {
          console.warn(`[OpenList] ⚠️ Received 401 from ${endpoint}. Retrying with server token from .env...`);
          this.token = process.env.OPENLIST_TOKEN.trim();
          this.http.defaults.headers['Authorization'] = this.token;
          const retryRes = await execute();
          if (retryRes.data?.code !== 401) return retryRes.data;
        }

        // Try background auto-refresh
        const refreshedToken = await this.refreshToken();
        if (refreshedToken) {
          const retryRes = await execute();
          return retryRes.data;
        }
      }

      return response.data;
    } catch (error: any) {
      const is401 = error.response?.status === 401 || error.response?.data?.code === 401;
      if (is401) {
        if (process.env.OPENLIST_TOKEN && process.env.OPENLIST_TOKEN.trim() !== this.token) {
          console.warn(`[OpenList] ⚠️ HTTP 401 on ${endpoint}. Retrying with server token from .env...`);
          this.token = process.env.OPENLIST_TOKEN.trim();
          this.http.defaults.headers['Authorization'] = this.token;
          try {
            const retryRes = await execute();
            if (retryRes.data?.code !== 401) return retryRes.data;
          } catch {}
        }

        const refreshedToken = await this.refreshToken();
        if (refreshedToken) {
          try {
            const retryRes = await execute();
            return retryRes.data;
          } catch {}
        }
      }

      const msg = error.response?.data?.message || error.message;
      console.log(`[OpenList] Request to ${endpoint} error: ${msg}`);
      return null;
    }
  }

  async list(path: string, refresh = false): Promise<{ content?: FileItem[] }> {
    const data = await this.request<OpenListListData>('/api/fs/list', {
      path,
      refresh: !!refresh
    });

    if (data && data.code === 200 && data.data) {
      return { content: data.data.content || [] };
    }
    return { content: [] };
  }

  async mkdir(path: string): Promise<boolean> {
    const data = await this.request('/api/fs/mkdir', { path });
    return data?.code === 200;
  }

  async remove(path: string): Promise<boolean> {
    const clean = path.replace(/\/+$/, '');
    const parts = clean.split('/');
    const name = parts.pop();
    const dir = parts.join('/') || '/';
    if (!name) return false;
    const data = await this.request('/api/fs/remove', { dir, names: [name] });
    return data?.code === 200;
  }

  evictCachedHash(infoHash: string): void {
    const lower = infoHash.toLowerCase().trim();
    OpenListClient.cachedHashDrivesCache?.map.delete(lower);
    OpenListClient.lastKnownHashDrives?.delete(lower);
    OpenListClient.cachedContentCache.delete(lower);
  }

  markHashCached(infoHash: string, drive?: string): void {
    const lower = infoHash.toLowerCase().trim();
    const record = (map: Map<string, Set<string>>) => {
      let set = map.get(lower);
      if (!set) {
        set = new Set<string>();
        map.set(lower, set);
      }
      if (drive) set.add(drive);
    };
    if (OpenListClient.cachedHashDrivesCache) {
      record(OpenListClient.cachedHashDrivesCache.map);
    }
    if (OpenListClient.lastKnownHashDrives) {
      record(OpenListClient.lastKnownHashDrives);
    }
    OpenListClient.cachedContentCache.set(lower, {
      hasContent: true,
      expiresAt: Date.now() + OpenListClient.CONTENT_POSITIVE_TTL_MS
    });
  }

  async getOfflineTaskState(infoHash: string, sinceTimestamp?: number): Promise<OfflineTaskState> {
    const normHash = infoHash.toLowerCase().trim();
    if (!normHash) return 'none';

    try {
      const undoneRes = await this.http.get('/api/task/offline_download/undone', { timeout: 3000 });
      if (undoneRes.data?.code !== 200 || !Array.isArray(undoneRes.data?.data)) {
        return 'unknown';
      }
      const isRunning = undoneRes.data.data.some((item: any) =>
        String(item?.name || '').toLowerCase().includes(normHash)
      );
      if (isRunning) {
        return 'running';
      }

      const doneRes = await this.http.get('/api/task/offline_download/done', { timeout: 3000 });
      if (doneRes.data?.code !== 200 || !Array.isArray(doneRes.data?.data)) {
        return 'unknown';
      }

      const matching = doneRes.data.data.filter((item: any) => {
        if (!String(item?.name || '').toLowerCase().includes(normHash)) {
          return false;
        }
        if (sinceTimestamp !== undefined) {
          const ts = Date.parse(String(item?.end_time || item?.start_time || ''));
          if (Number.isFinite(ts) && ts < sinceTimestamp - 5000) {
            return false;
          }
        }
        return true;
      });

      if (matching.length === 0) {
        return 'none';
      }

      let latest = matching[0];
      let latestTs = Date.parse(String(latest?.end_time || latest?.start_time || '')) || 0;
      for (let i = 1; i < matching.length; i++) {
        const candidate = matching[i];
        const ts = Date.parse(String(candidate?.end_time || candidate?.start_time || '')) || 0;
        if (ts >= latestTs) {
          latest = candidate;
          latestTs = ts;
        }
      }

      const state = Number(latest?.state);
      const errMsg = String(latest?.error || '').trim();
      if (state === 2 && !errMsg) {
        return 'succeeded';
      }
      if ([4, 5, 6, 7].includes(state) || Boolean(errMsg)) {
        return 'failed';
      }
      return 'none';
    } catch {
      return 'unknown';
    }
  }

  async addOfflineDownload(path: string, urls: string[], tool?: string): Promise<boolean> {
    const candidates = getToolCandidates(tool || '115');
    console.log(`[OpenList] 📤 Adding offline download task...`);
    console.log(`[OpenList]    Destination Path: ${path}`);
    console.log(`[OpenList]    Magnet URL: ${urls[0]?.slice(0, 60)}...`);

    for (const currentTool of candidates) {
      console.log(`[OpenList]    Attempting Tool: "${currentTool}"`);
      const data = await this.request('/api/fs/add_offline_download', {
        path,
        urls,
        tool: currentTool
      });

      if (data && data.code === 200) {
        console.log(`[OpenList] ✅ Offline task created successfully with tool "${currentTool}"! Code 200`);
        return true;
      }

      const msg = data?.message || '';
      if (msg.includes('not found') || msg.includes('failed get offline download tool')) {
        console.warn(`[OpenList] ⚠️ Tool "${currentTool}" not found in OpenList. Trying next candidate...`);
        continue;
      }

      console.error(
        `[OpenList] ❌ Failed to create offline task. Code: ${data?.code}, Message: ${data?.message}`
      );
      return false;
    }

    return false;
  }

  async ensure115WebProxy(): Promise<boolean> {
    if (OpenListClient.proxyChecked) return true;
    try {
      const listRes = await this.http.get('/api/admin/storage/list');
      if (listRes.data?.code === 200 && Array.isArray(listRes.data.data?.content)) {
        const storages = listRes.data.data.content;
        let anyFailed = false;
        for (const storage of storages) {
          const is115 =
            (storage.driver && storage.driver.toLowerCase().includes('115')) ||
            (storage.mount_path && storage.mount_path.toLowerCase().includes('115'));

          if (is115) {
            const needsProxy = !storage.web_proxy || storage.webdav_policy !== 'native_proxy';
            if (needsProxy) {
              console.log(
                `[OpenList] 🔧 Found 115 storage "${storage.mount_path}" (id: ${storage.id}) without Web Proxy. Auto-enabling...`
              );
              const getRes = await this.http.get(`/api/admin/storage/get?id=${storage.id}`);
              if (getRes.data?.code === 200 && getRes.data.data) {
                const item = getRes.data.data;
                item.web_proxy = true;
                item.webdav_policy = 'native_proxy';
                const updateRes = await this.http.post('/api/admin/storage/update', item);
                if (updateRes.data?.code === 200) {
                  console.log(`[OpenList] ✅ Successfully enabled Web Proxy & Local Proxy for 115 storage in OpenList!`);
                } else {
                  anyFailed = true;
                  console.warn(
                    `[OpenList] ⚠️ Could not auto-update 115 storage: ${updateRes.data?.message}`
                  );
                }
              } else {
                anyFailed = true;
              }
            }
          }
        }
        if (!anyFailed) {
          OpenListClient.proxyChecked = true;
          return true;
        }
        return false;
      }
    } catch {
      // Non-admin token or admin endpoint not accessible
    }
    return false;
  }

  private static rawUrlCache = new Map<string, { url: string; expiresAt: number }>();

  static clearRawUrlCache(): void {
    OpenListClient.rawUrlCache.clear();
    OpenListClient.mountedDrivesCache = null;
    OpenListClient.lastKnownDrives = null;
    OpenListClient.mountedDrivesInFlight = null;
    OpenListClient.detectedPikPakActivateMount = null;
    OpenListClient.activateMountConfigWarned = false;
    OpenListClient.cachedHashDrivesCache = null;
    OpenListClient.lastKnownHashDrives = null;
    OpenListClient.cachedHashDrivesInFlight = null;
    OpenListClient.hashDriveSubscribers.clear();
    OpenListClient.cachedContentCache.clear();
    OpenListClient.cachedContentInFlight.clear();
    OpenListClient.proxyChecked = false;
  }

  evictRawUrl(path: string): void {
    OpenListClient.rawUrlCache.delete(path);
  }

  async getRawUrlFromActivateMount(primaryPath: string, activateMount: string): Promise<string | null> {
    const cleanMount = cleanMountPath(activateMount);
    if (!cleanMount) return null;

    const normalized = primaryPath.startsWith('/') ? primaryPath : `/${primaryPath}`;
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length < 2) return null;

    const activatePath = `/${cleanMount}/${segments.slice(1).join('/')}`;
    const cleanBase = this.baseUrl.replace(/\/+$/, '');

    const fetchOnce = async (): Promise<string | null> => {
      const data = await this.request<OpenListGetData>('/api/fs/get', { path: activatePath });
      if (data && data.code === 200 && data.data?.raw_url) {
        const rawUrl = data.data.raw_url;
        return rawUrl.startsWith('/') ? `${cleanBase}${rawUrl}` : rawUrl;
      }
      return null;
    };

    const firstTry = await fetchOnce();
    if (firstTry) return firstTry;

    // Newly offlined folders may not be in the auxiliary mount's VFS cache yet
    const parentDir = `/${cleanMount}/${segments.slice(1, -1).join('/')}`;
    const parentListing = await this.list(parentDir, true).catch(() => ({ content: [] }));
    if ((parentListing.content || []).length === 0) {
      await this.list(`/${cleanMount}/StremList`, true).catch(() => {});
    }

    return await fetchOnce();
  }

  async getRawUrl(
    path: string,
    options?: { bypassCache?: boolean; skipCacheWrite?: boolean }
  ): Promise<string | null> {
    const bypassCache = Boolean(options?.bypassCache);
    const skipCacheWrite = Boolean(options?.skipCacheWrite);

    if (!bypassCache) {
      const cached = OpenListClient.rawUrlCache.get(path);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.url;
      }
    }

    const data = await this.request<OpenListGetData>('/api/fs/get', { path });
    if (data && data.code === 200 && data.data) {
      const cleanBase = this.baseUrl.replace(/\/+$/, '');
      let rawUrl = data.data.raw_url || '';

      if (rawUrl.startsWith('/')) {
        rawUrl = `${cleanBase}${rawUrl}`;
      }

      // Check if this file is on 115 storage
      const is115 =
        path.toLowerCase().startsWith('/115') ||
        rawUrl.includes('115cdn.net') ||
        rawUrl.includes('anxia.com');

      if (is115) {
        // Proactively verify and ensure OpenList Web Proxy is enabled
        this.ensure115WebProxy().catch(() => {});

        // Prefer OpenList's /d/ proxy stream endpoint
        if (data.data.sign) {
          const proxyUrl = `${cleanBase}/d${encodeURI(path)}?sign=${data.data.sign}`;
          console.log(`[OpenList] 🛡️ 115 stream route: using OpenList local proxy stream to prevent 403 hotlink rejection`);
          if (!skipCacheWrite) {
            OpenListClient.rawUrlCache.set(path, {
              url: proxyUrl,
              expiresAt: Date.now() + 10 * 60 * 1000
            });
          }
          return proxyUrl;
        }

        if (rawUrl.includes('115cdn.net') || rawUrl.includes('anxia.com')) {
          console.warn(`[OpenList] ⚠️ Warning: 115 direct CDN link detected. Stremio will receive 403 Forbidden if Web Proxy is disabled in OpenList!`);
          console.warn(`[OpenList] 💡 Solution: In OpenList (${cleanBase}), go to Storages -> Edit 115 -> Enable "Web Proxy" & set WebDAV Policy to "Local Proxy".`);
        }
      }

      if (rawUrl) {
        if (!skipCacheWrite) {
          OpenListClient.rawUrlCache.set(path, {
            url: rawUrl,
            expiresAt: Date.now() + 10 * 60 * 1000
          });
        }
        return rawUrl;
      }
    }
    return null;
  }
}
