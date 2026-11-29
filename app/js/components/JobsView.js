/**
 * The queue: texts waiting to become invoices, then invoices already written.
 *
 * This is the screen the team opens in the morning. Its one job is to answer "what needs doing",
 * so a waiting text is the biggest thing on it and everything else is subordinate.
 */

import { computed, ref } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { money } from '../core.js';

/**
 * How long the refresh spinner stays up at minimum.
 *
 * The request usually returns in well under a tenth of a second, which looks exactly like
 * nothing happening. Holding the spinner briefly is the difference between "the button is
 * broken" and "there is nothing new".
 */
const MIN_SPIN_MS = 450;

export default {
  setup() {
    const state = store.state;
    const refreshing = ref(false);

    async function refresh() {
      if (refreshing.value) return;
      refreshing.value = true;
      const startedAt = Date.now();
      try {
        await store.refreshInbox();
      } finally {
        const remaining = MIN_SPIN_MS - (Date.now() - startedAt);
        if (remaining > 0) await new Promise((done) => setTimeout(done, remaining));
        refreshing.value = false;
      }
    }

    /** Group the queue by mechanic, because the texts for one job arrive as several messages. */
    const groups = computed(() => {
      const byKey = new Map();
      for (const m of state.inbox) {
        const key = m.mechanic_id || m.from_phone;
        if (!byKey.has(key)) {
          const p = state.profiles.find((x) => x.id === m.mechanic_id);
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

    const invoices = computed(() => store.invoicesForProfile());
    const selectedCount = computed(() => state.selectedMessages.length);

    /**
     * Which mechanic the current selection belongs to, or null when nothing is picked.
     *
     * One invoice bills one business at their own rates, so a selection spanning two mechanics
     * is never valid. Rather than let it be built and then rejected, the other groups lock
     * while a selection is open — the rule is visible instead of being a message after the fact.
     */
    const selectedKey = computed(() => {
      if (!state.selectedMessages.length) return null;
      const first = state.inbox.find((m) => state.selectedMessages.includes(m.id));
      return first ? (first.mechanic_id || first.from_phone) : null;
    });

    const locked = (group) => !!selectedKey.value && group.key !== selectedKey.value;

    const when = (iso) => new Date(iso).toLocaleString([], {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });

    const toggle = (id) => {
      const at = state.selectedMessages.indexOf(id);
      if (at === -1) state.selectedMessages.push(id);
      else state.selectedMessages.splice(at, 1);
    };

    /**
     * Tapping a mechanic's name takes all of their waiting texts.
     *
     * On a locked group it replaces the selection rather than refusing, which is how you move to
     * another mechanic now that there is no Clear button — one tap instead of unchecking first.
     * A selection only ever holds one mechanic's texts, so all-or-nothing within the group is
     * the whole of the behaviour.
     */
    const selectGroup = (group) => {
      const ids = group.messages.map((m) => m.id);
      if (locked(group)) { state.selectedMessages = ids; return; }
      const allOn = ids.every((id) => state.selectedMessages.includes(id));
      state.selectedMessages = allOn ? [] : ids;
    };

    return {
      state, groups, invoices, selectedCount, when, money, selectedKey, locked,
      refreshing, refresh,
      // Changing the selection invalidates whatever the last attempt complained about.
      toggle: (id) => { state.queueError = ''; toggle(id); },
      selectGroup: (group) => { state.queueError = ''; selectGroup(group); },
      profileName: (id) => (state.profiles.find((p) => p.id === id) || {}).businessName || '',
      draftFromSelected: store.draftFromSelected,
      ignoreSelected: store.ignoreSelected,
      startNew: store.startNew,
      openInvoice: store.openInvoice,
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <h2>
            Jobs waiting <span v-if="state.inbox.length" class="count">{{ state.inbox.length }}</span>
            <span class="scope">from every mechanic</span>
          </h2>
          <button class="btn link refresh" :disabled="refreshing" @click="refresh">
            <span v-if="refreshing" class="spinner" aria-hidden="true"></span>
            <span v-if="refreshing" class="sr-only">Refreshing</span>
            <span v-else>Refresh</span>
          </button>
        </div>

        <p v-if="state.queueError" class="note warn">{{ state.queueError }}</p>

        <p v-if="!state.signedIn" class="note">Sign in to see texts from mechanics.</p>

        <p v-else-if="!groups.length" class="note">
          Nothing waiting. When a mechanic texts (385) 438-8995, the job shows up here.
        </p>

        <template v-else>
          <div v-for="group in groups" :key="group.key" class="job-group"
               :class="{ locked: locked(group) }">
            <div class="job-group-head">
              <button class="btn link strong" @click="selectGroup(group)">
                {{ group.name }}
              </button>
              <span v-if="!group.known" class="tag warn">{{ group.phone }} — not set up</span>
              <span v-if="locked(group)" class="scope">Tap the name to switch to these</span>
            </div>

            <label v-for="m in group.messages" :key="m.id" class="msg">
              <input type="checkbox" :checked="state.selectedMessages.includes(m.id)"
                     :disabled="locked(group)" @change="toggle(m.id)">
              <span class="msg-body">
                <span class="msg-when">{{ when(m.received_at) }}</span>
                <span class="msg-text">{{ m.body || '(no text — attachment only)' }}</span>
                <span v-if="(m.media || []).length" class="tag">
                  {{ m.media.length }} attachment{{ m.media.length > 1 ? 's' : '' }}
                </span>
              </span>
            </label>
          </div>

        </template>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>Invoices <span class="scope">{{ profileName(state.currentId) }} only</span></h2>
          <button class="btn" @click="startNew">Start blank invoice</button>
        </div>

        <p v-if="!invoices.length" class="note">No invoices yet for {{ profileName(state.currentId) }}.</p>

        <table v-else class="list">
          <tbody>
            <tr v-for="inv in invoices" :key="inv.id" @click="openInvoice(inv.id)">
              <td class="num">#{{ inv.number }}</td>
              <td class="who">{{ inv.job.billTo || '—' }}</td>
              <td><span class="tag" :class="inv.status === 'Sent' ? 'ok' : ''">{{ inv.status }}</span></td>
              <td class="amt">{{ money(inv.total) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- What you can do with the texts you picked, pinned where your thumb already is and
           absent until there is something to act on. -->
      <Transition name="rise">
        <div v-if="selectedCount" class="selbar">
          <div class="selbar-inner">
            <span class="selbar-count">
              {{ selectedCount }} text{{ selectedCount > 1 ? 's' : '' }} selected
            </span>
            <div class="selbar-actions">
              <button class="btn" @click="ignoreSelected">Not a job</button>
              <button class="btn primary" :disabled="state.busy === 'draft'" @click="draftFromSelected">
                {{ state.busy === 'draft' ? 'Drafting…' : 'Draft invoice' }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </div>
  `,
};
