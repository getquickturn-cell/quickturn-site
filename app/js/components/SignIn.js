/**
 * Sign-in with a 6-digit code.
 *
 * A code, not a magic link: a mechanic reads six digits off a text or email and types them here.
 * A link has to open in the same browser the app is running in, which on a phone routinely means
 * it opens in the mail app's built-in browser instead and the session lands nowhere useful.
 */

import { onUnmounted, reactive, ref } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { redirectError } from '../cloud.js';

/**
 * Seconds before a resend is allowed.
 *
 * Supabase rate-limits its own OTP endpoint, and hitting that limit returns an error that reads
 * like a bad email address — so the button has to hold the user back rather than let them find out
 * by being locked out. Long enough for a slow inbox, short enough not to feel broken.
 */
const RESEND_COOLDOWN = 30;

export default {
  setup() {
    // A failed redirect is reported once, as the starting error, so the reason is visible rather
    // than leaving someone to guess why the link they just clicked did nothing.
    const form = reactive({ email: '', code: '', stage: 'email', error: redirectError, busy: false });
    const resendIn = ref(0);
    const resent = ref(false);
    let timer = null;

    function startCooldown() {
      resendIn.value = RESEND_COOLDOWN;
      clearInterval(timer);
      timer = setInterval(() => {
        resendIn.value -= 1;
        if (resendIn.value <= 0) clearInterval(timer);
      }, 1000);
    }

    // The component unmounts the moment sign-in succeeds, so the interval has to be cleaned up
    // or it keeps firing against a ref nothing is rendering.
    onUnmounted(() => clearInterval(timer));

    async function sendCode({ again = false } = {}) {
      const email = form.email.trim();
      if (!email) { form.error = 'Enter your email.'; return; }

      form.busy = true;
      form.error = '';
      resent.value = false;
      const result = await store.requestCode(email);
      form.busy = false;

      if (!result.ok) { form.error = result.error; return; }
      form.stage = 'code';
      resent.value = again;
      startCooldown();
    }

    async function verify() {
      if (!/^\d{6}$/.test(form.code.trim())) { form.error = 'The code is six digits.'; return; }
      form.busy = true;
      form.error = '';
      const result = await store.verifyCode(form.email.trim(), form.code.trim());
      form.busy = false;
      if (!result.ok) form.error = result.error;
    }

    /** A fresh code invalidates the old one, so clear the box they may have half-typed into. */
    function resend() {
      form.code = '';
      sendCode({ again: true });
    }

    function changeEmail() {
      form.stage = 'email';
      form.code = '';
      form.error = '';
      resent.value = false;
      resendIn.value = 0;
      clearInterval(timer);
    }

    return { form, resendIn, resent, sendCode, verify, resend, changeEmail, state: store.state };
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
                 placeholder="you@email.com" @keyup.enter="sendCode()">
          <button class="btn primary" :disabled="form.busy" @click="sendCode()">
            {{ form.busy ? 'Sending…' : 'Send code' }}
          </button>
        </div>
      </template>

      <template v-else>
        <p class="note" :class="resent ? 'ok' : ''">
          <template v-if="resent">New code sent to <b>{{ form.email }}</b>. The older one no longer works.</template>
          <template v-else>Code sent to <b>{{ form.email }}</b>.</template>
        </p>

        <div class="row">
          <input v-model="form.code" inputmode="numeric" autocomplete="one-time-code"
                 maxlength="6" placeholder="123456" class="code" @keyup.enter="verify">
          <button class="btn primary" :disabled="form.busy" @click="verify">
            {{ form.busy ? 'Checking…' : 'Sign in' }}
          </button>
        </div>

        <div class="row wrap">
          <button class="btn link" :disabled="form.busy || resendIn > 0" @click="resend">
            {{ resendIn > 0 ? 'Resend in ' + resendIn + 's' : 'Resend code' }}
          </button>
          <button class="btn link" @click="changeEmail">Use a different email</button>
        </div>
      </template>

      <p v-if="form.error" class="note warn">{{ form.error }}</p>
    </div>
  `,
};
