import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import { adjustedLevel, shiftStats, type AdjustmentKind } from "../rules/adjustment.js";
import type { Action, Attack, CreatureI18n, Spellcasting } from "@pf2/schema";
import {
  applyEndOfTurn,
  CONDITIONS,
  dyingMax,
  dyingOnGain,
  onDroppedToZero,
  onHealedAboveZero,
  woundedOnRecover,
  type ConditionSlug,
  type Expiry,
} from "../rules/conditions.js";
import { type Iwr } from "../rules/damage.js";
import { damageTaken } from "../rules/damageTaken.js";
import { abilityLimit } from "../rules/abilityLimits.js";
import type { CustomEffect } from "../rules/effects.js";
import { rollFormula } from "../rules/dice.js";
import type { Combatant, Encounter, EndOfTurnEvent, Entry, Player, SaveRequest, SustainedEffect } from "./types.js";

export type Lang = "en" | "fr";

/** Fields a caller supplies to create a combatant; the rest is derived. */
export interface CombatantSeed {
  kind: "pc" | "creature";
  name: string;
  creatureId?: string;
  label?: string;
  hp: { current: number; max: number } | null;
  ac: number | null;
  saves: { fortitude: number; reflex: number; will: number } | null;
  level: number;
  /** Populated from the creature record when added from the dataset. */
  iwr?: Iwr | null;
  /** Populated from the creature record when added from the dataset. */
  reactions?: { name: string; trigger: string }[];
  /** Populated from the creature record when added from the dataset. */
  attacks?: Attack[];
  /** Populated from the creature record when added from the dataset. */
  actions?: Action[];
  /** Populated from the creature record when added from the dataset. */
  spellcasting?: Spellcasting[];
  /** Populated from the creature record's `perception` when added from the
   * dataset, or carried over from `Player.initiativeModifier` for a PC. */
  initiativeModifier?: number | null;
  /** Set for a `kind: "pc"` seed: which roster player this combatant is. */
  playerId?: string;
  /** A French overlay to seed directly — production callers (QuickAdd)
   * never set this; overlays are resolved at render time instead.
   * See `Combatant.i18n`. */
  i18n?: CreatureI18n | null;
}

let combatantSeq = 0;
/** Disambiguates effect ids made in the same millisecond. */
let effectSeq = 0;
let entrySeq = 0;

function nextCombatantId(): string {
  combatantSeq += 1;
  return `c${combatantSeq}`;
}

function nextEntryId(): string {
  entrySeq += 1;
  return `e${entrySeq}`;
}

/** Ids are always `c<n>`/`e<n>` from the counters above — parses the number
 * back out, or null for anything else (defensive; every id the store itself
 * ever produces matches). */
function seqOf(id: string, prefix: string): number | null {
  if (!id.startsWith(prefix)) return null;
  const n = Number(id.slice(prefix.length));
  return Number.isFinite(n) ? n : null;
}

/**
 * `combatantSeq`/`entrySeq` are module-level counters, so a page reload
 * starts them back at 0 while IndexedDB still holds combatants/entries
 * numbered far higher — the very next add would then mint an id that
 * collides with one already on screen. Called once, right after a
 * persisted encounter is loaded (see main.tsx), to fast-forward both
 * counters past the highest id already in use.
 */
export function restoreCombatantSequences(encounter: Encounter): void {
  for (const id of Object.keys(encounter.combatants)) {
    const n = seqOf(id, "c");
    if (n !== null && n > combatantSeq) combatantSeq = n;
  }
  for (const entry of encounter.entries) {
    const n = seqOf(entry.id, "e");
    if (n !== null && n > entrySeq) entrySeq = n;
  }
}

function emptyEncounter(): Encounter {
  return {
    name: "",
    round: 1,
    activeEntryIndex: 0,
    entries: [],
    combatants: {},
    targetId: null,
    acknowledgedPrompts: [],
  };
}

/** Whether a combatant's spells predate what the app now needs: saved
 * before spells were carried (no field at all), or before each spell row
 * had the `slug` its details file is fetched by. */
export function spellcastingIsStale(c: Combatant): boolean {
  if (c.spellcasting === undefined) return true;
  return c.spellcasting.some((e) => e.spells.some((s) => !s.slug));
}

function makeCombatant(id: string, seed: CombatantSeed): Combatant {
  return {
    id,
    kind: seed.kind,
    name: seed.name,
    creatureId: seed.creatureId,
    label: seed.label,
    hp: seed.hp,
    ac: seed.ac,
    saves: seed.saves,
    level: seed.level,
    iwr: seed.iwr ?? null,
    reactions: seed.reactions ?? [],
    attacks: seed.attacks ?? [],
    actions: seed.actions ?? [],
    spellcasting: seed.spellcasting ?? [],
    spellUses: {},
    i18n: seed.i18n ?? null,
    conditions: [],
    strikesMade: 0,
    actionsSpent: 0,
    reactionSpent: false,
    defeated: false,
    initiativeModifier: seed.initiativeModifier ?? null,
    playerId: seed.playerId,
  };
}

/** `orderKey` is defaulted from `initiative` for any entry persisted before
 * the field existed — SCHEMA_VERSION deliberately did not move. */
function keyOf(e: Entry): number {
  return e.orderKey ?? e.initiative ?? 0;
}

/** How many entries still have no rolled initiative. A fight where someone
 * never rolled is a mistake to surface, not to route around, so `nextTurn`
 * refuses rather than skipping them. */
export function unrolledCount(enc: Encounter): number {
  return enc.entries.filter((e) => e.initiative === null).length;
}

/**
 * Whether a combatant's *current* state still describes a dead one. Two
 * kinds of caller ask it, each after changing something that could have
 * undone a death: `applyHealing` (HP came back), and
 * `addCondition`/`removeCondition` on doomed (the dying cap came back up).
 * They share one predicate so the two paths cannot drift — the healing side
 * took two review rounds to get right, and the doomed side would otherwise
 * be a second, differently-wrong copy of it.
 *
 * Two things keep a combatant dead:
 *  - doomed having zeroed the dying cap ("If your maximum dying value is
 *    reduced to 0, you instantly die" — data/conditions.json, doomed), and
 *  - dying sitting at or above that cap, whatever its current value ("if it
 *    ever reaches dying 4, you die" — same file, dying). A value AT the cap
 *    means this combatant already died there.
 * Both are read off the conditions as they stand *now*, which is exactly
 * what makes a doomed reduction able to lift the first one: lower doomed and
 * the cap is no longer 0, so nothing in this state is holding them dead.
 *
 * The HP clause is the one thing conditions alone can't answer. An ordinary
 * creature at 0 HP is dead because the damage killed it (see `dealDamage`) —
 * it has no dying rules at all, so no change to doomed or dying can revive
 * it; only healing can, and healing reaches this function with HP already
 * back above 0, so the clause never fires there. A PC at 0 HP is *dying*,
 * not defeated, which is why the clause is restricted to creatures.
 */
function deathStillStands(c: Combatant): boolean {
  if (c.kind !== "pc" && c.hp !== null && c.hp.current <= 0) return true;
  const max = dyingMax(c.conditions);
  const dyingValue = c.conditions.find((cond) => cond.slug === "dying")?.value ?? 0;
  return max <= 0 || dyingValue >= max;
}

/**
 * Re-settles `defeated` after doomed changed, in both directions.
 *
 * Upwards: doomed lowers the dying cap, and a cap that lands at 0 — or at or
 * below a dying value the combatant already has — kills, per
 * data/conditions.json's doomed ("The Dying value at which you die is
 * reduced by your doomed value. If your maximum dying value is reduced to 0,
 * you instantly die").
 *
 * Downwards: the same sentence read backwards. A doomed-driven death is only
 * ever held up by doomed's own value, so lowering or removing doomed lifts
 * it — otherwise doomed 4 was an irreversible, unexplained kill with no undo
 * anywhere in the app (the row even hides its condition chips once defeated,
 * so there was nothing left on screen to explain the DEFEATED). Deaths that
 * do not depend on doomed — dying at its own cap, a creature at 0 HP — are
 * exactly what `deathStillStands` still reports as standing.
 */
function settleDoomedDeath(c: Combatant): void {
  c.defeated = deathStillStands(c);
}

/**
 * Adds `amount` to a combatant's dying value via `dyingOnGain`, clamps it to
 * the current `dyingMax` (unless doomed has zeroed that max, in which case
 * the clamp is skipped — see the inline comment below), marks the combatant
 * defeated once the value reaches the cap, and attaches Unconscious.
 * Shared by `addCondition`'s "dying" branch (a GM manually bumping dying)
 * and `dealDamage`'s 0-HP handling below, so both apply the exact same
 * doomed-interaction, death-at-cap and unconscious rules instead of
 * maintaining that logic twice.
 *
 * A dead combatant's dying value may not fall back below the cap it died
 * at — see the guard below, which is `removeCondition`'s freeze for the
 * tag's own "x" button, applied to the "−" sitting next to it. It lives
 * here, in the store, rather than in the stepper: the two controls are one
 * policy and splitting it across two layers is how they came to disagree in
 * the first place, and no caller — UI, damage, or a future one — should be
 * able to write a DEFEATED row whose dying denies the death.
 */
function applyDyingGain(c: Combatant, amount: number): void {
  const updated = dyingOnGain(c.conditions, amount);
  const max = dyingMax(c.conditions);
  const dyingEntry = updated.find((cond) => cond.slug === "dying")!;
  // A max of 0 (doomed 4+) is not a value to clamp to: writing "dying 0"
  // would store a number indistinguishable from not being dying at all,
  // in place of the dying value this combatant actually gained. The death
  // marked below is what a max of 0 really means.
  if (max > 0) dyingEntry.value = Math.min(dyingEntry.value, max);
  // Refused, not applied-and-then-un-killed: clearing `defeated` here
  // instead would turn "−" into a resurrection button while the "x" beside
  // it freezes — the same disagreement, mirrored — and it would undo what
  // task 3 settled, that death at the cap is permanent. The one way back is
  // still lowering doomed (see settleDoomedDeath). The check is narrow on
  // purpose: only an edit that would put a corpse *below* its cap is
  // refused, so a doomed-killed combatant (max 0, which no value can fall
  // below) still records the dying it gains.
  if (c.defeated && dyingEntry.value < max) return;
  c.conditions = updated;
  // data/conditions.json, dying: "if it ever reaches dying 4, you die."
  // Reuses the existing `defeated` flag the row already renders rather than
  // inventing a parallel notion of dead. Only ever sets, never clears — and
  // past the guard above that is not the asymmetry it looks like: the one
  // way to arrive here already defeated is with the value at or above the
  // cap, so `c.defeated = value >= max` would be the identical statement.
  if (dyingEntry.value >= max) c.defeated = true;
  // "While you have this condition, you are Unconscious"
  // (data/conditions.json, dying) — true however the dying arrived, so it
  // lives here rather than at the damage call site, which is where it used
  // to sit while the GM clicking the Dying tag produced a row with no
  // UNCONSCIOUS on it. See onDroppedToZero's own comment for why the stored
  // array, not just expandImplied, has to carry it.
  c.conditions = onDroppedToZero(c.conditions);
}

/** The IWR-filtering, floor-at-0, mark-defeated computation `applyDamage`
 * does — pulled out so `nextTurn` can apply persistent damage through the
 * exact same path instead of re-implementing it, per the brief. Takes the
 * combatant directly (rather than an id + store lookup) so it works equally
 * from inside `applyDamage`'s own `set` and from inside `nextTurn`'s.
 *
 * Reaching 0 HP is not the same event for a PC as for anything else — see
 * onDroppedToZero's doc comment for the "dying" dataset text a PC follows.
 * An ordinary creature has no such trauma rules (Player Core reserves Dying
 * for characters); it simply dies. Being the one choke point every damage
 * path (direct applyDamage, and end-of-turn persistent damage via
 * endTurnEffects) runs through is exactly why this is where that split
 * lives, rather than duplicating it at each call site — a PC dropped to 0 by
 * persistent damage must start dying exactly as one dropped to 0 by a
 * direct hit does.
 *
 * Gated on `applied > 0`, not just on landing at 0 HP: a PC already at 0 who
 * is fully immune/resisted to a hit takes `applied === 0` and stays at 0 HP
 * (Math.max is a no-op), which would otherwise still run the PC branch and
 * increment dying — but data/conditions.json's dying entry only raises the
 * value "if you take damage while dying," and no damage landed here. The
 * same guard protects the creature branch too: a no-op re-affirmation of
 * `defeated` on a hit that dealt nothing is harmless either way, but there's
 * no reason to run the branch at all when nothing changed.
 */
function dealDamage(c: Combatant, amount: number, damageType?: string, shieldHardness = 0): void {
  if (c.hp === null) return;
  const taken = damageTaken(c, amount, damageType ?? "none", shieldHardness);
  if (taken.fromTemp > 0) c.hp.temp = (c.hp.temp ?? 0) - taken.fromTemp;
  if (c.hp.temp === 0) delete c.hp.temp;
  const applied = taken.fromHp;
  c.hp.current = Math.max(0, c.hp.current - applied);
  if (applied === 0 || c.hp.current !== 0) return;
  if (c.kind === "pc") {
    // Dying, and the Unconscious that always comes with it, both land inside
    // applyDyingGain — shared with the GM's own Dying tag.
    applyDyingGain(c, 1);
  } else {
    c.defeated = true;
  }
}

/**
 * Drained's Hit Points (Player Core, Drained): gaining it, or a higher
 * value, loses Hit Points equal to the creature's level (at least 1) times
 * the gain, and lowers maximum HP by as much; a lower value gives the
 * maximum back but not the Hit Points. `before`/`after` are the drained
 * values either side of the change (0 for none). Losing them to 0 HP is
 * the same event as damage reaching 0 — dying for a PC, dead otherwise —
 * though no damage was dealt, so resistances never touch it.
 */
function applyDrainedChange(c: Combatant, before: number, after: number): void {
  if (c.hp === null || after === before) return;
  const loss = Math.max(1, c.level) * (after - before);
  c.hp.max = Math.max(1, c.hp.max - loss);
  const was = c.hp.current;
  if (loss > 0) c.hp.current = Math.max(0, c.hp.current - loss);
  c.hp.current = Math.min(c.hp.current, c.hp.max);
  if (was === 0 || c.hp.current !== 0) return;
  if (c.kind === "pc") applyDyingGain(c, 1);
  else c.defeated = true;
}

/**
 * Fires the end-of-turn condition hooks for every combatant in `entry` and
 * lands any persistent damage. Pulled out of `nextTurn` because Delay is the
 * second caller: RAW, "any persistent damage or other negative effects that
 * normally occur at the start or end of your turn occur immediately when you
 * use the Delay action" — which is precisely what stops Delay being a free
 * way to skip a turn of persistent damage. Sharing the function (rather than
 * having `delay` call `nextTurn`) is half of what keeps the hooks firing
 * *once*: `delay` runs this itself and then advances with `advanceTurn`,
 * which never runs it. The other half is `settleEndOfTurn` below — call
 * that, not this, from anywhere a turn ends.
 */
function endTurnEffects(enc: Encounter, entry: Entry): EndOfTurnEvent[] {
  const events: EndOfTurnEvent[] = [];
  for (const cid of entry.combatantIds) {
    const c = enc.combatants[cid];
    if (!c) continue;
    const { conditions, persistentDamage } = applyEndOfTurn(c.conditions);
    for (const before of c.conditions) {
      if (CONDITIONS[before.slug].endOfTurn !== "decrement") continue;
      const to = conditions.find((x) => x.slug === before.slug)?.value ?? 0;
      events.push({ kind: "decreased", combatantId: c.id, name: c.name, slug: before.slug, from: before.value, to });
    }
    c.conditions = conditions;
    // An effect not Sustained this turn ends with it; one that was runs on
    // to the end of the next turn, when it needs Sustaining again.
    if (c.sustaining) {
      for (const effect of c.sustaining) {
        if (!effect.sustainedThisTurn) events.push({ kind: "sustain-ended", combatantId: c.id, name: c.name, effect: { ...effect } });
      }
      c.sustaining = c.sustaining.filter((e) => e.sustainedThisTurn);
      for (const effect of c.sustaining) effect.sustainedThisTurn = false;
    }
    const persistent = conditions.find((x) => x.slug === "persistent-damage");
    if (persistent) {
      const hpBefore = c.hp?.current ?? null;
      // Typed persistent damage (persistent fire, bleed…) meets the
      // creature's resistances and weaknesses like any hit; untyped, none.
      if (persistentDamage > 0) dealDamage(c, persistentDamage, persistent.damageType);
      events.push({
        kind: "persistent-damage", combatantId: c.id, name: c.name,
        formula: persistent.formula ?? "", damageType: persistent.damageType, rolled: persistentDamage,
        hp: hpBefore === null || c.hp === null ? null : { before: hpBefore, after: c.hp.current },
        down: hpBefore !== null && hpBefore > 0 && c.hp?.current === 0,
      });
    }
  }
  return events;
}

/**
 * The one gate every end-of-turn resolution goes through, so a combatant's
 * turn is resolved exactly once per round no matter which path reaches it
 * first. `delay` resolves it early (RAW: on Delay those effects "occur
 * immediately"), `nextTurn` resolves it when the turn actually ends, and a
 * delayed turn reaches both — Delay up front, and again when the delayer
 * returns and finishes that very same turn.
 *
 * The whole question is "already done in the round we are in now?", and
 * `endOfTurnResolvedRound` answers it directly. Nothing anywhere clears the
 * stamp; a later round simply stops matching it. That is what makes the
 * answer survive a GM placing the entry above the turn pointer and then
 * correcting it back below — where the boolean this replaced lost the fact
 * it needed, three times running (see the field's own comment).
 */
function settleEndOfTurn(enc: Encounter, entry: Entry): EndOfTurnEvent[] {
  if (entry.endOfTurnResolvedRound === enc.round) return [];
  const events = [...endTurnEffects(enc, entry), ...expireTimed(enc, entry.combatantIds, "end")];
  entry.endOfTurnResolvedRound = enc.round;
  return events;
}

/**
 * Ends the timed conditions and effects due as `anchors`' turns start or
 * end (`at`) — on whoever carries them — and says so. Taking drained or
 * doomed off this way has the same fallout as the × does.
 */
function expireTimed(enc: Encounter, anchors: string[], at: Expiry["at"]): EndOfTurnEvent[] {
  const events: EndOfTurnEvent[] = [];
  const due = (e: Expiry | undefined): boolean => e !== undefined && e.at === at && anchors.includes(e.combatantId) && e.round <= enc.round;
  for (const c of Object.values(enc.combatants)) {
    for (const cond of c.conditions.filter((x) => due(x.expires))) {
      events.push({ kind: "expired", combatantId: c.id, name: c.name, condition: { slug: cond.slug, value: cond.value } });
      c.conditions = c.conditions.filter((x) => x !== cond);
      if (cond.slug === "drained") applyDrainedChange(c, cond.value, 0);
      if (cond.slug === "doomed") settleDoomedDeath(c);
    }
    for (const effect of (c.effects ?? []).filter((x) => due(x.expires))) {
      events.push({ kind: "expired", combatantId: c.id, name: c.name, effect: effect.label });
    }
    if (c.effects) c.effects = c.effects.filter((x) => !due(x.expires));
  }
  return events;
}

/** Opens the end-of-turn dialog on what just happened — when anything did. */
function showEndOfTurn(state: { endOfTurnReport: EndOfTurnEvent[] | null }, events: EndOfTurnEvent[]): void {
  if (events.length > 0) state.endOfTurnReport = events;
}

/**
 * Moves the turn pointer to the next entry, wrapping the round, and resets
 * the incoming combatants' per-turn counters. Deliberately does *not* fire
 * end-of-turn hooks: both callers (`nextTurn` and `delay`) have already
 * settled the outgoing turn their own way before calling this.
 */
function advanceTurn(enc: Encounter): EndOfTurnEvent[] {
  const events: EndOfTurnEvent[] = [];
  let nextIndex = enc.activeEntryIndex + 1;
  if (nextIndex >= enc.entries.length) {
    nextIndex = 0;
    enc.round += 1;

    // The round just wrapped — restore the true typed initiative for any
    // entry that was only acting this round early (see
    // Entry.trueInitiative), then re-sort. Index 0 of the freshly sorted
    // order is exactly who should lead the new round, so there's no identity
    // to preserve here (unlike addCombatant/group, which insert mid-round
    // and must not steal the turn from whoever the GM is already resolving).
    // Delayed entries are deliberately skipped — and not because there is
    // nowhere to restore into. A delayed entry keeps its initiative, its
    // orderKey and its place in this array, exactly as `delay` left them;
    // that is the point. The expiry rule below reads position as elapsed
    // time — the order *arriving* at an entry's slot is what counts as a
    // full round — and that proxy holds only while the entry doesn't move.
    // This restore rewrites orderKey and re-sorts, so it moves one.
    // Concretely, without the skip: an entry that Delays while last is
    // re-sorted to index 0 by this very sort, and the check below then
    // clears `delayed` on the same advance with zero intervening turns —
    // Delay as a no-op, the exact failure the slot-based rule exists to
    // prevent. The restore isn't lost, only deferred: `trueInitiative`
    // stays armed and lands at the next wrap after the Delay resolves,
    // which is right, because the creature spent that round out of the
    // initiative order.
    if (enc.entries.some((e) => e.trueInitiative !== null && !e.delayed)) {
      for (const e of enc.entries) {
        if (e.trueInitiative !== null && !e.delayed) {
          e.initiative = e.trueInitiative;
          e.orderKey = e.trueInitiative;
          e.trueInitiative = null;
        }
      }
      sortEntries(enc.entries, enc.combatants);
    }
  }
  enc.activeEntryIndex = nextIndex;

  const active = enc.entries[nextIndex];
  if (!active) return events;

  // Arriving back at a delayed entry's own slot is what "Delay an entire
  // round without returning" means — the order has come all the way round to
  // where it left. Note this is measured from the delayer's slot back to
  // that same slot, NOT from the round counter ticking over: an entry that
  // delays from the middle of the order is still legitimately delaying while
  // the round counter increments and the entries above it take their round-2
  // turns. RAW then says the delayed turn's actions are lost and "your
  // initiative doesn't change" — so there is nothing to restore (Delay never
  // moved `initiative` or `orderKey` in the first place; only returning
  // does), and this entry simply takes an ordinary turn here and now. The
  // lost actions are lost by never having been made available, which is why
  // actionsSpent is reset below exactly as for any other incoming turn.
  // Nothing to unwind for the early resolution Delay made: the stamp records
  // which round it was for, which settles this on its own either way.
  //
  // Usually the order wrapped to get back here, so the round has moved on,
  // the stamp no longer matches, and the fresh turn starting here resolves
  // at its own end like any other. Not always, though — and the tempting
  // proof that it must (a delayed entry never moves on its own, and every
  // placement of one clears `delayed`) is wrong, because it only accounts
  // for the delayed entry moving. Moving the *active* entry above a delayed
  // one carries the pointer above it too, and the next advance then walks
  // down onto this slot inside the same round.
  //
  // In that case the stamp still matches and the lapsed turn resolves
  // nothing, which is right: this entry's effects already happened this
  // round, when it Delayed, and one resolution per round is the invariant.
  // Pinned by a test. The oddity there is the extra turn the placement hands
  // out, which is setInitiative's long-standing behaviour, not this branch's.
  if (active.delayed) active.delayed = false;

  for (const cid of active.combatantIds) {
    const c = enc.combatants[cid];
    if (c) {
      c.strikesMade = 0;
      c.actionsSpent = 0;
      c.reactionSpent = false;
      // A 1/round or 1/turn ability comes back as the turn starts; one
      // recharging is ready once its round comes round.
      if (c.abilityUses) {
        for (const a of c.actions) if (abilityLimit(a)?.resetsEachTurn) delete c.abilityUses[a.name];
      }
      if (c.cooldowns) {
        for (const [ability, cd] of Object.entries(c.cooldowns)) {
          if (cd.readyRound > enc.round) continue;
          delete c.cooldowns[ability];
          events.push({ kind: "recharged", combatantId: c.id, name: c.name, ability, actionIndex: c.actions.findIndex((a) => a.name === ability) });
        }
      }
    }
  }
  enc.acknowledgedPrompts = enc.acknowledgedPrompts.filter(
    (pid) => !active.combatantIds.some((cid) => pid.startsWith(`${cid}:`)),
  );
  events.push(...expireTimed(enc, active.combatantIds, "start"));
  return events;
}

/**
 * Whether `entry` counts as a "PC entry" for the tie-break below. `Entry`
 * can group several combatants (`group()`), and `kind` lives on each
 * `Combatant`, not the entry — so this has to pick a rule for a mixed
 * group. It counts as PC only when *every* member is a PC; a group with
 * even one creature in it still carries an enemy's action, so it sorts as
 * a creature would. Groups are built from creatures in practice (a mixed
 * group is a hypothetical), but the choice matters for that case too: it
 * means "the enemy goes first" wins over "you decide between yourselves"
 * whenever the two could conflict, rather than leaving it to whichever
 * combatant happens to be first in `combatantIds`.
 */
function isPcEntry(entry: Entry, combatants: Record<string, Combatant>): boolean {
  return entry.combatantIds.length > 0 && entry.combatantIds.every((cid) => combatants[cid]?.kind === "pc");
}

/** Entries stay sorted by `orderKey` descending; Array#sort is stable, and
 * new entries are always appended before sorting, so an untied tie preserves
 * insertion order. An entry with no initiative rolled yet is placed above
 * every rolled entry regardless of `orderKey` — it hasn't earned a spot in
 * the numeric order, so it waits at the top rather than defaulting into the
 * middle of the pack at `orderKey` 0.
 *
 * On an *exact* tie of `orderKey`, AoN's "Roll Initiative" step 1 settles
 * it: "If your result is tied with an enemy's result, the enemy goes
 * first." — a creature entry sorts above a tied PC entry, regardless of
 * insertion order. "If your result is tied with another PC's, you can
 * decide between yourselves who goes first" is deliberately left alone: two
 * tied PC entries (or two tied creature entries — the rule is silent there)
 * keep stable order, which is what makes them draggable via the GM's own
 * drag handle instead of the app picking for them.
 *
 * The comparator below is a strict total order — key first, kind second —
 * with no special case for anything else, `delayed` included. An earlier
 * version skipped the kind check whenever either side was delayed, to
 * protect a delayed entry's array position; that broke transitivity: with
 * three same-keyed entries A (PC), D (delayed, any kind), C (creature), the
 * exemption made the comparator say A ties D and D ties C while still
 * saying A does not tie C — a contradiction `Array#sort` never promises to
 * handle correctly, and at the sizes V8 uses a different algorithm for,
 * isn't guaranteed to.
 *
 * `delayed` needs no exemption to keep `advanceTurn`'s expiry rule safe,
 * because that rule was never actually promised a *frozen* array index —
 * only that a delayed entry's own `initiative`/`orderKey` are never
 * rewritten by anything except its own delay/return (true here; this
 * function only ever reads them). Its array *position* already moves for
 * mundane reasons no version of this code has ever prevented — a new
 * combatant joining mid-fight at a higher initiative shifts it exactly the
 * same way whether or not the tie-break exists. A same-keyed newcomer now
 * resolving by kind, same as it would for two non-delayed entries, is that
 * same category of shift, not a new one: expiry only needs advanceTurn's
 * pointer to eventually reach the slot the entry currently occupies, and
 * it always does, however that slot got recomputed.
 */
/**
 * The nearest entry from `start`, stepping by `step`, that has a rolled
 * initiative — or undefined if there is none that way.
 *
 * Only a rolled entry carries a meaningful `orderKey`: `sortEntries` pins an
 * unrolled one above every rolled entry on `initiative === null` alone,
 * whatever its key says, and that key is normally 0 (`orderKey: initiative
 * ?? 0` at creation). So an unrolled entry is not a point in the numeric
 * order at all, and `moveEntry` must not measure a drop against one — 0 is
 * the worst number it could pick up, dragging the computed key to the
 * bottom of the order. Skipping them is also what makes "before this row"
 * mean what it looks like on screen: the unrolled block is not part of the
 * numeric order, so the position above it is simply the top of the rolled
 * order.
 */
function nearestRolled(entries: Entry[], start: number, step: -1 | 1): Entry | undefined {
  for (let i = start; i >= 0 && i < entries.length; i += step) {
    const entry = entries[i];
    if (entry !== undefined && entry.initiative !== null) return entry;
  }
  return undefined;
}

/** The order `entries` would have with `entryId` moved to sit before
 * `beforeEntryId` (null: the very end), or null if either id is unknown. */
function orderAfterMove(entries: Entry[], entryId: string, beforeEntryId: string | null): Entry[] | null {
  const moved = entries.find((e) => e.id === entryId);
  if (moved === undefined) return null;
  const rest = entries.filter((e) => e.id !== entryId);
  const target = beforeEntryId === null ? rest.length : rest.findIndex((e) => e.id === beforeEntryId);
  if (target < 0) return null;
  return [...rest.slice(0, target), moved, ...rest.slice(target)];
}

/** Whether `moved` may sit where it does in `order`, judged against its
 * nearest neighbours that hold a place (rolled and not delayed): the one
 * above must not have a lower initiative, the one below not a higher one,
 * and inside a tie every creature acts before every PC ("if your result is
 * tied with an enemy's result, the enemy goes first"). Only the moved
 * entry is judged — an order that is already irregular elsewhere (a
 * delayed entry dragged somewhere, say) must not freeze every other row. */
function sitsLegally(order: Entry[], moved: Entry, combatants: Record<string, Combatant>): boolean {
  const placed = order.filter((e) => e.id === moved.id || (e.initiative !== null && !e.delayed));
  const i = placed.findIndex((e) => e.id === moved.id);
  const above = placed[i - 1];
  const below = placed[i + 1];
  const pc = (e: Entry): boolean => isPcEntry(e, combatants);
  if (above !== undefined) {
    if (above.initiative! < moved.initiative!) return false;
    if (above.initiative === moved.initiative && pc(above) && !pc(moved)) return false;
  }
  if (below !== undefined) {
    if (below.initiative! > moved.initiative!) return false;
    if (below.initiative === moved.initiative && pc(moved) && !pc(below)) return false;
  }
  return true;
}

/**
 * Whether dragging `entryId` to sit before `beforeEntryId` (null: the very
 * end) is allowed. A drag settles a tie, which the rules leave to the
 * table ("if your result is tied with another PC's, you can decide between
 * yourselves"); it never lets a 25 act after a 12, nor a PC ahead of a
 * tied creature (see sitsLegally). Two exceptions: an unrolled entry is
 * never movable, since the sort pins it to the top whatever a drag says;
 * and a delayed entry may go anywhere, since it holds no place in the
 * order and a drag is how the GM returns it to one. Dropping an entry
 * back into its own slot is trivially allowed.
 */
export function canMoveEntry(
  entries: Entry[],
  combatants: Record<string, Combatant>,
  entryId: string,
  beforeEntryId: string | null,
): boolean {
  const moved = entries.find((e) => e.id === entryId);
  if (moved === undefined || moved.initiative === null) return false;
  if (beforeEntryId === entryId) return true;
  const after = orderAfterMove(entries, entryId, beforeEntryId);
  if (after === null) return false;
  return moved.delayed || sitsLegally(after, moved, combatants);
}

/** Whether `entryId` has any allowed slot other than the one it is in — if
 * not, offering the drag at all would only ever snap the row back. */
export function hasLegalMove(entries: Entry[], combatants: Record<string, Combatant>, entryId: string): boolean {
  const from = entries.findIndex((e) => e.id === entryId);
  if (from < 0 || entries[from]!.initiative === null) return false;
  const rolledIds = (order: Entry[]): string => order.filter((e) => e.initiative !== null).map((e) => e.id).join();
  const before = rolledIds(entries);
  const slots: (string | null)[] = [...entries.filter((e) => e.id !== entryId).map((e) => e.id), null];
  return slots.some((slot) => {
    if (!canMoveEntry(entries, combatants, entryId, slot)) return false;
    // A slot among the unrolled block lands in the same place as the top of
    // the rolled order; only count a slot that actually changes the order.
    const after = orderAfterMove(entries, entryId, slot);
    return after !== null && rolledIds(after) !== before;
  });
}

function compareEntries(a: Entry, b: Entry, combatants: Record<string, Combatant>): number {
  if (a.initiative === null && b.initiative !== null) return -1;
  if (a.initiative !== null && b.initiative === null) return 1;
  const diff = keyOf(b) - keyOf(a);
  if (diff !== 0) return diff;
  // Exact tie: settle it by kind (creature before PC). Same-kind (PC/PC or
  // creature/creature) falls through to 0, i.e. stable, decided by array
  // position.
  const aPc = isPcEntry(a, combatants);
  const bPc = isPcEntry(b, combatants);
  return aPc === bPc ? 0 : aPc ? 1 : -1;
}

/**
 * Sorts, then settles every tie block so the order is legal whatever just
 * changed — a typed initiative, a new combatant, a Delay return, a drag.
 * Within one initiative, every creature acts before every PC ("if your
 * result is tied with an enemy's result, the enemy goes first"), and
 * inside each kind the GM's settled order (the array order the sort just
 * produced) stands. The block is renumbered to strictly decreasing keys in
 * [initiative, initiative + 1), so a later arrival with a bare `orderKey:
 * initiative` lands at the bottom of its kind rather than in between two
 * entries a drag had already separated — which is exactly how a creature
 * set to the PCs' initiative once ended up between the two PCs.
 */
function sortEntries(entries: Entry[], combatants: Record<string, Combatant>): void {
  entries.sort((a, b) => compareEntries(a, b, combatants));

  const blocks = new Map<number, Entry[]>();
  for (const e of entries) {
    if (e.initiative === null) continue;
    const block = blocks.get(e.initiative);
    if (block === undefined) blocks.set(e.initiative, [e]);
    else block.push(e);
  }
  for (const [initiative, block] of blocks) {
    const settled = [...block.filter((e) => !isPcEntry(e, combatants)), ...block.filter((e) => isPcEntry(e, combatants))];
    settled.forEach((e, rank) => {
      e.orderKey = initiative + (settled.length - 1 - rank) / (settled.length + 1);
    });
  }

  entries.sort((a, b) => compareEntries(a, b, combatants));
}

interface EncounterStore {
  encounter: Encounter;
  /** What conditions did as the last turn ended, until the GM presses OK
   * on the dialog listing it. Not part of the saved encounter. */
  endOfTurnReport: EndOfTurnEvent[] | null;
  dismissEndOfTurnReport(): void;
  /** The saving-throw dialog's request while it's open. Not saved. */
  saveRequest: SaveRequest | null;
  openSaveDialog(request: SaveRequest): void;
  closeSaveDialog(): void;
  players: Player[];
  /** The combatant whose stat block the centre pane shows instead of the
   * acting one's, so it can be read off-turn. Never the acting combatant
   * itself, and back to null whenever the turn moves. Not saved. */
  viewingId: string | null;
  setViewing(id: string | null): void;
  lang: Lang;
  setLang(lang: Lang): void;
  addCombatant(seed: CombatantSeed, initiative: number | null, trueInitiative?: number): string;
  addMany(
    seed: CombatantSeed,
    quantity: number,
    initiative: number | null,
    trueInitiative?: number,
  ): string[];
  removeCombatant(id: string): void;
  setInitiative(entryId: string, initiative: number): void;
  /** For an entry added mid-round whose slot has already passed: lowers it
   * to act right after the current turn, this round, and parks its real
   * initiative in `trueInitiative` for the round wrap to restore. A no-op
   * unless the entry really does sit before the active one. */
  actThisRound(entryId: string): void;
  /** `shieldHardness`: a Shield Block — its Hardness comes off the hit,
   * and the reaction is spent. */
  applyDamage(id: string, amount: number, damageType?: string, shieldHardness?: number): void;
  /** Grants temporary Hit Points; they don't stack, the higher stays. 0
   * clears them. */
  setTempHp(id: string, amount: number): void;
  applyHealing(id: string, amount: number): void;
  // `value` is the new absolute value for every slug except "dying", where it's the amount to add (see this method's own comment below).
  /** `damageType`: persistent damage's type; kept as is when left out. */
  addCondition(id: string, slug: ConditionSlug, value: number, formula?: string, damageType?: string): void;
  removeCondition(id: string, slug: ConditionSlug): void;
  recordStrike(id: string): void;
  resetStrikes(id: string): void;
  spendActions(id: string, cost: number): void;
  setReactionSpent(id: string, spent: boolean): void;
  /** Spends one cast from a spell's pool (rules/spells.ts's `CastLimit.key`)
   * — or, with `-1`, takes one back. The actions or reaction the cast costs
   * are spent separately, through spendActions/setReactionSpent. */
  spendSpell(id: string, key: string, delta?: 1 | -1): void;
  /** Starts Sustaining a spell just cast or an ability just used — or, for
   * one already Sustained, counts the new casting as this turn's. */
  startSustaining(id: string, effect: Omit<SustainedEffect, "id" | "sustainedThisTurn">): void;
  /** The Sustain action: one action, and the effect runs on to the end of
   * the combatant's next turn. */
  sustainEffect(id: string, effectId: string): void;
  /** Ends a Sustained effect early: dismissed, or concentration broken. */
  stopSustaining(id: string, effectId: string): void;
  /** Uses an ability with a limit: counts a use against its frequency, and
   * for one that recharges, rolls `recharge` for the rounds until it's
   * usable again. */
  useAbility(id: string, name: string, limit: { counted: boolean; recharge: string | null }, rng?: () => number): void;
  /** Takes a use back: one use returned, any recharge cancelled. */
  restoreAbility(id: string, name: string): void;
  /** Adds a bonus or penalty that isn't a condition (rules/effects.ts). */
  addEffect(id: string, effect: Omit<CustomEffect, "id">): void;
  removeEffect(id: string, effectId: string): void;
  /** Sets when a condition or effect ends on its own; null: it doesn't. */
  setExpiry(id: string, what: { condition: ConditionSlug } | { effect: string }, expires: Expiry | null): void;
  /** Refreshes the spells of a combatant saved by an older version of the
   * app — none at all (before spells were carried), or rows without the
   * `slug` their details file is fetched by — from its creature record,
   * with any elite/weak adjustment applied like the rest of its stats.
   * Casts already spent are kept. A no-op on an up-to-date combatant. */
  backfillSpellcasting(id: string, spellcasting: Spellcasting[]): void;
  setTarget(id: string | null): void;
  /** Makes a creature elite or weak, or normal again with `null` — any
   * current adjustment comes off first, so elite → weak is one call. */
  setAdjustment(id: string, kind: AdjustmentKind | null): void;
  nextTurn(): void;
  /** Delay (Player Core p. 416) for the entry whose turn it currently is:
   * fires its end-of-turn effects immediately and hands the turn on, leaving
   * the entry parked in place with no position in the order. */
  delay(entryId: string): void;
  /** Returns a delayed entry to the order directly behind the creature
   * currently acting, permanently rewriting its initiative to match. */
  returnFromDelay(entryId: string): void;
  /** The GM's rules-free override for the turn order: drags `entryId` to sit
   * immediately before `beforeEntryId`, or to the very end when
   * `beforeEntryId` is null. Only `orderKey` ever moves the entry —
   * `initiative` is never touched, because a drag is a placement override,
   * not a re-roll. It's still authoritative enough to retire every pending
   * automatic reposition, same as setInitiative and returnFromDelay: clears
   * `trueInitiative` (so a later round wrap can't silently undo the drag)
   * and, for a delayed entry, `delayed` and its stale `initiativeBeforeDelay`. */
  moveEntry(entryId: string, beforeEntryId: string | null): void;
  acknowledgePrompt(promptId: string): void;
  group(ids: string[], name: string, initiative: number | null): void;
  ungroup(entryId: string): void;
  renameGroup(entryId: string, name: string): void;
  setPlayers(players: Player[]): void;
  /** Removes every `kind: "creature"` combatant; the fight keeps running
   * (round, turn order, PCs untouched). */
  clearEnemies(): void;
  /** Empties the player roster and removes any `kind: "pc"` combatant
   * already in the encounter — a cleared roster and a lingering PC in the
   * turn order would disagree about who's playing. */
  clearPlayers(): void;
  /** Clears all combatants, resets the round to 1, empties the turn order,
   * drops the target and any acknowledged prompts — but leaves the player
   * roster alone, unlike `reset()`. */
  resetEncounter(): void;
  reset(): void;
}

export const useEncounter = create<EncounterStore>()(
  immer((set, get) => ({
    encounter: emptyEncounter(),
    endOfTurnReport: null,
    saveRequest: null,
    players: [],

    openSaveDialog: (request) =>
      set((state) => {
        state.saveRequest = request;
      }),

    closeSaveDialog: () =>
      set((state) => {
        state.saveRequest = null;
      }),
    viewingId: null,
    setViewing: (id) =>
      set((state) => {
        const known = id !== null && id in state.encounter.combatants;
        state.viewingId = known && id !== activeCombatantId(state.encounter) ? id : null;
      }),
    lang: "en",

    dismissEndOfTurnReport: () =>
      set((state) => {
        state.endOfTurnReport = null;
      }),

    setLang: (lang) =>
      set((state) => {
        state.lang = lang;
      }),

    addCombatant: (seed, initiative, trueInitiative) => {
      const id = nextCombatantId();
      set((state) => {
        const enc = state.encounter;
        // Same fix as group(): capture the active entry's id before
        // re-sorting and recompute its position afterward, so inserting a
        // higher-initiative combatant can't silently shift the turn onto
        // whoever now lands on the old numeric position.
        const activeEntryId = enc.entries[enc.activeEntryIndex]?.id ?? null;
        enc.combatants[id] = makeCombatant(id, seed);
        enc.entries.push({
          id: nextEntryId(),
          initiative,
          orderKey: initiative ?? 0,
          combatantIds: [id],
          groupName: null,
          trueInitiative: trueInitiative ?? null,
          delayed: false,
          initiativeBeforeDelay: null,
          endOfTurnResolvedRound: null,
        });
        sortEntries(enc.entries, enc.combatants);
        if (activeEntryId !== null) {
          const newIndex = enc.entries.findIndex((e) => e.id === activeEntryId);
          enc.activeEntryIndex = newIndex >= 0 ? newIndex : 0;
        }
      });
      return id;
    },

    addMany: (seed, quantity, initiative, trueInitiative) => {
      const ids: string[] = [];
      set((state) => {
        const enc = state.encounter;
        const activeEntryId = enc.entries[enc.activeEntryIndex]?.id ?? null;
        for (let i = 1; i <= quantity; i++) {
          const id = nextCombatantId();
          ids.push(id);
          enc.combatants[id] = makeCombatant(id, { ...seed, label: String(i) });
          enc.entries.push({
            id: nextEntryId(),
            initiative,
            orderKey: initiative ?? 0,
            combatantIds: [id],
            groupName: null,
            trueInitiative: trueInitiative ?? null,
            delayed: false,
            initiativeBeforeDelay: null,
            endOfTurnResolvedRound: null,
          });
        }
        sortEntries(enc.entries, enc.combatants);
        if (activeEntryId !== null) {
          const newIndex = enc.entries.findIndex((e) => e.id === activeEntryId);
          enc.activeEntryIndex = newIndex >= 0 ? newIndex : 0;
        }
      });
      return ids;
    },

    removeCombatant: (id) =>
      set((state) => {
        const enc = state.encounter;
        if (!(id in enc.combatants)) return;

        const oldActiveIndex = enc.activeEntryIndex;
        const activeEntry = enc.entries[oldActiveIndex];
        const activeEntryDissolves =
          activeEntry !== undefined &&
          activeEntry.combatantIds.length === 1 &&
          activeEntry.combatantIds[0] === id;

        // Identity, not position, is what survives a removal — same
        // convention as addCombatant/group. If the active entry merely
        // shrinks (a non-active combatant removed, or one member of a
        // multi-member active entry), pin its own id. If the active entry
        // itself dissolves, pin whichever entry is *next* in turn order —
        // the same target nextTurn would advance to — wrapping to the
        // front (and counting that as a new round) if it was last.
        let pinnedEntryId: string | null;
        let wrapsRound = false;
        if (activeEntryDissolves) {
          let nextIndex = oldActiveIndex + 1;
          if (nextIndex >= enc.entries.length) {
            nextIndex = 0;
            wrapsRound = true;
          }
          // The dissolving entry can't be its own "next" (it has no other
          // combatants to survive the filter below), so this is always a
          // different, surviving entry — or null if it was the only entry.
          pinnedEntryId = enc.entries[nextIndex]?.id ?? null;
        } else {
          pinnedEntryId = activeEntry?.id ?? null;
        }

        delete enc.combatants[id];
        if (enc.targetId === id) enc.targetId = null;
        if (state.viewingId === id) state.viewingId = null;

        const remaining: Entry[] = [];
        for (const entry of enc.entries) {
          const keep = entry.combatantIds.filter((cid) => cid !== id);
          if (keep.length > 0) {
            entry.combatantIds = keep;
            remaining.push(entry);
          }
        }
        enc.entries = remaining;

        if (enc.entries.length === 0) {
          enc.activeEntryIndex = 0;
          return;
        }

        if (wrapsRound) enc.round += 1;

        const idx = pinnedEntryId === null ? -1 : enc.entries.findIndex((e) => e.id === pinnedEntryId);
        enc.activeEntryIndex = idx >= 0 ? idx : 0;
      }),

    actThisRound: (entryId) =>
      set((state) => {
        const enc = state.encounter;
        const index = enc.entries.findIndex((e) => e.id === entryId);
        const entry = enc.entries[index];
        const active = enc.entries[enc.activeEntryIndex];
        if (!entry || !active || index >= enc.activeEntryIndex) return;
        if (entry.initiative === null || active.initiative === null) return;
        // One below the active initiative rather than equal to it: a tie
        // block settles creatures ahead of PCs (sortEntries), so a creature
        // slotted level with an active PC would land back before it — its
        // turn passed all over again. One below always falls after the
        // whole active block, and still this round.
        entry.trueInitiative = entry.initiative;
        entry.initiative = active.initiative - 1;
        entry.orderKey = entry.initiative;
        const activeEntryId = active.id;
        sortEntries(enc.entries, enc.combatants);
        enc.activeEntryIndex = enc.entries.findIndex((e) => e.id === activeEntryId);
      }),

    setInitiative: (entryId, initiative) =>
      set((state) => {
        const enc = state.encounter;
        const entry = enc.entries.find((e) => e.id === entryId);
        if (!entry) return;
        const activeEntryId = enc.entries[enc.activeEntryIndex]?.id ?? null;
        entry.initiative = initiative;
        // A typed initiative resets orderKey too, so a stale mid-round
        // placement (drag or delay) doesn't outlive the value the GM just
        // overwrote it with.
        entry.orderKey = initiative;
        // An explicit GM edit is authoritative — it overrides any pending
        // "acts this round instead" restoration, and retires the record of
        // what a Delay return replaced, which now describes a number the GM
        // has overwritten by hand.
        entry.trueInitiative = null;
        entry.initiativeBeforeDelay = null;
        // Typing a position for a delayed entry is the manual equivalent of
        // returning it: the GM has named where this creature acts, which is
        // exactly what returning does, so it rejoins the order there rather
        // than staying out of it at a number the GM just chose. It also has
        // to clear for a mechanical reason — this edit re-sorts, and the
        // expiry rule in advanceTurn reads "the order arrived at this
        // entry's slot" as "a full round has passed", which only holds while
        // a delayed entry stays put. Leaving it delayed *and* moving it
        // would expire the Delay after a single turn or never at all,
        // depending on which side of the active entry it landed.
        entry.delayed = false;
        sortEntries(enc.entries, enc.combatants);
        if (activeEntryId !== null) {
          const idx = enc.entries.findIndex((e) => e.id === activeEntryId);
          enc.activeEntryIndex = idx >= 0 ? idx : 0;
        }
      }),

    applyDamage: (id, amount, damageType, shieldHardness) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        dealDamage(c, amount, damageType, shieldHardness);
        if (shieldHardness) c.reactionSpent = true;
      }),

    setTempHp: (id, amount) =>
      set((state) => {
        const hp = state.encounter.combatants[id]?.hp;
        if (!hp) return;
        if (amount <= 0) delete hp.temp;
        else hp.temp = Math.max(hp.temp ?? 0, amount);
      }),

    applyHealing: (id, amount) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c || c.hp === null) return;
        const before = c.hp.current;
        c.hp.current = Math.min(c.hp.max, c.hp.current + amount);
        // A heal that doesn't actually raise HP — already at max, or a
        // literal 0 — must change nothing else: applyHealing(id, 0) is not
        // a way to un-defeat a combatant who received no healing at all.
        if (c.hp.current <= before) return;
        // Two ways to be defeated survive mere HP restoration and must not
        // be cleared by it — doomed having zeroed the dying cap, and dying
        // having reached that cap. Both live in `deathStillStands`, which
        // the doomed-lowering paths in addCondition/removeCondition ask too,
        // so "is this combatant still dead?" has exactly one answer in this
        // file. Note what the guard does NOT say: a doomed kill is permanent
        // only while doomed's value stays where it is. That is a deliberate
        // modelling choice rather than a reading of doomed's own text (which
        // says the opposite — "When you die, you're no longer doomed") —
        // healing is simply not the thing that undoes it; lowering doomed
        // is. Every other defeated combatant (an ordinary creature at 0 HP,
        // now healed above it) still clears normally on any heal.
        if (!deathStillStands(c)) c.defeated = false;
        // A combatant who stayed `defeated` through the check above is
        // still dead (doomed's cap still 0, or dying still sitting at its
        // own cap) — the HP number is still allowed to move (the GM may be
        // correcting a mistake, or preparing for a resurrection effect this
        // app doesn't model), but touching conditions on a corpse produces
        // a row that describes nothing real: DEFEATED, no dying, freshly
        // Wounded 1, no longer Unconscious. Only a combatant who actually
        // came back loses dying/unconscious and gains wounded.
        if (!c.defeated) c.conditions = onHealedAboveZero(c.conditions);
      }),

    addCondition: (id, slug, value, formula, damageType) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        if (slug === "dying") {
          // Dying is additive, not a set-to-absolute like every other
          // valued condition here — `value` is the amount just gained (1
          // on dropping to 0 HP, 2 on a critical hit while dying), which is
          // what dyingOnGain (via applyDyingGain) expects; see its own doc
          // comment for the wounded interaction it applies.
          applyDyingGain(c, value);
          return;
        }
        const existing = c.conditions.find((cond) => cond.slug === slug);
        const before = existing?.value ?? 0;
        if (existing) {
          existing.value = value;
          existing.formula = formula;
          if (damageType) existing.damageType = damageType;
          else if (damageType === "") delete existing.damageType;
        } else {
          c.conditions.push({ slug, value, formula, ...(damageType ? { damageType } : {}) });
        }
        if (slug === "drained") applyDrainedChange(c, before, value);
        // Doomed alone is fatal — it needs no dying condition present at
        // all, unlike the dying branch above, so it's settled here rather
        // than folded into it. `settleDoomedDeath` runs in both directions
        // (see its doc comment): the same click path that raises doomed to
        // the fatal value is the one that steps it back down, and the death
        // has to lift when it does.
        if (slug === "doomed") settleDoomedDeath(c);
      }),

    removeCondition: (id, slug) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        if (slug === "dying") {
          // Removing the tag from a combatant who is already dead is the
          // same incoherence `applyHealing` refuses on the healing path: it
          // would leave a DEFEATED row carrying a freshly fabricated
          // Wounded 1 and no dying, describing nothing the rules can
          // produce. Read as an override it is no better — nothing about
          // dropping the tag says "alive", and the app has exactly one way
          // back from death at the cap: undoing what caused it, by lowering
          // doomed. So a corpse's conditions stay frozen here too.
          if (c.defeated) return;
          // data/conditions.json, dying: "Any time you lose the dying
          // condition, you gain the Wounded 1 condition, or increase your
          // wounded condition value by 1 ..." — a bare filter would drop
          // that fallout.
          c.conditions = woundedOnRecover(c.conditions);
          return;
        }
        const removed = c.conditions.find((cond) => cond.slug === slug);
        c.conditions = c.conditions.filter((cond) => cond.slug !== slug);
        if (slug === "drained" && removed) applyDrainedChange(c, removed.value, 0);
        // Taking doomed off raises the dying cap back up, which can lift a
        // death doomed itself caused — the same settle addCondition does,
        // for the x button rather than the stepper. Deliberately not frozen
        // behind the `defeated` guard above: this is the one edit that is
        // *supposed* to be reachable on a combatant the app is calling dead.
        if (slug === "doomed") settleDoomedDeath(c);
      }),

    recordStrike: (id) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c) c.strikesMade += 1;
      }),

    resetStrikes: (id) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c) c.strikesMade = 0;
      }),

    spendActions: (id, cost) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c) c.actionsSpent += cost;
      }),

    setReactionSpent: (id, spent) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c) c.reactionSpent = spent;
      }),

    backfillSpellcasting: (id, spellcasting) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c || !spellcastingIsStale(c)) return;
        const step = c.adjustment ? (c.adjustment.kind === "elite" ? 2 : -2) : 0;
        c.spellcasting = spellcasting.map((e) => ({ ...e, dc: e.dc + step, attack: e.attack + step }));
      }),

    startSustaining: (id, effect) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        const effectId = `${effect.kind}:${effect.name}`;
        const list = (c.sustaining ??= []);
        const existing = list.find((e) => e.id === effectId);
        if (existing) existing.sustainedThisTurn = true;
        else list.push({ ...effect, id: effectId, sustainedThisTurn: true });
      }),

    sustainEffect: (id, effectId) =>
      set((state) => {
        const effect = state.encounter.combatants[id]?.sustaining?.find((e) => e.id === effectId);
        if (!effect || effect.sustainedThisTurn) return;
        effect.sustainedThisTurn = true;
        state.encounter.combatants[id]!.actionsSpent += 1;
      }),

    useAbility: (id, name, { counted, recharge }, rng) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        if (counted) {
          const uses = (c.abilityUses ??= {});
          uses[name] = (uses[name] ?? 0) + 1;
        }
        if (recharge) {
          const rolled = /^\d+$/.test(recharge) ? Number(recharge) : (rollFormula(recharge, rng) ?? 1);
          (c.cooldowns ??= {})[name] = { readyRound: state.encounter.round + Math.max(1, rolled), rolled: Math.max(1, rolled) };
        }
      }),

    addEffect: (id, effect) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        effectSeq += 1;
        (c.effects ??= []).push({ ...effect, id: `fx${Date.now().toString(36)}${effectSeq}` });
      }),

    removeEffect: (id, effectId) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c?.effects) c.effects = c.effects.filter((e) => e.id !== effectId);
      }),

    setExpiry: (id, what, expires) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        const target = "condition" in what ? c.conditions.find((x) => x.slug === what.condition) : c.effects?.find((x) => x.id === what.effect);
        if (!target) return;
        if (expires) target.expires = expires;
        else delete target.expires;
      }),

    restoreAbility: (id, name) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        if (c.abilityUses?.[name]) {
          c.abilityUses[name] -= 1;
          if (c.abilityUses[name] === 0) delete c.abilityUses[name];
        }
        if (c.cooldowns) delete c.cooldowns[name];
      }),

    stopSustaining: (id, effectId) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (c?.sustaining) c.sustaining = c.sustaining.filter((e) => e.id !== effectId);
      }),

    spendSpell: (id, key, delta = 1) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c) return;
        const uses = (c.spellUses ??= {});
        const next = Math.max(0, (uses[key] ?? 0) + delta);
        if (next === 0) delete uses[key];
        else uses[key] = next;
      }),

    setTarget: (id) =>
      set((state) => {
        state.encounter.targetId = id;
      }),

    setAdjustment: (id, kind) =>
      set((state) => {
        const c = state.encounter.combatants[id];
        if (!c || c.kind !== "creature") return;
        if (c.adjustment) {
          shiftStats(c, c.adjustment.kind, c.adjustment.baseLevel, -1);
          c.level = c.adjustment.baseLevel;
          delete c.adjustment;
        }
        if (kind === null) return;
        const baseLevel = c.level;
        shiftStats(c, kind, baseLevel, 1);
        c.level = adjustedLevel(baseLevel, kind);
        c.adjustment = { kind, baseLevel };
      }),

    nextTurn: () =>
      set((state) => {
        const enc = state.encounter;
        if (enc.entries.length === 0) return;
        if (unrolledCount(enc) > 0) return;

        // Fire end-of-turn condition hooks for the entry whose turn is
        // ENDING — the one still active, before advanceTurn moves off it —
        // not the entry about to become active.
        const endingEntry = enc.entries[enc.activeEntryIndex];
        const ended = endingEntry ? settleEndOfTurn(enc, endingEntry) : [];
        showEndOfTurn(state, [...ended, ...advanceTurn(enc)]);
      }),

    delay: (entryId) =>
      set((state) => {
        const enc = state.encounter;
        // Delaying advances the turn, so it inherits nextTurn's refusal to
        // move while anyone is unrolled — the GM sees UnrolledNotice either
        // way, and Delay must not be a back door around that guard.
        if (unrolledCount(enc) > 0) return;
        // RAW trigger: "Your turn begins." Only the entry whose turn it
        // actually is can Delay, so this resolves the active entry and
        // checks the caller meant that one, rather than trusting the id.
        const entry = enc.entries[enc.activeEntryIndex];
        if (!entry || entry.id !== entryId || entry.delayed) return;

        const ended = settleEndOfTurn(enc, entry);
        // Nothing about the entry's position changes here. It keeps its
        // initiative and orderKey (and so its place in the list) until it
        // either returns — which rewrites both — or the order comes back
        // round to this slot and the delayed turn is simply lost. A later
        // mutation can still move it in the array (a new combatant joining
        // ahead of it, or now, a same-keyed newcomer resolving by kind
        // exactly as sortEntries would for two non-delayed entries) — see
        // that function's own comment for why that was never actually a
        // promise this flag needed to keep.
        entry.delayed = true;
        showEndOfTurn(state, [...ended, ...advanceTurn(enc)]);
      }),

    returnFromDelay: (entryId) =>
      set((state) => {
        const enc = state.encounter;
        const entry = enc.entries.find((e) => e.id === entryId);
        if (!entry || !entry.delayed) return;

        // RAW: you return "triggered by the end of any other creature's
        // turn". The creature the GM is resolving right now is that other
        // creature, so the returning entry slots in directly behind it —
        // which is also the only placement the GM can express with one
        // click, at the moment they'd say it out loud at the table.
        const activeIndex = enc.activeEntryIndex;
        const active = enc.entries[activeIndex];
        // An unrolled active entry has no initiative to inherit; copying its
        // null would make the returning entry unrolled too and freeze the
        // whole turn order. Only reachable by adding a combatant with no
        // roll while someone is delayed, and the same condition disables the
        // Return button (see TurnManager).
        if (!active || active.id === entryId || active.initiative === null) return;

        // The entry immediately below the active one in the order, skipping
        // the returning entry itself — it is still parked at its pre-delay
        // key and is about to move.
        const belowIndex = enc.entries.findIndex((e, i) => i > activeIndex && e.id !== entryId);
        const activeKey = keyOf(active);
        // Halfway between the two neighbours, or a whole step below the
        // active entry when it is last in the order and there is no lower
        // neighbour to split the difference with.
        const belowKey = belowIndex >= 0 ? keyOf(enc.entries[belowIndex]!) : activeKey - 2;
        const newKey = (activeKey + belowKey) / 2;

        entry.initiativeBeforeDelay = entry.initiative;
        entry.initiative = active.initiative;
        entry.orderKey = newKey;
        entry.delayed = false;
        // RAW: returning "permanently changes your initiative" — so, exactly
        // as setInitiative does for a typed value, this retires any pending
        // "act this round instead" restoration. An entry added mid-round
        // still carries the GM's real typed initiative in trueInitiative;
        // left armed, the next round wrap would restore it straight over the
        // top of the position just returned to, and the permanent change
        // would silently last less than a round.
        entry.trueInitiative = null;

        // Splicing the entry into place *and* setting orderKey looks
        // redundant, and for distinct initiatives it is — but tied ones are
        // the norm here (addMany gives every member of a batch the same
        // roll), and then the midpoint above equals both neighbours' key.
        // sortEntries' tie-break is a full total order (see its own
        // comment), so a tie against a different kind is settled by kind
        // rather than by position; a tie between same-kind entries is
        // still settled by this array position, exactly as an untied
        // placement is.
        const from = enc.entries.findIndex((e) => e.id === entryId);
        const [moved] = enc.entries.splice(from, 1);
        const behindActive = enc.entries.findIndex((e) => e.id === active.id) + 1;
        enc.entries.splice(behindActive, 0, moved!);

        // Same identity-not-position rule as addCombatant/group: the GM is
        // mid-turn with the active creature, and a re-sort must not hand the
        // turn to whoever now sits at the old index.
        sortEntries(enc.entries, enc.combatants);
        const idx = enc.entries.findIndex((e) => e.id === active.id);
        enc.activeEntryIndex = idx >= 0 ? idx : 0;
      }),

    moveEntry: (entryId, beforeEntryId) =>
      set((state) => {
        const enc = state.encounter;
        const from = enc.entries.findIndex((e) => e.id === entryId);
        if (from < 0 || entryId === beforeEntryId) return;
        // An illegal placement — one that would put a higher initiative
        // below a lower one — is refused outright, not clamped: the UI
        // (CombatantList) never offers such a slot, so reaching here with
        // one means a stale or forged request, and silently landing the
        // entry somewhere else would be worse than doing nothing.
        if (!canMoveEntry(enc.entries, enc.combatants, entryId, beforeEntryId)) return;

        const activeEntryId = enc.entries[enc.activeEntryIndex]?.id ?? null;

        const [moved] = enc.entries.splice(from, 1);
        const target = beforeEntryId === null ? -1 : enc.entries.findIndex((e) => e.id === beforeEntryId);
        // A stale/unknown beforeEntryId (shouldn't happen from the UI, which
        // only ever passes another entry's live id or null) falls back to
        // the end, same as an explicit null — there's no better place to
        // guess than last.
        const insertAt = target < 0 ? enc.entries.length : target;

        // Nearest *rolled* neighbours, not simply adjacent ones — see
        // nearestRolled for why an unrolled entry is no place to measure
        // from. An unrolled entry always sits at the top of the list, so it
        // is the neighbour of whatever the GM drops into the first slot:
        // this is the common path, not an edge case.
        const above = nearestRolled(enc.entries, insertAt - 1, -1);
        const below = nearestRolled(enc.entries, insertAt, 1);

        // A delayed entry holds no place, so a drag may return it anywhere
        // (see canMoveEntry) — and, like returnFromDelay, returning
        // "permanently changes your initiative": it joins the tie block it
        // lands in, behind the entry above it, so the order stays legal and
        // the row never shows a number its position contradicts. The old
        // number is kept for the row to show struck through, as a Delay
        // return does, but only when it actually changed.
        const wasDelayed = moved!.delayed;
        if (wasDelayed) {
          const joined = above?.initiative ?? below?.initiative ?? moved!.initiative!;
          moved!.initiativeBeforeDelay = joined !== moved!.initiative ? moved!.initiative : null;
          moved!.initiative = joined;
        }

        // Settling a tie — the only move allowed for an entry that holds a
        // place. The whole block sharing the initiative is renumbered in its
        // new array order (sortEntries then also puts creatures before PCs
        // within it), with keys kept within [initiative, initiative + 1) so
        // none crosses the next initiative up. A midpoint between the two
        // neighbours can't do this: when both share the key, no number sits
        // between them.
        enc.entries.splice(insertAt, 0, moved!);
        const block = enc.entries.filter((e) => e.initiative === moved!.initiative);
        block.forEach((e, rank) => {
          e.orderKey = e.initiative! + (block.length - 1 - rank) / (block.length + 1);
        });

        // An explicit GM placement is authoritative and retires every
        // pending automatic reposition — the same rule setInitiative and
        // returnFromDelay already apply to a typed initiative and a Delay
        // return, and a drag is the most explicit placement of the three.
        // Concretely: an entry added mid-round with "act this round
        // instead" carries a real typed initiative parked in
        // trueInitiative, waiting for the next round wrap to restore it
        // (see addCombatant/advanceTurn). Left armed, that restore would
        // silently overwrite wherever the GM just dragged the entry to, the
        // next time the round turns over — the GM would see the row land
        // where dropped and then, one wrap later, watch it jump away with
        // no explanation. Clearing it here is what makes the drag actually
        // stick.
        moved!.trueInitiative = null;

        // A delayed entry holds no position in the order — advanceTurn's
        // round-wrap expiry rule reads "the order arrived back at this
        // slot" as "a full round passed while delayed" (see that function's
        // own comment), which only holds if a delayed entry never moves.
        // Dragging it elsewhere breaks that invariant exactly the way a
        // typed initiative used to, before setInitiative started treating
        // the edit as a manual return (see there). This does the same
        // thing here: the GM has just told the app precisely where this
        // combatant acts, which is a return in every sense but the number —
        // and the number is deliberately left alone, unlike setInitiative,
        // because a drag never carries a new initiative to assign.
        // (initiativeBeforeDelay was set above: the number this drag-return
        // actually replaced, or null — never a stale record from an earlier
        // return that delay() left behind.)
        moved!.delayed = false;

        sortEntries(enc.entries, enc.combatants);

        // Same identity-not-position rule as addCombatant/group/
        // returnFromDelay: a reorder must never hand the turn to whoever
        // now sits at the old active index.
        if (activeEntryId !== null) {
          const idx = enc.entries.findIndex((e) => e.id === activeEntryId);
          enc.activeEntryIndex = idx >= 0 ? idx : 0;
        }
      }),

    acknowledgePrompt: (promptId) =>
      set((state) => {
        if (!state.encounter.acknowledgedPrompts.includes(promptId)) {
          state.encounter.acknowledgedPrompts.push(promptId);
        }
      }),

    group: (ids, name, initiative) =>
      set((state) => {
        const enc = state.encounter;
        const idSet = new Set(ids);
        const activeEntry = enc.entries[enc.activeEntryIndex];
        // If every combatant in the active entry is joining the group, that
        // entry is dissolved entirely and the new group entry inherits the
        // active turn. Otherwise the active entry survives (possibly with
        // fewer combatantIds) and keeps the turn — resolved below by id,
        // never by position, since grouping can reorder the entries array.
        const activeFullyAbsorbed =
          activeEntry !== undefined && activeEntry.combatantIds.every((cid) => idSet.has(cid));
        const activeEntryId = activeEntry?.id ?? null;

        const groupEntryId = nextEntryId();
        const remaining: Entry[] = [];
        for (const entry of enc.entries) {
          const keep = entry.combatantIds.filter((cid) => !idSet.has(cid));
          if (keep.length === 0) continue;
          entry.combatantIds = keep;
          remaining.push(entry);
        }
        remaining.push({
          id: groupEntryId,
          initiative,
          orderKey: initiative ?? 0,
          combatantIds: [...ids],
          groupName: name,
          trueInitiative: null,
          delayed: false,
          initiativeBeforeDelay: null,
          endOfTurnResolvedRound: null,
        });
        sortEntries(remaining, enc.combatants);
        enc.entries = remaining;

        const targetId = activeFullyAbsorbed ? groupEntryId : activeEntryId;
        const newIndex = targetId === null ? -1 : enc.entries.findIndex((e) => e.id === targetId);
        enc.activeEntryIndex = newIndex >= 0 ? newIndex : 0;
      }),

    ungroup: (entryId) =>
      set((state) => {
        const enc = state.encounter;
        const groupEntry = enc.entries.find((e) => e.id === entryId);
        if (!groupEntry || groupEntry.groupName === null) return;

        const activeEntry = enc.entries[enc.activeEntryIndex];
        const activeFullyDissolves = activeEntry?.id === entryId;
        const activeEntryId = activeEntry?.id ?? null;

        const newEntries: Entry[] = [];
        for (const entry of enc.entries) {
          if (entry.id === entryId) {
            for (const cid of entry.combatantIds) {
              newEntries.push({
                id: nextEntryId(),
                initiative: entry.initiative,
                combatantIds: [cid],
                groupName: null,
                trueInitiative: entry.trueInitiative,
                orderKey: entry.orderKey,
                delayed: entry.delayed,
                initiativeBeforeDelay: entry.initiativeBeforeDelay,
                // Each member inherits the group's delay state wholesale,
                // this stamp included: if the group's turn was already
                // resolved early by Delay this round, ungrouping must not
                // hand every member a second resolution.
                endOfTurnResolvedRound: entry.endOfTurnResolvedRound,
              });
            }
          } else {
            newEntries.push(entry);
          }
        }
        sortEntries(newEntries, enc.combatants);
        enc.entries = newEntries;

        const targetId = activeFullyDissolves ? null : activeEntryId;
        const newIndex = targetId === null ? -1 : enc.entries.findIndex((e) => e.id === targetId);
        enc.activeEntryIndex = newIndex >= 0 ? newIndex : 0;
      }),

    renameGroup: (entryId, name) =>
      set((state) => {
        const enc = state.encounter;
        const entry = enc.entries.find((e) => e.id === entryId);
        if (entry && entry.groupName !== null) {
          entry.groupName = name;
        }
      }),

    setPlayers: (players) =>
      set((state) => {
        state.players = players;
      }),

    // Both reuse `removeCombatant` one id at a time rather than a fresh
    // batch implementation — that's the function that already carries the
    // identity-preserving active-entry logic (see its own comment), and
    // this app has shipped three separate bugs from a positional clamp
    // reinventing that. Calling it in a loop composes correctly: each call
    // resolves the active pointer from the *current* state, so it's exactly
    // as if the GM removed the same combatants one at a time by hand.
    clearEnemies: () => {
      const ids = Object.values(get().encounter.combatants)
        .filter((c) => c.kind === "creature")
        .map((c) => c.id);
      for (const id of ids) get().removeCombatant(id);
    },

    clearPlayers: () => {
      const ids = Object.values(get().encounter.combatants)
        .filter((c) => c.kind === "pc")
        .map((c) => c.id);
      for (const id of ids) get().removeCombatant(id);
      set((state) => {
        state.players = [];
      });
    },

    resetEncounter: () =>
      set((state) => {
        state.encounter = emptyEncounter();
        state.endOfTurnReport = null;
        state.saveRequest = null;
      }),

    reset: () => {
      combatantSeq = 0;
      entrySeq = 0;
      set((state) => {
        state.encounter = emptyEncounter();
        state.endOfTurnReport = null;
        state.saveRequest = null;
        state.players = [];
        state.lang = "en";
      });
    },
  })),
);

function activeCombatantId(enc: Encounter): string | undefined {
  return enc.entries[enc.activeEntryIndex]?.combatantIds[0];
}

// A target belongs to the turn that chose it: whenever the acting combatant
// changes — Next, Delay, the active one removed — the next one starts with
// no target. One rule here rather than a reset in every action that can
// move the turn. Skipped when there was no active combatant before (an
// empty encounter, or one just loaded), so a restored target survives.
useEncounter.subscribe((state, prev) => {
  const before = activeCombatantId(prev.encounter);
  if (before === undefined || state.encounter.targetId === null) return;
  if (activeCombatantId(state.encounter) !== before) useEncounter.getState().setTarget(null);
});

// A stat block read off-turn gives way the same way: once the turn moves,
// the centre pane is the acting combatant's again, so the one on screen can
// never be mistaken for the one acting. Also dropped when its combatant is
// gone (a new or loaded encounter).
useEncounter.subscribe((state, prev) => {
  if (state.viewingId === null) return;
  const moved = activeCombatantId(state.encounter) !== activeCombatantId(prev.encounter);
  if (moved || !(state.viewingId in state.encounter.combatants)) useEncounter.getState().setViewing(null);
});
