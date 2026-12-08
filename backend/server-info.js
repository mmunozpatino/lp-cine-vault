// What the server uses today, read from its own programs and only to be shown: quality profiles, size caps, folders and
// subtitle profiles. GET /api/server-info answers it; nothing here changes anything. The reading goes through `get(id, path)`,
// which the server wires to each program with its own key (the keys never come in here), so tests use fakes.

import { QUALITY_PROFILE_ID } from './bot/agent/core.js';
import { SERIES_PROFILE_NAME } from './bot/agent/series.js';

const EPISODE_MINUTES = 45;
// "Mas de 15 GB": the custom format that setup/radarr-max-size.ps1 creates, with a very negative score in the profile.
const CAP_FORMAT = /^Mas de (\d+(?:[.,]\d+)?) GB$/i;

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const round1 = (value) => Math.round(value * 10) / 10;
const list = (value) => (Array.isArray(value) ? value : []);

/** The movie size cap in GB inside a quality profile (the smallest "Mas de N GB" that really rejects), or null. */
export function movieCapOf(profile) {
  const caps = list(profile?.formatItems)
    .filter((item) => Number(item?.score) <= -1000)
    .map((item) => CAP_FORMAT.exec(String(item?.name ?? ''))?.[1])
    .filter(Boolean)
    .map((text) => Number(text.replace(',', '.')))
    .filter((number) => Number.isFinite(number) && number > 0);
  return caps.length ? Math.min(...caps) : null;
}

/** Sonarr's cap per 45-minute episode in GB: the 1080 quality definitions are MB per minute. Null without any. */
export function episodeCapOf(definitions) {
  const sizes = list(definitions)
    .filter((item) => /1080/.test(String(item?.title ?? item?.quality?.name ?? '')))
    .map((item) => Number(item?.maxSize))
    .filter((number) => Number.isFinite(number) && number > 0);
  return sizes.length ? round1((Math.min(...sizes) * EPISODE_MINUTES) / 1024) : null;
}

const profileView = (profile, usedByDefault) => ({
  name: String(profile.name),
  usedByDefault,
  ...(Number.isFinite(profile.minFormatScore) && profile.minFormatScore > 0 ? { minFormatScore: profile.minFormatScore } : {}),
});

export function createServerInfo({ get, features = () => ({ enabled: { servers: {} } }) }) {
  const on = (id) => features().enabled.servers[id] !== false;

  const attempt = async (id, task, errors) => {
    if (!on(id)) return null;
    try {
      return await task();
    } catch {
      errors.push(id);
      return null;
    }
  };

  return async function serverInfo() {
    const errors = [];
    const [radarrProfiles, sonarrProfiles, definitions, radarrRoots, sonarrRoots, preferences, subtitleProfiles] = await Promise.all([
      attempt('radarr', () => get('radarr', '/api/v3/qualityprofile'), errors),
      attempt('sonarr', () => get('sonarr', '/api/v3/qualityprofile'), errors),
      attempt('sonarr', () => get('sonarr', '/api/v3/qualitydefinition'), errors),
      attempt('radarr', () => get('radarr', '/api/v3/rootfolder'), errors),
      attempt('sonarr', () => get('sonarr', '/api/v3/rootfolder'), errors),
      attempt('qbittorrent', () => get('qbittorrent', '/api/v2/app/preferences'), errors),
      attempt('bazarr', () => get('bazarr', '/api/system/languages/profiles'), errors),
    ]);

    const movieProfiles = radarrProfiles ? list(radarrProfiles).filter((profile) => isText(profile?.name)) : null;
    const seriesProfiles = sonarrProfiles ? list(sonarrProfiles).filter((profile) => isText(profile?.name)) : null;
    const defaultMovie = movieProfiles?.find((profile) => profile.id === QUALITY_PROFILE_ID);
    const folders = (roots) => (roots ? list(roots).map((item) => item?.path).filter(isText) : null);
    const savePath = preferences?.save_path;
    const subtitles = subtitleProfiles
      ? list(subtitleProfiles?.data ?? subtitleProfiles)
          .filter((profile) => isText(profile?.name))
          .map((profile) => ({
            name: String(profile.name),
            languages: list(profile.items)
              .map((item) => item?.language ?? item?.code2)
              .filter(isText),
          }))
      : null;

    return [
      200,
      {
        profiles: {
          movies: movieProfiles?.map((profile) => profileView(profile, profile === defaultMovie)) ?? null,
          series: seriesProfiles?.map((profile) => profileView(profile, profile.name === SERIES_PROFILE_NAME)) ?? null,
        },
        caps: {
          movieGb: defaultMovie ? movieCapOf(defaultMovie) : null,
          episodeGb: definitions ? episodeCapOf(definitions) : null,
        },
        folders: {
          movies: folders(radarrRoots),
          series: folders(sonarrRoots),
          downloads: isText(savePath) ? savePath.trim() : null,
        },
        subtitles,
        errors,
      },
    ];
  };
}
