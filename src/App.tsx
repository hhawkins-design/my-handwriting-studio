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

type HandwritingLine = {
  text: string;
  glyphs: GlyphResult[];
};

type ScanResult = {
  transcription: string;
  overall_confidence: number;
  lines: HandwritingLine[];
};

type GlyphSample = {
  id?: number;
  char: string;
  dataUrl: string;
  ratio: number;
  createdAt: number;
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
const HANDWRITING_API_URL =
  (import.meta as ImportMeta & { env?: { VITE_HANDWRITING_API_URL?: string } }).env?.VITE_HANDWRITING_API_URL ||
  '';

const MAX_GLYPHS_PER_SCAN = 450;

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

function otsuThreshold(data: Uint8ClampedArray): number {
  const histogram = new Array<number>(256).fill(0);
  const pixels = data.length / 4;
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(
      data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722
    );
    histogram[gray] += 1;
    total += gray;
  }
  let backgroundWeight = 0;
  let backgroundSum = 0;
  let bestVariance = -1;
  let threshold = 150;
  for (let i = 0; i < 256; i += 1) {
    backgroundWeight += histogram[i];
    if (backgroundWeight === 0) continue;
    const foregroundWeight = pixels - backgroundWeight;
    if (foregroundWeight === 0) break;
    backgroundSum += i * histogram[i];
    const backgroundMean = backgroundSum / backgroundWeight;
    const foregroundMean = (total - backgroundSum) / foregroundWeight;
    const variance =
      backgroundWeight *
      foregroundWeight *
      (backgroundMean - foregroundMean) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = i;
    }
  }
  return Math.max(85, Math.min(205, threshold));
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
  const right = Math.min(
    source.naturalWidth,
    Math.ceil((rawX + rawWidth + padding) * source.naturalWidth)
  );
  const bottom = Math.min(
    source.naturalHeight,
    Math.ceil((rawY + rawHeight + padding) * source.naturalHeight)
  );
  const width = right - x;
  const height = bottom - y;
  if (
    width < 4 ||
    height < 5 ||
    width > source.naturalWidth * 0.5 ||
    height > source.naturalHeight * 0.35
  )
    return null;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, x, y, width, height, 0, 0, width, height);

  const imageData = context.getImageData(0, 0, width, height);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < imageData.data.length; i += 4) {
    const gray = Math.round(
      imageData.data[i] * 0.2126 +
      imageData.data[i + 1] * 0.7152 +
      imageData.data[i + 2] * 0.0722
    );
    histogram[gray] += 1;
  }

  let percentileCount = 0;
  let paperLevel = 235;
  const targetCount = Math.floor(width * height * 0.8);
  for (let level = 0; level < 256; level += 1) {
    percentileCount += histogram[level];
    if (percentileCount >= targetCount) {
      paperLevel = level;
      break;
    }
  }

  // Use both Otsu and the light paper tone to avoid carrying page texture into the glyph.
  const threshold = otsuThreshold(imageData.data);
  const inkThreshold = Math.max(
    105,
    Math.min(184, Math.min(threshold + 10, paperLevel - 48))
  );
  for (let i = 0; i < imageData.data.length; i += 4) {
    const gray =
      imageData.data[i] * 0.2126 +
      imageData.data[i + 1] * 0.7152 +
      imageData.data[i + 2] * 0.0722;
    // Keep strong pen pixels solid black while preserving lighter antialiased
    // edges so thin parts of handwritten strokes are not erased.
    const softEdge = 24;
    const alpha =
      gray <= inkThreshold
        ? 255
        : gray < inkThreshold + softEdge
          ? Math.round((1 - (gray - inkThreshold) / softEdge) * 255)
          : 0;
    imageData.data[i] = 0;
    imageData.data[i + 1] = 0;
    imageData.data[i + 2] = 0;
    imageData.data[i + 3] = alpha;
  }

  // Remove tiny isolated specks while preserving detached dots and punctuation.
  const pixelCount = width * height;
  const visited = new Uint8Array(pixelCount);
  const minComponentPixels = Math.max(2, Math.round(height * 0.025));
  for (let seed = 0; seed < pixelCount; seed += 1) {
    if (visited[seed] || imageData.data[seed * 4 + 3] <= 32) continue;

    const stack = [seed];
    const component: number[] = [];
    visited[seed] = 1;
    while (stack.length) {
      const pixel = stack.pop() as number;
      component.push(pixel);
      const px = pixel % width;

      const addNeighbor = (neighbor: number) => {
        if (
          neighbor >= 0 &&
          neighbor < pixelCount &&
          !visited[neighbor] &&
          imageData.data[neighbor * 4 + 3] > 32
        ) {
          visited[neighbor] = 1;
          stack.push(neighbor);
        }
      };

      if (px > 0) addNeighbor(pixel - 1);
      if (px < width - 1) addNeighbor(pixel + 1);
      if (pixel >= width) addNeighbor(pixel - width);
      if (pixel + width < pixelCount) addNeighbor(pixel + width);
    }

    if (component.length < minComponentPixels) {
      component.forEach(pixel => {
        imageData.data[pixel * 4 + 3] = 0;
      });
    }
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0; i < imageData.data.length; i += 4) {
    if (imageData.data[i + 3] <= 32) continue;
    const pixel = i / 4;
    const px = pixel % width;
    const py = Math.floor(pixel / width);
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }

  if (maxX < 0 || maxY < 0) return null;
  context.putImageData(imageData, 0, 0);
  const pad = 2;
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const trimmedWidth = Math.min(width - left, maxX - minX + pad * 2 + 1);
  const trimmedHeight = Math.min(height - top, maxY - minY + pad * 2 + 1);
  if (trimmedWidth < 2 || trimmedHeight < 3) return null;

  const trimmed = document.createElement('canvas');
  trimmed.width = trimmedWidth;
  trimmed.height = trimmedHeight;
  const trimmedContext = trimmed.getContext('2d');
  if (!trimmedContext) return null;
  trimmedContext.drawImage(
    canvas,
    left,
    top,
    trimmedWidth,
    trimmedHeight,
    0,
    0,
    trimmedWidth,
    trimmedHeight
  );

  return {
    char: glyph.char,
    dataUrl: trimmed.toDataURL('image/png'),
    ratio: trimmedWidth / trimmedHeight,
    createdAt: Date.now(),
  };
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

  const margin = 58;
  const maxWidth = PAGE_WIDTH - margin * 2;
  const lineHeight = fontSize * lineSpacing;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.font =
    fontSize + 'px "Bradley Hand", "Segoe Print", "Comic Sans MS", cursive';

  type Placement = {
    char: string;
    image?: HTMLImageElement;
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
    const imageForChar = sample ? images.get(sample) : undefined;

    // Capitals and lowercase ascenders reach the cap height. Ordinary
    // lowercase letters use a smaller x-height; descenders extend below baseline.
    const isUppercase = char !== char.toLowerCase() && char === char.toUpperCase();
    const isAscender = 'bdfhklt'.includes(char);    const isDescender = 'gjpqy'.includes(char);
    const height = isUppercase || isAscender
      ? fontSize
      : isDescender
        ? fontSize * 0.91
        : fontSize * 0.73;
    const baselineOffset = isDescender ? fontSize * 0.73 : height;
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
    const letterGap = fontSize * 0.025;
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
    const variation = (((item.index * 19) % 7) - 3) * 0.35;
    const rotation = (((item.index * 13) % 5) - 2) * 0.003;
    draw.save();
    draw.translate(
      item.x + item.width / 2,
      item.baseline + variation
    );
    draw.rotate(rotation);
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
  const [retryAt, setRetryAt] = useState(0);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastFileRef = useRef<File | null>(null);

  useEffect(() => {
    readSamples()
      .then(setSamples)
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
    lastFileRef.current = file;
    try {
      const prepared = await resizePhoto(file);
      setPreviewUrl('data:' + prepared.mimeType + ';base64,' + prepared.data);
      setStatus('Reading the handwriting…');
      if (!HANDWRITING_API_URL) {
        throw new Error(
          'The handwriting AI is not connected yet. The GitHub website is live, but its new AI backend still needs to be deployed and connected.'
        );
      }
      const response = await fetch(HANDWRITING_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageBase64: prepared.data, mimeType: prepared.mimeType, width: prepared.width, height: prepared.height }),
      });
      const responseData = await response.json().catch(() => ({}));
      if (!response.ok) {
        const requestError = new Error((responseData as any).error || 'The handwriting reader is not connected yet.');
        (requestError as any).status = response.status;
        (requestError as any).response = { status: response.status, data: responseData };
        throw requestError;
      }
      const result = responseData as ScanResult;
      setRetryAt(0);
      setTranscription(result.transcription || '');
      setScanConfidence(
        typeof result.overall_confidence === 'number'
          ? result.overall_confidence
          : null
      );
      setStatus('Separating the letter samples…');

      const source = new Image();
      source.src = 'data:' + prepared.mimeType + ';base64,' + prepared.data;
      await source.decode();

      const extracted: GlyphSample[] = [];
      const lines = Array.isArray(result.lines) ? result.lines : [];
      for (const line of lines) {
        if (!Array.isArray(line.glyphs)) continue;
        for (const glyph of line.glyphs) {
          if (extracted.length >= MAX_GLYPHS_PER_SCAN) break;
          if (
            !glyph ||
            typeof glyph.char !== 'string' ||
            Array.from(glyph.char).length !== 1
          )
            continue;
          if (!Array.isArray(glyph.bbox) || glyph.bbox.length !== 4) continue;
          if (glyph.isolatable !== true) continue;
          if (
            typeof glyph.confidence === 'number' &&
            glyph.confidence < 0.30
          )
            continue;
          const sample = cropInk(source, glyph);
          if (sample) extracted.push(sample);
        }
      }

      if (!extracted.length) {
        setStatus(
          'I could read the page, but could not isolate enough individual letter shapes from this photo.'
        );
        setErrorMessage(
          'Try a clear, straight-on photo with darker writing and space between words. The photo does not need special markers or a worksheet.'
        );
        setLastScanCount(0);
        return;
      }

      await writeSamples(extracted);
      const updated = await readSamples();
      setSamples(updated);
      setLastScanCount(extracted.length);
      setStatus('Your handwriting samples are ready.');
    } catch (err: unknown) {
      const apiError = err as {
        message?: string;
        status?: number;
        response?: {
          status?: number;
          data?: { error?: unknown; message?: unknown };
        };
      };
      const message =
        typeof apiError.response?.data?.error === 'string'
          ? apiError.response.data.error
          : typeof apiError.response?.data?.message === 'string'
            ? apiError.response.data.message
            : apiError.message || 'The photo could not be analyzed.';
      const statusCode = apiError.response?.status ?? apiError.status;
      setStatus('');
      if (statusCode === 429 || message.toLowerCase().includes('rate-limit')) {
        setRetryAt(Date.now() + 30000);
        setErrorMessage(
          'The handwriting AI is temporarily rate-limited. Your photo is okay and your saved letters are safe. Wait a little, then choose Try again.'
        );
      } else if (message.includes('fetch') || message.includes('network')) {
        setErrorMessage(
          'The handwriting reader could not be reached. Check your connection and try again.'
        );
      } else {
        setErrorMessage(message);
      }
    } finally {
      setBusy(false);
    }
  }, []);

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
            Upload one ordinary photo of your handwriting. The reader studies
            the page and builds a library of real letter samples for your
            writing.
          </p>
        </div>
        <div className="intro-note">
          <span className="note-rule" />
          <span>
            One photo in.
            <br />
            Your handwriting out.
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
                <span>WHAT THE READER SAW</span>
                {scanConfidence !== null && (
                  <span>{Math.round(scanConfidence * 100)}% confidence</span>
                )}
              </div>
              <p>{transcription}</p>
              <div className="scan-result">
                <strong>{lastScanCount}</strong> letter samples added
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
                : 'Your extracted letters will appear here after your first photo.'}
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
            <FileImage size={14} /> Your photo is analyzed securely. Extracted
            letter samples stay in this browser on this device.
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
