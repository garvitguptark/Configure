// Where the screen's data comes from.
// Live: the pipeline's output as server-sent events, from the address in `?feed=`. Every message is one
// JSON event, as described under "Event contract" in the README.
// Preview: with no `?feed=`, a scripted made-up fleet (preview.js), so the screen can be built and shown
// before the pipeline runs.
import { startPreview } from './preview.js';

/** How long to wait before trying again after the browser gives up on the feed. */
const RETRY_MS = 5000;

/** @typedef {'connecting' | 'live' | 'reconnecting' | 'offline' | 'preview'} FeedState */

/**
 * @param {(event: unknown) => void} onEvent
 * @param {(state: FeedState) => void} onState
 */
export function connect(onEvent, onState) {
  const address = new URLSearchParams(location.search).get('feed');
  if (!address) {
    onState('preview');
    startPreview(onEvent);
    return;
  }

  const open = () => {
    const source = new EventSource(address);
    source.onopen = () => onState('live');
    source.onmessage = ({ data }) => {
      try {
        onEvent(JSON.parse(data));
      } catch {
        console.warn('Battery Guardian skipped a feed message that is not JSON:', data);
      }
    };
    source.onerror = () => {
      if (source.readyState !== EventSource.CLOSED) {
        onState('reconnecting'); // the browser retries by itself
        return;
      }
      // The browser gave up, for example on an error status or a reply that isn't an event stream.
      onState('offline');
      setTimeout(open, RETRY_MS);
    };
  };

  onState('connecting');
  open();
}
