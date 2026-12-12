/**
 * PDF export.
 *
 * jsPDF is a UMD bundle, not an ES module, so it is loaded on demand and read
 * off `window`. Doing it lazily keeps ~400 KB out of the initial page load —
 * the old admin pulled it from a CDN on every visit whether or not anyone
 * exported anything.
 */

import {
  formatDate, formatDateTime, formatMoney, formatTotals, statusLabel, parseDate,
  purchasedAtOf,
} from './format.js';
import { computeValue, valueOfLines, currencyOf, priceOf, unitsOf } from './insights.js';
import { rentalOfLines, daysLabel, HIRE_LABEL, hireOf, isUncharged } from './rental.js';
import {
  RESULT_LABEL, STATE_LABEL, assetState, inspectionRows, inspectionRule, recordsFor,
} from './inspection.js';

/**
 * Where the branding comes from.
 *
 * Injected rather than imported, because this file builds documents for TWO
 * pages: the admin, where the settings live in the store, and the customer's
 * own booking page, which has no store at all and is handed the same three
 * branding fields by PHP. Importing the store here would drag the whole admin
 * — its API client, its CSRF token, its reactive state — onto a public page
 * that needs none of it.
 */
let settingsSource = () => ({});

/** Called once per page, before anything here is used. */
export function configurePdf({ settings } = {}) {
  if (typeof settings === 'function') settingsSource = settings;
}

const pdfSettings = () => settingsSource() || {};

/** The brand colour's fallback, matching lib/store.php's default. */
const BRAND_FALLBACK = [31, 41, 55];

/** '#1f2937' or '#1f2' -> [31, 41, 55]. Anything else -> the fallback. */
function hexToRgb(hex) {
  const text = String(hex ?? '').trim().replace(/^#/, '');
  const full = text.length === 3 ? text.replace(/./g, (c) => c + c) : text;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return BRAND_FALLBACK.slice();
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

/**
 * settings.branding.brandColor as [r, g, b]. Everything in these documents that
 * is not body text is this colour.
 *
 * A function, not a constant: settings can change under a long-lived tab, and
 * an export started after a save must use the colour that was saved.
 */
const BRAND = () => hexToRgb(pdfSettings().branding?.brandColor);

/** What the operator calls this install; used in headers and file names. */
const appName = () => pdfSettings().branding?.appName || 'Assets';

/** Zebra striping on every table, kept from the first report. */
const ZEBRA = () => [246, 248, 250];

/**
 * The header logo is the in-app logo for the light theme
 * (settings.branding.appLogoLight): the coloured artwork, drawn for a white
 * background, which is what the header band is. The label logo
 * (settings.branding.logoFile) is black and white because the label printers
 * are, so it is only the fallback when no in-app logo has been uploaded.
 *
 * Both empty means the install has no logo, and the header sets the app name
 * instead.
 */
const LOGO_TOP = 9;
const LOGO_MAX_WIDTH = 42;
/**
 * The band the logo has to live in, and why it is bounded on BOTH sides.
 *
 * Scaling by width alone gives a square or portrait mark a height of its own
 * choosing: at 42 mm wide a 300x300 logo is 42 mm tall, which runs straight
 * through the rule and over the title underneath it. The mark is therefore
 * fitted into LOGO_MAX_WIDTH x LOGO_MAX_HEIGHT, aspect preserved, centred in
 * the band — a wide logo still fills the width, a tall one gives width back
 * rather than taking height it has not got.
 */
const LOGO_MAX_HEIGHT = 9;
/** Clear air between the bottom of the band and the rule. */
const RULE_GAP = 4;
/**
 * Where the navy rule sits, and where a page's content may start.
 *
 * Derived from the band rather than picked, so the rule cannot be crossed by
 * any logo shape: the artwork can never reach past LOGO_TOP + LOGO_MAX_HEIGHT.
 */
const RULE_Y = LOGO_TOP + LOGO_MAX_HEIGHT + RULE_GAP;
const CONTENT_TOP = 40;
/** How many kits a value caveat names before it falls back to `+N more`. */
const CAVEAT_NAMES = 3;

/**
 * The printed tick boxes on a booking sheet, in mm.
 *
 * They are STROKED RECTANGLES, never a character. jsPDF's default font is
 * WinAnsi-encoded and has no ☐ (U+2610) — the same gap that turns the
 * inventory report's arrow into `!'`. A glyph here would print as mojibake on
 * the one document that has to survive being carried around a warehouse.
 *
 * A row is one line but `qty` physical units, so it gets one box per unit up
 * to TICK_CAP; past that a single box plus a `+N` label, because thirty boxes
 * would neither fit nor be tickable.
 */
const TICK_BOX = 3.4;
const TICK_GAP = 1.3;
const TICK_CAP = 5;
/** Matches the booking table's cellPadding, so the first box sits on the text grid. */
const TICK_PAD = 1.8;
/** Room reserved after the last box for the `+N` on a capped row. */
const TICK_OVERFLOW = 6;

/**
 * The QR code on a booking sheet, in mm.
 *
 * 26 mm is about the smallest a phone reads reliably off paper held at arm's
 * length in a loading bay, and the details block beside it gives the width up
 * rather than printing underneath it.
 */
const QR_SIZE = 26;
/** Clear air between the QR block and the details beside it. */
const QR_GAP = 6;

let loading = null;
let logoLoading = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(script);
  });
}

async function jsPdf() {
  if (!window.jspdf) {
    loading = loading || (async () => {
      await loadScript('vendor/jspdf.umd.min.js');
      await loadScript('vendor/jspdf.plugin.autotable.min.js');
    })();
    await loading;
  }
  return window.jspdf.jsPDF;
}

/**
 * The logo as {dataUri, format, width, height}, fetched once per file name and
 * remembered.
 *
 * `decorate()` has to stay synchronous — it runs again on every page break — so
 * the bytes AND the natural size are resolved before the first call and handed
 * in. The size comes from an Image element rather than a hardcoded pair, so
 * replacing the logo with a differently-shaped one cannot squash it.
 *
 * Resolves to null when there is no logo configured, when the fetch fails, or
 * when the bytes are not a decodable image. The header then sets the app name
 * as text: an export never fails over artwork.
 */
function brandLogo() {
  const branding = pdfSettings().branding || {};
  const src = branding.appLogoLight || branding.logoFile || '';
  if (src === '') return Promise.resolve(null);
  // Keyed by name so a logo changed in Settings is re-fetched rather than
  // served from a cache that remembers the old one.
  if (logoLoading?.src !== src) {
    logoLoading = { src, promise: loadLogo(src) };
  }
  return logoLoading.promise;
}

async function loadLogo(src) {
  try {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = (response.headers.get('content-type') || '').toLowerCase();
    const jpeg = type.includes('jpeg') || type.includes('jpg') || /\.jpe?g$/i.test(src);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const mime = jpeg ? 'image/jpeg' : (type.startsWith('image/') ? type.split(';')[0] : 'image/png');
    const source = `data:${mime};base64,${base64Of(bytes)}`;

    const img = await new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = source;
    });
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const size = { width: img.naturalWidth, height: img.naturalHeight };

    if (jpeg || png) return { dataUri: source, format: jpeg ? 'JPEG' : 'PNG', ...size };

    // The in-app logo may be WebP, which jsPDF cannot embed. The browser can
    // decode it, so it is redrawn once as a PNG, transparency kept.
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    canvas.getContext('2d').drawImage(img, 0, 0);
    return { dataUri: canvas.toDataURL('image/png'), format: 'PNG', ...size };
  } catch {
    return null;
  }
}

/**
 * Asset thumbnails, fetched once per file and remembered.
 *
 * Same shape as brandLogo(): fetch -> bytes -> data URI, resolved BEFORE the
 * document is drawn so the autoTable hooks can stay synchronous. Differences:
 * there are dozens of them, so they are keyed by filename and fetched in
 * parallel, and the natural pixel size is read out of the file header — a
 * thumbnail is never stretched to fill its cell, and there is no Image element
 * to ask off the main thread.
 *
 * The THUMBNAIL is deliberate: uploads/thumb/x.jpg is 5-15 KB where the
 * original is megabytes. A schedule of 28 full photos would be a document
 * nobody can email.
 *
 * A photo that 404s, times out or is in a format whose size cannot be read
 * resolves to null. The cell is then left blank and the export carries on —
 * a missing picture may never cost the operator the whole document.
 */
const THUMB_DIR = 'uploads/thumb/';
const thumbCache = new Map();

/** btoa() wants a binary string, and apply() blows the stack on 30 KB at once. */
function base64Of(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Format and pixel size, straight out of the file header.
 *
 * JPEG: walk the marker chain to the first SOF (0xC0-0xCF, minus the DHT/JPG/DAC
 * markers that share the range) and read its frame header. PNG: IHDR is always
 * the first chunk, at a fixed offset. Anything else returns null.
 */
function imageMeta(bytes) {
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
    const at = (i) => (bytes[i] << 24 | bytes[i + 1] << 16 | bytes[i + 2] << 8 | bytes[i + 3]) >>> 0;
    return { format: 'PNG', mime: 'image/png', width: at(16), height: at(20) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      const isFrame = marker >= 0xc0 && marker <= 0xcf
        && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        return {
          format: 'JPEG',
          mime: 'image/jpeg',
          height: (bytes[i + 5] << 8) | bytes[i + 6],
          width: (bytes[i + 7] << 8) | bytes[i + 8],
        };
      }
      if (length < 2) break;
      i += 2 + length;
    }
  }
  return null;
}

/** One thumbnail as {uri, format, width, height, alias}, or null. */
function assetThumb(file) {
  const name = String(file ?? '').trim();
  if (!name) return Promise.resolve(null);

  let pending = thumbCache.get(name);
  if (!pending) {
    pending = (async () => {
      try {
        const response = await fetch(THUMB_DIR + encodeURIComponent(name));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const meta = imageMeta(bytes);
        if (!meta || !meta.width || !meta.height) return null;
        return {
          ...meta,
          uri: `data:${meta.mime};base64,${base64Of(bytes)}`,
          // Stable per file, so jsPDF stores the bytes ONCE however many rows
          // (or pages) draw that asset.
          alias: `trax-thumb-${name}`,
        };
      } catch {
        return null;
      }
    })();
    thumbCache.set(name, pending);
  }
  return pending;
}

/**
 * One picture from the server, ready to draw, or null.
 *
 * The same "a picture is never worth the document" rule as a thumb: anything
 * that goes wrong — the file is gone, the bytes are not an image this build
 * can read — hands back null and the caller prints the page without it.
 */
async function loadPicture(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const meta = imageMeta(bytes);
    if (!meta || !meta.width || !meta.height) return null;
    return { ...meta, dataUri: `data:${meta.mime};base64,${base64Of(bytes)}` };
  } catch {
    return null;
  }
}

/**
 * One stored hand-over signature, ready to draw.
 *
 * The FULL-size file, not the thumbnail: this is handwriting on a receipt, and
 * the 78 mm it gets on the page deserves better than a 200 px crop.
 */
async function loadSignature(file) {
  const name = String(file ?? '').trim();
  if (!name) return null;
  return loadPicture(`uploads/${encodeURIComponent(name)}`);
}

/**
 * The booking's own QR code, drawn by the server.
 *
 * Fetched rather than encoded here: the repo already carries phpqrcode for the
 * labels, and booking.php answers `&qr=1` with a PNG of the very link it hands
 * out everywhere else. One encoder, one URL, nothing to keep in step.
 */
async function loadQr(src) {
  const url = String(src ?? '').trim();
  if (!url) return null;
  return loadPicture(url);
}

/**
 * filename => thumb|null for a whole document, fetched concurrently.
 *
 * Distinct filenames only: 28 rows of the same photo are one request and one
 * embedded image.
 */
async function loadThumbs(files) {
  const names = [...new Set((files || []).map((file) => String(file ?? '').trim()).filter(Boolean))];
  const loaded = await Promise.all(names.map((name) => assetThumb(name)));
  return new Map(names.map((name, index) => [name, loaded[index]]));
}

/**
 * Draws one thumbnail into its cell, contained and centred.
 *
 * Scaled by the smaller of the two ratios, so a portrait shot letterboxes
 * rather than being squashed into a landscape box. Failure here is swallowed:
 * see the note on assetThumb().
 */
function drawThumb(doc, cell, thumb, pad = 1.2) {
  if (!thumb) return;
  const boxWidth = cell.width - pad * 2;
  const boxHeight = cell.height - pad * 2;
  if (boxWidth <= 0 || boxHeight <= 0) return;

  const scale = Math.min(boxWidth / thumb.width, boxHeight / thumb.height);
  const width = thumb.width * scale;
  const height = thumb.height * scale;
  try {
    doc.addImage(
      thumb.uri,
      thumb.format,
      cell.x + (cell.width - width) / 2,
      cell.y + (cell.height - height) / 2,
      width,
      height,
      thumb.alias,
      'FAST',
    );
  } catch { /* a picture is never worth the document */ }
}

function reportId() {
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  return `TRX-${stamp}-${String(Math.floor(Math.random() * 900) + 100)}`;
}

/**
 * Branded header: white band, logo top-left fitted into the band at its true
 * aspect ratio, a rule in the brand colour, then the document title. `logo` is
 * the object brandLogo() resolved, or null — synchronous by design, see the
 * note there.
 */
function decorate(doc, title, subtitle, logo) {
  const width = doc.internal.pageSize.getWidth();
  const [r, g, b] = BRAND();

  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, width, RULE_Y + 12, 'F');

  let drew = false;
  if (logo) {
    try {
      // Contained, not stretched: the smaller of the two ratios, so the
      // artwork's OWN pixel size still sets the proportions but neither edge
      // can leave the band. The alias keeps one copy in the file however many
      // pages ask for it, and the raw RGBA of a large mark is megabytes, so it
      // gets deflated.
      const scale = Math.min(LOGO_MAX_WIDTH / logo.width, LOGO_MAX_HEIGHT / logo.height);
      const drawWidth = logo.width * scale;
      const drawHeight = logo.height * scale;
      const top = LOGO_TOP + (LOGO_MAX_HEIGHT - drawHeight) / 2;
      doc.addImage(logo.dataUri, logo.format, 14, top, drawWidth, drawHeight, 'brand-logo', 'FAST');
      drew = true;
    } catch { /* fall through to the wordmark */ }
  }
  if (!drew) {
    doc.setFontSize(15);
    doc.setTextColor(r, g, b);
    doc.text(appName(), 14, 15);
  }

  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.6);
  doc.line(14, RULE_Y, width - 14, RULE_Y);
  doc.setLineWidth(0.2);

  doc.setFontSize(13);
  doc.setTextColor(r, g, b);
  doc.text(title, 14, RULE_Y + 8);

  doc.setFontSize(8);
  doc.setTextColor(110, 120, 140);
  doc.text(subtitle, width - 14, RULE_Y + 8, { align: 'right' });

  doc.setTextColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);
}

function footer(doc) {
  const pages = doc.internal.getNumberOfPages();
  const width = doc.internal.pageSize.getWidth();
  const height = doc.internal.pageSize.getHeight();

  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setFontSize(8);
    doc.setTextColor(120, 120, 120);
    doc.text(`Generated ${formatDateTime(new Date())}`, 14, height - 8);
    doc.text(`Page ${page} of ${pages}`, width - 14, height - 8, { align: 'right' });
  }
}

/** Two signature rules with captions, at `y`. */
function signatures(doc, y, left, right) {
  doc.setDrawColor(150);
  doc.line(14, y + 12, 92, y + 12);
  doc.line(112, y + 12, 190, y + 12);
  doc.setFontSize(8);
  doc.setTextColor(100);
  doc.text(left, 14, y + 16);
  doc.text(right, 112, y + 16);
  doc.setTextColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);
}

/** How tall the hand-over block is, so the caller can decide to break the page. */
const HANDOVER_HEIGHT = 30;
/** The box a stored signature is fitted into, in mm. */
const SIGNATURE_BOX = { width: 78, height: 20 };
/** Line height of the terms note under the hand-over block, in mm. */
const TERMS_LINE = 3.4;

/**
 * The sentence under the hand-over block naming the terms, or ''.
 *
 * `booking.terms` is {version, at, url}, resolved by the page that holds the
 * booking: the version the signature accepted once there is one, the version
 * in force while there is not. Signed, the sheet records what was accepted;
 * unsigned, it tells whoever signs the paper what they are agreeing to.
 */
function termsNoteOf(booking, reservation) {
  if (reservation) return '';
  const ref = (doc, name) => {
    if (!doc?.version) return '';
    const when = doc.at ? ` of ${formatDate(doc.at)}` : '';
    const where = doc.url ? ` (${doc.url})` : '';
    return `${name}, version ${doc.version}${when}${where}`;
  };
  // `booking.privacy` is the privacy notice, same shape, acknowledged in the
  // same step as the terms.
  const terms = ref(booking.terms, 'terms & conditions');
  const privacy = ref(booking.privacy, 'privacy notice');
  if (!terms && !privacy) return '';
  if (booking.signature) {
    if (terms && privacy) return `Signed subject to the ${terms}, having read the ${privacy}.`;
    return terms ? `Signed subject to the ${terms}.` : `Signed having read the ${privacy}.`;
  }
  if (terms && privacy) return `By signing, the customer accepts the ${terms} and confirms having read the ${privacy}.`;
  return terms ? `By signing, the customer accepts the ${terms}.`
    : `By signing, the customer confirms having read the ${privacy}.`;
}

/**
 * The hand-over block: who handed it over, and the customer's signature.
 *
 * ONE signature, not four rules. The other side of a hand-over is never in
 * dispute — whoever was at the counter is recorded at checkout and printed
 * here as a fact — so the only thing worth a signature is the customer saying
 * they received the gear.
 *
 * Signed, it prints the drawing itself over a caption naming who signed and
 * when. Unsigned, it prints the rule to sign on paper, because a sheet walking
 * out to a van has to work when the tablet stays behind.
 */
function handover(doc, y, model, signature, termsLines = []) {
  doc.setFontSize(8);
  doc.setTextColor(100);
  doc.text('Handed over by', 14, y + 16);
  doc.setTextColor(0, 0, 0);
  doc.setFontSize(10);
  doc.text(model.handedOverBy || DASH, 14, y + 11);

  doc.setFontSize(8);
  doc.setTextColor(100);
  doc.text('Received by', 112, y + 16);
  doc.setTextColor(0, 0, 0);

  if (signature?.dataUri) {
    try {
      // Contained in the box at its own aspect ratio, sitting ON the rule —
      // the same fit the header logo gets, for the same reason.
      const scale = Math.min(
        SIGNATURE_BOX.width / signature.width,
        SIGNATURE_BOX.height / signature.height,
      );
      const drawWidth = signature.width * scale;
      const drawHeight = signature.height * scale;
      doc.addImage(
        signature.dataUri,
        signature.format,
        112,
        y + 11 - drawHeight,
        drawWidth,
        drawHeight,
        undefined,
        'FAST',
      );
    } catch { /* a drawing is never worth the document */ }
  }

  doc.setDrawColor(150);
  doc.line(112, y + 12, 190, y + 12);
  doc.setDrawColor(0, 0, 0);

  if (model.signedName) {
    doc.setFontSize(8);
    doc.setTextColor(100);
    doc.text(model.signedName, 112, y + 20);
    if (model.signedAt) doc.text(model.signedAt, 112, y + 24);
    doc.setTextColor(0, 0, 0);
  } else if (model.declinedAt) {
    // Asked at the counter and refused: said on the paper, where the drawing would be.
    doc.setFontSize(9);
    doc.setTextColor(170, 40, 30);
    doc.text('Signature declined by the customer', 112, y + 8);
    doc.setFontSize(8);
    doc.setTextColor(100);
    doc.text(model.declinedAt, 112, y + 20);
    if (model.declinedNote) doc.text(doc.splitTextToSize(model.declinedNote, 78)[0], 112, y + 24);
    doc.setTextColor(0, 0, 0);
  }

  // Across the full width, under both halves: it is what the whole hand-over
  // was given under, not a caption of either side.
  if (termsLines.length) {
    doc.setFontSize(7.5);
    doc.setTextColor(100);
    let line = y + 29;
    for (const text of termsLines) {
      doc.text(text, 14, line);
      line += TERMS_LINE;
    }
    doc.setTextColor(0, 0, 0);
  }
}

/** Full inventory listing, grouped by category. */
export async function exportInventoryPdf(assets, checkouts) {
  const JsPDF = await jsPdf();
  const logo = await brandLogo();
  const doc = new JsPDF();
  const id = reportId();
  // assetId => [lines]; units of one asset can be out with several people.
  const openByAsset = new Map();
  for (const line of checkouts) {
    const key = Number(line.assetId ?? line.id);
    const bucket = openByAsset.get(key);
    if (bucket) bucket.push(line);
    else openByAsset.set(key, [line]);
  }

  decorate(doc, 'Asset Inventory Report', id, logo);

  const groups = new Map();
  for (const asset of assets) {
    const key = asset.category || 'Uncategorised';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(asset);
  }

  let y = CONTENT_TOP;
  // Value is computeValue()'s, not this report's own arithmetic: items only (a
  // kit's own price would count its members twice), a separate total per
  // currency, never a sum across them. The dashboard shows the same figure
  // because it is the same figure — two authoritative numbers that disagree is
  // the last thing an insurance report may do.
  const value = computeValue({ assets, checkouts });
  const unitsOut = checkouts.reduce((sum, line) => sum + Math.max(1, Number(line.qty) || 1), 0);

  doc.setFontSize(9);
  doc.text(
    `${assets.length} assets · ${unitsOut} unit(s) checked out · ${formatTotals(value.totals)} total value`,
    14,
    y,
  );
  y += 5;

  // What the total leaves out travels with it, in the subtitle grey. Unpriced
  // gear is missing money, and a kit that prices itself contradicts the rule
  // above — both have to be visible on the page, not just in the model.
  const caveats = [];
  if (value.unpricedCount) {
    caveats.push(
      `${value.unpricedCount} asset(s), ${value.unpricedUnits} unit(s) have no price and are not in this total`,
    );
  }
  if (value.pricedSets.length) {
    // Named up to a point; a long list would push the first table down the page.
    const named = value.pricedSets.slice(0, CAVEAT_NAMES).map((set) => set.name);
    const extra = value.pricedSets.length - named.length;
    caveats.push(
      `${value.pricedSets.length} kit(s) priced in their own right, excluded so their members `
      + `count once: ${named.join(', ')}${extra > 0 ? ` +${extra} more` : ''}`,
    );
  }
  if (caveats.length) {
    doc.setFontSize(8);
    doc.setTextColor(110, 120, 140);
    const room = doc.internal.pageSize.getWidth() - 28;
    for (const caveat of caveats) {
      for (const line of doc.splitTextToSize(caveat, room)) {
        doc.text(line, 14, y);
        y += 3.6;
      }
    }
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(9);
  }
  y += 3;

  for (const [category, rows] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    doc.autoTable({
      startY: y,
      head: [[category, 'Status', 'Qty', 'Location', 'Serial', 'Out with', 'ID']],
      body: rows.map((asset) => {
        const open = openByAsset.get(asset.id) || [];
        const quantity = Math.max(1, Number(asset.quantity) || 1);
        return [
          asset.name + (asset.kind === 'SET' ? `  (kit · ${asset.members.length})` : ''),
          statusLabel(asset.effectiveStatus, asset.kind),
          asset.kind === 'SET' ? '' : `${asset.availableQty ?? quantity} / ${quantity}`,
          asset.location || '',
          asset.serial || '',
          // Several holders: list them all rather than naming the first.
          open.map((line) => `${line.customerName} ×${line.qty} → ${line.returnDate}`).join('\n'),
          String(asset.id),
        ];
      }),
      styles: { fontSize: 8, cellPadding: 1.6 },
      headStyles: { fillColor: BRAND(), textColor: 255 },
      alternateRowStyles: { fillColor: ZEBRA() },
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 6;

    if (y > doc.internal.pageSize.getHeight() - 30) {
      doc.addPage();
      decorate(doc, 'Asset Inventory Report', id, logo);
      y = CONTENT_TOP;
    }
  }

  // Signature block — this is a handover document as often as a report.
  if (y > doc.internal.pageSize.getHeight() - 40) {
    doc.addPage();
    decorate(doc, 'Asset Inventory Report', id, logo);
    y = CONTENT_TOP;
  }
  signatures(doc, y, 'Prepared by', 'Approved by');

  footer(doc);
  doc.save('asset_inventory_report.pdf');
}

/** Utilization summary. */
export async function exportInsightsPdf(insights) {
  const JsPDF = await jsPdf();
  const logo = await brandLogo();
  const doc = new JsPDF();
  const id = reportId();

  decorate(doc, 'Rental Insights Report', id, logo);

  doc.setFontSize(9);
  doc.text(
    `${formatDateTime(insights.rangeStart)} – ${formatDateTime(insights.rangeEnd)}`,
    14,
    CONTENT_TOP,
  );

  doc.autoTable({
    startY: CONTENT_TOP + 6,
    head: [['Metric', 'Value']],
    body: [
      ['Assets in scope', `${insights.totalAssets} (${insights.totalUnits} units)`],
      ['Units checked out now', `${insights.checkedOutNow} on ${insights.checkedOutLines} line(s)`],
      ['Overdue now', String(insights.overdueNow)],
      ['Average utilization', `${insights.avgUtil.toFixed(1)}%`],
    ],
    styles: { fontSize: 9 },
    headStyles: { fillColor: BRAND(), textColor: 255 },
    alternateRowStyles: { fillColor: ZEBRA() },
    margin: { left: 14, right: 14 },
  });

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 6,
    head: [['Most used', 'Hours', 'Utilization']],
    body: insights.topUsed.map((row) => [
      row.assetName,
      row.hours.toFixed(1),
      `${row.utilPct.toFixed(1)}%`,
    ]),
    styles: { fontSize: 8 },
    headStyles: { fillColor: BRAND(), textColor: 255 },
    alternateRowStyles: { fillColor: ZEBRA() },
    margin: { left: 14, right: 14 },
  });

  if (insights.overdue.length) {
    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 6,
      head: [['Overdue', 'Customer', 'Due', 'Days late']],
      body: insights.overdue.map((row) => [row.name, row.customer, row.due, String(row.daysLate)]),
      styles: { fontSize: 8 },
      // Overdue keeps its red head — that is a signal, not decoration.
      headStyles: { fillColor: [140, 30, 30], textColor: 255 },
      alternateRowStyles: { fillColor: ZEBRA() },
      margin: { left: 14, right: 14 },
    });
  }

  footer(doc);
  doc.save('rental_insights_report.pdf');
}

// --- Insurance schedule and selection value (INTERNAL, money on the page) ---
//
// Everything below this comment and above buildBookingDocument() is for the
// operator and the operator's insurer. It prints prices, and it must stay on
// this side of the file: the customer half further down is asserted to contain
// no money at all.

/**
 * Layout of a valued row, in mm.
 *
 * The photo column is a fixed box and every body row is at least
 * SCHEDULE_ROW_HEIGHT tall, so the thumbnails sit on one baseline down the page
 * instead of jumping with the length of each name. Serial and purchase date are
 * empty on most records here (1 of 28 and 15 of 28 on the live data), so they
 * get a FIXED width — a column that is blank on most rows must not be allowed
 * to collapse and drag the table's geometry around.
 */
const THUMB_COLUMN = 18;
const SCHEDULE_ROW_HEIGHT = 15;
const SCHEDULE_PAD = 1.4;
/** What an empty cell prints. Never `null`, never blank, never `undefined`. */
const DASH = '—';

/**
 * The category a record is filed under.
 *
 * The same key computeValue() uses, in one place, because both documents group
 * by it and their subtotals have to line up with the dashboard's. An empty
 * category is 'Uncategorised' — never blank, never a heading nobody can name.
 */
function categoryOf(asset) {
  return (asset && asset.category) || 'Uncategorised';
}

/**
 * Selected lines grouped into categories, each with its own subtotal.
 *
 * The subtotal is valueOfLines() over that category's lines — the same helper
 * that produces the grand total, so a group can never be worth something this
 * file worked out on its own. Ordering copies computeValue().byCategory: most
 * valuable first, ties broken by name.
 */
function linesByCategory(rows, lookup) {
  const groups = new Map();
  for (const row of rows) {
    const key = categoryOf(row.asset);
    const group = groups.get(key) || { category: key, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.value = valueOfLines(
      group.rows.map((row) => ({ id: row.asset.id, qty: row.qty })),
      lookup,
    );
  }
  return [...groups.values()].sort((a, b) => {
    const av = a.value.totals[0]?.amount || 0;
    const bv = b.value.totals[0]?.amount || 0;
    return bv - av || a.category.localeCompare(b.category);
  });
}

/**
 * One asset as a schedule row.
 *
 * The two money cells are NOT computed here: the unit price is priceOf() —
 * the stored field, or the unit sum divided by the count once an asset prices
 * its units — rendered with its own currency, and the line value comes back
 * from valueOfLines(), the same helper the basket and the dashboard use. An
 * unpriced asset falls out of it as an empty total bag, which formatTotals()
 * renders as a dash, so it appears in the document with no value rather than
 * disappearing from it.
 */
function scheduleRow(asset, lookup) {
  const units = unitsOf(asset);
  const unit = priceOf(asset);
  return [
    '', // the thumbnail is painted over this cell by didDrawCell
    String(asset.name || `#${asset.id}`),
    `#${asset.id}`,
    String(asset.serial ?? '').trim() || DASH,
    // The earliest of the units once they carry their own dates; already a
    // dash when there is no date at all.
    formatDate(purchasedAtOf(asset)),
    String(units),
    unit === null ? DASH : formatMoney(unit, currencyOf(asset)),
    formatTotals(valueOfLines([{ id: asset.id, qty: units }], lookup).totals),
  ];
}

/**
 * The insurance schedule: every asset, with its photo, grouped by category,
 * with a subtotal per category and a grand total.
 *
 * Written to be handed to an insurer, which sets the rules:
 *
 * - Every figure on it comes from computeValue()/valueOfLines(). This document
 *   does no arithmetic of its own, so it cannot disagree with the dashboard.
 * - Unpriced gear is LISTED, with a dash where its value would be, and counted
 *   in the disclosure under the total. It is still gear that would be claimed
 *   for; a schedule that quietly dropped it would understate the inventory
 *   without saying so.
 * - Kits are not rows. A kit is a label around items that are already listed,
 *   and one that carries a price of its own is named in the caveats, exactly as
 *   the dashboard names it.
 * - Money is per currency, always with its currency.
 */
export async function exportInsurancePdf(assets = [], checkouts = []) {
  const items = assets.filter((asset) => asset.kind === 'ITEM');
  const kits = assets.filter((asset) => asset.kind === 'SET');

  // Thumbnails, the fonts and the wordmark all at once: 28 fetches in series
  // would be a visibly slow button.
  const [JsPDF, logo, thumbs] = await Promise.all([
    jsPdf(),
    brandLogo(),
    loadThumbs(items.map((asset) => asset.photo)),
  ]);

  const doc = new JsPDF();
  const id = reportId();
  const title = 'Inventory Overview';
  const value = computeValue({ assets, checkouts });
  const lookup = new Map(assets.map((asset) => [Number(asset.id), asset]));
  const pricedTotal = formatTotals(value.totals);
  // Assets the schedule accounts for: priced ones plus the ones listed at zero.
  const covered = value.pricedAssets + value.unpricedCount;

  decorate(doc, title, id, logo);

  let y = CONTENT_TOP;
  doc.setFontSize(11);
  const [r, g, b] = BRAND();
  doc.setTextColor(r, g, b);
  doc.text(`Total value: ${pricedTotal}`, 14, y);
  doc.setTextColor(0, 0, 0);
  y += 5;

  doc.setFontSize(9);
  doc.text(
    `${covered} asset(s) · ${value.totalUnits} unit(s) · ${value.byCategory.length} categor`
    + `${value.byCategory.length === 1 ? 'y' : 'ies'} · valued ${formatDateTime(new Date())}`,
    14,
    y,
  );
  y += 5;

  // What the total does NOT cover travels with it, in the same grey the
  // inventory report uses. An insurer has to be able to see the gap.
  const caveats = [];
  caveats.push(
    value.unpricedCount
      ? `The total covers ${value.pricedAssets} of ${covered} asset(s). `
        + `${value.unpricedCount} asset(s), ${value.unpricedUnits} unit(s) have no price on record: `
        + `they are listed below in their category with ${DASH} for a value and are NOT in any total.`
      : `The total covers all ${covered} asset(s); every one has a price on record.`,
  );
  if (kits.length) {
    caveats.push(
      `${kits.length} kit(s) are not listed `
      + '',
    );
  }
  if (value.pricedSets.length) {
    const named = value.pricedSets.slice(0, CAVEAT_NAMES).map((set) => set.name);
    const extra = value.pricedSets.length - named.length;
    caveats.push(
      `${value.pricedSets.length} kit(s) carry a price of their own, excluded so their members `
      + `count once: ${named.join(', ')}${extra > 0 ? ` +${extra} more` : ''}`,
    );
  }

  doc.setFontSize(8);
  doc.setTextColor(110, 120, 140);
  const room = doc.internal.pageSize.getWidth() - 28;
  for (const caveat of caveats) {
    for (const line of doc.splitTextToSize(caveat, room)) {
      doc.text(line, 14, y);
      y += 3.6;
    }
  }
  doc.setTextColor(0, 0, 0);
  y += 4;

  // Grouped for the tables; the SUBTOTALS come from computeValue's own
  // per-category bags, so a category's figure is the dashboard's figure.
  const rowsByCategory = new Map();
  for (const asset of items) {
    const key = categoryOf(asset);
    if (!rowsByCategory.has(key)) rowsByCategory.set(key, []);
    rowsByCategory.get(key).push(asset);
  }

  for (const group of value.byCategory) {
    const assetsHere = rowsByCategory.get(group.category) || [];
    // Row order follows the table, so the drawing hook can index straight in.
    const drawn = assetsHere.map((asset) => thumbs.get(String(asset.photo ?? '').trim()) || null);

    doc.autoTable({
      startY: y,
      // The category names itself in the name column, the way the inventory
      // report does; the photo column's header stays blank.
      head: [['', group.category, 'ID', 'Serial', 'Purchased', 'Qty', 'Unit price', 'Value']],
      body: assetsHere.map((asset) => scheduleRow(asset, lookup)),
      // The label spans the photo and name columns and the unpriced count sits
      // in the serial column: in the name column alone a long category wraps
      // onto a second line and the subtotal stops reading as one row.
      foot: [[
        { content: `Subtotal · ${group.category}`, colSpan: 2 },
        '',
        group.unpricedCount ? `${group.unpricedCount} unpriced` : '',
        '',
        String(group.units),
        '',
        formatTotals(group.totals),
      ]],
      styles: { fontSize: 8, cellPadding: SCHEDULE_PAD, valign: 'middle' },
      bodyStyles: { minCellHeight: SCHEDULE_ROW_HEIGHT },
      headStyles: { fillColor: BRAND(), textColor: 255 },
      footStyles: { fillColor: [232, 236, 243], textColor: BRAND(), fontStyle: 'bold' },
      // Once, at the end of the category. autoTable repeats a foot on every
      // page by default, which would print the same subtotal twice for any
      // category that spans a page break and read like two of them.
      showFoot: 'lastPage',
      alternateRowStyles: { fillColor: ZEBRA() },
      columnStyles: {
        0: { cellWidth: THUMB_COLUMN },
        2: { cellWidth: 13 },
        // Wide enough for a full 20-character serial on one line, even though
        // only one asset in the live data has one — a serial that wraps is the
        // one field an insurer will misread.
        3: { cellWidth: 38 },
        4: { cellWidth: 21 },
        5: { cellWidth: 11, halign: 'right' },
        6: { cellWidth: 23, halign: 'right' },
        7: { cellWidth: 25, halign: 'right' },
      },
      margin: { left: 14, right: 14, top: CONTENT_TOP },
      // A category longer than a page keeps the header on the pages it spills on.
      didDrawPage: (data) => {
        if (data.pageNumber > 1) decorate(doc, title, id, logo);
      },
      // After the cell so the photo sits on top of the zebra fill, exactly like
      // the booking sheet's tick boxes.
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 0) return;
        drawThumb(doc, data.cell, drawn[data.row.index], SCHEDULE_PAD);
      },
    });

    y = doc.lastAutoTable.finalY + 6;
    if (y > doc.internal.pageSize.getHeight() - 40) {
      doc.addPage();
      decorate(doc, title, id, logo);
      y = CONTENT_TOP;
    }
  }

  if (y > doc.internal.pageSize.getHeight() - 26) {
    doc.addPage();
    decorate(doc, title, id, logo);
    y = CONTENT_TOP;
  }

  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.4);
  doc.line(14, y, doc.internal.pageSize.getWidth() - 14, y);
  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  y += 6;

  doc.setFontSize(12);
  doc.setTextColor(r, g, b);
  doc.text(`Grand total: ${pricedTotal}`, 14, y);
  doc.setTextColor(0, 0, 0);
  y += 5;

  doc.setFontSize(8);
  doc.setTextColor(110, 120, 140);
  doc.text(
    `Sum of the category subtotals above. ${value.pricedAssets} of ${covered} asset(s) priced`
    + `${value.unpricedCount ? `; the other ${value.unpricedCount} asset(s) are listed with ${DASH}` : ''}.`
    + (value.currencies.length > 1 ? ' Currencies are never added together.' : ''),
    14,
    y,
  );
  doc.setTextColor(0, 0, 0);

  footer(doc);
  doc.save(`${slug(appName(), 'assets')}-inventory-overview-${dateStamp(new Date())}.pdf`);
}

/**
 * The current selection, by category, with what each one comes to.
 *
 * Internal and deliberately light — this is the operator eyeballing a sum, not
 * a document anybody is handed. `lines` is [{id, qty}], the shape the basket
 * already has (kits already expanded into members by the store).
 *
 * It groups the way the insurance schedule groups, through the same two
 * helpers: categoryOf() for the key, so an empty category reads 'Uncategorised'
 * on both documents, and linesByCategory() for the subtotals, which are
 * valueOfLines() over each category's own lines. The grand total is
 * valueOfLines() over the whole selection — one helper, so the parts and the
 * whole cannot drift.
 *
 * A selection of ONE category gets no subtotal row: it would be the grand
 * total printed twice, and a second authoritative-looking figure is exactly
 * what these documents are careful not to produce.
 */
export async function exportBasketPdf(lines = [], assets = []) {
  const lookup = assets instanceof Map
    ? assets
    : new Map((assets || []).map((asset) => [Number(asset.id), asset]));

  const rows = (lines || [])
    .map((line) => ({
      asset: lookup.get(Number(line?.id ?? line?.assetId)),
      qty: Math.max(1, Number(line?.qty) || 1),
    }))
    .filter((row) => row.asset);

  // No selection, no document. A blank page with a 0 on it is worse than the
  // button doing nothing; the drawer disables the button for the same reason.
  if (!rows.length) throw new Error('Nothing is selected.');

  const [JsPDF, logo, thumbs] = await Promise.all([
    jsPdf(),
    brandLogo(),
    loadThumbs(rows.map((row) => row.asset.photo)),
  ]);

  const doc = new JsPDF();
  const id = reportId();
  const title = 'Selection Value';
  // One call, one total — the same number the basket drawer is showing.
  const value = valueOfLines(lines, lookup);
  const groups = linesByCategory(rows, lookup);
  const grandTotal = formatTotals(value.totals);
  const [r, g, b] = BRAND();

  decorate(doc, title, id, logo);

  let y = CONTENT_TOP;
  for (const group of groups) {
    // Row order follows the table, so the drawing hook can index straight in.
    const drawn = group.rows.map((row) => thumbs.get(String(row.asset.photo ?? '').trim()) || null);

    doc.autoTable({
      startY: y,
      // The category names itself in the item column; the photo column's
      // header stays blank, exactly as on the schedule.
      head: [['', group.category, 'ID', 'Qty', 'Unit price', 'Value']],
      body: group.rows.map((row) => {
        // A kit's own price is never what is counted, so it is never shown as
        // a unit price either; the line's value is its members', via
        // valueOfLines().
        const unit = row.asset.kind === 'SET' ? null : priceOf(row.asset);
        return [
          '',
          String(row.asset.name || `#${row.asset.id}`)
          + (row.asset.kind === 'SET' ? '  (kit · valued as its members)' : ''),
          `#${row.asset.id}`,
          String(row.qty),
          unit === null ? DASH : formatMoney(unit, currencyOf(row.asset)),
          formatTotals(valueOfLines([{ id: row.asset.id, qty: row.qty }], lookup).totals),
        ];
      }),
      foot: groups.length > 1
        ? [[
          { content: `Subtotal · ${group.category}`, colSpan: 2 },
          '',
          String(group.value.units),
          group.value.unpricedCount ? `${group.value.unpricedCount} unpriced` : '',
          formatTotals(group.value.totals),
        ]]
        : [],
      styles: { fontSize: 9, cellPadding: SCHEDULE_PAD, valign: 'middle' },
      bodyStyles: { minCellHeight: SCHEDULE_ROW_HEIGHT },
      headStyles: { fillColor: BRAND(), textColor: 255 },
      footStyles: { fillColor: [232, 236, 243], textColor: BRAND(), fontStyle: 'bold' },
      // Once, at the end of the category — see the note on the schedule.
      showFoot: 'lastPage',
      alternateRowStyles: { fillColor: ZEBRA() },
      columnStyles: {
        0: { cellWidth: THUMB_COLUMN },
        2: { cellWidth: 16 },
        3: { cellWidth: 14, halign: 'right' },
        4: { cellWidth: 26, halign: 'right' },
        5: { cellWidth: 28, halign: 'right' },
      },
      margin: { left: 14, right: 14, top: CONTENT_TOP },
      didDrawPage: (data) => {
        if (data.pageNumber > 1) decorate(doc, title, id, logo);
      },
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 0) return;
        drawThumb(doc, data.cell, drawn[data.row.index], SCHEDULE_PAD);
      },
    });

    y = doc.lastAutoTable.finalY + 6;
    if (y > doc.internal.pageSize.getHeight() - 34) {
      doc.addPage();
      decorate(doc, title, id, logo);
      y = CONTENT_TOP;
    }
  }

  if (y > doc.internal.pageSize.getHeight() - 26) {
    doc.addPage();
    decorate(doc, title, id, logo);
    y = CONTENT_TOP;
  }

  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.4);
  doc.line(14, y, doc.internal.pageSize.getWidth() - 14, y);
  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  y += 6;

  doc.setFontSize(12);
  doc.setTextColor(r, g, b);
  doc.text(`Grand total: ${grandTotal}`, 14, y);
  doc.setTextColor(0, 0, 0);
  y += 5;

  doc.setFontSize(9);
  doc.text(
    `${rows.length} line(s) · ${value.units} unit(s) · ${groups.length} categor`
    + `${groups.length === 1 ? 'y' : 'ies'}`,
    14,
    y,
  );
  y += 4;

  // Same honesty as the schedule: an unpriced line is in the list and in the
  // count, so the sum is never mistaken for the whole selection.
  if (value.unpricedCount) {
    doc.setFontSize(8);
    doc.setTextColor(110, 120, 140);
    const room = doc.internal.pageSize.getWidth() - 28;
    const names = value.unpriced.slice(0, CAVEAT_NAMES).map((row) => row.name);
    const extra = value.unpriced.length - names.length;
    const text = `${value.unpricedCount} line(s), ${value.unpricedUnits} unit(s) have no price and `
      + `are not in this total: ${names.join(', ')}${extra > 0 ? ` +${extra} more` : ''}`;
    for (const line of doc.splitTextToSize(text, room)) {
      doc.text(line, 14, y);
      y += 3.6;
    }
    doc.setTextColor(0, 0, 0);
  }

  footer(doc);
  doc.save(`${slug(appName(), 'assets')}-selection-${dateStamp(new Date())}.pdf`);
}


/**
 * The rental quote: what a set of lines costs to HIRE for a given period.
 *
 * The sibling of exportBasketPdf() and deliberately a different document. That
 * one answers "what is this worth" and is internal; this one answers "what does
 * this cost" and is the page a customer is handed. So:
 *
 * - No purchase values anywhere on it, and no rates either. What a hire costs
 *   is the customer's business; HOW it was worked out is not. A percentage is
 *   a fraction of what the gear cost to buy, so printing "3 %/day" beside
 *   "€210.00" hands over the purchase value by division. Only money appears on
 *   this page: the price for one unit over the period, and the line total.
 * - Every figure comes from rentalOfLines(), the same helper the drawer and the
 *   checkout list show, so the sheet cannot disagree with the screen.
 * - A line that has no rate, or no value to work a percentage from, is LISTED
 *   with a dash and counted in the caveat under the total. Quietly dropping it
 *   would understate the quote without saying so.
 *
 * `options`: { days, from, to, customerName, customerEmail, reference, notes,
 *              kind: 'selection' | 'checkout' | 'reservation', unitChoice,
 *              hire: 'DRY' | 'SERVICE' | 'FREE' }
 *
 * A line that names its own `hire` is priced as that, so a quote covering
 * several bookings stays right; `options.hire` is what the rest fall back to.
 */
export async function exportRentalPdf(lines = [], assets = [], options = {}) {
  const lookup = assets instanceof Map
    ? assets
    : new Map((assets || []).map((asset) => [Number(asset.id), asset]));

  const days = Math.max(1, Number(options.days) || 1);
  const hire = hireOf(options);
  const quote = rentalOfLines(lines, lookup, pdfSettings(), days, {
    unitChoice: options.unitChoice || null,
    hire,
  });
  const rows = quote.rows.filter((row) => row.asset);

  // No lines, no document — the same rule the value sheet is built under.
  if (!rows.length) throw new Error('Nothing is selected.');

  // A loan or an internal issue costs nothing, so columns of 0,00 € would only
  // be noise. When EVERY line is uncharged (a line's own hire wins, as in
  // rentalOfLines) the sheet is a plain list of what goes out; a mix still
  // shows prices, since some of it is charged.
  const priced = !(lines || []).every((line) => isUncharged(line?.hire ? hireOf(line) : hire));
  // Numeric columns, right-aligned in head, body and foot alike — autoTable's
  // columnStyles only reach the body, which left the headings and subtotals
  // hanging left of the figures under them.
  const numeric = priced ? [3, 4, 5, 6] : [3, 4];

  const [JsPDF, logo, thumbs] = await Promise.all([
    jsPdf(),
    brandLogo(),
    loadThumbs(rows.map((row) => row.asset.photo)),
  ]);

  const doc = new JsPDF();
  const id = reportId();
  const title = 'Rental Quote';
  const grandTotal = formatTotals(quote.totals);
  const [r, g, b] = BRAND();

  decorate(doc, title, id, logo);

  // The period and who it is for. Written as a plain two-column block, like
  // the handover sheet's, rather than as prose.
  const details = [];
  if (options.customerName) details.push(['Customer', String(options.customerName)]);
  if (options.customerEmail) details.push(['Email', String(options.customerEmail)]);
  if (options.from) details.push([options.kind === 'reservation' ? 'From' : 'Out', formatDateTime(options.from)]);
  if (options.to) details.push([options.kind === 'reservation' ? 'Until' : 'Due back', formatDateTime(options.to)]);
  details.push(['Period', daysLabel(days)]);
  // What kind of job this is priced as. Said plainly — a customer reading
  // "Full service" is reading what they booked, not how it was calculated.
  details.push(['Type', HIRE_LABEL[hire] || HIRE_LABEL.DRY]);
  if (options.reference) details.push(['Reference', String(options.reference)]);
  if (options.notes) details.push(['Notes', String(options.notes)]);

  doc.autoTable({
    startY: CONTENT_TOP,
    body: details,
    theme: 'plain',
    styles: { fontSize: 9, cellPadding: 1.2 },
    columnStyles: { 0: { fontStyle: 'bold', textColor: BRAND(), cellWidth: 32 } },
    margin: { left: 14, right: 14 },
  });

  // Grouped by category, like the value sheet: a quote is read category by
  // category, and the ladder that discounts it is a category's own.
  const groups = new Map();
  for (const row of rows) {
    const key = categoryOf(row.asset);
    const group = groups.get(key) || { category: key, rows: [], totals: new Map() };
    group.rows.push(row);
    if (row.amount !== null) {
      group.totals.set(row.currency, (group.totals.get(row.currency) || 0) + row.amount);
    }
    groups.set(key, group);
  }

  const groupList = [...groups.values()].map((group) => ({
    ...group,
    sum: [...group.totals.entries()]
      .map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 }))
      .sort((a, b) => b.amount - a.amount || a.currency.localeCompare(b.currency)),
  })).sort((a, b) => (b.sum[0]?.amount || 0) - (a.sum[0]?.amount || 0)
    || a.category.localeCompare(b.category));

  let y = doc.lastAutoTable.finalY + 6;

  for (const group of groupList) {
    const drawn = group.rows.map((row) => thumbs.get(String(row.asset.photo ?? '').trim()) || null);

    doc.autoTable({
      startY: y,
      head: [['', group.category, 'ID', 'Qty', 'Days', ...(priced ? ['Per unit', 'Total'] : [])]],
      body: group.rows.map((row) => [
        '', // the thumbnail is painted over this cell by didDrawCell
        String(row.asset.name || `#${row.asset.id}`)
        + (row.via ? `  (in ${row.via.name})` : ''),
        `#${row.asset.id}`,
        String(row.qty),
        String(days),
        // What ONE of them costs for the whole period — money, never the rate
        // it was worked out from. A line whose units are priced differently
        // has no single per-unit figure, so it shows the total alone.
        ...(priced ? [
          row.unitAmount === null ? DASH : formatMoney(row.unitAmount, row.currency),
          row.amount === null ? DASH : formatMoney(row.amount, row.currency),
        ] : []),
      ]),
      foot: groupList.length > 1
        ? [[
          { content: `Subtotal · ${group.category}`, colSpan: 2 },
          '',
          String(group.rows.reduce((sum, row) => sum + row.qty, 0)),
          '',
          ...(priced ? ['', formatTotals(group.sum)] : []),
        ]]
        : [],
      styles: { fontSize: 9, cellPadding: SCHEDULE_PAD, valign: 'middle' },
      bodyStyles: { minCellHeight: SCHEDULE_ROW_HEIGHT },
      headStyles: { fillColor: BRAND(), textColor: 255 },
      footStyles: { fillColor: [232, 236, 243], textColor: BRAND(), fontStyle: 'bold' },
      showFoot: 'lastPage',
      alternateRowStyles: { fillColor: ZEBRA() },
      columnStyles: {
        0: { cellWidth: THUMB_COLUMN },
        2: { cellWidth: 16 },
        3: { cellWidth: 14 },
        4: { cellWidth: 14 },
        ...(priced ? { 5: { cellWidth: 26 }, 6: { cellWidth: 26 } } : {}),
      },
      margin: { left: 14, right: 14, top: CONTENT_TOP },
      didParseCell: (data) => {
        // The subtotal label spans the photo and name columns; leave it left.
        if (numeric.includes(data.column.index) && data.cell.colSpan === 1) {
          data.cell.styles.halign = 'right';
        }
      },
      didDrawPage: (data) => {
        if (data.pageNumber > 1) decorate(doc, title, id, logo);
      },
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 0) return;
        drawThumb(doc, data.cell, drawn[data.row.index], SCHEDULE_PAD);
      },
    });

    y = doc.lastAutoTable.finalY + 6;
    if (y > doc.internal.pageSize.getHeight() - 34) {
      doc.addPage();
      decorate(doc, title, id, logo);
      y = CONTENT_TOP;
    }
  }

  if (y > doc.internal.pageSize.getHeight() - 30) {
    doc.addPage();
    decorate(doc, title, id, logo);
    y = CONTENT_TOP;
  }

  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.4);
  doc.line(14, y, doc.internal.pageSize.getWidth() - 14, y);
  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  y += 6;

  doc.setFontSize(12);
  doc.setTextColor(r, g, b);
  doc.text(priced ? `Rental total: ${grandTotal}` : `Total: ${quote.units} unit(s)`, 14, y);
  doc.setTextColor(0, 0, 0);
  y += 5;

  doc.setFontSize(9);
  doc.text(
    `${rows.length} line(s) · ${quote.units} unit(s) · ${daysLabel(days)}`
    + ` · ${HIRE_LABEL[hire] || HIRE_LABEL.DRY}`,
    14,
    y,
  );
  y += 4;

  const caveats = [];
  if (priced && quote.unpricedCount) {
    const names = quote.unpriced.slice(0, CAVEAT_NAMES).map((row) => row.name);
    const extra = quote.unpriced.length - names.length;
    caveats.push(
      `${quote.unpricedUnits} unit(s) could not be priced and are not in this total: `
      + `${names.join(', ')}${extra > 0 ? ` +${extra} more` : ''}`,
    );
  }
  if (priced && quote.unratedCount) {
    const names = quote.unrated.slice(0, CAVEAT_NAMES).map((row) => row.name);
    const extra = quote.unrated.length - names.length;
    caveats.push(
      `${quote.unratedCount} line(s) are listed at zero: `
      + `${names.join(', ')}${extra > 0 ? ` +${extra} more` : ''}`,
    );
  }

  if (caveats.length) {
    doc.setFontSize(8);
    doc.setTextColor(110, 120, 140);
    const room = doc.internal.pageSize.getWidth() - 28;
    for (const caveat of caveats) {
      for (const line of doc.splitTextToSize(caveat, room)) {
        doc.text(line, 14, y);
        y += 3.6;
      }
    }
    doc.setTextColor(0, 0, 0);
  }

  footer(doc);
  doc.save(`${slug(appName(), 'assets')}-rental-${dateStamp(new Date())}.pdf`);
}


/**
 * The test report: one asset's inspection history, piece by piece.
 *
 * This is the document the whole feature exists for — "show me the paperwork
 * for cable 183.5". So it is built to be handed to whoever asks:
 *
 * - One block per physical piece, headed by its code, because a certificate is
 *   about one cable and not about "cables".
 * - Every record is listed, passes and failures alike. A report that showed
 *   only the passes would be worth nothing.
 * - The measured values are printed as recorded, under the row they belong to.
 * - Where a certificate is attached the report says so by name; the file
 *   itself stays in the app, behind the login.
 * - No prices: what a thing is worth has nothing to do with whether it is safe.
 */
export async function exportInspectionPdf(asset, settings = null) {
  if (!asset) throw new Error('No asset.');

  const rule = inspectionRule(settings ?? pdfSettings(), asset.category);
  const rows = inspectionRows(asset);
  // Records filed against the asset as a whole although it tracks units now —
  // older than the unit list, and still part of its documentation.
  const loose = (asset.units || []).length
    ? recordsFor(asset, null)
    : [];

  const total = rows.reduce((sum, row) => sum + row.records.length, 0) + loose.length;
  if (!total) throw new Error('Nothing has been tested yet.');

  const [JsPDF, logo] = await Promise.all([jsPdf(), brandLogo()]);

  const doc = new JsPDF();
  const id = reportId();
  const title = 'Test Report';
  const [r, g, b] = BRAND();

  decorate(doc, title, id, logo);

  const details = [
    ['Asset', `${asset.name || ''} (#${asset.id})`],
    ['Category', asset.category || DASH],
    ['Test', rule?.label || (rows.find((row) => row.latest)?.latest?.label) || 'Inspection'],
  ];
  if (asset.serial) details.push(['Serial', String(asset.serial)]);
  if (rule?.intervalMonths) details.push(['Interval', `${rule.intervalMonths} month(s)`]);
  details.push(['Status', STATE_LABEL[assetState(asset)] || '']);

  doc.autoTable({
    startY: CONTENT_TOP,
    body: details,
    theme: 'plain',
    styles: { fontSize: 9, cellPadding: 1.2 },
    columnStyles: { 0: { fontStyle: 'bold', textColor: BRAND(), cellWidth: 32 } },
    margin: { left: 14, right: 14 },
  });

  let y = doc.lastAutoTable.finalY + 6;
  const height = doc.internal.pageSize.getHeight();

  /** One piece's history as its own table, headed by the piece. */
  const block = (heading, note, records) => {
    if (!records.length) return;

    if (y > height - 40) {
      doc.addPage();
      decorate(doc, title, id, logo);
      y = CONTENT_TOP;
    }

    doc.setFontSize(10);
    doc.setTextColor(r, g, b);
    doc.text(heading, 14, y);
    if (note) {
      doc.setFontSize(8);
      doc.setTextColor(110, 120, 140);
      doc.text(note, doc.internal.pageSize.getWidth() - 14, y, { align: 'right' });
    }
    doc.setTextColor(0, 0, 0);
    y += 2;

    doc.autoTable({
      startY: y,
      head: [['Tested', 'Result', 'Next', 'By', 'Readings and notes']],
      body: records.map((record) => [
        formatDate(record.at),
        RESULT_LABEL[record.result] || record.result,
        record.nextAt ? formatDate(record.nextAt) : DASH,
        record.by || DASH,
        [
          (record.values || []).map((value) => `${value.name}: ${value.value}`).join(' · '),
          record.note || '',
          record.file ? `Certificate: ${record.fileName || record.file}` : '',
        ].filter(Boolean).join('\n') || DASH,
      ]),
      styles: { fontSize: 9, cellPadding: 1.6, valign: 'top' },
      headStyles: { fillColor: BRAND(), textColor: 255 },
      alternateRowStyles: { fillColor: ZEBRA() },
      columnStyles: {
        0: { cellWidth: 24 },
        1: { cellWidth: 18 },
        2: { cellWidth: 24 },
        3: { cellWidth: 30 },
      },
      // A failure is the line somebody is looking for, so it is red rather
      // than one row of five that happens to say "Failed".
      didParseCell: (data) => {
        if (data.section !== 'body') return;
        if (records[data.row.index]?.result === 'FAIL') {
          data.cell.styles.textColor = [176, 42, 42];
          if (data.column.index === 1) data.cell.styles.fontStyle = 'bold';
        }
      },
      margin: { left: 14, right: 14, top: CONTENT_TOP },
      didDrawPage: (data) => {
        if (data.pageNumber > 1) decorate(doc, title, id, logo);
      },
    });

    y = doc.lastAutoTable.finalY + 7;
  };

  for (const row of rows) {
    const heading = row.label ? `${row.code} — ${row.label}` : row.code;
    block(heading, STATE_LABEL[row.state] || '', row.records);

    // A piece with no record at all still belongs in the report: "never
    // tested" is the finding, and leaving it out would hide it.
    if (!row.records.length) {
      if (y > height - 24) {
        doc.addPage();
        decorate(doc, title, id, logo);
        y = CONTENT_TOP;
      }
      doc.setFontSize(10);
      doc.setTextColor(r, g, b);
      doc.text(row.label ? `${row.code} — ${row.label}` : row.code, 14, y);
      doc.setFontSize(9);
      doc.setTextColor(110, 120, 140);
      doc.text('No test on record.', 14, y + 5);
      doc.setTextColor(0, 0, 0);
      y += 11;
    }
  }

  block('Filed against the whole asset', '', loose);

  if (y > height - 26) {
    doc.addPage();
    decorate(doc, title, id, logo);
    y = CONTENT_TOP;
  }

  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.4);
  doc.line(14, y, doc.internal.pageSize.getWidth() - 14, y);
  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  y += 6;

  doc.setFontSize(9);
  doc.text(
    `${total} record(s) on ${rows.length} piece(s)`
    + (rule?.intervalMonths ? ` · ${rule.label} every ${rule.intervalMonths} month(s)` : ''),
    14,
    y,
  );
  y += 4;

  doc.setFontSize(8);
  doc.setTextColor(110, 120, 140);
  const room = doc.internal.pageSize.getWidth() - 28;
  const caveat = 'Certificates named above are held in the system and are not part of this '
    + 'printout. This report lists every record on file, passes and failures alike.';
  for (const line of doc.splitTextToSize(caveat, room)) {
    doc.text(line, 14, y);
    y += 3.6;
  }
  doc.setTextColor(0, 0, 0);

  footer(doc);
  doc.save(
    `${slug(appName(), 'assets')}-tests-${slug(asset.name, 'asset')}-${asset.id}`
    + `-${dateStamp(new Date())}.pdf`,
  );
}

// --- Booking (one checkout group, or one reservation) ----------------------

function slug(value, fallback) {
  const out = String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || fallback;
}

function dateStamp(value) {
  const date = parseDate(value) || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Booking object -> everything the document needs, with no jsPDF in sight.
 *
 * Kept pure so the shaping (rows, totals, title, filename) is testable; the
 * drawing below is a thin layer on top. A `booking` is:
 *
 *   {
 *     kind: 'checkout' | 'reservation',
 *     customerName, customerEmail,
 *     startAt,          // checked out (checkout) / start (reservation)
 *     endAt,            // due back    (checkout) / end   (reservation)
 *     status, notes, reference,
 *     items: [{ name, assetId, qty, setId, setName }],
 *     signature,        // the stored hand-over signature, or null
 *     terms,            // {version, at, url} the hand-over is given under, or null
 *   }
 */
/**
 * `booking.php?t=…&qr=1` for a booking that carries its link, else ''.
 *
 * A caller may hand the picture's URL over directly (`qrSrc`); otherwise it is
 * derived from the booking link, which is the only URL this file ever prints.
 * Nothing here builds a link out of request text — see booking.php's endpoint.
 */
function bookingQr(booking) {
  const explicit = String(booking.qrSrc || '').trim();
  if (explicit) return explicit;
  const url = String(booking.bookingUrl || '').trim();
  if (!url) return '';
  return `${url}${url.includes('?') ? '&' : '?'}qr=1`;
}

export function buildBookingDocument(booking = {}) {
  const kind = booking.kind === 'reservation' ? 'reservation' : 'checkout';
  const reservation = kind === 'reservation';
  const items = Array.isArray(booking.items) ? booking.items : [];

  // Per row: how many boxes to stroke, and what is left over above the cap.
  // Worked out here rather than in the drawing hook so it is testable and the
  // hook stays a pure translation of the model into ink.
  const ticks = [];
  const rows = items.map((item) => {
    const qty = Math.max(1, Math.floor(Number(item.qty)) || 1);
    const id = item.assetId ?? item.id;
    // A kit member says where it came from; a loose item leaves the cell empty.
    const kit = item.setName || (item.setId ? `Kit #${item.setId}` : '');
    ticks.push({ qty, boxes: Math.min(qty, TICK_CAP), extra: Math.max(0, qty - TICK_CAP) });
    return [
      // The tick column carries no text — the boxes are drawn over the cell.
      '',
      String(item.name || (id != null ? `#${id}` : '')),
      id == null || id === '' ? '' : `#${id}`,
      String(qty),
      String(kit),
    ];
  });

  const totalItems = rows.length;
  const totalUnits = rows.reduce((sum, row) => sum + Number(row[3]), 0);

  // One fixed width for the whole column so the boxes line up down the page,
  // wide enough for the busiest row rather than for every possible row.
  const maxBoxes = ticks.reduce((most, tick) => Math.max(most, tick.boxes), 1);
  const tickWidth = TICK_PAD * 2
    + maxBoxes * TICK_BOX
    + (maxBoxes - 1) * TICK_GAP
    + (ticks.some((tick) => tick.extra > 0) ? TICK_OVERFLOW : 0);

  const details = [
    ['Customer', String(booking.customerName || '').trim() || '—'],
    ['Email', String(booking.customerEmail || '').trim()],
    ['Reference', booking.reference == null ? '' : String(booking.reference)],
    [reservation ? 'Starts' : 'Checked out', formatDateTime(booking.startAt)],
    [reservation ? 'Ends' : 'Due back', formatDateTime(booking.endAt)],
    // Only when it is not plain dry hire: "Dry hire" on every sheet would be
    // noise on the overwhelming majority of them, and the empty row is dropped
    // below. A loan or internal issue is worth saying to the customer.
    ['Type', hireOf(booking) === 'DRY' ? '' : HIRE_LABEL[hireOf(booking)]],
    ['Status', String(booking.status || '').trim()],
    ['Notes', String(booking.notes || '').trim()],
  ].filter(([, value]) => value !== '');

  return {
    kind,
    title: reservation ? 'Reservation Confirmation' : 'Checkout Handover',
    // The leading blank column is the tick column; its header stays empty
    // because there is no printable glyph for a check mark in this encoding.
    head: ['', 'Item', 'ID', 'Qty', 'Kit'],
    details,
    rows,
    ticks,
    tickColumn: 0,
    tickWidth,
    totalItems,
    totalUnits,
    summary: `${totalItems} item(s) · ${totalUnits} unit(s)`,
    // Only a handover gets signed; a reservation is not a transfer of custody,
    // and an internal issue (own staff, own gear) needs neither signature nor terms.
    signature: !reservation && hireOf(booking) !== 'INTERNAL',
    // The half that is recorded rather than signed: whoever was at the counter.
    handedOverBy: String(booking.handedOverBy || '').trim(),
    // What the customer put their name to, when they have. Empty leaves the
    // rule blank, to be signed on paper.
    signedName: String(booking.signature?.name || '').trim(),
    signedAt: booking.signature?.at ? formatDateTime(booking.signature.at) : '',
    signatureFile: String(booking.signature?.file || '').trim(),
    // Refused at the counter: printed instead of an empty rule.
    declinedAt: !booking.signature && booking.signatureDeclined?.at
      ? formatDateTime(booking.signatureDeclined.at) : '',
    declinedNote: String(booking.signatureDeclined?.note || '').trim(),
    // The terms this hand-over is given under, as one sentence. Empty prints
    // nothing — no terms in force, or a signature taken without them.
    termsNote: hireOf(booking) === 'INTERNAL' ? '' : termsNoteOf(booking, reservation),
    // Where the printed QR code points, and where its picture comes from.
    // The page that is holding this booking passes its own link; the PNG is
    // that link plus `&qr=1`, which booking.php answers for this token only.
    // No link, no QR block and no width given up for it.
    qrSrc: bookingQr(booking),
    filename: `${slug(appName(), 'assets')}-${kind}-${slug(booking.customerName, 'customer')}-${dateStamp(booking.startAt)}.pdf`,
  };
}

/**
 * Strokes one row's tick boxes over its cell in the tick column.
 *
 * Vector rectangles, not text: see the TICK_* notes. `doc.rect()` with no
 * style argument strokes, which is exactly the hairline outline wanted.
 */
function tickBoxes(doc, cell, tick) {
  const [r, g, b] = BRAND();
  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.25);

  const top = cell.y + (cell.height - TICK_BOX) / 2;
  let x = cell.x + TICK_PAD;
  for (let i = 0; i < tick.boxes; i++) {
    doc.rect(x, top, TICK_BOX, TICK_BOX);
    x += TICK_BOX + TICK_GAP;
  }
  // A capped row says how many units the one box stands for, so nobody packs
  // five of a line of thirty and calls it done.
  if (tick.extra > 0) {
    doc.setFontSize(7);
    doc.setTextColor(r, g, b);
    doc.text(`+${tick.extra}`, x, top + TICK_BOX - 0.4);
  }

  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  doc.setTextColor(0, 0, 0);
}

/**
 * The QR block: the code, and the one line saying what it is for.
 *
 * Returns the y it ends at, so the item table starts below whichever is
 * taller — the details beside it or this.
 *
 * Drawn at its natural square without smoothing ('NONE'): a QR code is a grid
 * of hard edges, and letting the renderer interpolate it is how a printed code
 * stops scanning. No caption of the URL itself — it is 80 characters of hex
 * that nobody types, and the sheet has a phone pointed at it instead.
 */
function qrBlock(doc, x, y, qr) {
  try {
    doc.addImage(qr.dataUri, qr.format, x, y, QR_SIZE, QR_SIZE, undefined, 'NONE');
  } catch {
    return y;
  }
  doc.setFontSize(7);
  doc.setTextColor(100);
  doc.text('Scan for this booking', x + QR_SIZE / 2, y + QR_SIZE + 3.2, { align: 'center' });
  doc.setTextColor(0, 0, 0);
  doc.setFontSize(9);
  return y + QR_SIZE + 4;
}

/** One checkout group or one reservation, as a handover document. */
export async function exportBookingPdf(booking) {
  const model = buildBookingDocument(booking);
  const JsPDF = await jsPdf();
  const logo = await brandLogo();
  // The stored drawing, if there is one. Fetched exactly like a thumbnail —
  // uploads/ is served without auth, which is also what lets the customer's
  // own page show it back to them — and a failure just leaves the rule blank.
  const drawing = model.signatureFile ? await loadSignature(model.signatureFile) : null;
  // Both pictures at once: neither is worth a round trip of its own, and
  // either coming back null just prints the sheet without it.
  const qr = model.qrSrc ? await loadQr(model.qrSrc) : null;
  const doc = new JsPDF();
  const id = reportId();
  const height = doc.internal.pageSize.getHeight();
  const width = doc.internal.pageSize.getWidth();

  decorate(doc, model.title, id, logo);

  doc.autoTable({
    startY: CONTENT_TOP,
    body: model.details,
    theme: 'plain',
    styles: { fontSize: 9, cellPadding: 1.2 },
    columnStyles: { 0: { fontStyle: 'bold', textColor: BRAND(), cellWidth: 32 } },
    // The details give the QR its corner rather than wrapping under it: a
    // long note has to flow somewhere, and "somewhere" must not be the code.
    margin: { left: 14, right: qr ? 14 + QR_SIZE + QR_GAP : 14 },
  });

  let detailsY = doc.lastAutoTable.finalY;
  if (qr) {
    detailsY = Math.max(detailsY, qrBlock(doc, width - 14 - QR_SIZE, CONTENT_TOP - 3, qr));
  }

  doc.autoTable({
    startY: detailsY + 6,
    head: [model.head],
    body: model.rows,
    styles: { fontSize: 9, cellPadding: 1.8 },
    headStyles: { fillColor: BRAND(), textColor: 255 },
    alternateRowStyles: { fillColor: ZEBRA() },
    columnStyles: {
      [model.tickColumn]: { cellWidth: model.tickWidth },
      2: { cellWidth: 20 },
      3: { cellWidth: 16, halign: 'right' },
    },
    // A long booking spills over; those pages need the header too.
    margin: { left: 14, right: 14, top: CONTENT_TOP },
    didDrawPage: (data) => {
      if (data.pageNumber > 1) decorate(doc, model.title, id, logo);
    },
    // After the cell, so the boxes sit on top of the zebra fill.
    didDrawCell: (data) => {
      if (data.section !== 'body' || data.column.index !== model.tickColumn) return;
      const tick = model.ticks[data.row.index];
      if (tick) tickBoxes(doc, data.cell, tick);
    },
  });

  let y = doc.lastAutoTable.finalY + 7;
  doc.setFontSize(9);
  doc.text(model.summary, 14, y);
  y += 4;

  if (model.signature) {
    // Wrapped here, at the size it is drawn in, so the page break below
    // knows how tall the block really is.
    doc.setFontSize(7.5);
    const termsLines = model.termsNote ? doc.splitTextToSize(model.termsNote, width - 28) : [];
    const needed = HANDOVER_HEIGHT + termsLines.length * TERMS_LINE;
    if (y > height - (needed + 24)) {
      doc.addPage();
      decorate(doc, model.title, id, logo);
      y = CONTENT_TOP;
    }
    handover(doc, y, model, drawing, termsLines);
  }

  footer(doc);
  doc.save(model.filename);
}
