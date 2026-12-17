/**
 * Downscales giant raw camera photos (e.g., 12MP–50MP smartphone JPEGs) cleanly
 * to a studio-ready max dimension (1800px) before upload so browser iframe tabs
 * never exhaust GPU/renderer memory when viewing or uploading 6+ portraits.
 */
export async function prepareUploadImage(file: File, maxDim = 1800): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') {
    return file;
  }

  let bitmap: ImageBitmap | null = null;
  let objectUrl = '';

  try {
    let srcWidth = 0;
    let srcHeight = 0;
    let drawSource: CanvasImageSource;

    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
      srcWidth = bitmap.width;
      srcHeight = bitmap.height;
      drawSource = bitmap;
    } else {
      objectUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objectUrl;
      });
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
      drawSource = img;
    }

    if (!srcWidth || !srcHeight) return file;

    const longest = Math.max(srcWidth, srcHeight);
    if (longest <= maxDim && file.size <= 1_400_000) {
      return file;
    }

    const scale = longest > maxDim ? maxDim / longest : 1;
    const targetW = Math.max(2, Math.round(srcWidth * scale));
    const targetH = Math.max(2, Math.round(srcHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    ctx.drawImage(drawSource, 0, 0, targetW, targetH);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
    );

    // Explicitly release backing store memory immediately
    canvas.width = 0;
    canvas.height = 0;

    if (!blob || blob.size === 0 || (longest <= maxDim && blob.size >= file.size)) {
      return file;
    }

    const cleanName = (file.name || 'portrait.jpg').replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], cleanName, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    // Fallback to raw file if browser cannot decode format natively (e.g. HEIC)
    return file;
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore close errors
      }
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
