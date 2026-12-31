/**
 * Admin: hand a batch of uncalled, unassigned leads from one state to a rep, in one step -- or,
 * with "From" set, move uncalled leads from one assignee to another (any state, or all of them).
 *
 * The count of what is available is checked before assigning, so "assign 50" against a state
 * with 12 left says so instead of quietly assigning 12.
 */

import { computed, onMounted, reactive, watch } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

export default {
  setup() {
    const f = reactive({
      states: [], reps: [], assignees: [], from: '', state: '', rep: '', count: 50,
      loading: true, error: '', available: null, more: false, checking: false,
      busy: false, result: null,
    });

    const activeReps = computed(() => f.reps.filter((r) => r.active));

    onMounted(async () => {
      const r = await store.admin('options');
      f.loading = false;
      if (!r.ok) { f.error = r.error; return; }
      f.states = r.data.states || [];
      f.reps = r.data.reps || [];
      f.assignees = r.data.assignees || [];
      if (!f.rep) f.rep = (activeReps.value.find((x) => x.role === 'rep') || activeReps.value[0] || {}).name || '';
    });

    /** '*' is "All states", offered only when moving leads from someone. */
    const ALL = '*';
    const args = () => ({ state: f.state === ALL ? '' : f.state, from: f.from });
    const where = computed(() => (f.state === ALL ? 'all states' : f.state));
    const whose = computed(() => (f.from ? `${f.from}'s uncalled leads` : 'uncalled, unassigned leads'));

    let seq = 0;
    async function check() {
      f.available = null;
      f.result = null;
      if (!f.state) return;
      const mine = ++seq;
      f.checking = true;
      const r = await store.admin('assign-preview', args());
      if (mine !== seq) return;
      f.checking = false;
      if (!r.ok) { f.error = r.error; return; }
      f.error = '';
      f.available = r.data.available;
      f.more = r.data.more;
    }
    watch(() => f.from, () => { if (!f.from && f.state === ALL) f.state = ''; });
    watch(() => [f.state, f.from], check);

    const n = computed(() => Math.floor(Number(f.count)) || 0);
    const sameRep = computed(() => !!f.from && f.from === f.rep);
    const canAssign = computed(() => !f.busy && f.state && f.rep && !sameRep.value && n.value >= 1 && n.value <= 100);
    const availableText = computed(() => {
      if (f.checking) return 'Checking…';
      if (f.available === null) return '';
      if (f.available === 0) return `No ${whose.value} with a phone number in ${where.value}.`;
      return `${f.more ? '100+' : f.available} ${whose.value} in ${where.value}.`;
    });

    async function assign() {
      if (!canAssign.value) return;
      f.busy = true;
      f.error = '';
      f.result = null;
      const sent = { ...args(), count: n.value, rep: f.rep };
      const r = await store.admin('assign', sent);
      f.busy = false;
      if (!r.ok) { f.error = r.error; return; }
      await check();
      f.result = { ...r.data, from: sent.from, rep: sent.rep };
    }

    return { f, ALL, activeReps, availableText, canAssign, sameRep, assign, n };
  },

  template: `
    <div class="card">
      <h2>Assign leads</h2>
      <p class="hint">Uncalled leads only, best first calls and mobile shops first. To move leads from one rep to another, pick who they're from. Follow-ups never move.</p>

      <p v-if="f.loading" class="hint">Loading the Call Tracker…</p>
      <template v-else>
        <label for="as-from">From</label>
        <select id="as-from" v-model="f.from">
          <option value="">Nobody (unassigned leads)</option>
          <option v-for="a in f.assignees" :key="a" :value="a">{{ a }}</option>
        </select>

        <label for="as-state">State</label>
        <select id="as-state" v-model="f.state">
          <option value="" disabled>Pick a state</option>
          <option v-if="f.from" :value="ALL">All states</option>
          <option v-for="s in f.states" :key="s" :value="s">{{ s }}</option>
        </select>
        <p v-if="availableText" class="note">{{ availableText }}</p>

        <label for="as-count">How many</label>
        <input id="as-count" type="number" inputmode="numeric" min="1" max="100" v-model="f.count">

        <label for="as-rep">To</label>
        <select id="as-rep" v-model="f.rep">
          <option v-for="r in activeReps" :key="r.name" :value="r.name">{{ r.name }}{{ r.role === 'admin' ? ' (admin)' : '' }}</option>
        </select>

        <p v-if="sameRep" class="note warn">Those leads are already {{ f.rep }}'s. Pick someone else to give them to.</p>

        <button class="btn primary big assign-btn" :disabled="!canAssign" @click="assign">
          {{ f.busy ? (f.from ? 'Moving…' : 'Assigning…') + ' (about a second each)'
            : (f.from ? 'Move ' + (n || '') + ' from ' + f.from + ' to ' : 'Assign ' + (n || '') + ' to ') + (f.rep || '…') }}
        </button>

        <p v-if="f.result" class="note" :class="f.result.failed.length ? 'warn' : 'ok'">
          {{ f.result.from ? 'Moved' : 'Assigned' }} {{ f.result.assigned }} lead{{ f.result.assigned === 1 ? '' : 's' }}{{ f.result.from ? ' from ' + f.result.from : '' }} to {{ f.result.rep }}.
          <template v-if="f.result.found < f.result.asked"> Only {{ f.result.found }} were available.</template>
          <template v-if="f.result.failed.length"> {{ f.result.failed.length }} couldn't be updated in Notion: {{ f.result.failed.join(', ') }}.</template>
        </p>
      </template>

      <p v-if="f.error" class="note warn">{{ f.error }}</p>
    </div>
  `,
};
