import { Request, Response } from 'express';
import { loadConfig } from '../config.js';
import { OpenListClient } from '../services/openlist/client.js';
import { PlaybackResolver } from '../services/openlist/resolver.js';
import { ArchiveRestoringError } from '../services/openlist/pikpak-archive.js';
import { MatchTarget } from '../services/matcher/file-matcher.js';

function toValidInt(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parseSeriesId(id: string): { season?: number; episode?: number } {
  const clean = String(id || '').trim();
  if (!clean.includes(':')) return {};
  const parts = clean.split(':');
  const prefix = parts[0].toLowerCase();

  if (prefix === 'kitsu' || prefix === 'mal' || prefix === 'anilist' || prefix === 'anidb') {
    if (parts.length >= 4) {
      return { season: toValidInt(parts[2]), episode: toValidInt(parts[3]) };
    }
    if (parts.length === 3) {
      return { season: undefined, episode: toValidInt(parts[2]) };
    }
    return {};
  }

  if (prefix === 'tmdb') {
    if (parts.length >= 5 && (parts[1] === 'tv' || parts[1] === 'movie')) {
      return { season: toValidInt(parts[3]), episode: toValidInt(parts[4]) };
    }
    if (parts.length >= 4) {
      return { season: toValidInt(parts[2]), episode: toValidInt(parts[3]) };
    }
    return {};
  }

  if (parts.length >= 3) {
    return { season: toValidInt(parts[1]), episode: toValidInt(parts[2]) };
  }
  return {};
}

export async function handlePlay(req: Request, res: Response) {
  const { hash: infoHash, config: configParam } = req.params;
  const { type = 'movie', id = '', fileIdx, season, episode, title, filename } = req.query;

  if (!infoHash) {
    return res.status(400).send('Missing infoHash parameter');
  }

  const config = loadConfig(configParam);
  if (!config.openlistUrl) {
    return res.status(500).send('OpenList URL is not configured');
  }

  const client = new OpenListClient(config.openlistUrl, config.openlistToken);
  const resolver = new PlaybackResolver(client, config);

  // Parse season & episode from query or id (e.g., tt1234567:1:3, kitsu:50016:1)
  let parsedSeason: number | undefined = season ? parseInt(String(season), 10) : undefined;
  let parsedEpisode: number | undefined = episode ? parseInt(String(episode), 10) : undefined;

  if (type === 'series') {
    const fromId = parseSeriesId(String(id));
    if (parsedSeason === undefined) parsedSeason = fromId.season;
    if (parsedEpisode === undefined) parsedEpisode = fromId.episode;
  }

  const target: MatchTarget = {
    type: type === 'series' ? 'series' : 'movie',
    season: parsedSeason,
    episode: parsedEpisode,
    fileIdx: fileIdx !== undefined ? parseInt(String(fileIdx), 10) : undefined,
    title: title ? String(title) : undefined,
    filename: filename ? String(filename) : undefined
  };

  console.log(`[Play] 🍿 Incoming playback request for infoHash: ${infoHash}`);
  console.log(`[Play]    Target: ${type} ${id ? `(${id})` : ''} | Season: ${target.season ?? 'N/A'}, Episode: ${target.episode ?? 'N/A'}, FileIdx: ${target.fileIdx ?? 'N/A'}`);

  let abortHandler: (() => void) | null = null;
  req.on('close', () => {
    if (abortHandler) {
      abortHandler();
    }
  });

  const cacheControl = String(req.header('cache-control') || '').toLowerCase();
  const bypassCache =
    cacheControl.includes('no-cache') ||
    cacheControl.includes('no-store') ||
    req.header('x-harbor-archive-probe') === '1' ||
    req.query.nocache === '1';

  try {
    const playUrl = await resolver.resolvePlayUrl(
      infoHash,
      target,
      (fn) => {
        abortHandler = fn;
      },
      { bypassCache }
    );

    abortHandler = null;
    console.log(`[Play] 🚀 Issuing 302 Redirect to stream: ${playUrl}`);
    return res.redirect(302, playUrl);
  } catch (error: any) {
    if (error.message === 'CLIENT_ABORTED' && (req.destroyed || res.writableEnded)) {
      return;
    }
    if (res.headersSent || res.writableEnded) {
      return;
    }
    if (error instanceof ArchiveRestoringError) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('X-Oss-Storage-Class', 'Archive');
      res.setHeader('X-Xos-Err-Desc', '5');
      if (error.host) {
        res.setHeader('X-Archive-Host', error.host);
      }
      if (error.activationTriggered) {
        res.setHeader('X-Oss-Restore', 'ongoing-request="true"');
        res.setHeader('X-Archive-Activation', 'triggered');
        res.setHeader('Retry-After', String(error.retryAfterSec));
        console.log(
          `[Play] 🧊 Archived file "${error.fileName}" is being reactivated; returning 503 with Retry-After=${error.retryAfterSec}s`
        );
        return res
          .status(503)
          .send('Cloud file is archived and is now being reactivated. Please retry shortly.');
      }
      res.setHeader('X-Archive-Activation', 'unconfigured');
      console.warn(
        `[Play] 🧊 Archived file "${error.fileName}" needs activation, but no auxiliary PikPak mount is configured.`
      );
      return res
        .status(503)
        .send(
          'Cloud file is archived and requires activation. Add a secondary PikPak mount with "Disable media link" enabled in OpenList (e.g. /PikPak-Activate), or open the file once in PikPak.'
        );
    }
    console.error(`[Play] ❌ Playback failed for ${infoHash}: ${error.message}`);
    if (error.message === 'EPISODE_NOT_FOUND') {
      return res.status(404).send(
        'Requested episode or file was not found in the cloud folder after refreshing. Please try another stream source.'
      );
    }
    if (error.message === 'OFFLINE_DOWNLOAD_TIMEOUT') {
      return res.status(504).send(
        'Offline download timed out. The task has been queued in your cloud drive. Please retry in a few moments.'
      );
    }
    return res.status(502).send(`Error resolving playback stream: ${error.message}`);
  }
}
