/**
 * The queue, in three states: waiting, turned into an invoice, archived.
 *
 * Every text ends up in exactly one of them and none is a dead end. Before this, a text marked
 * "not a job" simply disappeared — the row stayed in the database but nothing in the app could
 * reach it, so a mis-click cost you the job. Dismissing is now a move, not a delete, and the
 * texts behind a finished invoice stay attached to it, which is how you answer "where did this
 * number come from" a month later without opening the database.
 */

import { computed, ref } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { loadMedia } from '../cloud.js';
import { ageLabel, waitLevel } from '../core.js';
import { money } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const refreshing = ref(false);
    const openInvoiceTexts = ref(null);

    async function refresh() {
      if (refreshing.value) return;
      refreshing.value = true;
      try {
        await store.atLeast(store.SPIN_MS, () => store.refreshInbox());
      } finally {
        refreshing.value = false;
      }
    }

    const waiting = computed(() => store.waitingMessages());
    const archived = computed(() => store.archivedMessages());
    const invoices = computed(() => store.invoicesInView());
    const mechanics = computed(() => store.activeProfiles());

    /** One filter across all three tabs: what you are looking at should not change per tab. */
    function setFilter(event) {
      state.queueFilter = event.target.value;
      state.selectedMessages = [];
      state.queueError = '';
    }

    /** A selection belongs to the tab it was made in; switching tabs starts over. */
    function go(next) {
      state.queueTab = next;
      state.selectedMessages = [];
      state.queueError = '';
      openInvoiceTexts.value = null;
    }

    /** Group the open tab's messages by mechanic — the texts for one job arrive as several. */
    const groups = computed(() => {
      const source = state.queueTab === 'archived' ? archived.value : waiting.value;
      const byKey = new Map();
      for (const m of source) {
        // Resolved, not stored: a number added to Settings today should collect the texts it
        // sent yesterday the moment the queue is refreshed.
        const mechanicId = store.mechanicIdFor(m);
        const key = mechanicId || m.from_phone;
        if (!byKey.has(key)) {
          const p = state.profiles.find((x) => x.id === mechanicId);
          byKey.set(key, {
            key,
            name: p ? p.businessName : 'Unknown number',
            phone: m.from_phone,
            known: !!p,
            messages: [],
          });
        }
        byKey.get(key).messages.push(m);
      }
      // Oldest message first within a group: that is the order the mechanic said things in.
      for (const g of byKey.values()) g.messages.reverse();
      return [...byKey.values()];
    });

    const selectedCount = computed(() => state.selectedMessages.length);

    const selectedKey = computed(() => {
      if (!state.selectedMessages.length) return null;
      const first = state.inbox.find((m) => state.selectedMessages.includes(m.id));
      return first ? (store.mechanicIdFor(first) || first.from_phone) : null;
    });

    /**
     * One invoice bills one business at their own rates, so a selection spanning two mechanics is
     * never valid — in the waiting tab. Archived texts are only being moved back to the queue,
     * which involves no rates, so there is nothing to keep apart there.
     */
    const locked = (group) =>
      state.queueTab === 'waiting' && !!selectedKey.value && group.key !== selectedKey.value;

    const when = (iso) => new Date(iso).toLocaleString([], {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });

    // Both, not one or the other: the age is what tells you to act, and the timestamp is what you
    // repeat back to a mechanic asking when he sent it. Reading state.now rather than Date.now()
    // so these re-render as the clock moves.
    const age = (iso) => ageLabel(iso, state.now);
    const level = (iso) => waitLevel(iso, state.now);

    /** The worst wait in a mechanic's group, so a collapsed group still shows its urgency. */
    const groupLevel = (group) => {
      const levels = group.messages.map((m) => level(m.received_at));
      if (levels.includes('late')) return 'late';
      if (levels.includes('warn')) return 'warn';
      return '';
    };

    const stats = computed(() => store.waitingStats());

    const toggle = (id) => {
      state.queueError = '';
      const at = state.selectedMessages.indexOf(id);
      if (at === -1) state.selectedMessages.push(id);
      else state.selectedMessages.splice(at, 1);
    };

    const selectGroup = (group) => {
      state.queueError = '';
      const ids = group.messages.map((m) => m.id);
      if (locked(group)) { state.selectedMessages = ids; return; }
      const allOn = ids.every((id) => state.selectedMessages.includes(id));
      state.selectedMessages = allOn ? [] : ids;
    };

    /**
     * Attachments -- receipt photos and voice memos -- fetched one message at a time when asked for.
     *
     * Twilio's media URLs need Basic auth, so the browser cannot load them directly: the edge
     * function hands back the bytes. They are full-size phone photos and recordings, so nothing
     * is fetched until somebody wants to see or hear one.
     */
    const shots = ref({});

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
      if (photos) parts.push(`${photos} photo${photos > 1 ? 's' : ''}`);
      if (voice) parts.push(`${voice} voice memo${voice > 1 ? 's' : ''}`);
      return parts.join(' and ');
    };

    async function togglePhotos(m) {
      const open = shots.value[m.id];
      if (open) { delete shots.value[m.id]; shots.value = { ...shots.value }; return; }

      shots.value = { ...shots.value, [m.id]: { loading: true, images: [], audio: [], error: '' } };
      const result = await loadMedia(m.id);
      shots.value = {
        ...shots.value,
        [m.id]: {
          loading: false,
          images: result.ok ? result.images : [],
          audio: result.ok ? result.audio : [],
          error: result.ok ? '' : result.error,
        },
      };
    }

    const dataUrl = (img) => `data:${img.media_type};base64,${img.data}`;

    const toggleInvoiceTexts = (id) => {
      openInvoiceTexts.value = openInvoiceTexts.value === id ? null : id;
    };

    return {
      state, go, groups, invoices, waiting, archived, selectedCount, locked,
      mechanics, setFilter,
      startNewFor: () => store.startNewFor(state.queueFilter),
      refreshing, refresh, when, money, toggle, selectGroup,
      openInvoiceTexts, toggleInvoiceTexts, shots, photoCount, voiceCount, attachLabel,
      togglePhotos, dataUrl, age, level, groupLevel, stats,
      messagesFor: store.messagesFor,
      clearSelection: () => { state.selectedMessages = []; state.queueError = ''; },
      profileName: (id) => (state.profiles.find((p) => p.id === id) || {}).businessName || '',
      draftFromSelected: store.draftFromSelected,
      ignoreSelected: store.ignoreSelected,
      unarchiveSelected: store.unarchiveSelected,
      openInvoice: store.openInvoice,
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <nav class="tabs">
            <button class="tab-btn" :class="{ on: state.queueTab === 'waiting' }" @click="go('waiting')">
              Jobs waiting
              <span v-if="stats.count" class="count" :class="stats.late ? 'late' : ''">{{ stats.count }}</span>
            </button>
            <button class="tab-btn" :class="{ on: state.queueTab === 'invoices' }" @click="go('invoices')">
              Invoices
            </button>
            <button class="tab-btn" :class="{ on: state.queueTab === 'archived' }" @click="go('archived')">
              Archived
            </button>
          </nav>

          <div class="head-tools">
            <label class="mech-select">
              <span class="sr-only">Show which mechanic</span>
              <select :value="state.queueFilter" @change="setFilter">
                <option value="all">All mechanics</option>
                <option v-for="m in mechanics" :key="m.id" :value="m.id">{{ m.businessName }}</option>
              </select>
            </label>

            <button class="btn link refresh" :disabled="refreshing" @click="refresh">
              <span v-if="refreshing" class="spinner" aria-hidden="true"></span>
              <span v-if="refreshing" class="sr-only">Refreshing</span>
              <span v-else>Refresh</span>
            </button>
          </div>
        </div>

        <p v-if="state.queueError" class="note warn">{{ state.queueError }}</p>

        <!-- Shown on every tab, not just the waiting one: the whole point is to be seen by
             somebody who is looking at something else. -->
        <p v-if="stats.late" class="note warn wait-banner">
          <b>{{ stats.late }} job{{ stats.late > 1 ? 's' : '' }} waiting over 6 hours.</b>
          The oldest came in {{ stats.oldestLabel }}. Every mechanic who texts is told their
          invoice is coming shortly.
        </p>
        <p v-else-if="stats.warn" class="note wait-banner">
          {{ stats.warn }} job{{ stats.warn > 1 ? 's' : '' }} waiting over 2 hours — oldest
          {{ stats.oldestLabel }}.
        </p>



        <p v-if="!state.signedIn" class="note">Sign in to see texts from mechanics.</p>

        <!-- Waiting and Archived both list messages; only the empty state and actions differ. -->
        <template v-else-if="state.queueTab !== 'invoices'">
          <p v-if="!groups.length" class="note">
            <template v-if="state.queueTab === 'waiting'">
              Nothing waiting. When a mechanic texts (385) 438-8995, the job shows up here.
            </template>
            <template v-else>
              Nothing archived. Texts marked "not a job" land here, and can be put back.
            </template>
          </p>

          <div v-for="group in groups" :key="group.key" class="job-group"
               :class="{ locked: locked(group) }">
            <div class="job-group-head">
              <button class="btn link strong" @click="selectGroup(group)">{{ group.name }}</button>
              <span v-if="groupLevel(group)" class="tag" :class="groupLevel(group)">
                {{ groupLevel(group) === 'late' ? 'waiting over 6h' : 'waiting over 2h' }}
              </span>
              <span v-if="!group.known" class="tag warn">{{ group.phone }} — not set up</span>
              <span v-if="locked(group)" class="scope">Tap the name to switch to these</span>
            </div>

            <div v-for="m in group.messages" :key="m.id" class="msg-row">
              <label class="msg">
                <input type="checkbox" :checked="state.selectedMessages.includes(m.id)"
                       :disabled="locked(group)" @change="toggle(m.id)">
                <span class="msg-body">
                  <span class="msg-when">
                    {{ when(m.received_at) }}
                    <!-- The age is what tells you to act; the timestamp is what you repeat back
                         to a mechanic asking when he sent it. Both, so neither is a calculation. -->
                    <span class="msg-age" :class="level(m.received_at)">{{ age(m.received_at) }}</span>
                  </span>
                  <span class="msg-text">{{ m.body || '(no text — attachment only)' }}</span>
                  <span v-if="(m.media || []).length" class="tag">
                    {{ m.media.length }} attachment{{ m.media.length > 1 ? 's' : '' }}
                  </span>

                  <!-- What a voice memo actually said. This is the text the invoice gets drafted
                       from, so it belongs beside the message, not buried in the review screen. -->
                  <span v-if="m.transcript" class="msg-said">“{{ m.transcript }}”</span>
                </span>
              </label>

              <!-- Outside the label on purpose: inside it, clicking would tick the checkbox. -->
              <div v-if="photoCount(m) || voiceCount(m)" class="msg-photos">
                <button class="btn link" @click="togglePhotos(m)">
                  {{ shots[m.id] ? 'Hide' : 'Open' }} {{ attachLabel(m) }}
                </button>

                <span v-if="shots[m.id] && shots[m.id].loading" class="spinner" aria-hidden="true"></span>
                <p v-if="shots[m.id] && shots[m.id].error" class="note warn">{{ shots[m.id].error }}</p>

                <!-- The recording itself. A transcript can mishear a number; this is the only way
                     to check one against what the mechanic actually said. -->
                <div v-if="shots[m.id] && shots[m.id].audio.length" class="voices">
                  <audio v-for="(clip, i) in shots[m.id].audio" :key="i"
                         class="voice" controls preload="none" :src="dataUrl(clip)"></audio>
                </div>

                <div v-if="shots[m.id] && shots[m.id].images.length" class="shots">
                  <a v-for="(img, i) in shots[m.id].images" :key="i"
                     :href="dataUrl(img)" target="_blank" rel="noopener">
                    <img class="shot" :src="dataUrl(img)" alt="Receipt photo from the mechanic">
                  </a>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- Invoices, each holding the texts it was drafted from. -->
        <template v-else>
          <p v-if="!invoices.length" class="note">
            No invoices yet<template v-if="state.queueFilter !== 'all'">
            for {{ profileName(state.queueFilter) }}</template>.
          </p>

          <div v-for="inv in invoices" :key="inv.id" class="job-group">
            <div class="inv-row" @click="openInvoice(inv.id)">
              <span class="inv-num">#{{ inv.number }}</span>
              <span class="inv-who">
                <span class="inv-name">{{ inv.job.billTo || '—' }}</span>
                <span v-if="state.queueFilter === 'all'" class="scope">
                  {{ profileName(inv.profileId) }}
                </span>
              </span>
              <span class="inv-status">
                <span class="tag" :class="inv.status === 'Sent' ? 'ok' : ''">{{ inv.status }}</span>
              </span>
              <span class="inv-amt">{{ money(inv.total) }}</span>
            </div>

            <button v-if="messagesFor(inv.id).length" class="btn link"
                    @click="toggleInvoiceTexts(inv.id)">
              {{ openInvoiceTexts === inv.id ? 'Hide' : 'Show' }} the
              {{ messagesFor(inv.id).length }} text{{ messagesFor(inv.id).length > 1 ? 's' : '' }}
              behind this invoice
            </button>

            <div v-if="openInvoiceTexts === inv.id" class="sub">
              <div v-for="m in messagesFor(inv.id)" :key="m.id" class="msg">
                <span class="msg-body">
                  <span class="msg-when">
                    {{ when(m.received_at) }}
                    <!-- The age is what tells you to act; the timestamp is what you repeat back
                         to a mechanic asking when he sent it. Both, so neither is a calculation. -->
                    <span class="msg-age" :class="level(m.received_at)">{{ age(m.received_at) }}</span>
                  </span>
                  <span class="msg-text">{{ m.body || '(no text — attachment only)' }}</span>
                  <span v-if="(m.media || []).length" class="tag">
                    {{ m.media.length }} attachment{{ m.media.length > 1 ? 's' : '' }}
                  </span>
                </span>
              </div>
            </div>
          </div>

          <div class="actions">
            <button class="btn" :disabled="state.queueFilter === 'all'" @click="startNewFor">
              Start blank invoice
            </button>
            <span v-if="state.queueFilter === 'all'" class="scope">
              Pick a mechanic above — a blank invoice needs to know whose rates to use
            </span>
          </div>
        </template>
      </div>

      <!-- What you can do with the texts you picked, pinned where your thumb already is and
           absent until there is something to act on. -->
      <Transition name="rise">
        <div v-if="selectedCount" class="selbar">
          <div class="selbar-inner">
            <button class="btn grey" @click="clearSelection">Clear</button>
            <span class="selbar-count">
              {{ selectedCount }} text{{ selectedCount > 1 ? 's' : '' }} selected
            </span>
            <div class="selbar-actions">
              <template v-if="state.queueTab === 'waiting'">
                <button class="btn" @click="ignoreSelected">Not a job</button>
                <button class="btn primary" :disabled="state.busy === 'draft'"
                        @click="draftFromSelected">
                  {{ state.busy === 'draft' ? 'Drafting…' : 'Draft invoice' }}
                </button>
              </template>
              <button v-else class="btn primary" @click="unarchiveSelected">
                Move back to jobs
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </div>
  `,
};
