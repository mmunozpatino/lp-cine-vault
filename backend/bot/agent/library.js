// Where new movies and series go, and with which quality profile, from "library" (bot.json first, then the shared config).
// Without that section the usual folders and profiles are used.
import { ROOT_FOLDER } from './core.js';
import { SERIES_PROFILE_NAME, SERIES_ROOT_FOLDER } from './series.js';

// A full Windows folder, like F:\Movies. Anything else is dropped and the default is used.
const isFolder = (v) => typeof v === 'string' && v.length <= 240 && /^[A-Za-z]:\\[^<>:"|?*\u0000-\u001f]*$/.test(v);
const isName = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 100;

export function librarySettings(config) {
  const lib = config?.library !== null && typeof config?.library === 'object' && !Array.isArray(config.library) ? config.library : {};
  return {
    moviesFolder: isFolder(lib.moviesFolder) ? lib.moviesFolder : ROOT_FOLDER,
    seriesFolder: isFolder(lib.seriesFolder) ? lib.seriesFolder : SERIES_ROOT_FOLDER,
    // Without a name, movies keep using the usual profile id (core.js QUALITY_PROFILE_ID).
    movieProfile: isName(lib.movieProfile) ? lib.movieProfile.trim() : null,
    seriesProfile: isName(lib.seriesProfile) ? lib.seriesProfile.trim() : SERIES_PROFILE_NAME,
  };
}
