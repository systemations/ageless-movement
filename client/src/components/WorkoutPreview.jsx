import { useEffect, useRef, useState } from 'react';
import { getVideoEmbedUrl } from './VimeoEmbed';
import './WorkoutPreview.css';

const VIMEO_ORIGIN = 'https://player.vimeo.com';
const PREVIEW_SECONDS = 6;

export function WorkoutPreviewButton({ item, onPreview }) {
  if (!item.preview || item.locked || item.item_locked) return null;

  return (
    <button
      type="button"
      className="workout-preview-button"
      aria-label={`Preview ${item.title}`}
      onClick={event => {
        event.stopPropagation();
        onPreview(item);
      }}
    >
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
        <path d="M4 2.5v11l9-5.5z" />
      </svg>
      Preview
    </button>
  );
}

export default function WorkoutPreview({ item, onClose, onOpenWorkout }) {
  const dialogRef = useRef(null);
  const playerRef = useRef(null);
  const closeRef = useRef(null);
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const start = item.preview.start_seconds;
  const end = start + PREVIEW_SECONDS;
  const url = new URL(getVideoEmbedUrl(item.preview.video_url, { autoplay: true, muted: true, loop: false }));
  url.searchParams.set('controls', '0');
  url.searchParams.set('dnt', '1');
  url.hash = `t=${start}s&end=${end}s`;

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    closeRef.current.focus();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    const player = playerRef.current.contentWindow;
    const subscribe = () => {
      player.postMessage({ method: 'addEventListener', value: 'timeupdate' }, VIMEO_ORIGIN);
    };
    let started = false;
    let timeout = window.setTimeout(() => setStatus('unavailable'), 15000);

    const receive = event => {
      if (event.origin !== VIMEO_ORIGIN || event.source !== player) return;
      let message = event.data;
      if (typeof message === 'string') {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (message?.event === 'ready' || message?.method === 'ping') subscribe();
      if (message?.event !== 'timeupdate') return;

      const seconds = message.data?.seconds;
      if (seconds >= end - 0.25) {
        window.clearTimeout(timeout);
        setStatus('finished');
      } else if (!started && seconds >= start - 0.5) {
        started = true;
        window.clearTimeout(timeout);
        setStatus('playing');
        timeout = window.setTimeout(() => setStatus('finished'), (PREVIEW_SECONDS + 2) * 1000);
      }
    };

    window.addEventListener('message', receive);
    player.postMessage({ method: 'ping' }, VIMEO_ORIGIN);

    return () => {
      window.removeEventListener('message', receive);
      window.clearTimeout(timeout);
    };
  }, [attempt, start, end]);

  const showPlayer = status === 'loading' || status === 'playing';
  return (
    <dialog
      ref={dialogRef}
      aria-label={`Preview ${item.title}`}
      className="workout-preview-dialog"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div>
        <div className="workout-preview-heading">
          <h2>{item.title}</h2>
          <button ref={closeRef} type="button" aria-label="Close preview" onClick={onClose}>×</button>
        </div>
        <div className="workout-preview-media">
          {item.image_url && <img src={item.image_url} alt="" />}
          {showPlayer && (
            <iframe
              key={attempt}
              ref={playerRef}
              src={url.href}
              allow="autoplay"
              title={`Muted clip from ${item.title}`}
              tabIndex={-1}
              style={{ opacity: status === 'playing' ? 1 : 0 }}
            />
          )}
          {status === 'loading' && <span role="status">Loading preview…</span>}
          {status === 'unavailable' && <span role="status">Preview unavailable</span>}
        </div>
        <div className="workout-preview-actions">
          {!showPlayer && (
            <button type="button" onClick={() => {
              setAttempt(value => value + 1);
              setStatus('loading');
            }}>
              {status === 'finished' ? 'Replay clip' : 'Retry preview'}
            </button>
          )}
          <button type="button" onClick={() => onOpenWorkout(item.item_id)}>Open workout</button>
        </div>
      </div>
    </dialog>
  );
}
