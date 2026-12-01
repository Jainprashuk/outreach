import { useRef, useState } from 'react';
import { useToast } from '../../context/ToastContext';
import { deleteCardPhotoApi, uploadCardPhotoApi, type ProfileCardData } from '../../lib/api';

const SIZE = 400;

/**
 * Crop the picked image to a centred square and shrink it to 400×400 JPEG in the
 * browser, so a 6 MB phone photo goes up as ~40 KB and the server needs no image
 * library. Also strips EXIF (location!) because the canvas re-encodes the pixels.
 */
async function toSquareJpeg(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = SIZE; canvas.height = SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';                         // transparent PNGs get a white background, not black
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, SIZE, SIZE);
  bitmap.close();
  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not read that image'))), 'image/jpeg', 0.86));
}

/** Upload a photo (preferred) or link one; an uploaded photo wins over the link. */
export default function PhotoField({ draft, saved, onPhoto, onUrl }: {
  draft: ProfileCardData; saved: boolean;
  onPhoto: (photo: ProfileCardData['photo']) => void; onUrl: (url: string) => void;
}) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const uploaded = !!draft.photo;
  const github = draft.links.find(l => l.platform === 'github' && l.url);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('Pick an image file', 'error'); return; }
    setBusy(true);
    try {
      const blob = await toSquareJpeg(file);
      const r = await uploadCardPhotoApi(blob);
      setPreview(URL.createObjectURL(blob));
      onPhoto(r.photo);
      toast('Photo uploaded', 'success');
    } catch (e: any) {
      toast(e.message || 'Could not upload the photo', 'error');
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await deleteCardPhotoApi();
      setPreview(null);
      onPhoto(null);
    } catch (e: any) {
      toast(e.message || 'Could not remove the photo', 'error');
    } finally {
      setBusy(false);
    }
  };

  // What the thumbnail shows: a just-picked image, the saved upload, or the link.
  const thumb = preview || (uploaded && draft.photo ? `/api/profile-card/photo?v=${new Date(draft.photo.at).getTime()}` : draft.photoUrl);

  return (
    <div>
      <label className="form-label">Photo</label>
      <div className="pc-photo">
        <div className="pc-photo-thumb">{thumb ? <img src={thumb} alt="" onError={e => { (e.target as HTMLImageElement).style.display = 'none'; }} /> : <i className="ti ti-user" />}</div>
        <div className="pc-photo-actions">
          <input ref={input} type="file" accept="image/*" hidden onChange={e => pick(e.target.files?.[0])} />
          <button className="btn btn-sm" type="button" disabled={busy || !saved} title={saved ? '' : 'Save the card once first'} onClick={() => input.current?.click()}>
            <i className={`ti ${busy ? 'ti-loader-2 spin' : 'ti-upload'}`} /> {uploaded ? 'Replace photo' : 'Upload photo'}
          </button>
          {uploaded && <button className="btn btn-sm" type="button" disabled={busy} onClick={remove}><i className="ti ti-trash" /> Remove</button>}
          {!uploaded && !draft.photoUrl && github && (
            <button className="btn btn-sm" type="button" onClick={() => onUrl(`${github.url.replace(/\/$/, '')}.png`)}>
              <i className="ti ti-brand-github" /> Use GitHub photo
            </button>
          )}
        </div>
      </div>
      {!saved && <div className="pc-hint">Save the card once, then you can upload a photo.</div>}
      {!uploaded && (
        <input type="url" maxLength={500} value={draft.photoUrl} style={{ marginTop: 8 }} aria-label="Photo link"
          placeholder="…or paste a photo link (blank shows your initials)" onChange={e => onUrl(e.target.value.trim())} />
      )}
      {uploaded && <div className="pc-hint">Cropped square, saved straight away (no Save needed).</div>}
    </div>
  );
}
