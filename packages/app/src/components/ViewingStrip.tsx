import { resolveCreatureName } from "../data/i18nOverlay.js";
import { useCombatantI18n } from "../hooks/useCombatantI18n.js";
import { format, useT } from "../i18n/index.js";
import { useEncounter } from "../state/store.js";
import type { Combatant } from "../state/types.js";
import { NextButton } from "./NextButton.js";
import { UnrolledNotice, remainingActionsFor } from "./TurnManager.js";
import { unacknowledgedCountFor } from "./TurnPrompts.js";

/** What stands where TurnEconomy does while the centre pane shows a
 * combatant other than the acting one: it says so, and offers the way back,
 * named after whoever is acting. No actions or Strikes to count — it isn't
 * this combatant's turn. The Next button stays (desktop; the narrow layout
 * pins its own), still speaking for the acting combatant, so reading a stat
 * block never puts advancing the turn a click further away. */
export function ViewingStrip({ acting, narrow }: { acting: Combatant; narrow: boolean }): React.ReactElement {
  const t = useT();
  const lang = useEncounter((s) => s.lang);
  const setViewing = useEncounter((s) => s.setViewing);
  const acknowledgedPrompts = useEncounter((s) => s.encounter.acknowledgedPrompts);
  const i18n = useCombatantI18n(acting);
  const name = resolveCreatureName(acting.name, i18n, lang);
  return (
    <div
      data-testid="viewing-strip"
      style={{
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "10px 16px",
        padding: narrow ? "10px 14px" : "10px 24px",
        borderBottom: "1px solid var(--border)",
        background: "var(--panel)",
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: "10px", letterSpacing: "0.09em", color: "var(--text-faint)" }}>{t("VIEWING_NOT_ITS_TURN")}</span>
      <button
        type="button"
        onClick={() => setViewing(null)}
        style={{
          fontFamily: "inherit",
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px",
          fontWeight: 600,
          padding: "5px 10px",
          borderRadius: "3px",
          border: "1px solid var(--turn)",
          background: "var(--turn-bg)",
          color: "var(--turn-text)",
          cursor: "pointer",
        }}
      >
        <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M9 3 4 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {format(t("VIEWING_BACK"), { name })}
      </button>
      {!narrow && (
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "10px" }}>
          <UnrolledNotice />
          <NextButton
            compact
            unacknowledgedCount={unacknowledgedCountFor(acting, acknowledgedPrompts)}
            actionsRemaining={remainingActionsFor(acting)}
          />
        </div>
      )}
    </div>
  );
}
