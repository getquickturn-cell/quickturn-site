/**
 * Admin: add reps, turn them off and on, set their daily goal.
 *
 * Turning a rep off locks them out on their very next tap. Their leads stay assigned to them in
 * the Call Tracker until somebody reassigns them, so nothing they were working is lost.
 */

import { onMounted, reactive } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

export default {
  setup() {
    const s = reactive({
      reps: [], assignees: [], loading: true, error: '', busy: '',
      add: { email: '', name: '', role: 'rep' }, adding: false, addError: '',
      goals: {},
    });

    async function load() {
      const r = await store.admin('options');
      s.loading = false;
      if (!r.ok) { s.error = r.error; return; }
      s.error = '';
      s.reps = r.data.reps || [];
      s.assignees = r.data.assignees || [];
      s.goals = Object.fromEntries(s.reps.map((x) => [x.user_id, x.daily_goal]));
    }
    onMounted(load);

    /** Assigned To names that do not have a rep yet: who can be added. */
    const free = () => s.assignees.filter((n) => !s.reps.some((r) => r.name === n));

    async function add() {
      s.adding = true;
      s.addError = '';
      const r = await store.admin('rep-add', { ...s.add });
      s.adding = false;
      if (!r.ok) { s.addError = r.error; return; }
      store.toast(`${s.add.name} added. They can sign in with ${s.add.email} now.`);
      s.add = { email: '', name: '', role: 'rep' };
      load();
    }

    async function update(rep, patch, done) {
      s.busy = rep.user_id;
      const r = await store.admin('rep-update', { userId: rep.user_id, ...patch });
      s.busy = '';
      if (!r.ok) { store.toast(r.error); return; }
      store.toast(r.data.warning || done);
      load();
    }

    const toggle = (rep) => update(rep, { active: !rep.active },
      rep.active ? `${rep.name} is off. Their leads stay assigned to them.` : `${rep.name} is back on.`);
    const setGoal = (rep) => update(rep, { dailyGoal: Number(s.goals[rep.user_id]) }, `${rep.name}'s goal saved.`);
    const setRole = (rep, role) => update(rep, { role }, `${rep.name} is now ${role === 'admin' ? 'an admin' : 'a rep'}.`);

    const me = () => (store.state.me ? store.state.me.email : '');

    return { s, free, add, toggle, setGoal, setRole, me };
  },

  template: `
    <div class="stack">
      <div class="card">
        <h2>Reps</h2>
        <p v-if="s.loading" class="hint">Loading…</p>
        <p v-if="s.error" class="note warn">{{ s.error }}</p>

        <div v-for="r in s.reps" :key="r.user_id" class="rep-row">
          <div class="rep-name">
            <b>{{ r.name }}</b>
            <span class="hint">{{ r.email }} · {{ r.role }}</span>
            <span v-if="!r.active" class="tag warn">off</span>
          </div>
          <div class="rep-actions">
            <label class="goal-input">Goal
              <input type="number" inputmode="numeric" min="1" max="500" v-model="s.goals[r.user_id]" @change="setGoal(r)">
            </label>
            <template v-if="r.email !== me()">
              <button class="btn" :disabled="s.busy === r.user_id" @click="setRole(r, r.role === 'admin' ? 'rep' : 'admin')">
                {{ r.role === 'admin' ? 'Make rep' : 'Make admin' }}
              </button>
              <button class="btn" :class="r.active ? 'warn-btn' : 'green'" :disabled="s.busy === r.user_id" @click="toggle(r)">
                {{ r.active ? 'Turn off' : 'Turn on' }}
              </button>
            </template>
            <span v-else class="hint">you</span>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>Add a rep</h2>
        <p class="hint">Their name has to be one of the Assigned To options in the Call Tracker. Add it there first if it's new.</p>

        <label for="rep-email">Email</label>
        <input id="rep-email" type="email" inputmode="email" autocomplete="off" v-model="s.add.email" placeholder="rep@email.com">

        <label for="rep-name">Name</label>
        <select id="rep-name" v-model="s.add.name">
          <option value="" disabled>Pick their Assigned To name</option>
          <option v-for="n in free()" :key="n" :value="n">{{ n }}</option>
        </select>

        <label for="rep-role">Role</label>
        <select id="rep-role" v-model="s.add.role">
          <option value="rep">Rep: sees only their own leads</option>
          <option value="admin">Admin: sees everything, assigns leads</option>
        </select>

        <button class="btn primary add-btn" :disabled="s.adding || !s.add.email || !s.add.name" @click="add">
          {{ s.adding ? 'Adding…' : 'Add rep' }}
        </button>
        <p v-if="s.addError" class="note warn">{{ s.addError }}</p>
      </div>
    </div>
  `,
};
