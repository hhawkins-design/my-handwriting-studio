import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  FileImage,
  LoaderCircle,
  Printer,
  RotateCcw,
  Shuffle,
  Trash2,
  UploadCloud,
} from 'lucide-react';

type GlyphResult = {
  char: string;
  bbox: [number, number, number, number];
  confidence: number;
  isolatable: boolean;
};

type GlyphSample = {
  id?: number;
  char: string;
  dataUrl: string;
  ratio: number;
  createdAt: number;
  backgroundVersion?: number;
};


async function resizePhoto(file: File): Promise<{ mimeType: string; data: string; width: number; height: number }> {
 const url=URL.createObjectURL(file);
 try {
  const source=new Image(); source.src=url; await source.decode();
  const scale=Math.min(1,1600/Math.max(source.naturalWidth,source.naturalHeight),Math.sqrt(2000000/(source.naturalWidth*source.naturalHeight)));
  const width=Math.max(1,Math.round(source.naturalWidth*scale)),height=Math.max(1,Math.round(source.naturalHeight*scale));
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');if(!ctx)throw new Error('Could not prepare this photo.');
  ctx.drawImage(source,0,0,width,height);
  const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('Could not resize photo.')),'image/jpeg',0.88));
  const data=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');reader.onerror=()=>reject(new Error('Could not read photo.'));reader.readAsDataURL(blob);});
  return {mimeType:'image/jpeg',data,width,height};
 } finally {URL.revokeObjectURL(url);}
}

const DB_NAME = 'my-handwriting-studio';
const DB_VERSION = 1;
const STORE_NAME = 'glyphSamples';
const PAGE_WIDTH = 900;

function openFontDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, {
          keyPath: 'id',
          autoIncrement: true,
        });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readSamples(): Promise<GlyphSample[]> {
  const database = await openFontDatabase();
  return new Promise((resolve, reject) => {
    const request = database
      .transaction(STORE_NAME, 'readonly')
      .objectStore(STORE_NAME)
      .getAll();
    request.onsuccess = () => resolve(request.result as GlyphSample[]);
    request.onerror = () => reject(request.error);
  });
}

async function writeSamples(samples: GlyphSample[]): Promise<void> {
  if (!samples.length) return;
  const database = await openFontDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    samples.forEach(sample => store.add(sample));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function updateSamples(samples: GlyphSample[]): Promise<void> {
  if (!samples.length) return;
  const database = await openFontDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    samples.forEach(sample => store.put(sample));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function cleanLegacySamples(samples: GlyphSample[]): Promise<GlyphSample[]> {
  const cleaned: GlyphSample[] = [];
  const changed: GlyphSample[] = [];

  for (const sample of samples) {
    if (sample.backgroundVersion === 2) {
      cleaned.push(sample);
      continue;
    }
    try {
      const image = new Image();
      image.src = sample.dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) {
        cleaned.push(sample);
        continue;
      }
      context.drawImage(image, 0, 0);
      const transparent = extractTransparentInk(canvas);
      const revised: GlyphSample = transparent
        ? {
            ...sample,
            dataUrl: transparent.toDataURL('image/png'),
            ratio: transparent.width / transparent.height,
            backgroundVersion: 2,
          }
        : { ...sample, backgroundVersion: 2 };
      cleaned.push(revised);
      if (revised.dataUrl !== sample.dataUrl || revised.backgroundVersion !== sample.backgroundVersion) changed.push(revised);
    } catch {
      // Leave an unreadable legacy image intact rather than losing a saved sample.
      cleaned.push(sample);
    }
  }

  await updateSamples(changed);
  return cleaned;
}

async function clearSamples(): Promise<void> {
  const database = await openFontDatabase();
  await new Promise<void>((resolve, reject) => {
    const request = database
      .transaction(STORE_NAME, 'readwrite')
      .objectStore(STORE_NAME)
      .clear();
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function extractTransparentInk(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement | null {
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  const context = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!context || width < 2 || height < 2) return null;

  const imageData = context.getImageData(0, 0, width, height);
  const pixels = imageData.data;
  const stride = width + 1;
  const sums = new Float32Array((width + 1) * (height + 1));
  const weights = new Float32Array((width + 1) * (height + 1));

  // Build an alpha-weighted local brightness map. Transparent pixels do not
  // affect the estimate, which also makes this safe to run on older PNG samples.
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowWeight = 0;
    for (let x = 0; x < width; x++) {
      const pixel = (y * width + x) * 4;
      const alpha = pixels[pixel + 3] / 255;
      const gray = pixels[pixel] * .2126 + pixels[pixel + 1] * .7152 + pixels[pixel + 2] * .0722;
      rowSum += gray * alpha;
      rowWeight += alpha;
      const index = (y + 1) * stride + x + 1;
      sums[index] = sums[y * stride + x + 1] + rowSum;
      weights[index] = weights[y * stride + x + 1] + rowWeight;
    }
  }

  // Estimate the paper from a neighborhood around each stroke. This removes
  // paper grain, shadows, and color while retaining low-contrast pencil marks.
  const radius = Math.max(4, Math.min(18, Math.round(Math.min(width, height) * .16)));
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const pixel = (y * width + x) * 4;
      const originalAlpha = pixels[pixel + 3] / 255;
      if (originalAlpha <= .02) {
        pixels[pixel + 3] = 0;
        continue;
      }
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const bottomRight = y1 * stride + x1;
      const topRight = y0 * stride + x1;
      const bottomLeft = y1 * stride + x0;
      const topLeft = y0 * stride + x0;
      const localWeight = weights[bottomRight] - weights[topRight] - weights[bottomLeft] + weights[topLeft];
      if (localWeight < 1) {
        pixels[pixel + 3] = 0;
        continue;
      }
      const localSum = sums[bottomRight] - sums[topRight] - sums[bottomLeft] + sums[topLeft];
      const localPaper = localSum / localWeight;
      const gray = pixels[pixel] * .2126 + pixels[pixel + 1] * .7152 + pixels[pixel + 2] * .0722;
      const contrast = localPaper - gray;

      // A small contrast floor suppresses paper texture. The ramp keeps
      // antialiased pencil edges soft instead of making every stroke jagged.
      const strokeOpacity = Math.max(0, Math.min(1, (contrast - 7) / 21));
      const alpha = Math.round(originalAlpha * strokeOpacity * 255);
      pixels[pixel] = Math.round(gray);
      pixels[pixel + 1] = Math.round(gray);
      pixels[pixel + 2] = Math.round(gray);
      pixels[pixel + 3] = alpha;
      if (alpha > 18) {
        const px = x;
        const py = y;
        minX = Math.min(minX, px);
        minY = Math.min(minY, py);
        maxX = Math.max(maxX, px);
        maxY = Math.max(maxY, py);
      }
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  context.putImageData(imageData, 0, 0);

  // Tight crop with a tiny transparent margin; no paper-colored rectangle
  // remains around the character.
  const pad = Math.max(1, Math.round(Math.min(width, height) * .025));
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const right = Math.min(width, maxX + pad + 1);
  const bottom = Math.min(height, maxY + pad + 1);
  const trimmed = document.createElement('canvas');
  trimmed.width = right - left;
  trimmed.height = bottom - top;
  if (trimmed.width < 2 || trimmed.height < 3) return null;
  const trimmedContext = trimmed.getContext('2d');
  if (!trimmedContext) return null;
  trimmedContext.drawImage(sourceCanvas, left, top, trimmed.width, trimmed.height, 0, 0, trimmed.width, trimmed.height);
  return trimmed;
}

function cropInk(
  source: HTMLImageElement,
  glyph: GlyphResult
): GlyphSample | null {
  const [rawX, rawY, rawWidth, rawHeight] = glyph.bbox;
  if (![rawX, rawY, rawWidth, rawHeight].every(Number.isFinite)) return null;
  if (rawWidth <= 0 || rawHeight <= 0) return null;

  const padding = 0.0045;
  const x = Math.max(0, Math.floor((rawX - padding) * source.naturalWidth));
  const y = Math.max(0, Math.floor((rawY - padding) * source.naturalHeight));
  const right = Math.min(source.naturalWidth, Math.ceil((rawX + rawWidth + padding) * source.naturalWidth));
  const bottom = Math.min(source.naturalHeight, Math.ceil((rawY + rawHeight + padding) * source.naturalHeight));
  const width = right - x;
  const height = bottom - y;
  if (width < 4 || height < 5 || width > source.naturalWidth * .5 || height > source.naturalHeight * .35) return null;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(source, x, y, width, height, 0, 0, width, height);

  const trimmed = extractTransparentInk(canvas);
  if (!trimmed) return null;
  return {
    char: glyph.char,
    dataUrl: trimmed.toDataURL('image/png'),
    ratio: trimmed.width / trimmed.height,
    createdAt: Date.now(),
    backgroundVersion: 2,
  };
}


type ReviewGlyph = GlyphSample & { reviewId: string; recognitionConfidence?: number };

type TesseractWorker = {
  setParameters: (params: Record<string, string>) => Promise<void>;
  recognize: (image: HTMLCanvasElement) => Promise<{ data: { text?: string; confidence?: number } }>;
  terminate: () => Promise<void>;
};

type TesseractApi = {
  createWorker: (
    languages: string,
    oem?: number,
    options?: { logger?: (message: { status?: string; progress?: number }) => void }
  ) => Promise<TesseractWorker>;
};

declare global {
  interface Window {
    Tesseract?: TesseractApi;
  }
}

let tesseractScriptPromise: Promise<TesseractApi> | null = null;

function loadTesseract(): Promise<TesseractApi> {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractScriptPromise) {
    tesseractScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
      script.async = true;
      script.onload = () => {
        if (window.Tesseract) resolve(window.Tesseract);
        else reject(new Error('The recognition engine loaded, but its browser API was unavailable.'));
      };
      script.onerror = () => {
        tesseractScriptPromise = null;
        reject(new Error('The recognition engine could not be downloaded. Check your internet connection and try again.'));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractScriptPromise;
}

async function createOcrCanvas(dataUrl: string): Promise<HTMLCanvasElement> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const scale = Math.max(2.5, Math.min(5, 150 / image.naturalHeight));
  const padding = 24;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(80, Math.round(image.naturalWidth * scale + padding * 2));
  canvas.height = Math.max(100, Math.round(image.naturalHeight * scale + padding * 2));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Your browser could not prepare a letter for recognition.');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  context.drawImage(image, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight);
  return canvas;
}

function detectGlyphBoxes(source: HTMLImageElement): GlyphResult[] {
  const w = source.naturalWidth, h = source.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Your browser could not analyze this image.');
  ctx.drawImage(source, 0, 0);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    gray[p] = Math.round(rgba[i] * .2126 + rgba[i + 1] * .7152 + rgba[i + 2] * .0722);
  }

  // Use local contrast rather than one global brightness threshold. A photo can
  // contain a white desk around a gray sheet of paper; a global percentile then
  // mistakes the entire sheet for ink. Local contrast finds pencil strokes
  // relative to the paper immediately around each pixel.
  const stride = w + 1;
  const integral = new Float32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + rowSum;
    }
  }
  const radius = Math.max(8, Math.round(Math.min(w, h) * .018));
  const ink = new Uint8Array(w * h);
  const columnInk = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(h, y + radius + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius), x1 = Math.min(w, x + radius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = integral[y1 * stride + x1] - integral[y0 * stride + x1]
        - integral[y1 * stride + x0] + integral[y0 * stride + x0];
      const localPaper = sum / area;
      const index = y * w + x;
      if (localPaper - gray[index] >= 13) {
        ink[index] = 1;
        columnInk[x]++;
      }
    }
  }

  // Ignore persistent vertical edges such as the dark table visible beside
  // the sheet. They are not handwriting and otherwise join every text row.
  const usableColumn = new Uint8Array(w);
  let usableColumns = 0;
  for (let x = 0; x < w; x++) {
    if (columnInk[x] < h * .45) {
      usableColumn[x] = 1;
      usableColumns++;
    }
  }
  if (!usableColumns) return [];

  const rows = new Uint32Array(h);
  for (let y = 0; y < h; y++) {
    let count = 0;
    for (let x = 0; x < w; x++) if (usableColumn[x] && ink[y * w + x]) count++;
    // Ignore long horizontal page edges and shadows.
    if (count < usableColumns * .45) rows[y] = count;
  }

  const lines: Array<[number, number]> = [];
  let start = -1, last = -1;
  for (let y = 0; y < h; y++) {
    if (rows[y] >= Math.max(8, Math.floor(usableColumns * .005))) {
      if (start < 0) start = y;
      last = y;
    } else if (start >= 0 && y - last > Math.max(3, Math.round(h * .002))) {
      if (last - start >= 18) lines.push([start, last + 1]);
      start = -1;
    }
  }
  if (start >= 0 && last - start >= 18) lines.push([start, last + 1]);

  const result: GlyphResult[] = [];
  for (const [top, bottom] of lines) {
    const lineH = bottom - top;
    const cols = new Uint32Array(w);
    for (let x = 0; x < w; x++) {
      if (!usableColumn[x]) continue;
      for (let y = top; y < bottom; y++) if (ink[y * w + x]) cols[x]++;
    }
    const active = Math.max(1, Math.floor(lineH * .012));
    const spans: Array<[number, number]> = [];
    let left = -1, right = -1;
    for (let x = 0; x < w; x++) {
      if (usableColumn[x] && cols[x] >= active) {
        if (left < 0) left = x;
        right = x;
      } else if (left >= 0 && x - right > Math.max(2, Math.round(lineH * .025))) {
        if (right - left >= 2) spans.push([left, right + 1]);
        left = -1;
      }
    }
    if (left >= 0 && right - left >= 2) spans.push([left, right + 1]);

    for (const [x1, x2] of spans) {
      const pending: Array<[number, number]> = [[x1, x2]];
      while (pending.length) {
        const [a0, b0] = pending.pop()!;
        const spanWidth = b0 - a0;
        if (spanWidth > lineH * 1.25) {
          const minCut = a0 + Math.max(3, Math.floor(lineH * .28));
          const maxCut = Math.min(b0 - 3, a0 + Math.floor(lineH * .92));
          let cut = -1, lowest = Infinity;
          for (let x = minCut; x <= maxCut; x++) {
            if (cols[x] < lowest) { lowest = cols[x]; cut = x; }
          }
          if (cut > minCut && cut < maxCut) {
            if (lowest >= lineH * .24) {
              const fallback = Math.min(b0 - 3, a0 + Math.max(4, Math.round(lineH * .78)));
              if (fallback > a0 + 2 && fallback < b0 - 2) cut = fallback;
            }
            pending.push([a0, cut], [cut + 1, b0]);
            continue;
          }
        }
        const padX = Math.max(2, Math.round(lineH * .035));
        const padY = Math.max(2, Math.round(lineH * .06));
        const a = Math.max(0, a0 - padX), b = Math.min(w, b0 + padX);
        const c = Math.max(0, top - padY), d = Math.min(h, bottom + padY);
        if (b - a >= 4 && d - c >= 5) result.push({
          char: '?', bbox: [a / w, c / h, (b - a) / w, (d - c) / h],
          confidence: .5, isolatable: true
        });
      }
    }
  }
  return result.slice(0, 160);
}

const imageCache = new Map<string, Promise<HTMLImageElement>>();

function loadGlyphImage(sample: GlyphSample): Promise<HTMLImageElement> {
  const existing = imageCache.get(sample.dataUrl);
  if (existing) return existing;
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error('A saved handwriting sample could not be loaded.'));
    img.src = sample.dataUrl;
  });
  imageCache.set(sample.dataUrl, promise);
  return promise;
}

function stableChoiceIndex(
  char: string,
  index: number,
  count: number,
  shuffleSeed: number
): number {
  const code = char.codePointAt(0) || 0;
  return Math.abs((code * 37 + index * 17 + shuffleSeed * 101) % count);
}

async function paintHandwriting(
  canvas: HTMLCanvasElement,
  text: string,
  fontSize: number,
  lineSpacing: number,
  samples: GlyphSample[],
  shuffleSeed: number
): Promise<void> {
  const groups = new Map<string, GlyphSample[]>();
  samples.forEach(sample => {
    const list = groups.get(sample.char) || [];
    list.push(sample);
    groups.set(sample.char, list);
  });

  const images = new Map<GlyphSample, HTMLImageElement>();
  await Promise.all(
    samples.map(async sample => {
      try {
        images.set(sample, await loadGlyphImage(sample));
      } catch {
        // A single damaged sample should not prevent the rest of the page from rendering.
      }
    })
  );

  // Recolor only the rendered copies of saved glyphs to solid black.
  // The original saved samples remain unchanged in the user's library.
  const blackImages = new Map<GlyphSample, HTMLCanvasElement>();
  for (const sample of samples) {
    const sourceImage = images.get(sample);
    if (!sourceImage) continue;
    const blackCanvas = document.createElement('canvas');
    blackCanvas.width = sourceImage.naturalWidth;
    blackCanvas.height = sourceImage.naturalHeight;
    const blackContext = blackCanvas.getContext('2d');
    if (!blackContext) continue;
    blackContext.drawImage(sourceImage, 0, 0);
    // Force every visible stroke pixel to pure black while preserving its
    // original alpha channel, so antialiased edges and transparency remain.
    const pixels = blackContext.getImageData(0, 0, blackCanvas.width, blackCanvas.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      if (pixels.data[i + 3] > 0) {
        pixels.data[i] = 0;
        pixels.data[i + 1] = 0;
        pixels.data[i + 2] = 0;
      }
    }
    blackContext.putImageData(pixels, 0, 0);
    blackImages.set(sample, blackCanvas);
  }

  const margin = 58;
  const maxWidth = PAGE_WIDTH - margin * 2;
  const lineHeight = fontSize * lineSpacing;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.font =
    fontSize + 'px "Bradley Hand", "Segoe Print", "Comic Sans MS", cursive';

  type Placement = {
    char: string;
    image?: HTMLCanvasElement;
    x: number;
    baseline: number;
    width: number;
    height: number;
    baselineOffset: number;
    index: number;
  };

  const placements: Placement[] = [];
  let x = margin;
  let baseline = margin + fontSize;
  let characterIndex = 0;

  const getCharacter = (char: string) => {
    const list = groups.get(char);
    const sample =
      list && list.length
        ? list[
            stableChoiceIndex(char, characterIndex, list.length, shuffleSeed)
          ]
        : undefined;
    const imageForChar = sample ? blackImages.get(sample) : undefined;

    // Capitals and lowercase ascenders reach the cap height. Ordinary
    // lowercase letters use a smaller x-height; descenders extend below baseline.
    const isUppercase = char !== char.toLowerCase() && char === char.toUpperCase();
    const isAscender = 'bdfhklt'.includes(char);
    const isDescender = 'gjpqy'.includes(char);
    const xHeight = fontSize * 0.64;
    const height = isUppercase
      ? fontSize
      : isAscender || isDescender
        ? fontSize * 0.84
        : xHeight;
    const baselineOffset = isDescender ? xHeight : height;
    const ratio = sample
      ? sample.ratio
      : Math.max(0.25, Math.min(1.1, ctx.measureText(char).width / fontSize));
    const width = Math.max(
      fontSize * 0.22,
      Math.min(fontSize * 1.22, height * ratio)
    );

    characterIndex += 1;
    return { image: imageForChar, width, height, baselineOffset };
  };

  const placeWord = (word: string) => {
    const chars = Array.from(word).map(char => ({
      char,
      ...getCharacter(char),
    }));
    // Tight but positive spacing: the isolated samples should read as a word
    // without touching neighboring strokes.
    const letterGap = Math.max(0.25, fontSize * 0.004);
    const wordWidth = chars.reduce(
      (total, item) => total + item.width + letterGap,
      0
    );

    // Move the entire word to the next line before placing any of its letters.
    if (x > margin && x + wordWidth - letterGap > margin + maxWidth) {
      x = margin;
      baseline += lineHeight;
    }

    // A single unusually long word may exceed the page width; only then wrap
    // within that word so no character is clipped off the printable page.
    chars.forEach(item => {
      if (x > margin && x + item.width > margin + maxWidth) {
        x = margin;
        baseline += lineHeight;
      }
      placements.push({
        char: item.char,
        image: item.image,
        x,
        baseline,
        width: item.width,
        height: item.height,
        baselineOffset: item.baselineOffset,
        index: characterIndex++,
      });
      x += item.width + letterGap;
    });
  };

  // Split into words and whitespace so ordinary words never break across lines.
  const tokens = text.replace(/\r/g, '').split(/(\n|\s+)/);
  for (const token of tokens) {
    if (!token) continue;
    if (token.includes('\n')) {
      const breaks = token.length;
      x = margin;
      baseline += lineHeight * breaks;
    } else if (/^\s+$/.test(token)) {
      const spaces = Array.from(token).reduce(
        (total, char) => total + (char === '\t' ? fontSize * 1.1 : fontSize * 0.48),
        0
      );
      if (x > margin && x + spaces > margin + maxWidth) {
        x = margin;
        baseline += lineHeight;
      } else {
        x += spaces;
      }
    } else {
      placeWord(token);
    }
  }

  const pageHeight = Math.max(480, baseline + margin + fontSize * 0.25);
  canvas.width = PAGE_WIDTH;
  canvas.height = pageHeight;
  const draw = canvas.getContext('2d');
  if (!draw) return;
  draw.fillStyle = '#ffffff';
  draw.fillRect(0, 0, PAGE_WIDTH, pageHeight);
  draw.fillStyle = '#111111';
  draw.textBaseline = 'alphabetic';
  draw.font =
    fontSize + 'px "Bradley Hand", "Segoe Print", "Comic Sans MS", cursive';
  draw.imageSmoothingEnabled = true;
  draw.imageSmoothingQuality = 'high';

  placements.forEach(item => {
    // Place every glyph on the exact same baseline. No per-letter rotation
    // or vertical jitter: this keeps the writing line clean and level.
    draw.save();
    draw.translate(
      item.x + item.width / 2,
      item.baseline
    );
    if (item.image) {
      draw.drawImage(
        item.image,
        -item.width / 2,
        -item.baselineOffset,
        item.width,
        item.height
      );
    } else {
      draw.fillText(item.char, -item.width / 2, 0);
    }
    draw.restore();
  });
}

function App() {
  const [samples, setSamples] = useState<GlyphSample[]>([]);
  const [draft, setDraft] = useState(
    'The quick brown fox jumps over the lazy dog.'
  );
  const [fontSize, setFontSize] = useState(42);
  const [lineSpacing] = useState(1.48);
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [previewUrl, setPreviewUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [transcription, setTranscription] = useState('');
  const [lastScanCount, setLastScanCount] = useState(0);
  const [scanConfidence, setScanConfidence] = useState<number | null>(null);
  const [reviewGlyphs, setReviewGlyphs] = useState<ReviewGlyph[]>([]);
  const [retryAt, setRetryAt] = useState(0);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastFileRef = useRef<File | null>(null);

  useEffect(() => {
    readSamples()
      .then(async stored => {
        const migrated = await cleanLegacySamples(stored);
        setSamples(migrated);
        const changedCount = migrated.filter(item => item.backgroundVersion === 2).length - stored.filter(item => item.backgroundVersion === 2).length;
        if (changedCount > 0) setStatus('Removed paper backgrounds from ' + changedCount + ' existing samples.');
      })
      .catch(() => {
        setErrorMessage(
          'Your browser could not open its local handwriting library. Try refreshing the page.'
        );
      });
  }, []);

  useEffect(() => {
    if (!retryAt) {
      setRetrySeconds(0);
      return;
    }
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setRetrySeconds(remaining);
      if (remaining === 0) setRetryAt(0);
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  const counts = useMemo(() => {
    const result = new Map<string, number>();
    samples.forEach(sample =>
      result.set(sample.char, (result.get(sample.char) || 0) + 1)
    );
    return result;
  }, [samples]);

  const missingCharacters = useMemo(() => {
    const missing = new Set<string>();
    Array.from(new Set(Array.from(draft))).forEach(char => {
      if (char !== ' ' && char !== '\n' && !counts.has(char)) missing.add(char);
    });
    return Array.from(missing);
  }, [draft, counts]);

  useEffect(() => {
    let cancelled = false;
    const render = async () => {
      if (!canvasRef.current) return;
      try {
        await paintHandwriting(
          canvasRef.current,
          draft,
          fontSize,
          lineSpacing,
          samples,
          shuffleSeed
        );
      } catch {
        if (!cancelled)
          setErrorMessage(
            'The print preview could not render. Try refreshing the page.'
          );      }
    };
    render();
    return () => {
      cancelled = true;
    };
  }, [draft, fontSize, lineSpacing, samples, shuffleSeed]);


  const analyzePhoto = useCallback(async (file: File) => {
    setBusy(true);
    setErrorMessage('');
    setStatus('Preparing your photo…');
    setTranscription('');
    setReviewGlyphs([]);
    lastFileRef.current = file;
    try {
      const prepared = await resizePhoto(file);
      const dataUrl = 'data:' + prepared.mimeType + ';base64,' + prepared.data;
      setPreviewUrl(dataUrl);
      setStatus('Finding handwriting lines and possible letter regions on this device…');
      const source = new Image();
      source.src = dataUrl;
      await source.decode();
      const boxes = detectGlyphBoxes(source);
      const candidates: ReviewGlyph[] = [];
      for (const box of boxes) {
        const sample = cropInk(source, box);
        if (sample) candidates.push({ ...sample, char: '', reviewId: crypto.randomUUID() });
      }
      if (!candidates.length) {
        setStatus('');
        setErrorMessage('I could not find clear handwriting regions. Try a brighter, straight-on photo with darker writing and space between lines.');
        return;
      }
      setReviewGlyphs(candidates);
      setLastScanCount(candidates.length);
      setTranscription('Processed locally. Check each detected region and enter the character it represents before saving.');
      setScanConfidence(null);
      setStatus('Found ' + candidates.length + ' possible regions. Review the labels below.');
    } catch (err) {
      setStatus('');
      setErrorMessage(err instanceof Error ? err.message : 'The photo could not be processed in this browser.');
    } finally {
      setBusy(false);
    }
  }, []);

  const updateReviewGlyph = (reviewId: string, char: string) => {
    setReviewGlyphs(current => current.map(item => item.reviewId === reviewId ? { ...item, char, recognitionConfidence: undefined } : item));
  };

  const autoLabelReviewGlyphs = async () => {
    if (!reviewGlyphs.length || busy) return;
    setBusy(true);
    setErrorMessage('');
    setStatus('Loading on-device letter recognition…');
    let worker: TesseractWorker | null = null;
    try {
      const tesseract = await loadTesseract();
      worker = await tesseract.createWorker('eng', 1, {
        logger: message => {
          if (message.status === 'loading language traineddata' && typeof message.progress === 'number') {
            setStatus('Loading English recognition model… ' + Math.round(message.progress * 100) + '%');
          }
        },
      });
      await worker.setParameters({
        tessedit_pageseg_mode: '10',
        tessedit_char_whitelist: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
        user_defined_dpi: '300',
      });

      let confidentCount = 0;
      const recognized: ReviewGlyph[] = [];
      for (let index = 0; index < reviewGlyphs.length; index += 1) {
        setStatus('Recognizing letter ' + (index + 1) + ' of ' + reviewGlyphs.length + '…');
        const item = reviewGlyphs[index];
        const ocrCanvas = await createOcrCanvas(item.dataUrl);
        const { data } = await worker.recognize(ocrCanvas);
        const letters = String(data.text || '').match(/[A-Za-z]/g) || [];
        const confidence = typeof data.confidence === 'number' ? data.confidence : 0;
        const guess = confidence >= 55 && letters.length ? letters[0] : '';
        if (guess) confidentCount += 1;
        recognized.push({
          ...item,
          char: guess || item.char,
          recognitionConfidence: confidence,
        });
      }
      setReviewGlyphs(recognized);
      setStatus('Recognition suggested ' + confidentCount + ' of ' + reviewGlyphs.length + ' labels. Check the guesses before saving.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Automatic recognition could not finish. Your detected samples are still available to label manually.');
      setStatus('');
    } finally {
      if (worker) {
        try { await worker.terminate(); } catch { /* Ignore cleanup errors. */ }
      }
      setBusy(false);
    }
  };

  const removeReviewGlyph = (reviewId: string) => {
    setReviewGlyphs(current => current.filter(item => item.reviewId !== reviewId));
  };

  const saveReviewedGlyphs = async () => {
    const approved = reviewGlyphs
      .filter(item => Array.from(item.char.trim()).length === 1)
      .map(({ reviewId, ...sample }) => ({ ...sample, char: sample.char.trim() }));
    if (!approved.length) {
      setErrorMessage('Enter one character for at least one sample before saving.');
      return;
    }
    try {
      await writeSamples(approved);
      setSamples(await readSamples());
      setLastScanCount(approved.length);
      setReviewGlyphs([]);
      setStatus(approved.length + ' handwriting samples saved in this browser.');
      setErrorMessage('');
    } catch {
      setErrorMessage('The samples could not be saved in this browser. Try again.');
    }
  };

  const handleFile = (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setErrorMessage('Choose a photo or image file.');
      return;
    }
    analyzePhoto(file);
  };

  const handleClear = async () => {
    if (!window.confirm('Clear all handwriting samples saved in this browser?'))
      return;
    try {
      await clearSamples();
      setSamples([]);
      setReviewGlyphs([]);
      setTranscription('');
      setLastScanCount(0);
      setScanConfidence(null);
      setStatus('Your handwriting library has been cleared.');
      setErrorMessage('');
    } catch {
      setErrorMessage('The handwriting library could not be cleared.');
    }
  };

  const characterCount = counts.size;

  return (
    <main className="studio-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">h.</div>
          <div>
            <div className="brand-name">My Handwriting Studio</div>
            <div className="brand-caption">YOUR WRITING, DIGITIZED</div>
          </div>
        </div>
        <div className="topbar-right">
          <span className="ink-dot" />
          <span>Personal handwriting</span>
        </div>
      </header>

      <section className="intro">
        <div>
          <div className="eyebrow">A FONT MADE FROM YOUR OWN HAND</div>
          <h1>
            Write it once.
            <br />
            <em>Type it forever.</em>
          </h1>
          <p>
            Upload a photo of your handwriting. Your browser finds possible letter regions, then you label the ones you want to save.
          </p>
        </div>
        <div className="intro-note">
          <span className="note-rule" />
          <span>
            One photo in.
            <br />
            Review, label, save.
          </span>
        </div>
      </section>

      <section className="workspace">
        <aside className="side-column">
          <div className="section-heading">
            <span className="step-number">01</span>
            <div>
              <h2>Your handwriting</h2>
              <p>Upload a page you have written naturally.</p>
            </div>
          </div>

          <div
            className={'upload-card' + (previewUrl ? ' has-photo' : '')}
            onDragOver={event => event.preventDefault()}
            onDrop={event => {
              event.preventDefault();              handleFile(event.dataTransfer.files[0]);
            }}
          >
            {previewUrl ? (
              <img
                className="photo-preview"
                src={previewUrl}
                alt="Uploaded handwriting page"
              />
            ) : (
              <div className="upload-empty">
                <div className="upload-icon">
                  <UploadCloud size={25} strokeWidth={1.7} />
                </div>
                <strong>Drop your handwriting photo here</strong>
                <span>or choose a photo from your device</span>
              </div>
            )}
            <input
              ref={fileInputRef}
              className="file-input"
              type="file"
              accept="image/*"
              onChange={event => handleFile(event.target.files?.[0])}
            />
            <button
              className="upload-button"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy}
            >
              <Camera size={16} />
              {previewUrl ? 'Choose another photo' : 'Upload one photo'}
            </button>
          </div>

          {busy && (
            <div className="status-row">
              <LoaderCircle className="spin" size={17} />
              <span>{status}</span>
            </div>
          )}
          {!busy && status && (
            <div className="status-row success-row">
              <Check size={17} />
              <span>{status}</span>
            </div>
          )}
          {errorMessage && (
            <div className="error-box">
              <span>{errorMessage}</span>
              {lastFileRef.current && !busy && (
                <button
                  className="retry-button"
                  onClick={() => analyzePhoto(lastFileRef.current as File)}
                  disabled={retrySeconds > 0}
                >
                  <RotateCcw size={14} /> {retrySeconds > 0 ? 'Try again in ' + retrySeconds + 's' : 'Try again'}
                </button>
              )}
            </div>
          )}

          {transcription && (
            <div className="readback-card">
              <div className="readback-top">
                <span>LOCAL PHOTO PROCESSING</span>
                {scanConfidence !== null && (
                  <span>{Math.round(scanConfidence * 100)}% confidence</span>
                )}
              </div>
              <p>{transcription}</p>
              <div className="scan-result">
                <strong>{lastScanCount}</strong> {reviewGlyphs.length > 0 ? 'possible regions found' : 'samples saved'}
              </div>
            </div>
          )}


          {reviewGlyphs.length > 0 && (
            <div className="review-card">
              <div className="eyebrow">REVIEW DETECTED REGIONS</div>
              <h3>{reviewGlyphs.length} possible letter regions</h3>
              <p className="review-help">Automatic recognition will try to identify each isolated character. It fills in confident guesses and leaves uncertain ones for you to check.</p>
              <div className="recognition-actions">
                <button className="upload-button" type="button" onClick={autoLabelReviewGlyphs} disabled={busy}>
                  {busy ? 'Recognizing letters…' : 'Auto-label letters'}
                </button>
                <span>Only confident guesses are filled in. Please check them before saving.</span>
              </div>
              <div className="review-grid">
                {reviewGlyphs.map((item, index) => (
                  <div className="review-item" key={item.reviewId}>
                    <img src={item.dataUrl} alt={'Detected region ' + (index + 1)} />
                    <input aria-label={'Character for sample ' + (index + 1)} value={item.char} maxLength={2} placeholder="a" disabled={busy} onChange={event => updateReviewGlyph(item.reviewId, event.target.value.slice(-1))} />
                    {item.recognitionConfidence !== undefined && <small className="recognition-confidence">{item.char && item.recognitionConfidence >= 55 ? Math.round(item.recognitionConfidence) + '% guess' : 'check letter'}</small>}
                    <button type="button" aria-label="Remove region" onClick={() => removeReviewGlyph(item.reviewId)}>×</button>
                  </div>
                ))}
              </div>
              <div className="review-actions">
                <span>{reviewGlyphs.filter(item => Array.from(item.char.trim()).length === 1).length} labeled</span>
                <button className="upload-button" onClick={saveReviewedGlyphs} disabled={busy}>Save labeled samples</button>
              </div>
            </div>
          )}

          <div className="library-card">
            <div className="library-title">
              <div>
                <span className="eyebrow">YOUR LETTER LIBRARY</span>
                <h3>{samples.length} samples saved</h3>
              </div>
              <div className="library-glyph">{characterCount}</div>
            </div>
            <p>
              {characterCount
                ? 'Different characters represented in your writing.'
                : 'Your approved letter samples will appear here after you review a photo.'}
            </p>
            {characterCount > 0 && (
              <div className="character-cloud">
                {Array.from(counts.entries())
                  .sort((a, b) => a[0].localeCompare(b[0]))
                  .slice(0, 48)
                  .map(([char, count]) => (
                    <span
                      className="character-chip"
                      key={char}
                      title={count + ' sample(s)'}
                    >
                      {char}
                      <small>{count}</small>
                    </span>
                  ))}
              </div>
            )}
            {samples.length > 0 && (
              <button
                className="text-button danger-button"
                onClick={handleClear}
              >
                <Trash2 size={14} /> Clear saved samples
              </button>
            )}
          </div>

          <p className="privacy-note">
            <FileImage size={14} /> Your photo and letter samples stay in this browser. The first automatic-recognition run downloads its English model; the photo itself is processed locally.
          </p>
        </aside>

        <section className="editor-column">
          <div className="editor-heading">
            <div className="section-heading">
              <span className="step-number">02</span>
              <div>
                <h2>Type &amp; print</h2>
                <p>Your preview updates as you type.</p>
              </div>
            </div>
            <button className="print-button" onClick={() => window.print()}>
              <Printer size={16} /> Print
            </button>
          </div>

          <div className="writing-box">
            <label htmlFor="writing-input">YOUR TEXT</label>
            <textarea
              id="writing-input"
              value={draft}
              onChange={event => setDraft(event.target.value)}
              placeholder="Start typing in your handwriting…"
              spellCheck={false}
            />
            <div className="writing-tools">
              <label className="size-control">
                <span>LETTER SIZE</span>
                <input
                  type="range"
                  min="1"
                  max="100"
                  value={fontSize}
                  onChange={event => setFontSize(Number(event.target.value))}
                />
                <b>{fontSize}</b>
              </label>
              <button
                className="shuffle-button"
                onClick={() => setShuffleSeed(value => value + 1)}
              >
                <Shuffle size={15} /> Mix letter options
              </button>
            </div>
          </div>

          <div className="preview-heading">
            <span>PRINT PREVIEW</span>
            <span className="paper-label">
              LETTER · WHITE PAPER · BLACK INK
            </span>
          </div>
          <div className="paper-preview">
            <canvas ref={canvasRef} aria-label="Handwriting print preview" />
          </div>
          {missingCharacters.length > 0 && samples.length > 0 && (
            <div className="fallback-note">
              <span className="fallback-mark">i</span>
              <span>
                {missingCharacters.length} character types in this text were not
                found in the photo, so those use a simple handwritten fallback.
                Writing another sample page with those characters will improve
                the match.
              </span>
            </div>
          )}
        </section>
      </section>

      <footer className="footer">
        <span>MY HANDWRITING STUDIO</span>
        <span>Made from your actual pen strokes · No boxes · No markers</span>
      </footer>
    </main>
  );
}

export default App;
