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

import { computed, ref } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { normPhone } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const profile = computed(() => store.profile());

    /**
     * The number `sms-inbound` matches an incoming text against, shown back in the exact form it
     * is stored in. A mechanic texting from a number that is not this one gets "we don't
     * recognise this number", and the reason is invisible unless it is spelled out here.
     */
    const smsMatch = computed(() => normPhone(profile.value.textFrom || profile.value.phone));

    const syncing = ref(false);

    /**
     * Pulling is the only way to see another person's invoice edits — the background poll
     * refreshes the inbox alone. It reports the outcome, because "nothing changed" and "the
     * button did nothing" look the same otherwise.
     */
    async function sync() {
      if (syncing.value) return;
      syncing.value = true;
      try {
        await store.atLeast(store.SPIN_MS, () => store.syncNow({ announce: true }));
      } finally {
        syncing.value = false;
      }
    }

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

    /**
     * Removing a mechanic also removes every invoice for them, including sent ones. That is not
     * recoverable from the cloud, so it asks first.
     */
    function confirmRemove() {
      const p = profile.value;
      const warning = invoiceCount.value
        ? `Remove ${p.businessName} and permanently delete ${invoiceCount.value} invoice(s)?`
        : `Remove ${p.businessName}?`;
      if (window.confirm(warning)) store.deleteProfile(p.id);
    }

    return {
      state, profile, smsMatch, invoiceCount, onRestore, confirmRemove, syncing, sync,
      touch: store.touchProfile,
      addProfile: store.addProfile,
      downloadBackup: store.downloadBackup,
      downloadAllCsv: store.downloadAllCsv,
      signOut: store.signOut,
      back: () => { state.view = 'jobs'; },
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <h2>{{ profile.businessName }}</h2>
          <button class="btn" @click="addProfile">+ Add mechanic</button>
        </div>
        <p class="note">
          Switch between mechanics with the picker in the header. Everything on this page applies
          to {{ profile.businessName }} only.
        </p>

        <label>Business name <input v-model="profile.businessName" @input="touch"></label>
        <div class="grid-2">
          <label>Owner name <input v-model="profile.ownerName" @input="touch"></label>
          <label>Email <input v-model="profile.email" type="email" @input="touch"></label>
          <label>Business phone <input v-model="profile.phone" inputmode="tel" @input="touch"></label>
          <label>Cell they text from <span class="opt">if different</span>
            <input v-model="profile.textFrom" inputmode="tel" @input="touch">
          </label>
        </div>
        <label>Address <input v-model="profile.address" @input="touch"></label>

        <p class="note" :class="smsMatch ? 'ok' : 'warn'">
          <template v-if="smsMatch">
            Texts from <b>{{ smsMatch }}</b> reach this mechanic's queue.
          </template>
          <template v-else>
            No phone number set, so texts from this mechanic will not be recognised.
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
          <label>Shop supplies <span class="opt">per job, 0 for none</span>
            <input v-model="profile.shopSupplies" inputmode="decimal" @input="touch">
          </label>
        </div>

        <p class="note inline sub-head">Parts</p>
        <div class="grid-2">
          <label>Parts markup <span class="opt">% they add to their cost</span>
            <input v-model="profile.partsMarkup" inputmode="decimal" @input="touch">
          </label>
          <label>Sales tax <span class="opt">% on parts only</span>
            <input v-model="profile.partsTax" inputmode="decimal" @input="touch">
          </label>
        </div>

        <p class="note inline sub-head">Invoice</p>
        <div class="grid-2">
          <label>Payment terms <input v-model="profile.terms" @input="touch"></label>
          <label>Next invoice number
            <input v-model="profile.nextNumber" inputmode="numeric" @input="touch">
          </label>
        </div>
        <label>How to pay <span class="opt">printed on every invoice</span>
          <textarea v-model="profile.payInstructions" rows="2" @input="touch"
                    placeholder="Zelle to 555-0100, or check to Smith Diesel LLC."></textarea>
        </label>
      </div>

      <div class="card danger">
        <h2>Remove this mechanic</h2>
        <p class="note">
          Deletes {{ profile.businessName }}<template v-if="invoiceCount">
          and their {{ invoiceCount }} invoice(s)</template>. This cannot be undone.
        </p>
        <button class="btn warn-btn" @click="confirmRemove">Remove {{ profile.businessName }}</button>
      </div>

      <div class="card">
        <h2>Export and restore</h2>
        <p class="note">
          <template v-if="state.signedIn">
            Invoices are already saved to the cloud, so a file backup is a spare copy rather than
            the only one. The CSV is the useful export — it imports straight into QuickBooks.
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
        <div class="row wrap">
          <button v-if="state.signedIn" class="btn" :disabled="syncing" @click="sync">
            <span v-if="syncing" class="spinner" aria-hidden="true"></span>
            {{ syncing ? 'Syncing…' : 'Sync now' }}
          </button>
          <button v-if="state.signedIn" class="btn" @click="signOut">Sign out</button>
          <button class="btn link" @click="back">← Back to jobs</button>
        </div>
      </div>
    </div>
  `,
};
