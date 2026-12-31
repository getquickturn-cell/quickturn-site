/**
 * The root: the header, the admin tabs, and whichever screen is open.
 *
 * Here rather than in app.js so the tests can import it (app.js mounts on import, which needs a
 * real DOM) -- the same split as the invoice app.
 */

import { computed } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

import SignIn from './SignIn.js';
import DialerView from './DialerView.js';
import AssignView from './AssignView.js';
import StatsView from './StatsView.js';
import RepsView from './RepsView.js';
import ScriptEditor from './ScriptEditor.js';

const SCREENS = { dial: 'DialerView', assign: 'AssignView', stats: 'StatsView', reps: 'RepsView', script: 'ScriptEditor' };

export default {
  components: { SignIn, DialerView, AssignView, StatsView, RepsView, ScriptEditor },

  setup() {
    const state = store.state;
    const signedOut = computed(() => !state.signedIn);
    const admin = computed(() => store.isAdmin());

    const view = computed(() => {
      if (signedOut.value) return 'SignIn';
      if (state.blocked || !state.me) return '';
      return SCREENS[state.view] || 'DialerView';
    });

    const tabs = [
      { key: 'dial', label: 'Dial' },
      { key: 'assign', label: 'Assign' },
      { key: 'stats', label: 'Stats' },
      { key: 'reps', label: 'Reps' },
      { key: 'script', label: 'Script' },
    ];

    return {
      state, view, signedOut, admin, tabs,
      setView: store.setView,
      signOut: store.signOut,
      retry: store.boot,
      email: computed(() => store.email()),
    };
  },

  template: `
    <header class="top">
      <span class="brand">
        <img class="brand-mark" src="../media/quickturn-mark-56.png" alt="" width="34" height="34">
        QuickTurn <span class="brand-sub">Sales</span>
      </span>
      <div v-if="!signedOut" class="top-right">
        <span v-if="state.me" class="who-am-i">{{ state.me.name }}</span>
        <button class="btn link" @click="signOut">Sign out</button>
      </div>
    </header>

    <nav v-if="admin && !signedOut" class="admin-tabs" aria-label="Screens">
      <button v-for="t in tabs" :key="t.key" class="tab-btn" :class="{ on: state.view === t.key }"
              :aria-current="state.view === t.key ? 'page' : null" @click="setView(t.key)">
        {{ t.label }}
      </button>
    </nav>

    <main class="page" :class="{ 'page-center': signedOut }">
      <component v-if="view" :is="view" />

      <div v-else-if="state.blocked" class="card state-card">
        <b>Can't open the dialer</b>
        <p>{{ state.blocked }}</p>
        <p class="hint">Signed in as {{ email || 'this email' }}.</p>
        <button class="btn" @click="signOut">Use a different email</button>
      </div>

      <div v-else-if="state.loadError" class="card state-card">
        <b>Can't reach QuickTurn</b>
        <p>{{ state.loadError }}</p>
        <button class="btn primary" @click="retry">Try again</button>
      </div>

      <div v-else class="card state-card">
        <span class="spinner big" aria-hidden="true"></span>
        <p>Loading…</p>
      </div>
    </main>

    <div class="toast" :class="{ on: state.toast }" role="status">{{ state.toast }}</div>
  `,
};
