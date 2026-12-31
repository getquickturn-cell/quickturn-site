/**
 * The script under the lead card: Script and Objections tabs.
 *
 * Objections open in place, and most end in "Go to the close", which flips back to the Script
 * tab and scrolls to the Close step -- the move a rep makes mid-call when an objection is
 * handled, without having to hunt for where they were.
 */

import { computed, nextTick, ref, watch } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { fillRep } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const closeEl = ref(null);
    const flash = ref(false);
    const panel = ref(null);

    const name = computed(() => (state.me && state.me.name) || '');
    const say = (text) => fillRep(text, name.value);

    // The step marked as the close, or the one titled Close if none is marked.
    const closeIndex = computed(() => {
      const steps = state.script.steps || [];
      const marked = steps.findIndex((s) => s.isClose);
      return marked >= 0 ? marked : steps.findIndex((s) => /^close$/i.test(String(s.title).trim()));
    });

    function setPanel(which) {
      state.scriptPanel = which;
      // Closing every open objection when leaving the tab, so the next lead starts clean.
      if (which === 'script' && panel.value) {
        panel.value.querySelectorAll('details[open]').forEach((d) => { d.open = false; });
      }
    }

    // A new lead starts with every objection closed, as Danny's page did.
    watch(() => (store.current() || {}).pageId, () => setPanel('script'));

    async function goToClose() {
      setPanel('script');
      await nextTick();
      const el = Array.isArray(closeEl.value) ? closeEl.value[0] : closeEl.value;
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flash.value = true;
      setTimeout(() => { flash.value = false; }, 1200);
    }

    return { state, say, closeIndex, closeEl, flash, panel, setPanel, goToClose };
  },

  template: `
    <section class="script" aria-label="Call script">
      <div class="seg" role="tablist" aria-label="Script or objections">
        <button role="tab" id="tab-script" aria-controls="panel-script" :aria-selected="state.scriptPanel === 'script'" @click="setPanel('script')">Script</button>
        <button role="tab" id="tab-obj" aria-controls="panel-obj" :aria-selected="state.scriptPanel === 'obj'" @click="setPanel('obj')">Objections</button>
      </div>

      <div v-show="state.scriptPanel === 'script'" role="tabpanel" id="panel-script" aria-labelledby="tab-script">
        <div v-for="(s, i) in state.script.steps" :key="'s' + i"
             :ref="i === closeIndex ? 'closeEl' : undefined"
             class="step" :class="{ flash: flash && i === closeIndex }">
          <h4>{{ s.title }}</h4>
          <p v-if="s.say" class="say">{{ say(s.say) }}</p>
          <p v-if="s.tip" class="tip">{{ say(s.tip) }}</p>
        </div>
      </div>

      <div v-show="state.scriptPanel === 'obj'" role="tabpanel" id="panel-obj" aria-labelledby="tab-obj" ref="panel">
        <details v-for="(o, i) in state.script.objections" :key="'o' + i" class="objection">
          <summary>{{ o.q }}</summary>
          <div class="ans">
            <p v-if="o.say" class="say">{{ say(o.say) }}</p>
            <p v-if="o.tip" class="tip">{{ say(o.tip) }}</p>
            <details v-for="(b, j) in o.branches" :key="'b' + j" class="branch">
              <summary>{{ b.q }}</summary>
              <div class="ans">
                <p v-if="b.say" class="say">{{ say(b.say) }}</p>
                <p v-if="b.tip" class="tip">{{ say(b.tip) }}</p>
                <button v-if="b.close" class="go" @click="goToClose">→ Go to the close</button>
              </div>
            </details>
            <button v-if="o.close" class="go" @click="goToClose">→ Go to the close</button>
          </div>
        </details>
      </div>
    </section>
  `,
};
