/**
 * The review screen: one invoice, start to sent.
 *
 * Two deliberate choices drive the layout:
 *
 *  1. Every charge shows its money as the mechanic types. The old page kept the totals in a
 *     separate card further down, so you edited hours in one place and found out what they cost
 *     somewhere else. Here the labor row reads "3 hr x $125 = $375.00" while you type the 3.
 *  2. What is missing is stated at the top, in words, and blocks sending. The AI's questions sit
 *     beside it. The old page dropped both into a toast that vanished after four seconds, which
 *     is why a draft with no customer name looked finished.
 */

import { computed, onMounted, ref, watch } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { calc, money, num, pricesInProse, smsSegments, termsOf } from '../core.js';
import { renderInvoicePng } from '../render-invoice.js';
import InvoicePaper from './InvoicePaper.js';
import SourceMessages from './SourceMessages.js';

export default {
  components: { InvoicePaper, SourceMessages },

  setup() {
    const state = store.state;
    const notes = ref('');
    const showTruck = ref(false);
    const showDrafting = ref(false);
    const showHeard = ref(false);

    /**
     * The texts and voice memos this invoice was drafted from.
     *
     * Read from the inbox rather than from anything drafting left behind, so it still works after
     * a reload, in another browser, and a week later -- which is when somebody comes back to
     * re-check an invoice they were unsure about. Before the invoice is saved the ids are the
     * ones picked in the queue; after it is saved the messages carry its id instead.
     */
    const sourceMessages = computed(() => {
      if (state.draftMessageIds.length) {
        return state.inbox.filter((m) => state.draftMessageIds.includes(m.id));
      }
      return state.editingId ? store.messagesFor(state.editingId) : [];
    });

    // The mechanic this invoice bills as, which is whoever sent the texts behind it -- not
    // whoever the header picker is showing.
    const profile = computed(() => store.draftProfile());
    const totals = computed(() => calc(profile.value, state.draft));
    const missing = computed(() => store.missing());
    const missingDetails = computed(() => store.missingDetails());
    /**
     * The message box. Follows the job until somebody types in it, then holds still.
     *
     * Writable computed rather than a plain ref so there is no moment where the box is empty
     * while a suggestion exists: the getter falls back to the generated ask, and clearing the
     * box puts the suggestion back rather than leaving a blank.
     */
    const askMessage = computed({
      get: () => store.askMessageText(),
      set: (value) => { store.state.askText = value; },
    });

    // The button follows the box, not the job: an admin with something to say to a mechanic can
    // say it from here even on a job with nothing missing.
    const canAsk = computed(() => askMessage.value.trim().length > 0);

    const when = (iso) => new Date(iso).toLocaleString([], {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });

    /** What this will actually cost to send, before anyone presses the button. */
    const askCost = computed(() => {
      const { chars, segments, unicode } = smsSegments(askMessage.value);
      if (!chars) return 'Nothing to send yet.';
      return `${chars} characters, ${segments === 1 ? '1 text' : `${segments} texts`}`
        + (unicode ? ' — a special character in here halves what fits in one.' : '');
    });

    /** Which of the banner's gaps this field is. Lets the form show where, not only what. */
    const needs = (label) => missing.value.includes(label);

    // The stranded-price gap carries the amount in its label, so it cannot be matched by name.
    // The work box is where that money is sitting, so that is the box to mark.
    const priceInWork = computed(() => pricesInProse(state.draft).length > 0);
    const invoiceNumber = computed(() => store.currentInvoice().number);

    /** A charge's own amount, so each row can show what it contributes. */
    const partAmount = (part) => {
      if (part.customerSupplied) return 0;
      const each = Math.round(num(part.cost) * (1 + num(profile.value.partsMarkup) / 100) * 100) / 100;
      return Math.round((num(part.qty) || 1) * each * 100) / 100;
    };

    /**
     * The drafting panel used to vanish once the invoice had line items, so a receipt photo
     * that arrived after the first draft could not reach it — the part just never got billed.
     * It stays reachable now, folded away once there is something to fold behind.
     */
    const draftingOpen = computed(() => !totals.value.lines.length || showDrafting.value);

    const hasContext = computed(() =>
      !!notes.value.trim() || state.photos.length > 0 || state.draftMessageIds.length > 0);

    async function onPhotos(event) {
      await store.addPhotos(event.target.files);
      event.target.value = '';
    }

    /**
     * A saved invoice that has not been sent can be thrown away — a mis-drafted job is common
     * enough that the team needs a way out. A sent one cannot: the customer has seen it.
     */
    const deletable = computed(() => {
      const saved = state.editingId && state.invoices.find((i) => i.id === state.editingId);
      return saved && saved.status !== 'Sent' ? saved : null;
    });

    function discard() {
      if (!deletable.value) return;
      if (!window.confirm(`Delete draft invoice #${deletable.value.number}?`)) return;
      store.deleteInvoice(deletable.value.id);
      store.startNew();
      // Back to the list it came from, not the queue — that is where you were.
      state.queueTab = 'invoices';
      state.view = 'jobs';
    }

    // ---- QuickBooks ----
    // Status once per visit, and the "already in QuickBooks as #1007" line per invoice.
    onMounted(async () => { await store.loadQuickBooks(); store.loadQbCustomers(profile.value.id); });
    watch(() => profile.value.id, (id) => store.loadQbCustomers(id));
    watch(() => state.editingId, (id) => store.loadQbSync(id), { immediate: true });
    const qbConnected = computed(() => store.qbConnected(profile.value.id));
    const qbCompany = computed(() => store.qbConnectionFor(profile.value.id)?.company_name || 'QuickBooks');
    const qbSync = computed(() => (state.editingId && state.qbSync[state.editingId]) || null);
    const qbSyncMatches = computed(() => !qbSync.value
      || Math.abs(num(qbSync.value.qbo_total) - num(qbSync.value.our_total)) < 0.01);

    // The Bill to name against their QuickBooks customers, live as it is typed.
    const qbCustomers = computed(() => state.qbCustomers[profile.value.id] || []);
    const custMatch = computed(() => (qbConnected.value && qbCustomers.value.length && state.draft.billTo
      ? store.draftCustomerMatch() : { kind: 'none', options: [] }));

    return {
      qbCustomers, custMatch, useQbCustomer: store.useQbCustomer, undoQbNameFix: store.undoQbNameFix,
      qbConnected, qbCompany, qbSync, qbSyncMatches,
      sendToQuickBooks: store.sendToQuickBooks,
      state, notes, showTruck, showDrafting, draftingOpen, showHeard, sourceMessages, profile, totals, missing, missingDetails, needs, invoiceNumber, partAmount, hasContext,
      canAsk, askMessage, askCost, when,
      // Only on the way open. `toggle` fires both ways, and reloading on close would spend a
      // round trip to update something nobody is looking at.
      onThread: (e) => { if (e.target.open) store.loadThread(); },
      money, num, termsOf, onPhotos, deletable, discard, priceInWork,
      draftWithAI: () => store.draftWithAI(notes.value),
      touchDraft: store.touchDraft,
      addPart: store.addPart,
      removePart: store.removePart,
      addExtra: store.addExtra,
      removeExtra: store.removeExtra,
      removePhoto: store.removePhoto,
      save: () => { store.saveInvoice(); store.toast('Saved'); },
      textInvoice: () => store.textInvoiceToMechanic(renderInvoicePng),
      askMechanic: store.askMechanicForMissing,
      downloadCsv: store.downloadCsv,
      // The texted image is drawn on a canvas, not from this preview, so it is worth being able
      // to look at the real one.
      saveImage: () => store.downloadInvoiceImage(renderInvoicePng),
      print: () => window.print(),
      back: store.leaveReview,
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <h2>
            Invoice #{{ invoiceNumber }}
            <span class="scope">{{ state.editingId ? 'saved as a draft' : 'saves as you type' }}</span>
          </h2>
          <button class="btn link" @click="back">← Jobs</button>
        </div>

        <p v-if="missing.length" class="note warn">
          <b>Needs before sending:</b> {{ missing.join(', ') }}
        </p>

        <p v-if="missingDetails.length" class="note warn">
          <b>{{ profile.businessName }} is missing</b> {{ missingDetails.join(', ') }}.
          Add it in Settings — without it the customer gets a bill they cannot pay.
        </p>

        <div v-if="state.questions.length" class="note ask">
          <b>Confirm with the mechanic:</b>
          <ul><li v-for="(q, i) in state.questions" :key="i">{{ q }}</li></ul>
        </div>

        <!-- What the mechanic actually sent, beside the invoice built from it. Checking one
             against the other is the whole job during the pilot, and it used to mean going back
             to the queue in another tab. The recording is here too: a transcript can mishear a
             number, and hearing it is the only way to catch that. -->
        <div v-if="sourceMessages.length" class="sent-in">
          <p class="sent-in-head">What the mechanic sent</p>
          <SourceMessages :messages="sourceMessages" show-when />
        </div>

        <!-- Only while drafting, and only for anything the messages cannot show: a photo read
             by the AI, or a memo that failed to transcribe. -->
        <template v-if="state.heard.length">
          <button class="btn link" @click="showHeard = !showHeard">
            {{ showHeard ? 'Hide' : 'Show' }} exactly what the AI was given
          </button>
          <div v-if="showHeard" class="note heard">
            <p v-for="(line, i) in state.heard" :key="i">{{ line }}</p>
          </div>
        </template>
      </div>

      <!-- Open by default on an empty invoice, a click away once there is one. -->
      <button v-if="totals.lines.length && !showDrafting" class="btn subtle"
              @click="showDrafting = true">
        + Add a late photo or more notes
      </button>

      <div v-if="draftingOpen" class="card">
        <div class="card-head">
          <h2>{{ totals.lines.length ? 'Add to this invoice' : "Draft it from the mechanic's words" }}</h2>
          <button v-if="totals.lines.length" class="btn link" @click="showDrafting = false">Hide</button>
        </div>
        <p v-if="totals.lines.length" class="note">
          Drafting again only fills blanks — anything already on the invoice is left alone.
        </p>
        <p v-if="state.draftMessageIds.length" class="note">
          Using {{ state.draftMessageIds.length }} text(s) from the queue.
        </p>
        <textarea v-model="notes" rows="4"
                  placeholder="Paste or type what the mechanic said. Voice memos and photos from their texts are read automatically."></textarea>

        <div class="row wrap">
          <label class="btn file">
            Add receipt photo
            <input type="file" accept="image/*" multiple @change="onPhotos">
          </label>
          <button class="btn primary" :disabled="!hasContext || state.busy === 'draft'"
                  @click="draftWithAI">
            {{ state.busy === 'draft' ? 'Drafting…' : 'Draft with QuickTurn AI' }}
          </button>
        </div>

        <ul v-if="state.photos.length" class="chips">
          <li v-for="(photo, i) in state.photos" :key="i">
            {{ photo.name }} <button class="btn x" @click="removePhoto(i)">×</button>
          </li>
        </ul>
      </div>

      <!-- Who and what -->
      <div class="card">
        <h2>Job</h2>

        <label>Bill to
          <input v-model="state.draft.billTo" :class="{ gap: needs('who to bill') }"
                 @input="touchDraft" placeholder="Mountain Freight LLC"
                 :list="qbCustomers.length ? 'qb-customer-list' : null" autocomplete="off">
        </label>
        <datalist v-if="qbCustomers.length" id="qb-customer-list">
          <option v-for="c in qbCustomers" :key="c.qboId" :value="c.name"></option>
        </datalist>
        <!-- How the name stands against their QuickBooks customers -->
        <p v-if="state.qbNameFix && state.draft.billTo === state.qbNameFix.to" class="note ok cust-note">
          Changed "{{ state.qbNameFix.from }}" to <strong>{{ state.qbNameFix.to }}</strong> to match
          {{ qbCompany }}. <button class="btn link" @click="undoQbNameFix">Undo</button>
        </p>
        <p v-else-if="custMatch.kind === 'exact'" class="note ok cust-note">
          ✓ Matches <strong>{{ custMatch.customer.name }}</strong> in {{ qbCompany }}.
          <button v-if="state.draft.billTo !== custMatch.customer.name" class="btn link"
                  @click="useQbCustomer(custMatch.customer, { quiet: true })">Use their spelling</button>
        </p>
        <p v-else-if="custMatch.kind === 'close' || custMatch.kind === 'suggest'" class="note warn cust-note">
          Not spelled like any customer in {{ qbCompany }}. Did you mean:
          <button v-for="c in custMatch.options" :key="c.qboId" class="btn chip" @click="useQbCustomer(c)">{{ c.name }}</button>
        </p>
        <p v-else-if="custMatch.kind === 'new'" class="note cust-note">
          New customer: they'll be added to {{ qbCompany }} when this invoice is sent.
        </p>

        <div class="grid-2">
          <label>Date
            <input v-model="state.draft.date" type="date" :class="{ gap: needs('job date') }"
                   @input="touchDraft">
          </label>
          <label>PO number
            <input v-model="state.draft.po" :disabled="state.draft.noPo"
                   :class="{ gap: needs('a PO number, or the no-PO box ticked') }" @input="touchDraft">
            <label class="check sub-check">
              <input type="checkbox" v-model="state.draft.noPo" @change="touchDraft">
              This job has no PO
            </label>
          </label>
        </div>

        <label>What was done
          <textarea v-model="state.draft.work" rows="3"
                    :class="{ gap: needs('what was done') || priceInWork }"
                    @input="touchDraft"
                    placeholder="Replaced starter, tested charging system."></textarea>
        </label>

        <button class="btn link" @click="showTruck = !showTruck">
          {{ showTruck ? 'Hide' : 'Add' }} truck &amp; contact details
        </button>

        <div v-if="showTruck" class="sub">
          <div class="grid-2">
            <label>Unit <input v-model="state.draft.unit" @input="touchDraft"></label>
            <label>Vehicle <input v-model="state.draft.vehicle" @input="touchDraft"></label>
            <label>VIN <input v-model="state.draft.vin" @input="touchDraft"></label>
            <label>Mileage <input v-model="state.draft.mileage" inputmode="numeric" @input="touchDraft"></label>
            <label>Contact <input v-model="state.draft.billContact" @input="touchDraft"></label>
            <label>Address <input v-model="state.draft.billAddress" @input="touchDraft"></label>
          </div>
          <label>Notes for the customer <span class="opt">optional</span>
            <textarea v-model="state.draft.note" rows="2" @input="touchDraft"
                      placeholder="Recommend replacing the belt within 5,000 miles."></textarea>
          </label>
        </div>
      </div>

      <!-- Time -->
      <div class="card">
        <h2>Time</h2>

        <div class="charge">
          <label class="charge-input">Labor hours
            <input v-model="state.draft.laborHours" inputmode="decimal"
                   :class="{ gap: needs('labor hours or a flat charge') }" @input="touchDraft">
          </label>
          <span class="charge-math">
            × {{ money(profile.laborRate) }}/hr
            <b>{{ money(num(state.draft.laborHours) * num(profile.laborRate)) }}</b>
          </span>
        </div>

        <div class="charge">
          <label class="charge-input">Drive hours
            <input v-model="state.draft.driveHours" inputmode="decimal" @input="touchDraft">
          </label>
          <span class="charge-math">
            × {{ money(profile.driveRate) }}/hr
            <b>{{ money(num(state.draft.driveHours) * num(profile.driveRate)) }}</b>
          </span>
        </div>

        <label class="check">
          <input type="checkbox" v-model="state.draft.roadCall" @change="touchDraft">
          Road call <span class="charge-math"><b>{{ money(profile.roadCallFee) }}</b></span>
        </label>

        <label v-if="num(profile.afterHoursFee) || state.draft.afterHours" class="check">
          <input type="checkbox" v-model="state.draft.afterHours" @change="touchDraft">
          After-hours / emergency call-out
          <span class="charge-math"><b>{{ money(profile.afterHoursFee) }}</b></span>
        </label>
        <p v-if="state.draft.afterHours && !num(profile.afterHoursFee)" class="note">
          This was an after-hours call, but {{ profile.businessName }} has no after-hours fee in
          Settings, so nothing extra is charged.
        </p>

        <label class="charge-input">Payment terms
          <input v-model="state.draft.terms" :placeholder="termsOf(profile, {})" @input="touchDraft">
        </label>

        <label v-if="num(profile.shopSupplies)" class="check">
          <input type="checkbox" v-model="state.draft.includeSupplies" @change="touchDraft">
          Shop supplies <span class="charge-math"><b>{{ money(profile.shopSupplies) }}</b></span>
        </label>
      </div>

      <!-- Parts -->
      <div class="card">
        <div class="card-head">
          <h2>Parts</h2>
          <span class="note inline">
            Enter what {{ profile.businessName }} paid.
            <template v-if="num(profile.partsMarkup)">
              Their {{ num(profile.partsMarkup) }}% markup is added for you.
            </template>
            <template v-else>No markup is set for them.</template>
          </span>
        </div>

        <div v-for="(part, i) in state.draft.parts" :key="i" class="part">
          <input v-model="part.desc" class="part-desc" placeholder="Starter, remanufactured" @input="touchDraft">
          <input v-model="part.qty" class="part-qty" inputmode="decimal" placeholder="1" @input="touchDraft">
          <input v-model="part.cost" class="part-cost" inputmode="decimal" placeholder="cost"
                 :disabled="part.customerSupplied"
                 :class="{ gap: part.desc && !part.customerSupplied && !num(part.cost) }"
                 @input="touchDraft">
          <span class="part-amt">{{ money(partAmount(part)) }}</span>
          <button class="btn x" @click="removePart(i)">×</button>

          <label class="check sub-check part-supplied">
            <input type="checkbox" v-model="part.customerSupplied" @change="touchDraft">
            Customer supplied this — list it, don't bill it
          </label>
        </div>

        <button class="btn" @click="addPart">+ Add part</button>
      </div>

      <!-- Other charges -->
      <div class="card">
        <h2>Other charges</h2>
        <div v-for="(extra, i) in state.draft.extras" :key="i" class="part">
          <input v-model="extra.desc" class="part-desc" placeholder="Shop rag disposal" @input="touchDraft">
          <input v-model="extra.amount" class="part-cost" inputmode="decimal" placeholder="amount" @input="touchDraft">
          <span class="part-amt">{{ money(num(extra.amount)) }}</span>
          <button class="btn x" @click="removeExtra(i)">×</button>
        </div>
        <button class="btn subtle" @click="addExtra">+ Add a charge</button>
      </div>

      <!-- The document itself, so what gets checked is what the customer receives. -->
      <div class="card preview-card">
        <div class="preview-head">
          <h2>What the customer sees</h2>
          <div class="row wrap">
            <button class="btn link" @click="saveImage">Save the texted image</button>
            <button class="btn link" @click="print">Print / PDF</button>
          </div>
        </div>
        <InvoicePaper />
      </div>

      <!-- Sending, directly under the document it sends. No totals here: they are on the
           invoice a few inches above, and printing the same numbers twice invites them to
           disagree. Not sticky either — it is the end of the page, so it can just be there. -->
      <div class="card">
        <!-- Editable on purpose. The generated ask is a starting point, not a rule, and the
             same box doubles as the way to text a mechanic anything else about this job. -->
        <!-- A native <details>, so the open/closed state needs no variable of its own and the
             keyboard behaviour is already right. Fetched on open rather than with the screen:
             most invoices never need it, and this screen is the one the pilot sits on all day. -->
        <details class="thread" @toggle="onThread">
          <summary>Texts with this mechanic</summary>
          <p v-if="state.threadStatus" class="note">{{ state.threadStatus }}</p>
          <div class="thread-scroll">
            <div v-for="m in state.thread" :key="m.id" class="msg-row">
              <span class="msg-when">
                <strong>{{ m.mine ? 'QuickTurn' : 'Mechanic' }}</strong> · {{ when(m.at) }}
                <span v-if="m.mine && m.kind !== 'ask'"> · {{ m.kind }}</span>
              </span>
              <span class="msg-text" :class="{ muted: !m.body }">
                {{ m.body || (m.media === 1 ? '1 attachment' : m.media + ' attachments') }}
              </span>
            </div>
          </div>
        </details>

        <p class="note inline sub-head">Message to the mechanic</p>
        <label class="sr-only" for="ask-text">Message to the mechanic</label>
        <textarea id="ask-text" rows="3" v-model="askMessage"
                  placeholder="Type a message to text this mechanic"></textarea>
        <p class="note">{{ askCost }}</p>

        <div class="actions">
          <button class="btn primary big"
                  :disabled="missing.length > 0 || missingDetails.length > 0 || state.busy === 'send'"
                  @click="textInvoice">
            {{ state.busy === 'send' ? 'Sending…' : 'Send invoice to mechanic' }}
          </button>
          <button class="btn" :disabled="!canAsk || state.busy === 'ask'" @click="askMechanic">
            {{ state.busy === 'ask' ? 'Texting…' : 'Text the mechanic' }}
          </button>
          <button class="btn green" @click="save">Save draft</button>
          <button v-if="qbConnected" class="btn qb-send"
                  :disabled="missing.length > 0 || state.qbBusy === 'send'" @click="sendToQuickBooks">
            {{ state.qbBusy === 'send' ? 'Sending…' : (qbSync ? 'Update in QuickBooks' : 'Send to QuickBooks') }}
          </button>
          <button class="btn" @click="downloadCsv">QuickBooks CSV</button>
          <button v-if="deletable" class="btn warn-btn" @click="discard">Delete draft</button>
        </div>

        <p v-if="state.qbMsg" class="note"
           :class="state.qbOk === null ? '' : (state.qbOk ? 'ok' : 'warn')">
          {{ state.qbMsg }}
        </p>
        <p v-else-if="qbSync" class="note" :class="qbSyncMatches ? 'ok' : 'warn'">
          In {{ qbCompany }} as invoice #{{ qbSync.qbo_doc }}, {{ money(qbSync.qbo_total) }}.
          <template v-if="!qbSyncMatches">QuickTurn says {{ money(qbSync.our_total) }}, so check the tax there.</template>
        </p>

        <p v-if="state.sendStatus" class="note"
           :class="state.sendOk === null ? '' : (state.sendOk ? 'ok' : 'warn')">
          {{ state.sendStatus }}
        </p>
        <p v-else-if="missing.length || missingDetails.length" class="note">
          Sending is off until the gaps above are filled in.
        </p>
        <!-- Both halves spelled out, because they go to different places and are for different
             people: the image is what the customer eventually sees, the CSV is what goes into
             the mechanic's books. Somebody checking an invoice should know what is about to
             leave, and to whom. -->
        <p v-else class="note">
          Texts the invoice image to {{ profile.textFrom || profile.phone || 'the mechanic' }}
          for them to forward to their customer, and emails
          <template v-if="qbConnected">a PDF copy to {{ profile.email || 'the mechanic' }}. It also
            goes straight into their QuickBooks ({{ qbCompany }}), and the email tells them not to
            import the CSV.</template>
          <template v-else>the QuickBooks CSV and a PDF copy to {{ profile.email || 'the mechanic' }}
            for their own books.</template>
        </p>
      </div>
    </div>
  `,
};
