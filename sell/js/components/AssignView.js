/**
 * Admin: hand a batch of uncalled, unassigned leads from one state to a rep, in one step.
 *
 * The count of what is available is checked before assigning, so "assign 50" against a state
 * with 12 left says so instead of quietly assigning 12.
 */

import { computed, onMounted, reactive, watch } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

export default {
  setup() {
    const f = reactive({
      states: [], reps: [], state: '', rep: '', count: 50,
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
      if (!f.rep) f.rep = (activeReps.value.find((x) => x.role === 'rep') || activeReps.value[0] || {}).name || '';
    });

    async function check() {
      f.available = null;
      f.result = null;
      if (!f.state) return;
      f.checking = true;
      const r = await store.admin('assign-preview', { state: f.state });
      f.checking = false;
      if (!r.ok) { f.error = r.error; return; }
      f.error = '';
      f.available = r.data.available;
      f.more = r.data.more;
    }
    watch(() => f.state, check);

    const n = computed(() => Math.floor(Number(f.count)) || 0);
    const canAssign = computed(() => !f.busy && f.state && f.rep && n.value >= 1 && n.value <= 100);
    const availableText = computed(() => {
      if (f.checking) return 'Checking…';
      if (f.available === null) return '';
      if (f.available === 0) return `No uncalled, unassigned leads with a phone number in ${f.state}.`;
      return `${f.more ? '100+' : f.available} uncalled, unassigned leads in ${f.state}.`;
    });

    async function assign() {
      if (!canAssign.value) return;
      f.busy = true;
      f.error = '';
      f.result = null;
      const r = await store.admin('assign', { state: f.state, count: n.value, rep: f.rep });
      f.busy = false;
      if (!r.ok) { f.error = r.error; return; }
      f.result = r.data;
      check();
    }

    return { f, activeReps, availableText, canAssign, assign, n };
  },

  template: `
    <div class="card">
      <h2>Assign leads</h2>
      <p class="hint">Uncalled leads with no one assigned, best first calls and mobile shops first.</p>

      <p v-if="f.loading" class="hint">Loading the Call Tracker…</p>
      <template v-else>
        <label for="as-state">State</label>
        <select id="as-state" v-model="f.state">
          <option value="" disabled>Pick a state</option>
          <option v-for="s in f.states" :key="s" :value="s">{{ s }}</option>
        </select>
        <p v-if="availableText" class="note">{{ availableText }}</p>

        <label for="as-count">How many</label>
        <input id="as-count" type="number" inputmode="numeric" min="1" max="100" v-model="f.count">

        <label for="as-rep">To</label>
        <select id="as-rep" v-model="f.rep">
          <option v-for="r in activeReps" :key="r.name" :value="r.name">{{ r.name }}{{ r.role === 'admin' ? ' (admin)' : '' }}</option>
        </select>

        <button class="btn primary big assign-btn" :disabled="!canAssign" @click="assign">
          {{ f.busy ? 'Assigning… (about a second each)' : 'Assign ' + (n || '') + ' to ' + (f.rep || '…') }}
        </button>

        <p v-if="f.result" class="note" :class="f.result.failed.length ? 'warn' : 'ok'">
          Assigned {{ f.result.assigned }} lead{{ f.result.assigned === 1 ? '' : 's' }} to {{ f.rep }}.
          <template v-if="f.result.found < f.result.asked"> Only {{ f.result.found }} were available.</template>
          <template v-if="f.result.failed.length"> {{ f.result.failed.length }} couldn't be updated in Notion: {{ f.result.failed.join(', ') }}.</template>
        </p>
      </template>

      <p v-if="f.error" class="note warn">{{ f.error }}</p>
    </div>
  `,
};
