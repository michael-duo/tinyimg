export interface ProcessMessage {
  type: 'process';
  file: File;
  settings: {
    format: string;  // MIME type, 'original' (keep input format) or 'smallest' (any format)
    maxWidth?: number;
    quality?: number | 'auto';
  };
}

export interface ResultMessage {
  type: 'result';
  blob: Blob;
  originalSize: number;
  newSize: number;
  width: number;
  height: number;
  /** The actual output MIME type (only differs from the input or requested type for 'smallest') */
  actualFormat: string;
}

export interface ErrorMessage {
  type: 'error';
  message: string;
}

/**
 * Quality presets per format — aggressive but visually acceptable.
 * All levels are tried and the smallest result wins.
 */
const QUALITY_LEVELS: Record<string, number[]> = {
  'image/jpeg': [0.70, 0.78, 0.85],
  'image/webp': [0.72, 0.80, 0.88],
  'image/avif': [0.60, 0.70, 0.80],
};

/** Try encoding at given type+quality, return blob */
async function tryEncode(
  canvas: OffscreenCanvas,
  type: string,
  quality?: number
): Promise<Blob> {
  const opts: ImageEncodeOptions = { type };
  if (quality !== undefined && type !== 'image/png') {
    opts.quality = quality;
  }
  return canvas.convertToBlob(opts);
}

/** Encode at every quality preset for the type, return the smallest result */
async function encodeSmallest(canvas: OffscreenCanvas, type: string): Promise<Blob> {
  const levels: (number | undefined)[] = QUALITY_LEVELS[type] ?? [undefined];
  let best: Blob | null = null;
  for (const q of levels) {
    const blob = await tryEncode(canvas, type, q);
    if (!best || blob.size < best.size) best = blob;
  }
  return best!;
}

/** Draw the bitmap; JPEG has no alpha, so transparent areas become white instead of black */
function render(bitmap: ImageBitmap, width: number, height: number, onWhite: boolean): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get canvas context');
  if (onWhite) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  return canvas;
}

function hasTransparency(canvas: OffscreenCanvas): boolean {
  const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

self.onmessage = async (e: MessageEvent<ProcessMessage>) => {
  const { file, settings } = e.data;

  try {
    // 1. Decode image
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;

    // 2. Resize if needed
    if (settings.maxWidth && width > settings.maxWidth) {
      const ratio = settings.maxWidth / width;
      width = settings.maxWidth;
      height = Math.round(height * ratio);
    }

    // 3. Draw and compress. Only 'smallest' may change the format on its own.
    const smallest = settings.format === 'smallest';
    const requestedType = smallest || settings.format === 'original' ? file.type : settings.format;
    const canvas = render(bitmap, width, height, requestedType === 'image/jpeg');
    const encode = (c: OffscreenCanvas, type: string) =>
      typeof settings.quality === 'number'
        ? tryEncode(c, type, settings.quality / 100)
        : encodeSmallest(c, type);

    const candidates = [await encode(canvas, requestedType)];
    if (smallest) {
      if (requestedType !== 'image/webp') candidates.push(await encode(canvas, 'image/webp'));
      if (requestedType === 'image/png' && !hasTransparency(canvas)) {
        candidates.push(await encode(canvas, 'image/jpeg'));
      }
    } else if (candidates[0].type !== requestedType) {
      // convertToBlob() silently falls back to PNG for types the browser can't encode
      const name = requestedType.replace('image/', '').toUpperCase();
      throw new Error(`Can't save as ${name} here. Pick another output format.`);
    }

    // 4. Never return something bigger than the original when the original already fits
    const resized = width !== bitmap.width;
    if (!resized && (smallest || file.type === requestedType)) candidates.push(file);
    bitmap.close();
    const blob = candidates.reduce((a, b) => (b.size < a.size ? b : a));

    const response: ResultMessage = {
      type: 'result',
      blob,
      originalSize: file.size,
      newSize: blob.size,
      width,
      height,
      actualFormat: blob.type,
    };

    self.postMessage(response);
  } catch (err) {
    const response: ErrorMessage = {
      type: 'error',
      message: err instanceof Error ? err.message : 'Unknown processing error',
    };
    self.postMessage(response);
  }
};
