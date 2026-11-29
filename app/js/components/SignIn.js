/**
 * Sign-in with a 6-digit code.
 *
 * A code, not a magic link: a mechanic reads six digits off a text or email and types them here.
 * A link has to open in the same browser the app is running in, which on a phone routinely means
 * it opens in the mail app's built-in browser instead and the session lands nowhere useful.
 */

import { nextTick, onUnmounted, reactive, ref } from '../../vendor/vue.esm-browser.prod.js';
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

/**
 * The range of code lengths Supabase can be configured to send.
 *
 * Email OTP length is a project setting, adjustable from 6 to 10 digits, and changing it in the
 * dashboard does not tell the app. Accepting the range means the two can never disagree again —
 * which they did: the app demanded 6 while the project was sending 8.
 */
const MIN_CODE = 6;
const MAX_CODE = 10;

export default {
  setup() {
    // A failed redirect is reported once, as the starting error, so the reason is visible rather
    // than leaving someone to guess why the link they just clicked did nothing.
    const form = reactive({ email: '', code: '', stage: 'email', error: redirectError, busy: false });
    const resendIn = ref(0);
    const resent = ref(false);
    const codeEl = ref(null);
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
      // Caught here rather than sent, because Supabase answers an address it cannot find with
      // "Signups not allowed for otp" — which reads as the app being broken, not as a typo.
      if (!/^\S+@\S+\.\S+$/.test(email)) {
        form.error = email ? 'That does not look like a complete email address.' : 'Enter your email.';
        return;
      }

      form.busy = true;
      form.error = '';
      resent.value = false;
      const result = await store.requestCode(email);
      form.busy = false;

      if (!result.ok) { form.error = result.error; return; }
      form.stage = 'code';
      resent.value = again;
      startCooldown();

      // Land the cursor in the code box: the next thing anyone does is type the code, and on a
      // phone this also raises the keyboard without a second tap. select() so a resent code
      // overwrites whatever was half-typed rather than appending to it.
      await nextTick();
      if (codeEl.value) { codeEl.value.focus(); codeEl.value.select(); }
    }

    /**
     * Keep only digits as they type, so a code pasted out of an email with a stray space or a
     * dash still goes through instead of being rejected as malformed.
     */
    function onCodeInput() {
      form.code = form.code.replace(/\D/g, '').slice(0, MAX_CODE);
    }

    async function verify() {
      // Deliberately not a fixed length. Supabase's OTP length is a project setting (6 to 10),
      // and hardcoding 6 here while the project was set to 8 silently truncated the code at the
      // input and failed every sign-in. Whatever the dashboard is set to, this accepts it.
      if (!new RegExp(`^\\d{${MIN_CODE},${MAX_CODE}}$`).test(form.code)) {
        form.error = `Enter the code from the email — ${MIN_CODE} to ${MAX_CODE} digits.`;
        return;
      }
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

    return {
      form, resendIn, resent, sendCode, verify, resend, changeEmail, onCodeInput,
      codeEl, maxCode: MAX_CODE, state: store.state,
    };
  },

  template: `
    <div class="card signin">
      <h2>Sign in</h2>

      <p v-if="!state.configured" class="note warn">
        QuickTurn AI is not connected in this browser. Invoices still work and save locally.
      </p>

      <template v-else-if="form.stage === 'email'">
        <p class="note">We'll email you a sign-in code.</p>
        <div class="row">
          <input v-model="form.email" type="email" inputmode="email" autocomplete="email"
                 placeholder="you@email.com" @keyup.enter="sendCode()">
          <button class="btn primary" :disabled="form.busy" @click="sendCode()">
            {{ form.busy ? 'Sending…' : 'Send code' }}
          </button>
        </div>
      </template>

      <template v-else>
        <p class="note ok">
          <template v-if="resent">New code sent to <b>{{ form.email }}</b>. The older one no longer works.</template>
          <template v-else>Code sent to <b>{{ form.email }}</b>.</template>
        </p>

        <div class="row">
          <input v-model="form.code" inputmode="numeric" autocomplete="one-time-code"
                 :maxlength="maxCode" class="code" aria-label="Sign-in code" ref="codeEl"
                 @input="onCodeInput" @keyup.enter="verify">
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
