# Changelog

All notable changes to this project will be documented in this file.

## [2.10.0] - 2026-12-03

### Security
- Fixed: image URLs sent to the browser contained the Emby API key. **Revoke your existing key and create a new one after upgrading.**
- Fixed: the image proxy could be used by any logged-in user to request other ports and paths on the Emby host.
- Previously cached per-user stats are ignored and rebuilt. Delete the stats cache volume to remove the old files.
- `EMBY_URL` must not redirect, or images will not load.
- Login throttling counts only failed attempts, per address and username. New optional `ADDRESS_HEADER` / `XFF_DEPTH` settings for reverse proxies.
- Sessions last 7 days (was 30) and end when the Emby account is disabled or deleted.
- Invalid or out-of-range `period` values are rejected; concurrent stats requests are shared; the image cache is capped.
- Music routes require login.
- Upgraded to Svelte 5 (components still use Svelte 4 syntax), SvelteKit 2.70 and Vite 6 to pick up security fixes; removed unused `motion`, `node-vibrant` and `sql.js`.
- Docker image and development prerequisite moved from Node 20 to Node 26.

## [2.9.0] - 2026-10-16

### Fixed
- **`FILTER_USER_ID` now applies to Tracearr history**: Library filtering (e.g. hiding NSFW libraries) only worked with Playback Reporting. Tracearr plays were always let through, so titles from hidden libraries could still appear in the home page Top 5, count toward server totals, and show up on per-user pages. With `FILTER_USER_ID` set, Tracearr movie and episode plays are now checked against the filter user, the same as Playback Reporting plays, and anything that user can't see is left out. Tracearr plays usually don't carry a usable Emby item id, so they're matched by title: movie title for movies, series name for episodes. Without `FILTER_USER_ID`, nothing changes. Your per-user page still shows your full Tracearr history.
- **Top 5 posters missing for libraries the lookup user can't browse** (#101): The home page checked artwork through a single user's view of the library, so items that user couldn't browse (for example, an admin with restricted library access) lost their library poster and fell back to TMDB or the gradient. Artwork is now checked server-wide. Made-up ids are still rejected, so only items that actually exist in the library get Emby artwork. - Thanks [@warzook](https://github.com/warzook)

### Changed
- **Stricter title matching for Tracearr plays**: When matching Tracearr plays to library items, the search now looks through several results and keeps only an exact title match, so a closer-ranked lookalike (e.g. "Friends with Benefits" for "Friends") can't be picked by mistake. This also makes genre stats for Tracearr plays more accurate.
- **Stats fail instead of caching a wrong result**: With `FILTER_USER_ID` set, if Emby title searches keep failing (each is retried once), the stats request now errors and gets retried later. Before, it could quietly drop plays, and completed months are cached indefinitely.

### Notes
- With `FILTER_USER_ID` set and Tracearr history, a play is dropped when its title no longer matches the library. That happens when an item was renamed, re-matched or removed in Emby after it was played, when the metadata language changed, or when an episode was recorded without a series name.
- The first load after upgrading may take a little longer with `FILTER_USER_ID` and Tracearr, since each uncached month needs one title search per unique title. Completed months are cached afterwards.

## [2.8.0] - 2026-10-09

### Fixed
- **Wrong posters for shows and movies that share a title** (#99): Top 5 posters were found by searching TMDB for the title, and the result always replaced the library's own artwork. Titles collide across countries and decades, so a show could get an unrelated poster even when Emby had the right one (for example, 《老友记》/*Friends* (1994) showed the poster for 《快乐老友记》 (2023)). Emby artwork is now always used first, and TMDB is only a fallback. - Thanks [@warzook](https://github.com/warzook)
- **Home page Top Shows/Movies had no Emby artwork at all** (#99): The server-wide stats used TMDB posters only. They now look up the library poster from the item itself: a movie's own id, or the series an episode belongs to. - Thanks [@warzook](https://github.com/warzook)
- **TMDB matches now take the year into account** (#99): When the library knows a title's year, the TMDB lookup prefers the result from that year (first air date for TV, release date for movies). If no result matches the year, it uses the top result as before, so a slightly-off year never leaves a poster blank. The year is also part of the poster cache key. - Thanks [@warzook](https://github.com/warzook)
- **Short numeric Emby ids are now recognized** (#99): Older Emby servers give out short numeric item ids, like `174698`. These were mistaken for title-derived placeholders, so the per-user page replaced the correct library poster with a TMDB search result. - Thanks [@warzook](https://github.com/warzook)
- **Numeric titles are no longer mistaken for item ids** (#99): Placeholder ids built from titles are now marked with a `slug:` prefix, so shows and films with all-number titles (*24*, *1883*, *1923*, *1917*) can't be mistaken for real item ids. - Thanks [@warzook](https://github.com/warzook)
- **Broken posters in the Top 5 card** (#99): A poster that failed to load stayed broken. It never tried the TMDB image and never reached the gradient placeholder. Posters now go from library art, to the TMDB image, to the gradient. - Thanks [@warzook](https://github.com/warzook)
- **Poster stuck broken when TMDB was the only source**: When an item had no library art, the library and TMDB URLs were the same, so the fallback never moved past the broken image. It now goes straight to the gradient placeholder.
- **Tracearr records without a media id could get a broken poster on the home page**: Their fallback ids are plain numbers, so they passed the item-id check and the page tried to show library artwork for an item that doesn't exist. Library artwork is now used only for items Emby actually returns.
- **Failed posters stayed failed after switching periods**: The Top 5 card now resets each poster's fallback when the list changes, so a title gets another chance at its library art.

### Changed
- **Fewer Emby requests for Top 5 artwork** (#99): Poster and year lookups are now batched into 3 requests for the whole board, down from as many as 11. - Thanks [@warzook](https://github.com/warzook)
- **Clearer TMDB logging** (#99): Logs now show the matched title and TMDB id, so a wrong match is easy to spot in the container logs. - Thanks [@warzook](https://github.com/warzook)

## [2.7.0] - 2026-09-22

### Added
- **Startup cache warmup**: Server-wide and per-user stats for every completed year/month are now pre-generated in the background as soon as the container starts, instead of computing lazily on each visitor's first request. A recurring background job keeps the current, in-progress period warm and picks up newly-completed periods as months/years roll over. Tunable via `CACHE_WARMUP_ENABLED`, `CACHE_WARMUP_CONCURRENCY`, `CACHE_WARMUP_DELAY_MS`, and `CACHE_REFRESH_INTERVAL_MINUTES`.
- **Persistent per-user stats cache**: `STATS_CACHE_DIR` can now point at a mounted volume (`/app/cache` by default in `docker-compose.yml`) so the per-user cache survives container restarts instead of rebuilding from scratch every time.
- **Configurable Tracearr page concurrency**: `TRACEARR_PAGE_CONCURRENCY` controls how many history pages are fetched at once per request (default lowered from a hardcoded 8 to 4).
- **Per-user month-decomposed activity cache**: Per-user stats now cache each completed calendar month's raw playback activity indefinitely, the same way server-wide stats already did (`userActivityCache.ts`, mirroring `serverStatsCache.ts`). A "current year" request for a user now only ever fetches the still-open current month from Tracearr/Emby instead of re-querying the entire year-to-date history — because that history can't change for months that are already over.

### Fixed
- **SSR fetch error on every page load**: The homepage's server-stats fetch used a browser-relative URL that also ran during server-side rendering, always failing there (`Failed to parse URL from /api/server-stats?...`) before the page recovered on hydration. Now skipped during SSR since it could never succeed there anyway.
- **Duplicate Tracearr history fetch per user**: Each user's stats computation fetched the same Tracearr history twice (once directly, once again via the device-breakdown report). Now deduplicated, roughly halving Tracearr load per user.
- **Tracearr connection resilience**: Transient network failures (`ECONNRESET`, closed sockets, timeouts) and `5xx` responses are now retried with backoff instead of failing outright; a genuine `4xx` is not retried.
- **Cache warmup/refresh overlap**: The initial warmup and the recurring refresh could run concurrently if a pass took longer than the refresh interval, doubling the load on Tracearr/Emby. A run guard now skips a scheduled refresh if a previous pass is still going.
- **Runaway per-user "current year" refresh**: The recurring refresh was force-recomputing each user's full current-year stats (a growing, multi-month Tracearr history re-fetch with no partial caching) every 15 minutes, indefinitely — the main cause of sustained Tracearr CPU load. It's now only computed once at startup; afterwards it follows its normal 1-hour cache and is only recomputed when an actual visitor requests it. Only the much cheaper current-month view is kept warm on the recurring schedule.

## [2.6.0] - 2026-07-24

### Added
- A few methods to speed up data loading
  - Implemented a 7-day TMDB poster cache
  - Implemented sequential Tracearr data lookups
  - Cached data for completed years and completed months

## [2.5.0] - 2026-05-04

### Fixed
- **"See Your Wrapped" button unresponsive**
- **Animation phase leak on rapid card navigation**

### Added
- **Navigation loading overlay**: Clicking "See Your Wrapped" triggers a full server-side data
  fetch that can take several seconds on a cold cache. The UI previously showed no feedback
  during this wait, making the button appear broken. Added a full-screen overlay that appears
  during any SvelteKit navigation, featuring a shimmer progress bar, spinner, and rotating
  fact carousel (see below).
- **Rotating fact carousel on loading screen**: While the personal wrapped page loads, the
  overlay cycles through a shuffled mix of generic watch-habit trivia and real server stats
  drawn from the community wrapped session (total hours, user count, top show/movie, episode-
  to-movie ratio, etc.). Facts cross-fade every 3 seconds. Falls back gracefully to generic
  messages if community stats are not yet available.
- **Loading hint on intro card**: While server stats are still fetching, the intro card's
  "Tap to begin" hint now reads "Loading your stats…" so users understand why they cannot
  advance past the first card yet.

## [2.4.0] - 2026-04-07

### Fixed
- **Improvements for small screens**: Headers on certain cards could be cut off on screens with a small resolution size, fixed the start position of headers below the progress dots and added ability to scroll

## [2.3.0] - 2026-03-31
- **Optional Tracearr integration**: Optionally use Tracearr history instead of Playback Reporting

## [2.2.0] - 2026-03-24
- **Live TV stats**: Added new card for LiveTV showing total watch time (for user) and the top 5 channels played by watch time

## [2.1.0] - 2026-03-16
- **Optional Seerr integration**: [Seerr](https://seerr.dev/) integration via optional `SEERR_URL` and `SEERR_API_KEY` environment variables. A requests card will be visible if there are requests during the selected time frame with total number of requests and breakdown of requests by Movie, Series, and User

## [2.0.2] - 2026-03-14
- **Share button fixes**: Fixed rendering issues on share button images

## [2.0.1] - 2026-03-12
- **Login rate limiting**: Added rate limiting for failed logins to mitigate brute force attempts

## [2.0.0] - 2026-03-10
- **Login page**: Added a login page with Emby Authentication. Users can log in with their usernames or email addresses and Emby password.

## [1.2.0] - 2026-03-08

### Added
- **URL Parameter Routing**: Added support for prefilled wrapped links using `?YYYY` and `?MM-YYYY` formats.
- **Community-Friendly URL Flow**: Added redirect handling for legacy shorthand URLs so existing links continue to work with the newer route flow.
- **Viewing Streaks Card**: Added timezone-aware current/longest streak analytics from de-duplicated playback dates and surfaced them in a dedicated wrapped card.
- **Series Completion Insights**: Added per-series completion metrics (watched/total/%), filtered out tiny series (<5 episodes), and introduced a new completion card with top-ranked and nearly-finished sections.

### Changed
- **Period Selection UX**: Updated period formatting to `MM-YYYY`, added current-year quick selection, and made wrapped period labels dynamic across the UI.
- **Documentation Refresh**: Expanded setup and usage guidance in `README.md`, including updated container image details and URL parameter examples.

### Fixed
- **Community Stats Loading**: Resolved issues where prefilled user/time URLs could break or bypass the intended stats flow.
- **Binge Session Accuracy**: Corrected binge card calculations to use the right session window.
- **Year/Month Date Math**: Fixed lookback and timezone filtering issues that caused incomplete or incorrect current year/month statistics.
- **Journey Card Content**: Corrected date parsing, subtitle formatting, and insight text issues in monthly journey cards.
- **Yearly Stats Truncation**: Fixed data truncation caused by item detail fetch limits.

## [1.1.0] - 2026-02-04

### Added
- **Music Artist/Track Images**: Added support for displaying images for top artists and tracks in the music summary card.
- **Image Proxy Server**: Implemented `/api/proxy-image` to handle image fetching, solve CORS issues, and provide server-side caching.
- **Library Filtering**: Introduced `FILTER_USER_ID` environment variable to allow filtering content based on a specific Emby user's permissions (useful for hiding NSFW content).
- **Monthly Wrapped**: Added support for viewing statistics for individual months in addition to the full year.
- **Image Error Handling**: Improved robustness with reactive image error tracking and fallback placeholders.

### Changed
- **Higher Resolution Images**: Updated image fetching logic to request 400px images instead of 200px for better visual quality.
- **UI Enhancements**: Redesigned `MusicSummaryCard` to show top artists and songs side-by-side with larger thumbnails.
- **Improved Emby Integration**: Enhanced `EmbyClient` with methods to retrieve API base URL and key for more flexible image URL generation.
- **Caching**: Improved image caching mechanism with disk-based persistence in `/tmp` for production environments.

### Fixed
- **Image Loading Issues**: Fixed CORS and connection issues by proxying all media images through the server.
- **Layout Consistency**: Adjusted spacing and dimensions in summary cards for a more cohesive look.

---

## [1.0.0] - 2025-12-31

### Initial Release
- Basic Emby Wrapped functionality.
- Yearly statistics for movies and shows.
- Basic music statistics.
- Shareable image cards.
