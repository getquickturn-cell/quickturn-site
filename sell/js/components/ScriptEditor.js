/**
 * Admin: edit the call script and objections without a code change.
 *
 * Works on a copy, so nothing a rep sees changes until Save. `{rep}` in any line becomes the
 * caller's own name on their screen.
 */

import { computed, reactive } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { DEFAULT_SCRIPT, blankBranch, blankObjection, blankStep, cloneScript } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const e = reactive({ draft: cloneScript(state.script), busy: false, error: '' });

    const dirty = computed(() => JSON.stringify(e.draft) !== JSON.stringify(state.script));

    const move = (arr, i, by) => {
      const j = i + by;
      if (j < 0 || j >= arr.length) return;
      const [x] = arr.splice(i, 1);
      arr.splice(j, 0, x);
    };
    const remove = (arr, i) => arr.splice(i, 1);

    /** Only one step can be the close, since that is where "Go to the close" jumps. */
    function setClose(i) {
      e.draft.steps.forEach((s, k) => { s.isClose = k === i; });
    }

    async function save() {
      e.busy = true;
      e.error = '';
      const r = await store.saveScript(e.draft);
      e.busy = false;
      if (!r.ok) { e.error = r.error; return; }
      e.draft = cloneScript(state.script);
      store.toast('Script saved. Reps see it on their next reload.');
    }

    async function reset() {
      if (!confirm('Put back the built-in script? Your edits will be gone.')) return;
      e.busy = true;
      const r = await store.saveScript(null);
      e.busy = false;
      if (!r.ok) { e.error = r.error; return; }
      e.draft = cloneScript(DEFAULT_SCRIPT);
      store.toast('Back to the built-in script.');
    }

    const discard = () => { e.draft = cloneScript(state.script); e.error = ''; };

    return {
      state, e, dirty, move, remove, setClose, save, reset, discard,
      addStep: () => e.draft.steps.push(blankStep()),
      addObjection: () => e.draft.objections.push(blankObjection()),
      addBranch: (o) => o.branches.push(blankBranch()),
    };
  },

  template: `
    <div class="stack script-editor">
      <div class="card">
        <h2>Call script</h2>
        <p class="hint">
          {{ state.scriptIsCustom ? 'Reps are using your edited script.' : 'Reps are using the built-in script.' }}
          Write <b>{rep}</b> where the caller's own name goes.
        </p>
        <div class="actions">
          <button class="btn primary" :disabled="!dirty || e.busy" @click="save">{{ e.busy ? 'Saving…' : 'Save script' }}</button>
          <button class="btn" :disabled="!dirty || e.busy" @click="discard">Discard changes</button>
          <button v-if="state.scriptIsCustom" class="btn link" :disabled="e.busy" @click="reset">Reset to built-in</button>
        </div>
        <p v-if="e.error" class="note warn">{{ e.error }}</p>
      </div>

      <div class="card">
        <h2>Steps</h2>
        <div v-for="(s, i) in e.draft.steps" :key="'s' + i" class="edit-block">
          <div class="edit-head">
            <b>{{ i + 1 }}.</b>
            <input v-model="s.title" placeholder="Step title" aria-label="Step title">
            <button class="btn x" :disabled="i === 0" aria-label="Move up" @click="move(e.draft.steps, i, -1)">↑</button>
            <button class="btn x" :disabled="i === e.draft.steps.length - 1" aria-label="Move down" @click="move(e.draft.steps, i, 1)">↓</button>
            <button class="btn x" aria-label="Remove step" @click="remove(e.draft.steps, i)">×</button>
          </div>
          <textarea v-model="s.say" rows="3" placeholder="What to say" aria-label="What to say"></textarea>
          <textarea v-model="s.tip" rows="2" placeholder="Tip (optional)" aria-label="Tip"></textarea>
          <label class="check"><input type="radio" name="close-step" :checked="s.isClose" @change="setClose(i)"> This is the close (where "Go to the close" jumps)</label>
        </div>
        <button class="btn subtle" @click="addStep">+ Add a step</button>
      </div>

      <div class="card">
        <h2>Objections</h2>
        <div v-for="(o, i) in e.draft.objections" :key="'o' + i" class="edit-block">
          <div class="edit-head">
            <input v-model="o.q" placeholder="What they say" aria-label="Objection">
            <button class="btn x" :disabled="i === 0" aria-label="Move up" @click="move(e.draft.objections, i, -1)">↑</button>
            <button class="btn x" :disabled="i === e.draft.objections.length - 1" aria-label="Move down" @click="move(e.draft.objections, i, 1)">↓</button>
            <button class="btn x" aria-label="Remove objection" @click="remove(e.draft.objections, i)">×</button>
          </div>
          <textarea v-model="o.say" rows="3" placeholder="The answer" aria-label="Answer"></textarea>
          <textarea v-model="o.tip" rows="2" placeholder="Tip (optional)" aria-label="Tip"></textarea>
          <label class="check"><input type="checkbox" v-model="o.close"> Show "Go to the close"</label>

          <div v-for="(b, j) in o.branches" :key="'b' + j" class="edit-block branch-edit">
            <div class="edit-head">
              <input v-model="b.q" placeholder="If he says…" aria-label="Follow-up answer">
              <button class="btn x" aria-label="Remove" @click="remove(o.branches, j)">×</button>
            </div>
            <textarea v-model="b.say" rows="2" placeholder="The answer" aria-label="Answer"></textarea>
            <textarea v-model="b.tip" rows="2" placeholder="Tip (optional)" aria-label="Tip"></textarea>
            <label class="check"><input type="checkbox" v-model="b.close"> Show "Go to the close"</label>
          </div>
          <button class="btn link" @click="addBranch(o)">+ Add a follow-up answer</button>
        </div>
        <button class="btn subtle" @click="addObjection">+ Add an objection</button>
      </div>
    </div>
  `,
};
