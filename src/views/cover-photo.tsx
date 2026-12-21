// A cover from the camera (ARCH.md §16 #73): the form under an item's cover, and the field on the item form. The
// browser shrinks the picture before it's sent (public/app.js, data-resize); the Worker stores the bytes as they come.
import type { FC } from 'hono/jsx';
import { useI18n } from './i18n';

export const PHOTO_MAX_MB = 4;

/**
 * The file field alone — on the item form, beside the cover URL. No `capture` attribute: with it, a phone opens the
 * camera and offers no way to pick a photo already taken; with `accept` alone it offers both. `invalid` is the
 * attributes a refused photo gets, from invalid() in components.tsx.
 */
export const CoverPhotoField: FC<{ id?: string; invalid?: Record<string, string | undefined> }> = ({ id = 'cover-photo', invalid = {} }) => {
  const { t } = useI18n();
  return (
    <label>
      {t('cover.field')} <small>{t('cover.field_hint')}</small>
      <input type="file" name="photo" id={id} accept="image/*" data-resize="cover" {...invalid} />
    </label>
  );
};

/** Why an upload can't be a cover, as the pages say it. */
export const PHOTO_REFUSED = `That file isn’t a picture Nalanda can keep: a JPEG, PNG, GIF, WebP or AVIF, up to ${PHOTO_MAX_MB} MB.`;

/**
 * Under an item's cover: take or pick a picture and use it, or remove the cover it has. Folded behind one quiet line —
 * changing a cover is rare, and open it put a file field and two buttons above the item's own title on a phone. A
 * refused photo opens it, so its error is seen beside the field it is about.
 */
export const CoverPhotoForm: FC<{ itemId: number; hasCover: boolean; error?: boolean }> = ({ itemId, hasCover, error }) => {
  const { t } = useI18n();
  return (
    <details class="cover-photo" open={error}>
      <summary>{t(hasCover ? 'cover.change' : 'cover.add')}</summary>
      <form method="post" action={`/items/${itemId}/cover`} enctype="multipart/form-data">
        {error ? (
          <p class="error" role="alert" id="cover-photo-error">
            {t('problem.photo', { mb: PHOTO_MAX_MB })}
          </p>
        ) : null}
        <label>
          {t(hasCover ? 'cover.photo_replace' : 'cover.photo_add')}
          <input
            type="file"
            name="photo"
            accept="image/*"
            data-resize="cover"
            required
            aria-describedby={error ? 'cover-photo-error' : undefined}
            aria-invalid={error ? 'true' : undefined}
          />
        </label>
        <div class="cover-photo-actions">
          <button type="submit" class="btn">
            {t('cover.photo_use')}
          </button>
          {hasCover ? (
            <button type="submit" name="action" value="remove" class="btn" formnovalidate>
              {t('cover.remove')}
            </button>
          ) : null}
        </div>
      </form>
    </details>
  );
};
