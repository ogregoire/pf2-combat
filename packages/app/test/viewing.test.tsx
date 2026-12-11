import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EncounterScreen } from "../src/components/EncounterScreen.js";
import { useEncounter } from "../src/state/store.js";

function stubMatchMedia(narrow: boolean): void {
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: narrow,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

/** An Archer whose turn it is (initiative 20) and a Troll waiting on 10. */
function archerThenTroll(): { archer: string; troll: string } {
  const { addCombatant } = useEncounter.getState();
  const archer = addCombatant(
    { kind: "creature", name: "Archer", level: 1, ac: 15,
      saves: { fortitude: 5, reflex: 5, will: 5 }, hp: { current: 20, max: 20 },
      attacks: [
        { name: "Shortbow", kind: "ranged", bonus: 8, traits: [],
          damage: [{ formula: "1d6+2", type: "piercing", category: null }], effects: [] },
      ] },
    20,
  );
  const troll = addCombatant(
    { kind: "creature", name: "Troll", level: 5, ac: 20,
      saves: { fortitude: 17, reflex: 11, will: 7 }, hp: { current: 115, max: 115 },
      attacks: [
        { name: "Jaws", kind: "melee", bonus: 14, traits: [],
          damage: [{ formula: "2d10+5", type: "piercing", category: null }], effects: [] },
      ],
      actions: [
        { name: "Rampage", cost: "2", traits: [], description: "The troll rampages." },
        { name: "Swat Away", cost: "reaction", traits: [], description: "Trigger A creature approaches." },
      ] },
    10,
  );
  return { archer, troll };
}

describe("viewing a combatant's stat block off-turn", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    useEncounter.getState().reset();
  });

  it("shows the clicked combatant's stat block, to read rather than to act from", async () => {
    const user = userEvent.setup();
    const { troll } = archerThenTroll();
    render(<EncounterScreen />);
    const centre = within(screen.getByTestId("active-combatant"));
    expect(centre.getByRole("heading", { level: 1 }).textContent).toBe("Archer");

    await user.click(screen.getByRole("button", { name: "Show Troll's stat block" }));

    expect(useEncounter.getState().viewingId).toBe(troll);
    expect(centre.getByRole("heading", { level: 1 }).textContent).toBe("Troll");
    // Its defences come with it; the turn's economy does not.
    expect(within(centre.getByTestId("viewed-defenses")).getByText("115/115")).toBeDefined();
    expect(centre.getByTestId("viewing-strip")).toBeDefined();
    expect(centre.queryByTestId("strikes-this-turn")).toBeNull();
    expect(centre.queryByTestId("standard-actions")).toBeNull();
    // The row says which stat block is on screen.
    expect(screen.getByRole("group", { name: "Troll" }).getAttribute("data-viewing")).toBe("true");

    // An ability still unfolds for its text, but can't be spent off-turn...
    await user.click(centre.getByText("Rampage"));
    expect(centre.getByText("The troll rampages.")).toBeDefined();
    expect(centre.queryByRole("button", { name: /^Use 2/ })).toBeNull();
    // ...except a reaction, which is when reactions happen.
    await user.click(centre.getByText("Swat Away"));
    await user.click(centre.getByRole("button", { name: "Use reaction" }));
    expect(useEncounter.getState().encounter.combatants[troll]?.reactionSpent).toBe(true);
    expect(useEncounter.getState().encounter.combatants[troll]?.actionsSpent).toBe(0);
  });

  it("leaves the roll assistant with the combatant whose turn it is", async () => {
    const user = userEvent.setup();
    archerThenTroll();
    render(<EncounterScreen />);
    const centre = within(screen.getByTestId("active-combatant"));

    await user.click(centre.getByRole("button", { name: /Shortbow/ }));
    await user.click(screen.getByRole("button", { name: "Show Troll's stat block" }));
    // The Archer's own Strike is off screen, but still the one selected;
    // pressing the Troll's selects nothing.
    await user.click(centre.getByRole("button", { name: /Jaws/ }));
    expect(centre.getByRole("button", { name: "Select a target" })).toBeDefined();
    await user.click(centre.getByRole("button", { name: "Back to Archer" }));
    expect(centre.getByRole("heading", { level: 1 }).textContent).toBe("Archer");
    expect(centre.getByTestId("strikes-this-turn")).toBeDefined();
  });

  it("returns on Back, on Escape, and on a click on the acting combatant's row", async () => {
    const user = userEvent.setup();
    const { troll } = archerThenTroll();
    render(<EncounterScreen />);
    const view = (): Promise<void> => user.click(screen.getByRole("button", { name: "Show Troll's stat block" }));

    await view();
    await user.click(screen.getByRole("button", { name: "Back to Archer" }));
    expect(useEncounter.getState().viewingId).toBeNull();

    await view();
    expect(useEncounter.getState().viewingId).toBe(troll);
    await user.keyboard("{Escape}");
    expect(useEncounter.getState().viewingId).toBeNull();

    await view();
    await user.click(screen.getByRole("button", { name: "Show Archer's stat block" }));
    expect(useEncounter.getState().viewingId).toBeNull();
  });

  it("gives way as soon as the turn moves, and when the viewed combatant is removed", () => {
    const { archer, troll } = archerThenTroll();
    const goblin = useEncounter.getState().addCombatant(
      { kind: "creature", name: "Goblin", level: 1, ac: 16,
        saves: { fortitude: 5, reflex: 7, will: 3 }, hp: { current: 6, max: 6 } },
      5,
    );
    render(<EncounterScreen />);
    const heading = (): string | null =>
      within(screen.getByTestId("active-combatant")).getByRole("heading", { level: 1 }).textContent;

    act(() => useEncounter.getState().setViewing(goblin));
    expect(heading()).toBe("Goblin");
    act(() => useEncounter.getState().nextTurn());
    expect(useEncounter.getState().viewingId).toBeNull();
    expect(heading()).toBe("Troll");

    act(() => useEncounter.getState().setViewing(goblin));
    act(() => useEncounter.getState().removeCombatant(goblin));
    expect(useEncounter.getState().viewingId).toBeNull();
    expect(heading()).toBe("Troll");

    // The acting combatant is never "viewed": it is already on screen.
    act(() => useEncounter.getState().setViewing(troll));
    expect(useEncounter.getState().viewingId).toBeNull();
    act(() => useEncounter.getState().setViewing(archer));
    expect(useEncounter.getState().viewingId).toBe(archer);
    expect("viewingId" in useEncounter.getState().encounter).toBe(false);
  });

  it("is reached from the row's popover on a narrow screen, and opens the Active tab", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    archerThenTroll();
    render(<EncounterScreen />);

    await user.click(within(screen.getByTestId("combatant-list")).getByText("Troll"));
    await user.click(screen.getByRole("button", { name: "Show Troll's stat block" }));

    expect(screen.getByRole("tab", { name: /Active/ }).getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByTestId("active-combatant")).getByRole("heading", { level: 1 }).textContent).toBe("Troll");
  });
});
