/**
 * Sign-in with a 6-digit code.
 *
 * A code, not a magic link: a mechanic reads six digits off a text or email and types them here.
 * A link has to open in the same browser the app is running in, which on a phone routinely means
 * it opens in the mail app's built-in browser instead and the session lands nowhere useful.
 */

import { computed, onUnmounted, reactive, ref } from '../../vendor/vue.esm-browser.prod.js';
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

    /**
     * How many digit cells to draw.
     *
     * Not a fixed number, because the project's OTP length is a dashboard setting between 6 and
     * 10 and the app deliberately accepts any of them. Six cells to start, growing if the code
     * turns out to be longer — rather than drawing ten boxes for a six-digit code, or six for an
     * eight-digit one and looking like it will not fit.
     */
    const cellCount = computed(() => Math.min(Math.max(MIN_CODE, form.code.length), MAX_CODE));

    /** Clicking anywhere on the cells focuses the one real input underneath them. */
    const focusCode = () => codeEl.value && codeEl.value.focus();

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
      codeEl, cellCount, focusCode, maxCode: MAX_CODE, state: store.state,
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
          <!-- One real input behind the cells, rather than a box per digit. Separate inputs
               break pasting a code and break the phone's own SMS autofill, which are the two
               ways anyone actually enters this. -->
          <div class="code-field" @click="focusCode">
            <input ref="codeEl" v-model="form.code" inputmode="numeric"
                   autocomplete="one-time-code" :maxlength="maxCode" class="code-input"
                   aria-label="Sign-in code" @input="onCodeInput" @keyup.enter="verify">
            <div class="code-cells" aria-hidden="true">
              <span v-for="i in cellCount" :key="i" class="code-cell"
                    :class="{ filled: form.code[i - 1], next: i - 1 === form.code.length }">
                {{ form.code[i - 1] || '' }}
              </span>
            </div>
          </div>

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
