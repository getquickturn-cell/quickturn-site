/**
 * Settings: who the mechanic is, what they charge, and the account.
 *
 * Deliberately out of the invoicing flow. These values are set once when a mechanic is onboarded
 * and then rarely touched, so on the old page they occupied the two cards at the very top —
 * above the work. Moving them here is most of what made the main screen readable.
 *
 * Ordered by how specific it is: this mechanic's details, then their rates, then removing them,
 * then data that spans every mechanic, then the account itself.
 */

import { computed, onMounted, ref, watch } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { phoneClashes as findPhoneClashes, smsPhonesOf } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const profile = computed(() => store.profile());

    /**
     * Two unrelated kinds of setting shared one page: what a mechanic charges, and how the team's
     * own account and data work. Reading top to bottom you went from one mechanic's labour rate
     * to signing the whole team out, which is why it read as a jumble.
     */
    const tab = ref('mechanic');

    /** Mechanics you can edit. The last entry adds one, as the header picker used to. */
    const ADD = '__add__';
    const mechanics = computed(() => store.activeProfiles());

    function pickMechanic(event) {
      const chosen = event.target.value;
      // Snap back first, or the select sits showing "Add a mechanic" while a profile loads.
      event.target.value = state.currentId;
      if (chosen === ADD) store.addProfile();
      else store.selectProfile(chosen);
    }

    /**
     * Every number `sms-inbound` will match an incoming text against, shown in the exact form it
     * is stored in. A mechanic texting from a number that is on none of them gets "we don't
     * recognise this number", and the reason is invisible unless it is spelled out here.
     */
    const smsMatches = computed(() => smsPhonesOf(profile.value));

    // Every other profile, archived included: archiving does not release the number.
    const phoneClashes = computed(() => findPhoneClashes(profile.value, state.profiles));

    const invoiceCount = computed(() =>
      state.invoices.filter((i) => i.profileId === state.currentId).length);

    /**
     * Restoring replaces every profile and invoice and then pushes the result to the shared
     * cloud. A stale file would overwrite the whole team's data, so it says what it is about to
     * destroy and waits for an answer. It is the most destructive control in the app.
     */
    async function onRestore(event) {
      const file = event.target.files[0];
      event.target.value = '';
      if (!file) return;

      const warning = `Replace all ${state.profiles.length} mechanic(s) and `
        + `${state.invoices.length} invoice(s) with the contents of this file?\n\n`
        + 'This overwrites the cloud copy for everyone on the team and cannot be undone.';
      if (window.confirm(warning)) await store.restoreBackup(file);
    }

    const archivedMechanics = computed(() => store.archivedProfiles());

    /** Nothing is editable until the stored settings have arrived. See `settingsLoaded`. */
    const settingsReady = computed(() => state.signedIn && state.settingsLoaded);

    /**
     * Archiving keeps everything. This used to be a delete, and `invoices.mechanic_id` is
     * declared `on delete cascade`, so it took every invoice that mechanic ever had out of the
     * database with it — including sent ones, for everyone, permanently.
     */
    function confirmArchive() {
      const p = profile.value;
      const warning = `Archive ${p.businessName}?

`
        + `Their ${invoiceCount.value} invoice(s) and all their rates are kept, and you can `
        + 'bring them back from the archive at any time.';
      if (window.confirm(warning)) store.archiveProfile(p.id);
    }

    // ---- QuickBooks ----
    // Checked when Settings opens and again when you switch mechanic, so a mechanic who just
    // finished connecting on their own phone shows as connected without a reload.
    onMounted(() => store.loadQuickBooks());
    watch(() => state.currentId, () => { state.qbLink = ''; });
    // Once connected, look up their QuickBooks numbering so a clash is caught before it happens.
    watch(() => [profile.value.id, store.qbConnected(profile.value.id)],
      ([id, on]) => { if (on) store.loadQbNumbers(id); }, { immediate: true });
    const qbNumbers = computed(() => state.qbNumbers[profile.value.id] || null);
    const qbNext = computed(() => store.nextNumberFor(profile.value));
    const qbClash = computed(() => !!qbNumbers.value && qbNumbers.value.highest >= qbNext.value);
    const qb = computed(() => store.qbConnectionFor(profile.value.id));
    const qbLinkHere = computed(() => state.qbLinkFor === profile.value.id ? state.qbLink : '');
    const qbCopied = ref(false);

    async function connectQuickBooks() {
      qbCopied.value = false;
      await store.makeQuickBooksLink(profile.value.id);
    }

    async function copyQbLink() {
      try {
        await navigator.clipboard.writeText(qbLinkHere.value);
        qbCopied.value = true;
      } catch (_) {
        store.toast('Could not copy. Select the link and copy it by hand.');
      }
    }

    function confirmQbDisconnect() {
      const name = qb.value?.company_name || 'their QuickBooks';
      if (window.confirm(`Disconnect ${profile.value.businessName} from ${name}?\n\n`
        + 'New invoices stop going into QuickBooks. Invoices already there stay there. '
        + 'They can connect again any time with a new link.')) {
        store.disconnectQuickBooks(profile.value.id);
      }
    }

    return {
      qbNumbers, qbNext, qbClash,
      continueQbNumbering: () => store.continueQuickBooksNumbering(profile.value),
      qb, qbLinkHere, qbCopied, connectQuickBooks, copyQbLink, confirmQbDisconnect,
      refreshQuickBooks: store.loadQuickBooks,
      state, profile, smsMatches, phoneClashes, invoiceCount, onRestore, confirmArchive, archivedMechanics, tab,
      mechanics, pickMechanic, addValue: ADD, settingsReady,
      touchSettings: store.touchSettings,
      touchAutoPilot: store.touchAutoPilot,
      addNotifyNumber: store.addNotifyNumber,
      removeNotifyNumber: store.removeNotifyNumber,
      restoreProfile: store.restoreProfile,
      touch: store.touchProfile,
      downloadBackup: store.downloadBackup,
      downloadAllCsv: store.downloadAllCsv,
      signOut: store.signOut,
    };
  },

  template: `
    <div class="stack">
      <nav class="tabs settings-tabs">
        <button class="tab-btn" :class="{ on: tab === 'mechanic' }" @click="tab = 'mechanic'">
          {{ profile.businessName }}
        </button>
        <button class="tab-btn" :class="{ on: tab === 'admin' }" @click="tab = 'admin'">
          QuickTurn admin
        </button>
      </nav>

      <template v-if="tab === 'mechanic'">
      <div class="card">
        <div class="card-head">
          <h2>Editing</h2>
          <label class="mech-select">
            <span class="sr-only">Which mechanic to edit</span>
            <select :value="state.currentId" @change="pickMechanic">
              <option v-for="m in mechanics" :key="m.id" :value="m.id">{{ m.businessName }}</option>
              <option disabled>──────────</option>
              <option :value="addValue">+ Add a mechanic</option>
            </select>
          </label>
        </div>
        <p class="note">Everything below applies to {{ profile.businessName }} only.</p>
      </div>

      <div class="card">
        <h2>Business details</h2>

        <label>Business name <input v-model="profile.businessName" @input="touch"></label>
        <div class="grid-2">
          <label>Owner name <input v-model="profile.ownerName" @input="touch"></label>
          <label>Email <span class="opt">where their QuickBooks CSV is sent</span>
            <input v-model="profile.email" type="email" @input="touch">
          </label>
          <label>Business phone <input v-model="profile.phone" inputmode="tel" @input="touch"></label>
          <label>Address <input v-model="profile.address" @input="touch"></label>
        </div>

        <p class="note inline sub-head">Numbers they text from</p>
        <p class="note">
          Up to three — their own cell, a spouse's, a helper's. A text from a number that is on
          none of them is not recognised, and the job is lost.
        </p>
        <div class="grid-2">
          <label>Their cell
            <input v-model="profile.textFrom" inputmode="tel" @input="touch">
          </label>
          <label>Second number <span class="opt">optional</span>
            <input v-model="profile.textFrom2" inputmode="tel" @input="touch">
          </label>
          <label>Third number <span class="opt">optional</span>
            <input v-model="profile.textFrom3" inputmode="tel" @input="touch">
          </label>
        </div>

        <!-- Two profiles on one number is not untidiness, it decides money: the inbound match
             takes whichever row the database hands back first, so the same job can bill at one
             rate today and another tomorrow. It has already happened once, and nothing said so. -->
        <p v-for="clash in phoneClashes" :key="clash.id" class="note warn">
          {{ clash.numbers.join(', ') }} is also on
          <strong>{{ clash.businessName }}</strong>{{ clash.archived ? ' (archived)' : '' }}.
          A text from that number could bill as either mechanic, at either of their rates.
          Clear the number on whichever profile is not in use — archiving alone does not free it.
        </p>

        <p class="note" :class="smsMatches.length ? 'ok' : 'warn'">
          <template v-if="smsMatches.length">
            Texts from {{ smsMatches.join(', ') }} reach this mechanic's queue.
          </template>
          <template v-else>
            No number set, so texts from this mechanic will not be recognised.
          </template>
        </p>
      </div>

      <div class="card">
        <h2>Rates</h2>

        <p class="note inline sub-head">Labor and travel</p>
        <div class="grid-2">
          <label>Labor rate <span class="opt">per hour</span>
            <input v-model="profile.laborRate" inputmode="decimal" @input="touch">
          </label>
          <label>Drive rate <span class="opt">per hour</span>
            <input v-model="profile.driveRate" inputmode="decimal" @input="touch">
          </label>
          <label>Road-call fee <span class="opt">per call-out</span>
            <input v-model="profile.roadCallFee" inputmode="decimal" @input="touch">
          </label>
          <label>After-hours fee <span class="opt">emergency call-out, added on top; 0 for none</span>
            <input v-model="profile.afterHoursFee" inputmode="decimal" @input="touch">
          </label>
          <label>Shop supplies <span class="opt">per job, 0 for none</span>
            <input v-model="profile.shopSupplies" inputmode="decimal" @input="touch">
          </label>
        </div>

        <p class="note inline sub-head">Parts</p>
        <div class="grid-2">
          <label>Parts markup <span class="opt">% they add to their cost</span>
            <input v-model="profile.partsMarkup" inputmode="decimal" @input="touch">
          </label>
          <label>Sales tax <span class="opt">% on parts, and labor if checked below</span>
            <input v-model="profile.partsTax" inputmode="decimal" @input="touch">
          </label>
          <label class="check">
            <input type="checkbox" v-model="profile.taxLabor" @change="touch">
            Charge sales tax on labor too <span class="opt">some states tax repair labor</span>
          </label>
        </div>

        <!-- Their invoices, their way: copied from one of their own invoices at setup, so the
             bookkeeper sees the layout they already use, not QuickTurn's. -->
        <p class="note inline sub-head">Invoice style <span class="opt">match how their own invoices look</span></p>
        <div class="grid-2">
          <label>Labor line name <span class="opt">their product/service, e.g. Repair</span>
            <input v-model="profile.laborItem" @input="touch" placeholder="Labor">
          </label>
          <label>Parts line name <span class="opt">e.g. Parts</span>
            <input v-model="profile.partsItem" @input="touch" placeholder="Parts">
          </label>
          <label class="check">
            <input type="checkbox" v-model="profile.workOnLabor" @change="touch">
            Write the work done on the labor line
          </label>
          <label class="check">
            <input type="checkbox" v-model="profile.lumpParts" @change="touch">
            All parts on one line <span class="opt">instead of a line per part</span>
          </label>
          <!-- Not about what we charge -- about what their invoice email tells them to do with
               the CSV. QuickBooks refuses to import an invoice CSV while sales tax is on, so
               the two answers need opposite instructions. -->
          <label>Sales tax in their QuickBooks <span class="opt">decides how they file this</span>
            <select v-model="profile.qbSalesTax" @change="touch">
              <option value="">Not sure yet</option>
              <option value="off">Off — the CSV imports</option>
              <option value="on">On — QuickBooks blocks CSV import</option>
            </select>
          </label>
        </div>
        <p v-if="profile.qbSalesTax === 'on'" class="note">
          QuickBooks will not import an invoice CSV while sales tax is switched on. Their emails
          will tell them to enter the invoice from the PDF, or pass it to their bookkeeper.
        </p>

        <p class="note inline sub-head">Invoice</p>
        <div class="grid-2">
          <label>Payment terms <span class="opt">default; a job can say otherwise</span>
            <input v-model="profile.terms" @input="touch" placeholder="Due on receipt"></label>
          <label>Next invoice number
            <input v-model="profile.nextNumber" inputmode="numeric" @input="touch">
          </label>
        </div>
        <label>How to pay <span class="opt">optional — printed on the invoice when filled in</span>
          <textarea v-model="profile.payInstructions" rows="2" @input="touch"
                    placeholder="Zelle to 555-0100, or check to Smith Diesel LLC."></textarea>
        </label>
      </div>

      <div class="card">
        <h2>QuickBooks
          <span v-if="state.qbEnv === 'sandbox'" class="scope">test mode</span>
        </h2>

        <p v-if="!state.signedIn" class="note warn">Sign in to connect QuickBooks.</p>
        <p v-else-if="state.qbError" class="note warn">{{ state.qbError }}</p>
        <p v-else-if="!state.qbLoaded" class="note">Checking QuickBooks…</p>

        <template v-else-if="qb && !qb.needs_reconnect">
          <p class="note ok">
            Connected to <strong>{{ qb.company_name || 'their QuickBooks' }}</strong>.
            When an invoice is sent to {{ profile.businessName }}, it is added to their
            QuickBooks too, with the customer, line items and sales tax.
          </p>
          <p v-if="qbClash" class="note warn">
            Their QuickBooks already has invoices up to <strong>#{{ qbNumbers.highest }}</strong>,
            and QuickTurn's next invoice is #{{ qbNext }}. That number may already be one of theirs,
            and QuickBooks won't take a second invoice with the same number. Carry on from their
            numbering so every invoice stays unique.
          </p>
          <p v-else-if="qbNumbers && qbNumbers.count" class="note">
            Invoice numbers are fine: their QuickBooks goes up to #{{ qbNumbers.highest }}, and
            QuickTurn's next is #{{ qbNext }}.
          </p>
          <div class="row wrap">
            <button v-if="qbClash" class="btn primary" @click="continueQbNumbering">
              Start QuickTurn at #{{ qbNumbers.highest + 1 }}
            </button>
            <button class="btn" :disabled="state.qbBusy === 'disconnect'" @click="confirmQbDisconnect">
              {{ state.qbBusy === 'disconnect' ? 'Disconnecting…' : 'Disconnect QuickBooks' }}
            </button>
          </div>
        </template>

        <template v-else>
          <p v-if="qb && qb.needs_reconnect" class="note warn">
            The connection to {{ qb.company_name || 'their QuickBooks' }} stopped working (it was
            revoked or expired). Invoices are not going into QuickBooks until they connect again.
          </p>
          <p v-else class="note">
            Connect {{ profile.businessName }}'s QuickBooks Online and every invoice sent to them
            goes straight into their books. No CSV to import, and it works with sales tax on.
          </p>

          <div class="row wrap">
            <button class="btn qb-connect" :disabled="state.qbBusy === 'link'" @click="connectQuickBooks">
              {{ state.qbBusy === 'link' ? 'Making the link…' : 'Connect to QuickBooks' }}
            </button>
            <button class="btn link" @click="refreshQuickBooks">Check again</button>
          </div>

          <div v-if="qbLinkHere" class="qb-link-box">
            <p class="note">
              The mechanic has to sign in to <strong>their own</strong> QuickBooks. If they are
              with you, open the link and hand them the screen. Otherwise copy it and email it to
              them (not by text: our texting registration does not allow links). It works once,
              for 7 days.
            </p>
            <div class="row wrap">
              <a class="btn primary" :href="qbLinkHere" target="_blank" rel="noopener">Open the sign-in</a>
              <button class="btn" @click="copyQbLink">{{ qbCopied ? 'Copied' : 'Copy link' }}</button>
            </div>
            <p class="note">When they have clicked Connect, press <strong>Check again</strong>.</p>
          </div>
        </template>
      </div>

      <div class="card">
        <h2>Archive this mechanic</h2>
        <p class="note">
          Takes {{ profile.businessName }} out of the picker and keeps everything —
          <template v-if="invoiceCount">their {{ invoiceCount }} invoice(s), </template>rates and
          phone numbers all stay, and they can be brought back below.
        </p>
        <button class="btn" @click="confirmArchive">Archive {{ profile.businessName }}</button>
      </div>

      </template>

      <template v-else>
      <div class="card">
        <h2>Text us when a job comes in</h2>
        <p class="note">
          Texts every number below once per job — including from a number that is not set up
          yet, so an unrecognised one is not the job that gets lost.
        </p>

        <p v-if="state.settingsError" class="note warn">{{ state.settingsError }}</p>
        <p v-else-if="!state.signedIn" class="note warn">
          Sign in to change this. It is a team setting, kept in the cloud rather than in this
          browser, so it means the same thing for everyone.
        </p>

        <label class="toggle-row">
          <span>Text us when a new job arrives</span>
          <span class="toggle">
            <input type="checkbox" v-model="state.settings.notifyOnNewJob"
                   :disabled="!settingsReady" @change="touchSettings">
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>

        <p class="note inline sub-head">Numbers to text</p>
        <div v-for="(entry, i) in state.settings.notifyNumbers" :key="i" class="alert-row">
          <label class="sr-only" :for="'alert-' + i">Number {{ i + 1 }}</label>
          <input :id="'alert-' + i" v-model="state.settings.notifyNumbers[i]" inputmode="tel"
                 placeholder="(385) 438-8995" :disabled="!settingsReady" @input="touchSettings">
          <button class="btn" :disabled="!settingsReady" @click="removeNotifyNumber(i)">
            Remove
          </button>
        </div>
        <div class="row wrap">
          <button class="btn" :disabled="!settingsReady" @click="addNotifyNumber">
            Add a number
          </button>
        </div>
      </div>

      <div class="card">
        <h2>Let QuickTurn work on its own</h2>

        <p v-if="state.settingsError" class="note warn">{{ state.settingsError }}</p>
        <p v-else-if="!state.signedIn" class="note warn">
          Sign in to change this. It is a team setting, kept in the cloud rather than in this
          browser, so it means the same thing for everyone.
        </p>

        <label class="toggle-row">
          <span>Ask the mechanic for anything missing</span>
          <span class="toggle">
            <input type="checkbox" v-model="state.settings.autoAskMissing"
                   :disabled="!settingsReady" @change="touchSettings">
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>
        <p class="toggle-note">
          Texts the mechanic the short list of what a job is missing. Their reply joins the
          same job. Asks twice, then leaves it for a person.
        </p>

        <label class="toggle-row">
          <span>Do everything automatically</span>
          <span class="toggle">
            <input type="checkbox" v-model="state.settings.autoPilot"
                   :disabled="!settingsReady" @change="touchAutoPilot">
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>
        <p class="toggle-note">
          Drafts the invoice, checks it, and texts it to the mechanic. Switches asking on too.
          <strong>Nobody sees these before the mechanic does.</strong>
        </p>
      </div>

      <div class="card">
        <h2>Mechanics <span class="scope">{{ archivedMechanics.length }} archived</span></h2>
        <p class="note">
          Archived mechanics are out of the header picker, not gone. Their invoices, rates and
          phone numbers are all intact and come back with them.
        </p>
        <p v-if="!archivedMechanics.length" class="note">Nothing archived.</p>
        <div v-for="m in archivedMechanics" :key="m.id" class="archived-row">
          <span class="archived-name">{{ m.businessName }}</span>
          <button class="btn" @click="restoreProfile(m.id)">Bring back</button>
        </div>
      </div>

      <div class="card">
        <h2>Export and restore</h2>
        <p class="note">
          <template v-if="state.signedIn">
            Invoices are already saved to the cloud, so a file backup is a spare copy rather than
            the only one. The CSV is the useful export — it imports into QuickBooks, unless that
            mechanic has sales tax switched on, which makes QuickBooks refuse the import.
          </template>
          <template v-else>
            Not signed in, so a downloaded file is the only copy of this work.
          </template>
        </p>
        <div class="row wrap">
          <button class="btn" @click="downloadAllCsv">All invoices as CSV</button>
          <button class="btn" @click="downloadBackup">Download backup file</button>
          <label class="btn file">
            Restore from file
            <input type="file" accept="application/json" @change="onRestore">
          </label>
        </div>
      </div>

      <div class="card">
        <h2>Account</h2>
        <p class="note">
          <template v-if="state.signedIn">
            Signed in<template v-if="state.email"> as <b>{{ state.email }}</b></template>.
            Invoices sync to the cloud and are shared with the team.
          </template>
          <template v-else>Not signed in. Invoices save in this browser only.</template>
        </p>
        <div v-if="state.signedIn" class="row wrap">
          <button class="btn" @click="signOut">Sign out</button>
        </div>
      </div>
      </template>
    </div>
  `,
};
