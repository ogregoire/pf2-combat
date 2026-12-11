import { useState } from "react";
import type { Action } from "@pf2/schema";
import { resolveActions, resolveAttacks } from "../data/i18nOverlay.js";
import { useT } from "../i18n/index.js";
import { canReact } from "../rules/conditions.js";
import { isSustainable } from "../rules/sustain.js";
import { abilityLimit, rechargeFormula } from "../rules/abilityLimits.js";
import { abilityDcShift } from "../rules/abilityDc.js";
import { actionPool } from "../rules/actions.js";
import { buildActionList } from "../rules/actionLayout.js";
import { useEncounter } from "../state/store.js";
import { useCombatantI18n } from "../hooks/useCombatantI18n.js";
import { useTraitGlossary } from "../hooks/useTraitGlossary.js";
import type { FetchFn } from "../data/catalog.js";
import type { Combatant } from "../state/types.js";
import { ActionCard, ChildActionRow, type AbilityUsage } from "./ActionCard.js";
import { StrikeCard } from "./StrikeCard.js";

function poolInputFor(combatant: Combatant): { slowed: number; stunned: number; quickened: boolean } {
  return {
    slowed: combatant.conditions.find((c) => c.slug === "slowed")?.value ?? 0,
    stunned: combatant.conditions.find((c) => c.slug === "stunned")?.value ?? 0,
    quickened: combatant.conditions.some((c) => c.slug === "quickened"),
  };
}

function costValue(cost: "1" | "2" | "3" | "free" | "reaction" | "passive"): number {
  return cost === "1" || cost === "2" || cost === "3" ? Number(cost) : 0;
}

/** Main.dc.html's action list, with Strikes folded in — gathering them into
 * their own separate panel made it "totally ineffective" at the table, and
 * a Strike costs 1 action just like anything else, so it takes the same
 * cost pip and the same place in the cost-descending order (3 actions -> 2
 * -> 1 -> free -> reaction -> passive; limited-use first within a cost).
 * Unaffordable actions render `disabled`, folded to their header line, but
 * stay visible — an indicator,
 * never a blocker. Passives lead the list instead of trailing it, each on
 * its own line and folded to its name — they're reference material the GM
 * reads once, not something pressed during a turn, so they must not sit
 * between the actions that are. */
export function ActionList({
  combatant,
  selectedAttackIndex = null,
  onSelectAttack,
  readOnly = false,
  fetchFn,
}: {
  combatant: Combatant;
  selectedAttackIndex?: number | null;
  onSelectAttack?: (index: number) => void;
  /** The list of a combatant whose turn it isn't, there to be read: no
   * ability spends the turn's actions or its uses, and a Strike isn't
   * handed to the roll assistant. Reactions alone stay usable — off-turn
   * is when they happen. */
  readOnly?: boolean;
  fetchFn?: FetchFn;
}): React.ReactElement | null {
  const spendActions = useEncounter((s) => s.spendActions);
  const startSustaining = useEncounter((s) => s.startSustaining);
  const useAbility = useEncounter((s) => s.useAbility);
  const restoreAbility = useEncounter((s) => s.restoreAbility);
  const round = useEncounter((s) => s.encounter.round);
  const setReactionSpent = useEncounter((s) => s.setReactionSpent);
  const lang = useEncounter((s) => s.lang);
  const glossary = useTraitGlossary(fetchFn);
  const i18n = useCombatantI18n(combatant);
  const t = useT();
  // Which ability the GM has pressed. Selection reveals its Use button;
  // pressing the card itself never spends (see ActionCard).
  const [selected, setSelected] = useState<string | null>(null);

  if (combatant.actions.length === 0 && combatant.attacks.length === 0) return null;

  const pool = actionPool(poolInputFor(combatant));
  // Actions consumed so far this turn come out of the pool the conditions
  // allow — this is the piece that was never wired: the pool never moved
  // no matter what the GM pressed.
  const remaining = Math.max(0, pool.total - combatant.actionsSpent);
  const activeRung = Math.min(combatant.strikesMade, 2);

  // Resolved to French (by array position against the creature's overlay,
  // never by name — with `glossary` as a second, name-only fallback for a
  // generic ability the creature record itself left untranslated, e.g. a
  // troll's Rend -> Éventration) before the pure, language-agnostic layout
  // code below ever sees them — buildActionList's own Rend-detection reads
  // the description text, not the name, and the overlay keeps that signal
  // intact in French (Rend's translated description still opens by naming
  // the translated Claw attack) regardless of which fallback its name took.
  const actions = resolveActions(combatant.actions, i18n, lang, glossary);
  const attacks = resolveAttacks(combatant.attacks, i18n, lang);

  /**
   * What pressing an ability's Use button costs, and whether it can be paid.
   *
   * A reaction draws on the single reaction a creature has per round, not on
   * the three-action pool, so it needs its own affordability check and its own
   * spend — without one, a reaction rendered a card with no Use button at all
   * and `setReactionSpent` was only reachable from ReactionWatch's "Spent".
   * RAW (Player Core, Reactions in Encounters): you gain your reaction when
   * your first turn begins, and you lose an unused reaction at the start of
   * your next turn but immediately regain one — i.e. one per round, refreshed
   * at the start of the turn, which is exactly what `advanceTurn` already
   * does. Whether a creature may react *before* its first turn is explicitly
   * the GM's call, so nothing here blocks that.
   *
   * A free action has no pool and no per-round cap, so there is nothing to
   * spend and it gets no Use button (`onUse: undefined`).
   */
  function spendSpec(action: Action): { disabled: boolean; onUse: (() => void) | undefined; usage?: AbilityUsage } {
    // Using an ability its text lets the creature Sustain starts Sustaining
    // it; one with a frequency counts a use, one that recharges rolls its
    // rounds (all read from the English record: `actions` may be French).
    const index = actions.indexOf(action);
    const original = index >= 0 ? combatant.actions[index] : undefined;
    const limit = original ? abilityLimit(original) : null;
    const recharge = original ? rechargeFormula(original.description) : null;
    const used = original ? (combatant.abilityUses?.[original.name] ?? 0) : 0;
    const cooldown = original ? (combatant.cooldowns?.[original.name] ?? null) : null;
    const recharging = cooldown !== null && cooldown.readyRound > round;
    const exhausted = limit !== null && used >= limit.max;
    const usage: AbilityUsage | undefined =
      original && (limit || recharge)
        ? {
            limit: limit && { left: Math.max(0, limit.max - used), max: limit.max, per: limit.per },
            recharge,
            cooldown: recharging ? cooldown : null,
            onRestore: used > 0 || recharging ? () => restoreAbility(combatant.id, original.name) : undefined,
          }
        : undefined;
    const blocked = exhausted || recharging;
    const used_ = (): void => {
      if (!original) return;
      if (limit || recharge) useAbility(combatant.id, original.name, { counted: limit !== null, recharge });
      if (isSustainable(original.description)) {
        startSustaining(combatant.id, { kind: "action", name: original.name, actionIndex: index });
      }
    };
    if (readOnly && action.cost !== "reaction") {
      return { disabled: false, onUse: undefined, usage: usage && { ...usage, onRestore: undefined } };
    }
    if (action.cost === "reaction") {
      return {
        disabled: blocked || combatant.reactionSpent || !canReact(combatant.conditions),
        onUse: () => {
          setReactionSpent(combatant.id, true);
          used_();
        },
        usage,
      };
    }
    const cost = costValue(action.cost);
    // A free action costs nothing, so it gets a Use button only to count a
    // limited use or start a recharge.
    if (cost === 0) return { disabled: blocked, onUse: usage ? used_ : undefined, usage };
    return {
      disabled: blocked || cost > remaining,
      onUse: () => {
        spendActions(combatant.id, cost);
        used_();
      },
      usage,
    };
  }

  // The DCs its abilities print, moved by elite/weak and its conditions.
  const dcShift = abilityDcShift(combatant, t("ABILITY_DC_HOVER"), (k) => t(k === "elite" ? "ADJUSTMENT_ELITE" : "ADJUSTMENT_WEAK"));
  const items = buildActionList(actions, attacks, lang);
  const activatable = items.filter((i) => i.kind === "strike" || i.action.cost !== "passive");
  const passives = items.filter((i) => i.kind === "action" && i.action.cost === "passive");

  function renderChild(child: Action, parentName?: string): React.ReactElement {
    const { disabled, onUse } = spendSpec(child);
    return (
      <ChildActionRow
        key={child.name}
        action={child}
        disabled={disabled}
        selected={selected === child.name}
        onSelect={() => setSelected((prev) => (prev === child.name ? null : child.name))}
        onUse={onUse}
        glossary={glossary}
        parentName={parentName}
        dcShift={dcShift}
      />
    );
  }

  return (
    <div>
      <div style={{ fontSize: "11px", letterSpacing: "0.09em", textTransform: "uppercase", color: "var(--text-faint)", marginBottom: "8px" }}>
        {t("ACTIONS_HEADING")}
      </div>

      {passives.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "6px" }}>
          {passives.map((item) =>
            item.kind === "action" ? (
              <ActionCard key={item.action.name} action={item.action} disabled={false} glossary={glossary} dcShift={dcShift} />
            ) : null,
          )}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
        {activatable.map((item) => {
          if (item.kind === "strike") {
            return (
              <div key={`strike-${item.index}`} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <StrikeCard
                  attack={item.attack}
                  selected={selectedAttackIndex === item.index}
                  activeRung={readOnly ? 0 : activeRung}
                  onSelect={readOnly || !onSelectAttack ? undefined : () => onSelectAttack(item.index)}
                  glossary={glossary}
                  modifiers={combatant}
                />
                {item.children.map((child) => renderChild(child, item.attack.name))}
              </div>
            );
          }

          const { disabled, onUse, usage } = spendSpec(item.action);
          return (
            <div key={item.action.name} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <ActionCard
                action={item.action}
                disabled={disabled}
                selected={selected === item.action.name}
                onSelect={() =>
                  setSelected((prev) => (prev === item.action.name ? null : item.action.name))
                }
                onUse={onUse}
                glossary={glossary}
                usage={usage}
                dcShift={dcShift}
              />
              {item.children.map((child) => renderChild(child, item.action.name))}
            </div>
          );
        })}

      </div>
    </div>
  );
}
