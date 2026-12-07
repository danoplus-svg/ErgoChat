// HEIC/HEIF to JPEG conversion in the main process.
// Chromium cannot decode HEIC reliably, so the picture is decoded with
// libheif-js (libheif compiled to WebAssembly, embedded in one JS file: no
// native build and no separate .wasm file to locate) and encoded with jpeg-js.
// Both are loaded on first use.
//
// The JPEG is built from decoded pixels only, so nothing of the original
// metadata (EXIF, GPS location, maker notes) is carried over. libheif applies
// the rotation and mirroring stored in the file, so the result is upright.

const { isHeic, formatSize } = require('./attachments');

const HEIC_MAX_BYTES = 25 * 1024 * 1024;   // input file
const HEIC_MAX_PIXELS = 120e6;             // decoded size guard (120 megapixels is about 480 MB of RGBA)
const JPEG_QUALITY = 85;

function fail(code, message) { return Object.assign(new Error(message), { code }); }

// Accept only ArrayBuffer or Uint8Array (Buffer included); anything else is refused.
function toBytes(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input instanceof Uint8Array) return input;
  throw fail('invalid', 'The image data could not be read.');
}

let libheif = null;
// Decode the primary image of a HEIC file to RGBA pixels.
// Resolves to { width, height, data, hasAlpha, images }.
async function decodeHeic(bytes) {
  libheif = libheif || require('libheif-js/wasm-bundle');
  await libheif.ready;
  const decoder = new libheif.HeifDecoder();
  let images = [];
  try {
    images = decoder.decode(bytes) || [];
    if (!images.length) throw fail('decode', 'No image was found in the file.');
    // Bursts, Live Photos and files with thumbnails hold several images: use the primary one.
    const image = images.find(i => { try { return !!libheif.heif_image_handle_is_primary_image(i.handle); } catch { return false; } }) || images[0];
    const width = image.get_width(), height = image.get_height();
    if (!(width > 0 && height > 0) || width * height > HEIC_MAX_PIXELS) throw fail('decode', 'The image dimensions are not supported.');
    const data = new Uint8ClampedArray(width * height * 4);
    const shown = await new Promise(resolve => image.display({ data, width, height }, resolve));
    if (!shown) throw fail('decode', 'The image could not be decoded.');
    let hasAlpha = false;
    try { hasAlpha = !!image.has_alpha_channel(); } catch {}
    return { width, height, data, hasAlpha, images: images.length };
  } finally {
    for (const i of images) { try { i.free(); } catch {} }
    try { if (decoder.decoder) libheif.heif_context_free(decoder.decoder); } catch {}
    decoder.decoder = null;
  }
}

function encodeJpeg(image, quality) {
  return require('jpeg-js').encode({ data: image.data, width: image.width, height: image.height }, quality).data;
}

// JPEG has no transparency: put transparent pixels on white.
function flattenOnWhite(data) {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 255) continue;
    data[i] = Math.round((data[i] * a + 255 * (255 - a)) / 255);
    data[i + 1] = Math.round((data[i + 1] * a + 255 * (255 - a)) / 255);
    data[i + 2] = Math.round((data[i + 2] * a + 255 * (255 - a)) / 255);
    data[i + 3] = 255;
  }
}

// input: ArrayBuffer or Uint8Array holding a HEIC/HEIF file.
// Resolves to { jpeg: Buffer, width, height, images }.
// Rejects with an Error whose .code is 'invalid', 'empty', 'too_large', 'not_heic' or 'decode'.
// opts.decode / opts.encode replace the decoder and encoder (used by tests).
async function heicToJpeg(input, opts = {}) {
  const bytes = toBytes(input);
  if (!bytes.length) throw fail('empty', 'The file is empty.');
  if (bytes.length > HEIC_MAX_BYTES) throw fail('too_large', `The file is ${formatSize(bytes.length)}. HEIC images can be up to ${formatSize(HEIC_MAX_BYTES)}.`);
  if (!isHeic(bytes)) throw fail('not_heic', 'The file is not a HEIC or HEIF image.');
  let image;
  try { image = await (opts.decode || decodeHeic)(bytes); }
  catch (e) { throw e && e.code ? e : fail('decode', 'The image could not be decoded.'); }
  try {
    if (image.hasAlpha) flattenOnWhite(image.data);
    const jpeg = (opts.encode || encodeJpeg)(image, opts.quality || JPEG_QUALITY);
    return { jpeg: Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength), width: image.width, height: image.height, images: image.images || 1 };
  } catch (e) {
    throw fail('decode', 'The image could not be written as JPEG.');
  }
}

module.exports = { heicToJpeg, decodeHeic, flattenOnWhite, HEIC_MAX_BYTES, JPEG_QUALITY };
