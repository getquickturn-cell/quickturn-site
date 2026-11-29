/**
 * Sign-in with a 6-digit code.
 *
 * A code, not a magic link: a mechanic reads six digits off a text or email and types them here.
 * A link has to open in the same browser the app is running in, which on a phone routinely means
 * it opens in the mail app's built-in browser instead and the session lands nowhere useful.
 */

import { reactive } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

export default {
  setup() {
    const form = reactive({ email: '', code: '', stage: 'email', error: '', busy: false });

    async function sendCode() {
      const email = form.email.trim();
      if (!email) { form.error = 'Enter your email.'; return; }
      form.busy = true;
      form.error = '';
      const result = await store.requestCode(email);
      form.busy = false;
      if (!result.ok) { form.error = result.error; return; }
      form.stage = 'code';
    }

    async function verify() {
      if (!/^\d{6}$/.test(form.code.trim())) { form.error = 'The code is six digits.'; return; }
      form.busy = true;
      form.error = '';
      const result = await store.verifyCode(form.email.trim(), form.code.trim());
      form.busy = false;
      if (!result.ok) form.error = result.error;
    }

    return { form, sendCode, verify, state: store.state };
  },

  template: `
    <div class="card signin">
      <h2>Sign in</h2>

      <p v-if="!state.configured" class="note warn">
        QuickTurn AI is not connected in this browser. Invoices still work and save locally.
      </p>

      <template v-else-if="form.stage === 'email'">
        <p class="note">We'll email you a 6-digit code.</p>
        <div class="row">
          <input v-model="form.email" type="email" inputmode="email" autocomplete="email"
                 placeholder="you@email.com" @keyup.enter="sendCode">
          <button class="btn primary" :disabled="form.busy" @click="sendCode">
            {{ form.busy ? 'Sending…' : 'Send code' }}
          </button>
        </div>
      </template>

      <template v-else>
        <p class="note">Code sent to <b>{{ form.email }}</b>.</p>
        <div class="row">
          <input v-model="form.code" inputmode="numeric" autocomplete="one-time-code"
                 maxlength="6" placeholder="123456" class="code" @keyup.enter="verify">
          <button class="btn primary" :disabled="form.busy" @click="verify">
            {{ form.busy ? 'Checking…' : 'Sign in' }}
          </button>
        </div>
        <button class="btn link" @click="form.stage = 'email'">Use a different email</button>
      </template>

      <p v-if="form.error" class="note warn">{{ form.error }}</p>
    </div>
  `,
};
