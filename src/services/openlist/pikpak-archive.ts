import { OpenListClient } from './client.js';
import {
  FileItem,
  MatchTarget,
  matchPlayableCandidate,
  parseSeasonFromText
} from '../matcher/file-matcher.js';

export type PikPakProbeState = 'warm' | 'cold' | 'unknown';

export interface PikPakProbeResult {
  state: PikPakProbeState;
  status: number;
  host: string;
  errDesc?: string;
  storageClass?: string;
}

export class ArchiveRestoringError extends Error {
  readonly host: string;
  readonly fileName: string;
  readonly activationTriggered: boolean;
  readonly hasActivateMount: boolean;
  readonly retryAfterSec: number;

  constructor(params: {
    host: string;
    fileName: string;
    activationTriggered: boolean;
    hasActivateMount: boolean;
    retryAfterSec?: number;
  }) {
    super('ARCHIVE_RESTORING');
    this.name = 'ArchiveRestoringError';
    this.host = params.host;
    this.fileName = params.fileName;
    this.activationTriggered = params.activationTriggered;
    this.hasActivateMount = params.hasActivateMount;
    this.retryAfterSec = params.retryAfterSec ?? 15;
  }
}

const ARCHIVE_STORAGE_CLASSES = new Set([
  'archive',
  'coldarchive',
  'deepcoldarchive',
  'glacier',
  'deep_archive',
  'glacier_ir'
]);

const ACTIVATION_COOLDOWN_MS = 90_000;
const ACTIVATION_TRACK_TTL_MS = 10 * 60_000;
const PREWARM_CHECK_TTL_MS = 10 * 60_000;

interface ActivationEntry {
  triggeredAt: number;
  host: string;
}

const activatingFiles = new Map<string, ActivationEntry>();
const inFlightActivations = new Map<string, Promise<boolean>>();
const prewarmChecked = new Map<string, number>();

export function clearArchiveActivatorState(): void {
  activatingFiles.clear();
  inFlightActivations.clear();
  prewarmChecked.clear();
}

export function isPikPakPath(filePath: string): boolean {
  const firstSegment = filePath.replace(/^\/+/, '').split('/')[0] || '';
  return firstSegment.toLowerCase().includes('pikpak');
}

export function isPikPakCdnUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith('.mypikpak.net') || host.endsWith('.mypikpak.com') || host === 'mypikpak.net' || host === 'mypikpak.com';
  } catch {
    return false;
  }
}

export function extractPikPakFileKey(rawUrl: string, fallbackPath: string): string {
  try {
    const fileId = new URL(rawUrl).searchParams.get('fileid')?.trim();
    if (fileId) {
      return `fileid:${fileId}`;
    }
  } catch {
    // Fall back to normalized path below
  }
  return `path:${fallbackPath.toLowerCase()}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function fileNameOf(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function isArchiveStorageClass(value?: string): boolean {
  if (!value) return false;
  return ARCHIVE_STORAGE_CLASSES.has(value.trim().toLowerCase());
}

export async function probePikPakStream(rawUrl: string, timeoutMs = 3000): Promise<PikPakProbeResult> {
  const host = hostOf(rawUrl);
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return { state: 'unknown', status: 0, host };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(rawUrl, {
      method: 'GET',
      headers: {
        Range: 'bytes=0-1023',
        'Accept-Encoding': 'identity'
      },
      redirect: 'follow',
      signal: controller.signal
    });

    const finalHost = hostOf(res.url) || host;
    const errDesc = res.headers.get('x-xos-err-desc')?.trim() || undefined;
    const storageClass =
      res.headers.get('x-oss-storage-class')?.trim() ||
      res.headers.get('x-xos-storage-class')?.trim() ||
      undefined;
    const restoreHeader = res.headers.get('x-oss-restore')?.toLowerCase().replace(/\s+/g, '') || '';
    const archiveClass = isArchiveStorageClass(storageClass);

    if (errDesc === '5' || restoreHeader.includes('ongoing-request="true"')) {
      controller.abort();
      return {
        state: 'cold',
        status: res.status,
        host: finalHost,
        errDesc,
        storageClass
      };
    }

    if (res.status === 200 || res.status === 206) {
      const reader = res.body?.getReader();
      if (!reader) {
        return {
          state: archiveClass ? 'cold' : 'unknown',
          status: res.status,
          host: finalHost,
          errDesc,
          storageClass
        };
      }

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value && value.byteLength > 0) {
            await reader.cancel().catch(() => {});
            controller.abort();
            return {
              state: 'warm',
              status: res.status,
              host: finalHost,
              errDesc,
              storageClass
            };
          }
        }
      } catch {
        // Stream aborted/reset with zero bytes received
      }

      return {
        state: archiveClass ? 'cold' : 'unknown',
        status: res.status,
        host: finalHost,
        errDesc,
        storageClass
      };
    }

    if (res.status >= 400 && archiveClass && (res.status === 403 || res.status === 409 || res.status === 503)) {
      controller.abort();
      return {
        state: 'cold',
        status: res.status,
        host: finalHost,
        errDesc,
        storageClass
      };
    }

    controller.abort();
    return {
      state: 'unknown',
      status: res.status,
      host: finalHost,
      errDesc,
      storageClass
    };
  } catch {
    return { state: 'unknown', status: 0, host };
  } finally {
    clearTimeout(timer);
  }
}

export function isActivating(fileKey: string): boolean {
  const entry = activatingFiles.get(fileKey);
  if (!entry) return false;
  if (Date.now() - entry.triggeredAt >= ACTIVATION_TRACK_TTL_MS) {
    activatingFiles.delete(fileKey);
    return false;
  }
  return true;
}

export function markActivating(fileKey: string, host = ''): void {
  activatingFiles.set(fileKey, {
    triggeredAt: Date.now(),
    host
  });
}

export function markWarm(fileKey: string): void {
  activatingFiles.delete(fileKey);
}

export async function triggerActivation(
  client: OpenListClient,
  primaryPath: string,
  activateMount: string,
  fileKey: string,
  hostHint = ''
): Promise<{ triggered: boolean; alreadyInProgress: boolean }> {
  const existing = activatingFiles.get(fileKey);
  if (existing && Date.now() - existing.triggeredAt < ACTIVATION_COOLDOWN_MS) {
    return { triggered: true, alreadyInProgress: true };
  }

  const inFlight = inFlightActivations.get(fileKey);
  if (inFlight) {
    const ok = await inFlight;
    return { triggered: ok, alreadyInProgress: ok };
  }

  const work = (async (): Promise<boolean> => {
    const fetchUrl = await client.getRawUrlFromActivateMount(primaryPath, activateMount);
    if (!fetchUrl) {
      console.warn(
        `[PikPak] Could not resolve activation URL via /${activateMount} for "${fileNameOf(primaryPath)}"`
      );
      return false;
    }

    const fetchHost = hostOf(fetchUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let status = 0;
    let errDesc: string | undefined;

    try {
      const res = await fetch(fetchUrl, {
        method: 'GET',
        headers: {
          Range: 'bytes=0-1023',
          'Accept-Encoding': 'identity'
        },
        redirect: 'follow',
        signal: controller.signal
      });
      status = res.status;
      errDesc = res.headers.get('x-xos-err-desc')?.trim() || undefined;

      // Read up to first chunk so CDN sees a real read request before aborting
      if ((status === 200 || status === 206) && res.body && errDesc !== '5') {
        const reader = res.body.getReader();
        await reader.read().catch(() => {});
        await reader.cancel().catch(() => {});
      }
      controller.abort();
    } catch {
      // Even if the CDN drops the body immediately, the request still hits PikPak
    } finally {
      clearTimeout(timer);
    }

    const success = status >= 200 && status < 400;
    if (success) {
      activatingFiles.set(fileKey, {
        triggeredAt: Date.now(),
        host: hostHint || fetchHost
      });
      console.log(
        `[PikPak] Triggered archive activation via /${activateMount} for "${fileNameOf(primaryPath)}" (HTTP ${status}, X-Xos-Err-Desc=${errDesc ?? 'none'})`
      );
      return true;
    }

    console.warn(
      `[PikPak] Activation request via /${activateMount} failed for "${fileNameOf(primaryPath)}" (HTTP ${status})`
    );
    return false;
  })();

  inFlightActivations.set(fileKey, work);
  try {
    const ok = await work;
    return { triggered: ok, alreadyInProgress: false };
  } finally {
    if (inFlightActivations.get(fileKey) === work) {
      inFlightActivations.delete(fileKey);
    }
  }
}

export async function prewarmNextEpisodes(params: {
  client: OpenListClient;
  candidates: Array<{ fullPath: string; file: FileItem }>;
  currentTarget: MatchTarget;
  prewarmCount: number;
  configuredActivateMount?: string;
  isCdnUrl?: (url: string) => boolean;
}): Promise<void> {
  const { client, candidates, currentTarget, configuredActivateMount } = params;
  const checkCdnUrl = params.isCdnUrl ?? isPikPakCdnUrl;
  const count = Math.max(0, Math.min(3, Math.floor(params.prewarmCount || 0)));
  if (count <= 0 || currentTarget.type !== 'series' || currentTarget.episode === undefined) {
    return;
  }

  const activateMount = await client.getPikPakActivateMount(configuredActivateMount);
  if (!activateMount) {
    return;
  }

  const currentSeason =
    currentTarget.season ??
    (currentTarget.filename ? parseSeasonFromText(currentTarget.filename) : undefined) ??
    (currentTarget.title ? parseSeasonFromText(currentTarget.title) : undefined);

  const now = Date.now();
  for (let offset = 1; offset <= count; offset++) {
    const nextEpisode = currentTarget.episode + offset;
    // Do not carry current episode's filename or fileIdx into next-episode matching
    const nextTarget: MatchTarget = {
      type: 'series',
      season: currentSeason,
      episode: nextEpisode
    };

    const next = matchPlayableCandidate(candidates, nextTarget);
    if (!next || !isPikPakPath(next.fullPath)) {
      continue;
    }

    const lastChecked = prewarmChecked.get(next.fullPath);
    if (lastChecked && now - lastChecked < PREWARM_CHECK_TTL_MS) {
      continue;
    }
    prewarmChecked.set(next.fullPath, now);

    const rawUrl = await client.getRawUrl(next.fullPath, { skipCacheWrite: true });
    if (!rawUrl || !checkCdnUrl(rawUrl)) {
      continue;
    }

    const probe = await probePikPakStream(rawUrl, 3000);
    if (probe.state === 'cold') {
      const fileKey = extractPikPakFileKey(rawUrl, next.fullPath);
      await triggerActivation(client, next.fullPath, activateMount, fileKey, probe.host);
      console.log(
        `[PikPak] Pre-warm triggered for next episode S${currentSeason ?? '?'}E${nextEpisode}: "${next.file.name}"`
      );
    }
  }
}
