// ─────────────────────────────────────────────────────────────────────
// Icon fetching
// ─────────────────────────────────────────────────────────────────────
// Every icon — desktop, dock, bookmark list — is resolved the same way, from
// the link's own URL. There is no per-item icon setting: what a link points
// at decides what it looks like.
const FAVICON_STORE = 'webos_icons';

// Cache key for a link: host + path, so google.com/maps and google.com (or
// mail.google.com and drive.google.com) keep separate icons.
function iconKey(url) {
	try {
		const u = new URL(url);
		return u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '');
	} catch (_) { return url; }
}

const faviconCache = (() => {
	try { return JSON.parse(localStorage.getItem(FAVICON_STORE) || '{}'); }
	catch (_) { return {}; }
})();

// Pages whose every icon source failed this session. Kept in memory only —
// never persisted — so an icon that was merely blocked (e.g. the page was
// loaded behind a network that filters the CDN) is retried on the next visit
// instead of being stuck on the placeholder forever.
const faviconFailed = new Set();

function clearFaviconCache() {
	for (const k in faviconCache) delete faviconCache[k];
	faviconFailed.clear();
	try { localStorage.removeItem(FAVICON_STORE); } catch (_) {}
}

// Time limits. A cached URL loaded before, so it gets the shortest: a miss
// just falls back to the full lookup. The site's own files should answer fast
// if they answer at all — a blocked host never will. icon.horse typically
// answers in ~1.5s. Google gets the most room, but the backups don't wait for
// it: they start once Google has taken HEDGE_DELAY without a usable answer.
const CACHE_TIMEOUT  = 500;
const SITE_TIMEOUT   = 1000;
const HORSE_TIMEOUT  = 3000;
const GOOGLE_TIMEOUT = 5000;
const HEDGE_DELAY    = 1500;

// Load `url` as an image; call cb(ok) exactly once — false on error or
// timeout. A timed-out probe is aborted (src → data:,) so its socket is freed
// instead of lingering until the OS connect timeout (~15-21s on Windows),
// which otherwise clogs the per-host connection pool and keeps the tab's
// loading spinner running.
function probeImage(url, timeout, cb) {
	const probe = new Image();
	let done = false;
	const finish = ok => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		const size = ok ? { width: probe.naturalWidth, height: probe.naturalHeight } : null;
		probe.onload = probe.onerror = null;
		if (!ok) { try { probe.src = 'data:,'; } catch (_) {} }
		cb(ok, size);
	};
	const timer = setTimeout(() => finish(false), timeout);
	probe.onerror = () => finish(false);
	probe.onload  = () => finish(true);
	probe.src = url;
}

// probeImage as a promise: { url, width, height } if it loaded, else null.
const loadIcon = (url, timeout) => new Promise(resolve =>
	probeImage(url, timeout, (ok, size) => resolve(ok ? { url, ...size } : null)));

// ─────────────────────────────────────────────────────────────────────
// Google endpoint
// ─────────────────────────────────────────────────────────────────────
// Google's favicon service, called directly on its gstatic host rather than
// through www.google.com/s2/favicons (which only 301-redirects here, costing
// a round trip). Two domains serve identical images: gstatic.com, and
// gstatic.cn — Google's mainland-China domain, which loads where google.com
// and gstatic.com are blocked. index.html preconnects to both.
const GSTATIC_HOSTS = ['https://t0.gstatic.com', 'https://t0.gstatic.cn'];
const GSTATIC_STORE = 'webos_gstatic';
const gstaticFor = (base, url) => base +
	'/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=128&url=' +
	encodeURIComponent(url);

// Which gstatic domain to use. Both are pinged as soon as this script loads,
// and the first to answer wins and is remembered for the next visit. Until the
// ping settles, lookups use the remembered domain, so only a first-ever visit
// waits for it. If neither answers, Google is skipped and every icon goes
// straight to the backups. A no-cors fetch, not an <img>: the ping URL returns
// an empty 204, which an <img> would report as an error.
let googleBase = (() => {
	try {
		const saved = localStorage.getItem(GSTATIC_STORE);
		return GSTATIC_HOSTS.includes(saved) ? saved : null;
	} catch (_) { return null; }
})();
const googlePing = new Promise(resolve => {
	const ctrl = new AbortController();
	let left = GSTATIC_HOSTS.length;
	const timer = setTimeout(() => { ctrl.abort(); resolve(null); }, GOOGLE_TIMEOUT);
	GSTATIC_HOSTS.forEach(base => {
		fetch(base + '/generate_204', { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal }).then(
			() => { clearTimeout(timer); resolve(base); ctrl.abort(); },
			() => { if (--left === 0) { clearTimeout(timer); resolve(null); } },
		);
	});
}).then(base => {
	googleBase = base;
	try {
		if (base) localStorage.setItem(GSTATIC_STORE, base);
		else localStorage.removeItem(GSTATIC_STORE);
	} catch (_) {}
	return base;
});
const googleHost = () => googleBase ? Promise.resolve(googleBase) : googlePing;

// Google answers a miss with a 16px generic globe rather than a usable error.
// (s2/favicons still matches URLs cached by older versions.)
const isGooglePlaceholder = (url, size) => (
	/gstatic\.(com|cn)\/faviconV2|google\.com\/s2\/favicons/.test(url) &&
	size &&
	size.width <= 16 &&
	size.height <= 16
);

// The size asked of Google, and so the most it returns: a page answer this
// big can't be beaten (the page wins ties), so it is used without waiting
// for the origin answer.
const GOOGLE_MAX = 128;

// icon.horse: a free favicon API that reads a host's <link>, manifest and
// touch icons and returns the largest (up to 256px). `fallback=404` makes a
// miss a real error instead of a generated 256px letter tile, which <img>
// could not tell from a real icon. It redirects www.* to the bare host, so
// that is stripped up front to skip the round trip.
const iconHorseFor = host => 'https://icon.horse/icon/' + host.replace(/^www\./, '') + '?fallback=404';

// Google's answer is used as-is at this width or above; below it, the
// backups are tried too.
const SHARP_MIN = 64;

// Largest icon in `icons` (nulls skipped); the earliest wins a tie.
const largest = icons => icons.reduce((best, i) => (i && (!best || i.width > best.width)) ? i : best, null);

// ─────────────────────────────────────────────────────────────────────
// Icon lookup
// ─────────────────────────────────────────────────────────────────────
// Resolve the icon for the page at `pageUrl` onto the tile's sharp <img>.
// The caller has already shown the gray placeholder; `onFail` re-asserts it
// when nothing loads.
//
//   1. Saved icon from a prior visit, if it still loads.
//   2. Google, on the chosen gstatic domain, asked about both the full page
//      URL and the site's origin. The page answer tells product pages apart
//      from their host (Gmail vs. Google, Flights vs. Google); the origin
//      answer covers deep pages that only get 32px (youtube.com/feed/...).
//      The larger wins, the page on a tie; a GOOGLE_MAX page answer is taken
//      at once. At SHARP_MIN or above: done.
//   3. Otherwise the backups — icon.horse, /favicon.ico, /apple-touch-icon.png
//      — and the largest of those and Google's small answer wins (Google on a
//      tie). They are requested as soon as Google is ruled out, or after
//      HEDGE_DELAY if Google is still out, so a slow Google costs little.
// Whatever is shown is saved, so the next visit skips the lookup.
async function applyFavicon(sharp, pageUrl, onFail) {
	const key = iconKey(pageUrl);
	if (faviconFailed.has(key)) { onFail && onFail(); return; }

	const show = icon => {
		sharp.src = icon.url;
		faviconFailed.delete(key);
		faviconCache[key] = icon.url;
		try { localStorage.setItem(FAVICON_STORE, JSON.stringify(faviconCache)); } catch (_) {}
	};

	// 1. Saved icon. Verify it still loads (a cached URL can 404 after a
	// redesign) before committing.
	const cached = faviconCache[key];
	if (cached) {
		const icon = await loadIcon(cached, CACHE_TIMEOUT);
		if (icon && !isGooglePlaceholder(cached, icon)) { sharp.src = cached; return; }
		delete faviconCache[key];
	}

	let host, origin;
	try { ({ hostname: host, origin } = new URL(pageUrl)); } catch (_) { onFail && onFail(); return; }

	// The backups, started at most once: by the hedge timer, or when Google
	// falls short.
	let backups = null;
	const startBackups = () => backups || (backups = Promise.all([
		loadIcon(iconHorseFor(host), HORSE_TIMEOUT),
		loadIcon('https://' + host + '/favicon.ico', SITE_TIMEOUT),
		loadIcon('https://' + host + '/apple-touch-icon.png', SITE_TIMEOUT),
	]));
	const hedge = setTimeout(startBackups, HEDGE_DELAY);

	// 2. Google: the page, and the origin unless that is the same URL.
	const originUrl = origin + '/';
	const valid = a => (a && !isGooglePlaceholder(a.url, a)) ? a : null;
	const askGoogle = async base => {
		const page = loadIcon(gstaticFor(base, pageUrl), GOOGLE_TIMEOUT).then(valid);
		const home = pageUrl === originUrl ? null : loadIcon(gstaticFor(base, originUrl), GOOGLE_TIMEOUT).then(valid);
		const p = await page;
		if (p && p.width >= GOOGLE_MAX) return p;
		return largest([p, await home]);
	};
	let google = null;
	const base = await googleHost();
	if (base) {
		google = await askGoogle(base);
		// Nothing from a domain remembered from an earlier visit: the network
		// may have changed. If the ping picked the other domain, ask it.
		if (!google) {
			const fresh = await googlePing;
			if (fresh && fresh !== base) google = await askGoogle(fresh);
		}
	}
	clearTimeout(hedge);
	if (google && google.width >= SHARP_MIN) { show(google); return; }

	// 3. Backups, compared with Google's small answer if there was one.
	const best = largest([google, ...await startBackups()]);
	if (best) { show(best); return; }

	faviconFailed.add(key);
	onFail && onFail();
}

// ─────────────────────────────────────────────────────────────────────
// Placeholder icon
// ─────────────────────────────────────────────────────────────────────
// A gray tile with a white "apps" mark, for a link with no icon: shown while
// the lookup runs, and kept if it finds nothing. Two files, not one: the bloom
// gets the plain gray plate, the sharp layer the white mark on a transparent
// ground. A bloom made from the mark would blow its white up into a pale wash.
const PLACEHOLDER_PLATE = 'src/icons/placeholder.svg';
const PLACEHOLDER_GLYPH = 'src/icons/placeholder-glyph.svg';

function showPlaceholderIcon(bloom, sharp) {
	bloom.src = PLACEHOLDER_PLATE;
	sharp.src = PLACEHOLDER_GLYPH;
}

// ─────────────────────────────────────────────────────────────────────
// Icon art shell
// ─────────────────────────────────────────────────────────────────────
// Icon as a floating tile: a sharp favicon over a blurred, enlarged copy
// of itself (self-bloom). Used everywhere icons appear.

// Favicon box = 80% of the tile. A favicon at least this many pixels fills
// the box; a smaller one fills the same fraction of it on every tile size —
// this is the All Apps box (60px tile × 80%), so there it is never enlarged,
// and on the 68px home tiles at most by 54.4 / 48 ≈ 1.13×.
const SHARP_BOX = 80;     // % of the tile
const SHARP_REF = 48;     // px

// Size the sharp <img> to its favicon: min(1, size / SHARP_REF) of the box,
// centred. Resizing the element itself (not just the drawn image) keeps the
// rounded corners on the favicon at whatever size it ends up. Vector images,
// and any without a natural size, fill the box.
function sizeSharp(sharp) {
	const n = Math.max(sharp.naturalWidth, sharp.naturalHeight);
	const vector = /\.svg(\?|#|$)/i.test(sharp.src) || sharp.src.startsWith('data:image/svg');
	const fill = (vector || !n) ? 1 : Math.min(1, n / SHARP_REF);
	const size = SHARP_BOX * fill;
	sharp.style.width = sharp.style.height = size + '%';
	sharp.style.top = sharp.style.left = (100 - size) / 2 + '%';
}

// Shared scaffold: span.icon-art (shadow) > span.icon-edge (the shadow's tight
// part, once the rest is pre-painted) > span.icon-tile (squircle mask)
// wrapping a blurred bloom + a crisp sharp img.
function iconArtShell() {
	const wrap  = document.createElement('span'); wrap.className = 'icon-art';
	const edge  = document.createElement('span'); edge.className = 'icon-edge';
	const tile  = document.createElement('span'); tile.className = 'icon-tile';
	const bloom = document.createElement('img');  bloom.className = 'icon-bloom'; bloom.alt = ''; bloom.decoding = 'async';
	const sharp = document.createElement('img');  sharp.className = 'icon-sharp'; sharp.alt = ''; sharp.decoding = 'async';
	sharp.addEventListener('load', () => sizeSharp(sharp));
	tile.appendChild(bloom); tile.appendChild(sharp); edge.appendChild(tile); wrap.appendChild(edge);
	return { wrap, bloom, sharp };
}

// ─────────────────────────────────────────────────────────────────────
// Pre-painted shadow
// ─────────────────────────────────────────────────────────────────────
// The tile's shadow is three stacked drop-shadow() filters, and a wide blur is
// costly to rasterize. As a CSS filter it is recomputed whenever an icon is
// repainted: every hover, every frame of the dock's magnification, every
// scroll and opening of All Apps, dozens of icons at a time. That was most of
// what made the page slow on a modest GPU.
//
// But the tile is opaque inside its squircle, so its shadow depends on the
// tile's size alone. So for each size the stylesheet gives a tile
// (--shade-sizes), the very same filters (read from the stylesheet) run once
// through a canvas — the browser's own filter code — at the screen's pixel
// density, and the wide ambient shadow is set as --shade-<size> and
// --shade-<size>-lift on the page: plain images, which cost next to nothing to
// repaint. The tight part of the shadow stays live (icons.css says why).
// .shade-ready on <html> switches every icon over at once. Until then, and in
// a browser without canvas filters, the CSS filter draws it, so an icon looks
// the same either way.
const canPrepaint = (() => {
	const c = document.createElement('canvas').getContext('2d');
	if (!c || !('filter' in c)) return false;
	c.filter = 'blur(1px)';
	return c.filter === 'blur(1px)';
})();

// A CSS filter's lengths scaled by k: canvas filters measure in canvas pixels.
const scalePx = (filter, k) => filter.replace(/(-?\d*\.?\d+)px/g, (_, n) => (n * k) + 'px');

// How far `filter`'s drop shadows reach past the tile, [top, right, bottom,
// left] in px, as the browser bounds them: each shadow spreads 3σ (σ is half
// its blur) round what it falls from, shifted by its offset; stacked, each
// falls from all that is above it. Rounded up, with a pixel to spare.
function shadowReach(filter) {
	let t = 0, r = 0, b = 0, l = 0;
	const len = String.raw`(-?[\d.]+)(?:px)?`;
	for (const [, x, y, blur = 0] of filter.matchAll(new RegExp(String.raw`drop-shadow\((?:[^()]|\([^()]*\))*?${len}\s+${len}(?:\s+${len})?`, 'g'))) {
		const s = 1.5 * blur;
		t = Math.max(t, t + s - y); b = Math.max(b, b + s + +y);
		l = Math.max(l, l + s - x); r = Math.max(r, r + s + +x);
	}
	return [t, r, b, l].map(v => Math.ceil(v) + 1);
}

// The ambient shadow alone for a w×w tile, `reach` px round it: the image
// that, drawn under the tile and its live edge shadows, looks as the tile does
// under `filter`. Drop shadows stack: each falls from all that is above it. So
// on a white squircle, `edge` alone gives coverage E, the whole filter
// F = E + (1 − E)·S; the shadows are black, so S = (F − E) / (1 − E) is all
// there is to keep. Resolves to an object URL, or null.
function paintShadow(squircle, w, filter, edge, reach, dpr) {
	const [t, r, b, l] = reach;
	const cw = Math.ceil((w + l + r) * dpr), ch = Math.ceil((w + t + b) * dpr);
	const kx = cw / (w + l + r), ky = ch / (w + t + b);   // canvas px per px, ≈ dpr
	const canvas = () => Object.assign(document.createElement('canvas'), { width: cw, height: ch });
	const shape = canvas(), sc = shape.getContext('2d');
	sc.setTransform(kx * w / 100, 0, 0, ky * w / 100, kx * l, ky * t);
	sc.fill(squircle);
	const through = f => {
		const x = canvas().getContext('2d', { willReadFrequently: true });
		x.filter = scalePx(f, kx);
		x.drawImage(shape, 0, 0);
		return x;
	};
	const lit = through(filter), img = lit.getImageData(0, 0, cw, ch), F = img.data;
	const E = through(edge).getImageData(0, 0, cw, ch).data;
	for (let i = 3; i < F.length; i += 4) {
		const s = E[i] === 255 ? 0 : (F[i] - E[i]) / (255 - E[i]);
		F[i - 3] = F[i - 2] = F[i - 1] = 0;
		F[i] = Math.round(255 * Math.min(1, Math.max(0, s)));
	}
	lit.filter = 'none';
	lit.putImageData(img, 0, 0);
	return new Promise(res => lit.canvas.toBlob(b => res(b && URL.createObjectURL(b)), 'image/png'));
}

// Paint both shadows, at rest and lifted, for every tile size, at the current
// pixel density, unless they're painted at it already; then switch the page
// over. Each image covers just the shadow's reach (--shade-inset,
// --shade-lift-inset), so an icon's painted area is no larger than under the
// filter.
let shadedAt = 0;
function shadeIcons() {
	const dpr = window.devicePixelRatio || 1;
	if (dpr === shadedAt) return;
	shadedAt = dpr;
	try { paintShades(dpr); } catch (_) {}   // the CSS filters stay, as without canvas filters
}
function paintShades(dpr) {
	const root = document.documentElement, css = v => getComputedStyle(root).getPropertyValue(v);
	const squircle = new Path2D(/\sd='([^']+)'/.exec(decodeURIComponent(css('--squircle')))[1]);
	const sizes = css('--shade-sizes').trim().split(/\s+/).map(Number).filter(Boolean);
	const states = [['', css('--icon-shadow'), css('--icon-edge')],
	                ['-lift', css('--icon-shadow-lift'), css('--icon-edge-lift')]]
		.map(([name, filter, edge]) => ({ name, filter, edge, reach: shadowReach(filter) }));
	Promise.all(sizes.flatMap(w => states.map(st => paintShadow(squircle, w, st.filter, st.edge, st.reach, dpr))))
		.then(urls => {
			if (urls.some(u => !u) || shadedAt !== dpr) return;   // failed, or a newer density took over
			states.forEach(st => root.style.setProperty(`--shade${st.name}-inset`, st.reach.map(v => -v + 'px').join(' ')));
			sizes.forEach((w, i) => states.forEach((st, j) =>
				root.style.setProperty(`--shade-${w}${st.name}`, `url("${urls[i * states.length + j]}")`)));
			root.classList.add('shade-ready');
		}, () => {});
	matchMedia(`(resolution: ${dpr}dppx)`).addEventListener('change', shadeIcons, { once: true });
}
// A new pixel density — another screen, or the page zoomed — paints them
// again, sharp at the new size. The media query says so; a zoom also resizes
// the page, which covers a browser that doesn't.
if (canPrepaint) {
	shadeIcons();
	window.addEventListener('resize', shadeIcons);
}

// Tile for the link at `url`: gray placeholder first, then the resolved icon.
// An icon saved on an earlier visit goes on at once instead: All Apps builds
// its tiles again on every opening, and waiting for the check (step 1 of
// applyFavicon) flashed the placeholder, in Firefox for a good tenth of a
// second. Should it no longer load, the placeholder stands in while the
// lookup runs. The bloom follows the sharp layer, except for the placeholder's
// mark.
function iconArt(url) {
	const { wrap, bloom, sharp } = iconArtShell();
	const saved = faviconCache[iconKey(url)];
	if (saved) { sharp.src = saved; bloom.src = saved; }
	else showPlaceholderIcon(bloom, sharp);
	sharp.addEventListener('error', () => showPlaceholderIcon(bloom, sharp));
	applyFavicon(sharp, url, () => showPlaceholderIcon(bloom, sharp));
	sharp.addEventListener('load', () => {
		if (sharp.src.endsWith(PLACEHOLDER_GLYPH)) return;
		if (bloom.src !== sharp.src) bloom.src = sharp.src;
	});
	return wrap;
}

// Same tile pipeline as iconArt, but from a fixed image src (no favicon lookup).
function iconArtFromSrc(src) {
	const { wrap, bloom, sharp } = iconArtShell();
	bloom.src = src; sharp.src = src;
	return wrap;
}
