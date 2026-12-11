/**
 * What the mechanic actually sent: the words, the recording, and the photos.
 *
 * One component used by both the queue and the review screen, so checking an invoice against
 * what was said is the same action in both places. The two used to disagree -- the queue had the
 * recording, the review screen had a transcript it held only in memory, and neither had both.
 *
 * It reads the messages themselves rather than anything held from drafting. A transcript stored
 * on the message survives a reload, a different browser and a week later; `state.heard` was gone
 * the moment the page refreshed, which is exactly when somebody comes back to re-check an
 * invoice they were unsure about.
 */

import { ref } from '../../vendor/vue.esm-browser.prod.js';
import { loadMedia } from '../cloud.js';

export default {
  props: {
    messages: { type: Array, default: () => [] },
    /** The queue already prints the time above each row; the review screen has no other clue. */
    showWhen: { type: Boolean, default: false },
    /**
     * The caller already printed the typed text itself (the queue shows it next to its own
     * checkbox, so tapping it can toggle selection). Without this, every message with typed
     * text was shown twice -- once there, once again here -- which is confusing on its own and
     * doubly so for a team scanning the queue for a specific phrase.
     */
    bodyShown: { type: Boolean, default: false },
  },

  setup() {
    /**
     * Attachments, fetched one message at a time when asked for.
     *
     * Twilio's media URLs need Basic auth, so the browser cannot load them directly: the edge
     * function hands back the bytes. They are full-size phone photos and recordings, so nothing
     * is fetched until somebody wants to see or hear one.
     */
    const open = ref({});

    const typesOf = (m) => (m.media || []).map((x) => String(x.content_type || ''));
    const photoCount = (m) => typesOf(m).filter((t) => t.startsWith('image/')).length;
    const voiceCount = (m) => typesOf(m).filter(
      (t) => t.startsWith('audio/') || t === 'video/3gpp' || t === 'video/mp4',
    ).length;

    /** Says what is actually attached, so the button is not a guess about what opening it gives. */
    const attachLabel = (m) => {
      const parts = [];
      const photos = photoCount(m);
      const voice = voiceCount(m);
      if (voice) parts.push(`${voice} voice memo${voice > 1 ? 's' : ''}`);
      if (photos) parts.push(`${photos} photo${photos > 1 ? 's' : ''}`);
      return parts.join(' and ');
    };

    async function toggle(m) {
      if (open.value[m.id]) { delete open.value[m.id]; open.value = { ...open.value }; return; }

      open.value = { ...open.value, [m.id]: { loading: true, images: [], audio: [], error: '' } };
      const result = await loadMedia(m.id);
      open.value = {
        ...open.value,
        [m.id]: {
          loading: false,
          images: result.ok ? result.images : [],
          audio: result.ok ? result.audio : [],
          error: result.ok ? '' : result.error,
        },
      };
    }

    const dataUrl = (file) => `data:${file.media_type};base64,${file.data}`;

    const when = (iso) => new Date(iso).toLocaleString([], {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });

    return { open, photoCount, voiceCount, attachLabel, toggle, dataUrl, when };
  },

  template: `
    <div class="sources">
      <div v-for="m in messages" :key="m.id" class="source">
        <p v-if="showWhen" class="source-when">{{ when(m.received_at) }}</p>

        <!-- Skipped when the caller already printed this (see bodyShown doc above) -- never both. -->
        <p v-if="m.body && !bodyShown" class="source-text">{{ m.body }}</p>

        <!-- The whole transcript, never clipped, and set apart as somebody's own words rather
             than the app's: a number misheard in a noisy shop becomes a wrong amount, and
             reading it against the invoice is the only way to catch that. -->
        <div v-if="m.transcript" class="said">
          <p class="said-label">What the voice memo said</p>
          <p class="said-text">{{ m.transcript }}</p>
        </div>

        <div v-if="photoCount(m) || voiceCount(m)" class="attachments">
          <button class="btn link" @click="toggle(m)">
            {{ open[m.id] ? 'Hide' : 'Show' }} {{ attachLabel(m) }}
          </button>

          <span v-if="open[m.id] && open[m.id].loading" class="spinner" aria-hidden="true"></span>
          <p v-if="open[m.id] && open[m.id].error" class="note warn">{{ open[m.id].error }}</p>

          <!-- The recording sits directly under its own transcript, so hearing it and reading
               it are the same glance. -->
          <div v-if="open[m.id] && open[m.id].audio.length" class="voices">
            <audio v-for="(clip, i) in open[m.id].audio" :key="i"
                   class="voice" controls preload="none" :src="dataUrl(clip)"></audio>
          </div>

          <div v-if="open[m.id] && open[m.id].images.length" class="shots">
            <a v-for="(img, i) in open[m.id].images" :key="i"
               :href="dataUrl(img)" target="_blank" rel="noopener">
              <img class="shot" :src="dataUrl(img)" alt="Photo the mechanic sent">
            </a>
          </div>
        </div>
      </div>
    </div>
  `,
};
