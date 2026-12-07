import { PrefetchLink } from '@/components/PrefetchLink';
import { config } from '@/config';
import { isMobileBrowser } from '@/lib/platform';

/** A page-sized message, centred: also the Spotify page's sign-in invitation. */
export const stateStyles = {
  state: 'mx-auto my-20 flex max-w-[420px] flex-col items-center gap-2 px-(--body-gutter) text-center',
  title: 'type-title-2-emphasized',
  detail: 'type-body-tall text-secondary',
  button: 'mt-3 inline-flex h-8 items-center rounded-pill bg-key-bg px-4 type-body-emphasized text-white',
};

/**
 * In place of a YouTube page when the extension isn't installed (prompt §1): an invitation, not an error.
 * A phone browser can't install it, so there it points at the Android app, as the shell's banner does.
 */
import { useCloud } from '@/cloud/store';

export function NeedsExtension({ what = 'YouTube Music' }: { what?: string }) {
  const openCloudAuth = useCloud((s) => s.openAuthModal);
  if (isMobileBrowser()) {
    return (
      <div className={stateStyles.state}>
        <p className={stateStyles.title}>Browse {what} in the NepTune app or Cloud</p>
        <p className={stateStyles.detail}>
          Sign in to NepTune Cloud to stream {what} right in Safari or mobile Chrome with no browser extension, or use the Android app.
        </p>
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          <button type="button" onClick={openCloudAuth} className={stateStyles.button}>
            Sign In to Cloud
          </button>
          <a href={config.androidAppUrl} target="_blank" rel="noreferrer" className="mt-3 inline-flex h-8 items-center rounded-pill bg-quaternary px-4 type-body-emphasized text-primary">
            Get the App
          </a>
        </div>
      </div>
    );
  }
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>Browse {what} with the NepTune extension or Cloud</p>
      <p className={stateStyles.detail}>
        Sign in to NepTune Cloud to stream with zero browser extensions, or install the companion extension.
      </p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <button type="button" onClick={openCloudAuth} className={stateStyles.button}>
          Sign In to Cloud
        </button>
        <PrefetchLink to="/extension" className="mt-3 inline-flex h-8 items-center rounded-pill bg-quaternary px-4 type-body-emphasized text-primary">
          Get the Extension
        </PrefetchLink>
      </div>
    </div>
  );
}

export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>Couldn’t load this page</p>
      <p className={stateStyles.detail}>{error instanceof Error ? error.message : String(error)}</p>
      <button className={stateStyles.button} onClick={onRetry}>
        Try Again
      </button>
    </div>
  );
}

export function EmptyState({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className={stateStyles.state}>
      <p className={stateStyles.title}>{title}</p>
      {detail && <p className={stateStyles.detail}>{detail}</p>}
    </div>
  );
}

/** A later page of a long list failed: what's loaded stays, with a way to try again. */
export function LoadMoreError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex items-center justify-center gap-2.5 px-(--body-gutter) pt-6 pb-10 type-callout text-secondary">
      <span>Couldn’t load more.</span>
      <button className="type-callout-emphasized text-key" onClick={onRetry}>
        Try Again
      </button>
    </div>
  );
}
