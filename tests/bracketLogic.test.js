// @ts-nocheck
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SCORING_RULES,
  WILD_CARDS,
  GROUPS,
  ALL_GROUP_MATCHES,
  KNOCKOUT_ROUNDS,
  CSF_FEED,
  BRACKET_FEED,
  STAGE2_SLOT_IDS,
  getResolvedMatchTeams,
  isSeriesSweep,
  calcSeriesWins,
  deriveSeriesOutcome,
  calcStage1Score,
  buildKnockoutBracketSlots,
  getStage2SlotTeams,
  applyStage2Pick,
  getStage2SlotDisplayState,
  calcStage2Score,
  computeBracketCascade,
  computeCSFUpdates,
  calcUserPickProgress,
  getLockedUserPicks,
  groupPicksByTeam,
} from "../src/bracketLogic.js";

// ── 1. TOURNAMENT STRUCTURE & DATA INTEGRITY ─────────────────────────────────
describe("Tournament structure", () => {
  it("defines all 26 Stage 1 fixtures (2 Wild Cards + 24 Round 1 games)", () => {
    assert.equal(ALL_GROUP_MATCHES.length, 26);
    const wc = ALL_GROUP_MATCHES.filter((m) => m.isWildCard);
    const r1 = ALL_GROUP_MATCHES.filter((m) => !m.isWildCard);
    assert.equal(wc.length, 2);
    assert.equal(r1.length, 24);
  });

  it("flips home/away properly between Game 1, Game 2, and Game 3 for every Round 1 series", () => {
    for (const seriesId of Object.keys(GROUPS)) {
      const g1 = ALL_GROUP_MATCHES.find((m) => m.matchId === `${seriesId}_G1`);
      const g2 = ALL_GROUP_MATCHES.find((m) => m.matchId === `${seriesId}_G2`);
      const g3 = ALL_GROUP_MATCHES.find((m) => m.matchId === `${seriesId}_G3`);
      assert.ok(g1 && g2 && g3, `Missing games for ${seriesId}`);
      assert.equal(g1.team1, g2.team2, `${seriesId} G2 should flip G1 team1 to team2`);
      assert.equal(g1.team2, g2.team1, `${seriesId} G2 should flip G1 team2 to team1`);
      assert.equal(g3.team1, g1.team1, `${seriesId} G3 should restore higher seed host`);
      assert.equal(g3.team2, g1.team2, `${seriesId} G3 should restore lower seed visitor`);
    }
  });

  it("wires all 8 Round 1 series into the 4 Conference Semifinal slots", () => {
    const fedSeries = Object.values(CSF_FEED).flat().sort();
    assert.deepEqual(fedSeries, Object.keys(GROUPS).sort());
    assert.equal(STAGE2_SLOT_IDS.length, 7);
    assert.equal(KNOCKOUT_ROUNDS.reduce((sum, r) => sum + r.slots, 0), 7);
  });
});

// ── 2. STAGE 1 HELPERS & SCORING ─────────────────────────────────────────────
describe("Stage 1 Wild Card cascade & Round 1 series logic", () => {
  it("resolves Wild Card placeholders from user picks, overridden by official results", () => {
    const eS1G1 = ALL_GROUP_MATCHES.find((m) => m.matchId === "E_S1_G1");
    const eS1G2 = ALL_GROUP_MATCHES.find((m) => m.matchId === "E_S1_G2");

    // Unpicked & no result -> placeholder remains
    assert.deepEqual(getResolvedMatchTeams(eS1G1, {}, {}), ["Nashville SC", "East Wild Card Winner"]);

    // User picked FC Cincinnati (team2 in WC_E)
    assert.deepEqual(
      getResolvedMatchTeams(eS1G1, { WC_E: "team2" }, {}),
      ["Nashville SC", "FC Cincinnati"]
    );
    assert.deepEqual(
      getResolvedMatchTeams(eS1G2, { WC_E: "team2" }, {}),
      ["FC Cincinnati", "Nashville SC"]
    );

    // Official WC_E result (Orlando City / team1) overrides user pick
    assert.deepEqual(
      getResolvedMatchTeams(eS1G1, { WC_E: "team2" }, { WC_E: { result: "team1" } }),
      ["Nashville SC", "Orlando City"]
    );
  });

  it("detects 2-0 sweeps accounting for Game 2 home/away flip", () => {
    // Higher seed sweeps: G1 team1 (home) + G2 team2 (away)
    assert.equal(isSeriesSweep("E_S2", { E_S2_G1: "team1", E_S2_G2: "team2" }), true);
    // Lower seed sweeps: G1 team2 (away) + G2 team1 (home)
    assert.equal(isSeriesSweep("E_S2", { E_S2_G1: "team2", E_S2_G2: "team1" }), true);
    // Split 1-1: both home teams win OR both away teams win
    assert.equal(isSeriesSweep("E_S2", { E_S2_G1: "team1", E_S2_G2: "team1" }), false);
    assert.equal(isSeriesSweep("E_S2", { E_S2_G1: "team2", E_S2_G2: "team2" }), false);
    // Incomplete
    assert.equal(isSeriesSweep("E_S2", { E_S2_G1: "team1" }), false);
  });

  it("derives 2-0 and 2-1 series outcomes and ignores stray Game 3 picks on 2-0 sweeps", () => {
    const sweepOutcome = deriveSeriesOutcome(
      calcSeriesWins("E_S2", {
        E_S2_G1: "team1",
        E_S2_G2: "team2",
        E_S2_G3: "team2", // stray G3 pick should not corrupt 2-0 sweep
      })
    );
    assert.deepEqual(sweepOutcome, { winner: "Inter Miami", length: "2-0", needsGame3: false });

    const threeGameUpset = deriveSeriesOutcome(
      calcSeriesWins("E_S2", {
        E_S2_G1: "team1", // Inter Miami 1
        E_S2_G2: "team1", // Columbus Crew 1 (lower seed hosts G2)
        E_S2_G3: "team2", // Columbus Crew wins away in G3
      })
    );
    assert.deepEqual(threeGameUpset, { winner: "Columbus Crew", length: "2-1", needsGame3: true });

    const tiedAtOne = deriveSeriesOutcome(
      calcSeriesWins("E_S2", { E_S2_G1: "team1", E_S2_G2: "team1" })
    );
    assert.deepEqual(tiedAtOne, { winner: null, length: null, needsGame3: true });
  });

  it("calculates Stage 1 points accurately across Wild Card, games, series, and exact length bonus", () => {
    const matchPicks = [
      { match_id: "WC_E", pick: "team2" },      // +3 (correct)
      { match_id: "WC_W", pick: "team1" },      // +0 (wrong)
      { match_id: "E_S2_G1", pick: "team1" },   // +1 (correct)
      { match_id: "E_S2_G2", pick: "team2" },   // +1 (correct)
      { match_id: "E_S3_G1", pick: "team1" },   // +1 (correct)
      { match_id: "E_S3_G2", pick: "team2" },   // +0 (actual went 3 games)
    ];
    const groupPicks = [
      { group_code: "E_S2", first_place: "Inter Miami", second_place: "2-0" },           // +3 +1 = +4
      { group_code: "E_S3", first_place: "New England Revolution", second_place: "2-0" }, // +3 +0 (actual 2-1)
      { group_code: "E_S4", first_place: "Charlotte FC", second_place: "2-0" },          // +0 winner wrong (no length bonus even though actual 2-0!)
    ];
    const results = [
      { match_id: "WC_E", result: "team2" },
      { match_id: "WC_W", result: "team2" },
      { match_id: "E_S2_G1", result: "team1" },
      { match_id: "E_S2_G2", result: "team2" },
      { match_id: "E_S3_G1", result: "team1" },
      { match_id: "E_S3_G2", result: "team1" },
      { match_id: "E_S3_G3", result: "team1" },
    ];
    const standings = [
      { group_code: "E_S2", first_place: "Inter Miami", second_place: "2-0" },
      { group_code: "E_S3", first_place: "New England Revolution", second_place: "2-1" },
      { group_code: "E_S4", first_place: "Chicago Fire", second_place: "2-0" },
    ];

    const res = calcStage1Score(matchPicks, groupPicks, results, standings);
    assert.deepEqual(res, {
      score:
        SCORING_RULES.STAGE1.WILD_CARD_WIN +
        3 * SCORING_RULES.STAGE1.ROUND1_GAME_WIN +
        2 * SCORING_RULES.STAGE1.SERIES_WINNER +
        SCORING_RULES.STAGE1.EXACT_SERIES_LENGTH, // 3 + 3 + 6 + 1 = 13
      correct: 7,
    });
  });
});

// ── 3. STAGE 2 FINAL 8 BRACKET LOGIC & REGRESSION TESTS ──────────────────────
describe("Stage 2 Final 8 Bracket selection & scoring", () => {
  const sampleBracket = buildKnockoutBracketSlots(
    [
      { match_id: "CSF_1", stage: "CSF", team1: "Nashville SC", team2: "Chicago Fire" },
      { match_id: "CSF_2", stage: "CSF", team1: "Inter Miami", team2: "New England Revolution" },
      { match_id: "CSF_3", stage: "CSF", team1: "Vancouver Whitecaps", team2: "San Jose Earthquakes" },
      { match_id: "CSF_4", stage: "CSF", team1: "FC Dallas", team2: "St. Louis CITY SC" },
    ],
    []
  );

  it("populates CSF teams from match_results or falls back to group_standings", () => {
    const standingsOnly = [
      { group_code: "E_S1", first_place: "Nashville SC" },
      { group_code: "E_S4", first_place: "Charlotte FC" },
      { group_code: "W_S1", first_place: "Vancouver Whitecaps" },
      { group_code: "W_S4", first_place: "San Jose Earthquakes" },
    ];
    const slots = buildKnockoutBracketSlots([], standingsOnly);
    assert.equal(slots.length, 7);
    assert.deepEqual(
      slots.find((s) => s.slotId === "CSF_1"),
      {
        slotId: "CSF_1",
        round: "CSF",
        label: "East Semifinal 1 (#1/WC vs #4/5)",
        team1: "Nashville SC",
        team2: "Charlotte FC",
      }
    );
    assert.deepEqual(getStage2SlotTeams("CSF_3", {}, slots), ["Vancouver Whitecaps", "San Jose Earthquakes"]);
    assert.deepEqual(getStage2SlotTeams("CF_1", { CSF_1: "Nashville SC" }, slots), ["Nashville SC", null]);
  });

  it("cascades downstream clears when changing an upstream pick only if invalidated", () => {
    let picks = {};
    picks = applyStage2Pick(picks, "CSF_1", "Nashville SC").nextPicks;
    picks = applyStage2Pick(picks, "CSF_2", "Inter Miami").nextPicks;
    picks = applyStage2Pick(picks, "CSF_3", "Vancouver Whitecaps").nextPicks;
    picks = applyStage2Pick(picks, "CSF_4", "FC Dallas").nextPicks;
    picks = applyStage2Pick(picks, "CF_1", "Nashville SC").nextPicks;
    picks = applyStage2Pick(picks, "CF_2", "Vancouver Whitecaps").nextPicks;
    picks = applyStage2Pick(picks, "CUP_1", "Nashville SC").nextPicks;

    // Changing CSF_1 invalidates CF_1 AND CUP_1
    const changedInvalid = applyStage2Pick(picks, "CSF_1", "Chicago Fire");
    assert.deepEqual(changedInvalid.changedSlots, ["CSF_1", "CF_1", "CUP_1"]);
    assert.equal(changedInvalid.nextPicks.CF_1, "");
    assert.equal(changedInvalid.nextPicks.CUP_1, "");
    assert.equal(changedInvalid.nextPicks.CF_2, "Vancouver Whitecaps");

    // Changing CSF_2 keeps CF_1 ("Nashville SC") and CUP_1 ("Nashville SC") intact
    const changedValid = applyStage2Pick(picks, "CSF_2", "New England Revolution");
    assert.deepEqual(changedValid.changedSlots, ["CSF_2"]);
    assert.equal(changedValid.nextPicks.CF_1, "Nashville SC");
    assert.equal(changedValid.nextPicks.CUP_1, "Nashville SC");
  });

  it("preserves user selections and locks decided slots when official results arrive", () => {
    const userPicks = {
      CSF_1: "Nashville SC",
      CSF_2: "Inter Miami",
      CSF_3: "Vancouver Whitecaps",
      CSF_4: "FC Dallas",
      CF_1: "Nashville SC",
      CF_2: "Vancouver Whitecaps",
      CUP_1: "Nashville SC",
    };

    const koResults = {
      CSF_1: { team1: "Nashville SC", team2: "Chicago Fire", result: "team2" }, // Chicago upset
      CSF_2: { team1: "Inter Miami", team2: "New England Revolution", result: "team1" }, // Miami wins
      CF_1: { team1: "Chicago Fire", team2: "Inter Miami", result: "team1" }, // Diverged matchup!
      CF_2: { team1: "Vancouver Whitecaps", team2: "", result: null }, // Populated by CSF_3, not yet played
    };

    // CSF_1: wrong pick -> user's pick preserved, Nashville marked wrong, Chicago marked winner, read-only
    const csf1 = getStage2SlotDisplayState("CSF_1", userPicks, koResults, sampleBracket, false);
    assert.equal(csf1.picked, "Nashville SC");
    assert.equal(csf1.hasResult, true);
    assert.equal(csf1.userCorrect, false);
    assert.equal(csf1.t1State, "wrong");
    assert.equal(csf1.t2State, "winner");
    assert.equal(csf1.isReadOnly, true);

    // CSF_2: correct pick -> user's pick preserved, Inter Miami marked correct, read-only
    const csf2 = getStage2SlotDisplayState("CSF_2", userPicks, koResults, sampleBracket, false);
    assert.equal(csf2.picked, "Inter Miami");
    assert.equal(csf2.userCorrect, true);
    assert.equal(csf2.t1State, "correct");
    assert.equal(csf2.t2State, null);
    assert.equal(csf2.isReadOnly, true);

    // CSF_3: no result yet -> still editable & pick preserved
    const csf3 = getStage2SlotDisplayState("CSF_3", userPicks, koResults, sampleBracket, false);
    assert.equal(csf3.picked, "Vancouver Whitecaps");
    assert.equal(csf3.hasResult, false);
    assert.equal(csf3.isReadOnly, false);

    // CF_1: diverged matchup -> Nashville marked wrong, actualWinner still Chicago Fire
    const cf1 = getStage2SlotDisplayState("CF_1", userPicks, koResults, sampleBracket, false);
    assert.equal(cf1.picked, "Nashville SC");
    assert.equal(cf1.userCorrect, false);
    assert.equal(cf1.t1State, "wrong");
    assert.equal(cf1.t2State, null);
    assert.equal(cf1.actualWinner, "Chicago Fire");
    assert.equal(cf1.isReadOnly, true);

    // CF_2: admin row exists with result: null -> user's predicted matchup & pick remain editable
    const cf2 = getStage2SlotDisplayState("CF_2", userPicks, koResults, sampleBracket, false);
    assert.equal(cf2.hasResult, false);
    assert.equal(cf2.picked, "Vancouver Whitecaps");
    assert.equal(cf2.t1, "Vancouver Whitecaps");
    assert.equal(cf2.t2, "FC Dallas");
    assert.equal(cf2.isReadOnly, false);
  });

  it("scores Stage 2 picks accurately (CSF +4, CF +8, CUP +12)", () => {
    assert.equal(SCORING_RULES.STAGE2.CUP, 12);
    const picks = [
      { slot_id: "CSF_1", round: "CSF", picked_team: "Nashville SC" },          // wrong
      { slot_id: "CSF_2", round: "CSF", picked_team: "Inter Miami" },           // +4
      { slot_id: "CSF_3", round: "CSF", picked_team: "Vancouver Whitecaps" },   // +4
      { slot_id: "CSF_4", round: "CSF", picked_team: "FC Dallas" },             // +4
      { slot_id: "CF_1", picked_team: "Inter Miami" },                          // +8 (fallback round parsing)
      { slot_id: "CF_2", round: "CF", picked_team: "Vancouver Whitecaps" },     // +8
      { slot_id: "CUP_1", round: "CUP", picked_team: "Vancouver Whitecaps" },   // +12
    ];
    const results = [
      { match_id: "CSF_1", team1: "Nashville SC", team2: "Chicago Fire", result: "team2" },
      { match_id: "CSF_2", team1: "Inter Miami", team2: "New England Revolution", result: "team1" },
      { match_id: "CSF_3", team1: "Vancouver Whitecaps", team2: "San Jose Earthquakes", result: "team1" },
      { match_id: "CSF_4", team1: "FC Dallas", team2: "St. Louis CITY SC", result: "team1" },
      { match_id: "CF_1", team1: "Chicago Fire", team2: "Inter Miami", result: "team2" },
      { match_id: "CF_2", team1: "Vancouver Whitecaps", team2: "FC Dallas", result: "team1" },
      { match_id: "CUP_1", team1: "Inter Miami", team2: "Vancouver Whitecaps", result: "team2" },
    ];
    assert.deepEqual(calcStage2Score(picks, results), { score: 4 + 4 + 4 + 8 + 8 + 12, correct: 6 });
  });
});

// ── 4. ADMIN CSF AUTO-FILL & BRACKET CASCADE ──────────────────────────────────
describe("Admin CSF auto-fill and bracket cascade", () => {
  it("auto-fills CSF_1..4 progressively from group_standings without touching unclinched slots", () => {
    const partialStandings = [
      { group_code: "E_S1", first_place: "Nashville SC" },
      { group_code: "E_S4", first_place: "Chicago Fire" },
    ];
    const { nextBracket, changedRows } = computeCSFUpdates(partialStandings, []);
    assert.equal(changedRows.length, 4);
    const csf1 = nextBracket.find((b) => b.match_id === "CSF_1");
    assert.deepEqual(csf1, {
      match_id: "CSF_1",
      stage: "CSF",
      team1: "Nashville SC",
      team2: "Chicago Fire",
      result: null,
    });
    const csf2 = nextBracket.find((b) => b.match_id === "CSF_2");
    assert.equal(csf2.team1, "");
    assert.equal(csf2.team2, "");

    // Second run with identical standings is a no-op
    const noOp = computeCSFUpdates(partialStandings, nextBracket);
    assert.equal(noOp.changedRows.length, 0);
  });

  it("preserves CSF results when teams do not change and cascades clears when Round 1 winner changes", () => {
    const standings = [
      { group_code: "E_S1", first_place: "Nashville SC" },
      { group_code: "E_S4", first_place: "Chicago Fire" },
      { group_code: "E_S2", first_place: "Inter Miami" },
      { group_code: "E_S3", first_place: "New England Revolution" },
    ];
    const bracket = [
      { match_id: "CSF_1", stage: "CSF", team1: "Nashville SC", team2: "Chicago Fire", result: "team1" },
      { match_id: "CSF_2", stage: "CSF", team1: "Inter Miami", team2: "New England Revolution", result: "team1" },
      { match_id: "CSF_3", stage: "CSF", team1: "", team2: "", result: null },
      { match_id: "CSF_4", stage: "CSF", team1: "", team2: "", result: null },
      { match_id: "CF_1", stage: "CF", team1: "Nashville SC", team2: "Inter Miami", result: "team1" },
      { match_id: "CUP_1", stage: "CUP", team1: "Nashville SC", team2: "", result: "team1" },
    ];

    // Unchanged standings preserve CSF_1 result
    const same = computeCSFUpdates(standings, bracket, { force: true });
    assert.equal(same.nextBracket.find((b) => b.match_id === "CSF_1").result, "team1");

    // E_S1 changes to FC Cincinnati -> resets CSF_1, CF_1, CUP_1
    const updatedStandings = standings.map((s) =>
      s.group_code === "E_S1" ? { group_code: "E_S1", first_place: "FC Cincinnati" } : s
    );
    const changed = computeCSFUpdates(updatedStandings, bracket);
    const nextMap = Object.fromEntries(changed.nextBracket.map((b) => [b.match_id, b]));
    assert.equal(nextMap.CSF_1.team1, "FC Cincinnati");
    assert.equal(nextMap.CSF_1.result, null);
    assert.equal(nextMap.CF_1.team1, "");
    assert.equal(nextMap.CF_1.result, null);
    assert.equal(nextMap.CUP_1.team1, "");
    assert.equal(nextMap.CUP_1.result, null);
    // Unrelated CSF_2 remains intact
    assert.equal(nextMap.CSF_2.result, "team1");
  });

  it("cascades Stage 2 admin results CSF -> CF -> CUP and clears downstream on toggle", () => {
    const map = {
      CSF_1: { match_id: "CSF_1", stage: "CSF", team1: "Nashville SC", team2: "Chicago Fire", result: "team1" },
      CSF_2: { match_id: "CSF_2", stage: "CSF", team1: "Inter Miami", team2: "New England Revolution", result: "team1" },
      CSF_3: { match_id: "CSF_3", stage: "CSF", team1: "Vancouver Whitecaps", team2: "San Jose Earthquakes", result: "team1" },
      CSF_4: { match_id: "CSF_4", stage: "CSF", team1: "FC Dallas", team2: "St. Louis CITY SC", result: "team2" },
    };

    computeBracketCascade(map, "CSF_1", "Nashville SC");
    computeBracketCascade(map, "CSF_2", "Inter Miami");
    assert.equal(map.CF_1.team1, "Nashville SC");
    assert.equal(map.CF_1.team2, "Inter Miami");

    map.CF_1.result = "team1";
    computeBracketCascade(map, "CF_1", "Nashville SC");
    assert.equal(map.CUP_1.team1, "Nashville SC");

    map.CUP_1.result = "team1";

    // Now clear CSF_1 -> CF_1.team1, CF_1.result, CUP_1.team1, CUP_1.result all clear
    map.CSF_1.result = null;
    computeBracketCascade(map, "CSF_1", "");
    assert.equal(map.CF_1.team1, "");
    assert.equal(map.CF_1.team2, "Inter Miami");
    assert.equal(map.CF_1.result, null);
    assert.equal(map.CUP_1.team1, "");
    assert.equal(map.CUP_1.result, null);
  });
});

// ── 5. END-TO-END SMOKE SIMULATION (FAKE IN-MEMORY DB) ────────────────────────
describe("End-to-end smoke test: Stage 1 -> Auto-fill CSF -> User Stage 2 Picks -> Admin Stage 2 Results", () => {
  it("never clears user Stage 2 picks when admin enters official Stage 2 results", () => {
    // In-memory store representing Supabase tables
    const db = {
      match_results: [],     // keyed by match_id
      group_standings: [],   // keyed by group_code
      stage2_picks: [],      // keyed by user_id + slot_id
    };

    const upsertRow = (table, row, keyFn) => {
      const idx = db[table].findIndex((r) => keyFn(r) === keyFn(row));
      if (idx >= 0) db[table][idx] = { ...row };
      else db[table].push({ ...row });
    };

    const recordStage1 = (matchId, resultWinner) => {
      const m = ALL_GROUP_MATCHES.find((x) => x.matchId === matchId);
      const mrMap = Object.fromEntries(db.match_results.map((r) => [r.match_id, r]));
      const [t1, t2] = getResolvedMatchTeams(m, {}, mrMap);
      upsertRow("match_results", { match_id: matchId, stage: "group", group_code: m.group, team1: t1, team2: t2, result: resultWinner }, (r) => r.match_id);
      if (!m.isWildCard) {
        const sPicks = {};
        db.match_results.filter((r) => r.group_code === m.group && r.result).forEach((r) => { sPicks[r.match_id] = r.result; });
        const nextMr = Object.fromEntries(db.match_results.map((r) => [r.match_id, r]));
        const { winner, length } = deriveSeriesOutcome(calcSeriesWins(m.group, sPicks, nextMr));
        if (winner && length) {
          upsertRow("group_standings", { group_code: m.group, first_place: winner, second_place: length }, (s) => s.group_code);
        }
        const koRows = db.match_results.filter((r) => ["CSF", "CF", "CUP"].includes(r.stage));
        const { changedRows } = computeCSFUpdates(db.group_standings, koRows);
        changedRows.forEach((row) => upsertRow("match_results", row, (r) => r.match_id));
      }
    };

    // Step 1: Admin enters Wild Cards + all 8 Round 1 series (higher seeds sweep)
    recordStage1("WC_E", "team1"); // Orlando City
    recordStage1("WC_W", "team2"); // Real Salt Lake
    for (const sId of Object.keys(GROUPS)) {
      recordStage1(`${sId}_G1`, "team1");
      recordStage1(`${sId}_G2`, "team2");
    }

    assert.equal(db.group_standings.length, 8);
    const knockoutBracket = buildKnockoutBracketSlots(
      db.match_results.filter((r) => ["CSF", "CF", "CUP"].includes(r.stage)),
      db.group_standings
    );
    assert.deepEqual(getStage2SlotTeams("CSF_1", {}, knockoutBracket), ["Nashville SC", "Chicago Fire"]);
    assert.deepEqual(getStage2SlotTeams("CSF_2", {}, knockoutBracket), ["Inter Miami", "New England Revolution"]);
    assert.deepEqual(getStage2SlotTeams("CSF_3", {}, knockoutBracket), ["Vancouver Whitecaps", "San Jose Earthquakes"]);
    assert.deepEqual(getStage2SlotTeams("CSF_4", {}, knockoutBracket), ["FC Dallas", "St. Louis CITY SC"]);

    // Step 2: User makes all 7 Stage 2 picks (auto-saved on each click)
    const userId = "user-123";
    let userPicksState = {};
    const userClickPick = (slotId, team) => {
      const { nextPicks, changedSlots } = applyStage2Pick(userPicksState, slotId, team);
      userPicksState = nextPicks;
      for (const sid of changedSlots) {
        const val = nextPicks[sid];
        if (!val) {
          db.stage2_picks = db.stage2_picks.filter((p) => !(p.user_id === userId && p.slot_id === sid));
        } else {
          upsertRow(
            "stage2_picks",
            { user_id: userId, slot_id: sid, round: sid.replace(/_\d+$/, ""), picked_team: val },
            (p) => `${p.user_id}:${p.slot_id}`
          );
        }
      }
    };

    userClickPick("CSF_1", "Nashville SC");
    userClickPick("CSF_2", "Inter Miami");
    userClickPick("CSF_3", "Vancouver Whitecaps");
    userClickPick("CSF_4", "FC Dallas");
    userClickPick("CF_1", "Nashville SC");
    userClickPick("CF_2", "Vancouver Whitecaps");
    userClickPick("CUP_1", "Nashville SC");

    assert.equal(db.stage2_picks.length, 7);

    // Step 3: Admin enters official Stage 2 results (including an upset in CSF_1)
    const recordStage2 = (slotId, round, winnerOpt, t1, t2) => {
      const koMap = Object.fromEntries(
        db.match_results.filter((r) => ["CSF", "CF", "CUP"].includes(r.stage)).map((r) => [r.match_id, { ...r }])
      );
      const row = { match_id: slotId, stage: round, team1: t1, team2: t2, result: winnerOpt };
      koMap[slotId] = row;
      upsertRow("match_results", row, (r) => r.match_id);
      const winner = winnerOpt === "team1" ? t1 : winnerOpt === "team2" ? t2 : "";
      const downRows = computeBracketCascade(koMap, slotId, winner);
      downRows.forEach((dr) => upsertRow("match_results", dr, (r) => r.match_id));
    };

    recordStage2("CSF_1", "CSF", "team2", "Nashville SC", "Chicago Fire");              // Chicago upsets Nashville
    recordStage2("CSF_2", "CSF", "team1", "Inter Miami", "New England Revolution");     // Miami wins
    recordStage2("CSF_3", "CSF", "team1", "Vancouver Whitecaps", "San Jose Earthquakes"); // Vancouver wins
    recordStage2("CSF_4", "CSF", "team1", "FC Dallas", "St. Louis CITY SC");            // FC Dallas wins
    recordStage2("CF_1", "CF", "team2", "Chicago Fire", "Inter Miami");                 // Miami wins East
    recordStage2("CF_2", "CF", "team1", "Vancouver Whitecaps", "FC Dallas");            // Vancouver wins West
    recordStage2("CUP_1", "CUP", "team1", "Inter Miami", "Vancouver Whitecaps");        // Miami wins MLS Cup

    // Step 4: Verify user's 7 Stage 2 selections were NOT wiped from DB or UI state
    assert.equal(db.stage2_picks.length, 7);
    assert.deepEqual(userPicksState, {
      CSF_1: "Nashville SC",
      CSF_2: "Inter Miami",
      CSF_3: "Vancouver Whitecaps",
      CSF_4: "FC Dallas",
      CF_1: "Nashville SC",
      CF_2: "Vancouver Whitecaps",
      CUP_1: "Nashville SC",
    });

    const koResultsCache = db.match_results.filter((r) => ["CSF", "CF", "CUP"].includes(r.stage));
    const koResultsMap = Object.fromEntries(koResultsCache.map((r) => [r.match_id, r]));

    // Display state keeps user's picks and grades accurately
    const cupDisplay = getStage2SlotDisplayState("CUP_1", userPicksState, koResultsMap, knockoutBracket, false);
    assert.equal(cupDisplay.picked, "Nashville SC");
    assert.equal(cupDisplay.userCorrect, false);
    assert.equal(cupDisplay.actualWinner, "Inter Miami");
    assert.equal(cupDisplay.isReadOnly, true);

    const cf2Display = getStage2SlotDisplayState("CF_2", userPicksState, koResultsMap, knockoutBracket, false);
    assert.equal(cf2Display.picked, "Vancouver Whitecaps");
    assert.equal(cf2Display.userCorrect, true);
    assert.equal(cf2Display.t1State, "correct");
    assert.equal(cf2Display.isReadOnly, true);

    // Stage 2 score: CSF_2 (+4) + CSF_3 (+4) + CSF_4 (+4) + CF_2 (+8) = 20
    const s2score = calcStage2Score(db.stage2_picks, koResultsCache);
    assert.deepEqual(s2score, { score: 20, correct: 4 });
  });
});

// ── 6. USER PICK COMPLETENESS REPORTING ──────────────────────────────────────
describe("User pick completeness reporting (calcUserPickProgress)", () => {
  it("reports not_started when user has no picks", () => {
    const prog = calcUserPickProgress({});
    assert.equal(prog.stage1.status, "not_started");
    assert.equal(prog.stage1.done, 0);
    assert.equal(prog.stage1.pct, 0);
    assert.deepEqual(prog.stage1.missingWC, ["WC_E", "WC_W"]);
    assert.equal(prog.stage1.missingSeries.length, 8);
    assert.equal(prog.stage2.status, "not_started");
    assert.equal(prog.stage2.done, 0);
    assert.equal(prog.stage2.pct, 0);
    assert.equal(prog.stage2.championPick, null);
  });

  it("reports complete Stage 1 with 2-0 sweeps (no Game 3 needed) and in_progress when partial", () => {
    const partialMatchPicks = [
      { match_id: "WC_E", pick: "team1" },
      { match_id: "E_S1_G1", pick: "team1" }, // only Game 1 picked -> not clinched
    ];
    const partial = calcUserPickProgress({ userMatchPicks: partialMatchPicks });
    assert.equal(partial.stage1.status, "in_progress");
    assert.equal(partial.stage1.wcDone, 1);
    assert.equal(partial.stage1.seriesDone, 0);
    assert.equal(partial.stage1.round1GamesPicked, 1);
    assert.equal(partial.stage1.pct, 10);

    // Complete all 2 WC + 8 Round 1 series via 2-0 sweeps (only 16 R1 rows instead of 24)
    const fullSweepPicks = [
      { match_id: "WC_E", pick: "team1" },
      { match_id: "WC_W", pick: "team2" },
    ];
    for (const sId of Object.keys(GROUPS)) {
      fullSweepPicks.push({ match_id: `${sId}_G1`, pick: "team1" });
      fullSweepPicks.push({ match_id: `${sId}_G2`, pick: "team2" });
    }
    const complete = calcUserPickProgress({
      userMatchPicks: fullSweepPicks,
      userStage2Picks: [
        { slot_id: "CSF_1", picked_team: "Nashville SC" },
        { slot_id: "CUP_1", picked_team: "Vancouver Whitecaps" },
      ],
    });
    assert.equal(complete.stage1.status, "complete");
    assert.equal(complete.stage1.wcDone, 2);
    assert.equal(complete.stage1.seriesDone, 8);
    assert.equal(complete.stage1.pct, 100);
    assert.deepEqual(complete.stage1.missingWC, []);
    assert.deepEqual(complete.stage1.missingSeries, []);

    assert.equal(complete.stage2.status, "in_progress");
    assert.equal(complete.stage2.done, 2);
    assert.equal(complete.stage2.total, 7);
    assert.equal(complete.stage2.pct, 29);
    assert.equal(complete.stage2.championPick, "Vancouver Whitecaps");
  });
});

// ── 7. LOCKED PICKS INSPECTOR (LEADERBOARD DRILL-DOWN) ───────────────────────
describe("Locked picks inspector (getLockedUserPicks)", () => {
  const sampleMatchPicks = [
    { match_id: "WC_E", pick: "team1" },       // Orlando City
    { match_id: "WC_W", pick: "team2" },       // Real Salt Lake
    { match_id: "E_S2_G1", pick: "team1" },    // Inter Miami
    { match_id: "E_S2_G2", pick: "team2" },    // Inter Miami (2-0 sweep)
  ];
  const sampleGroupPicks = [
    { group_code: "E_S2", first_place: "Inter Miami", second_place: "2-0" },
  ];
  const sampleStage2Picks = [
    { slot_id: "CSF_1", round: "CSF", picked_team: "Nashville SC" },
    { slot_id: "CSF_2", round: "CSF", picked_team: "Inter Miami" },
    { slot_id: "CF_1", round: "CF", picked_team: "Inter Miami" },
    { slot_id: "CUP_1", round: "CUP", picked_team: "Inter Miami" },
  ];

  it("hides all picks when neither stage is locked and no official results exist", () => {
    const out = getLockedUserPicks({
      userMatchPicks: sampleMatchPicks,
      userGroupPicks: sampleGroupPicks,
      userStage2Picks: sampleStage2Picks,
      matchResults: [],
      standings: [],
      stage1Locked: false,
      stage2Locked: false,
    });
    assert.equal(out.hasAnyLocked, false);
    assert.equal(out.stage1.hasAnyLocked, false);
    assert.equal(out.stage1.wildCards.length, 0);
    assert.equal(out.stage1.series.length, 0);
    assert.equal(out.stage2.hasAnyLocked, false);
    assert.equal(out.stage2.rounds.length, 0);
  });

  it("reveals only finalized matches when stages are still open", () => {
    const out = getLockedUserPicks({
      userMatchPicks: sampleMatchPicks,
      userGroupPicks: sampleGroupPicks,
      userStage2Picks: sampleStage2Picks,
      matchResults: [
        { match_id: "WC_E", stage: "group", result: "team1" },
        { match_id: "E_S2_G1", stage: "group", result: "team2" },
        { match_id: "CSF_1", stage: "CSF", team1: "Nashville SC", team2: "Chicago Fire", result: "team1" },
        { match_id: "CSF_2", stage: "CSF", team1: "Inter Miami", team2: "New England Revolution", result: null },
      ],
      standings: [],
      stage1Locked: false,
      stage2Locked: false,
    });

    assert.equal(out.hasAnyLocked, true);
    // Only WC_E shown, WC_W stays hidden
    assert.equal(out.stage1.wildCards.length, 1);
    assert.equal(out.stage1.wildCards[0].matchId, "WC_E");
    assert.equal(out.stage1.wildCards[0].pickedTeam, "Orlando City");
    assert.equal(out.stage1.wildCards[0].isCorrect, true);
    assert.equal(out.stage1.wildCards[0].ptsEarned, 3);

    // Only E_S2_G1 shown; series prediction stays hidden until series clinches or Stage 1 locks
    assert.equal(out.stage1.series.length, 1);
    assert.equal(out.stage1.series[0].seriesId, "E_S2");
    assert.equal(out.stage1.series[0].seriesLocked, false);
    assert.equal(out.stage1.series[0].predictedWinner, null);
    assert.equal(out.stage1.series[0].games.length, 1);
    assert.equal(out.stage1.series[0].games[0].matchId, "E_S2_G1");
    assert.equal(out.stage1.series[0].games[0].isCorrect, false);
    assert.equal(out.stage1.series[0].games[0].actualWinner, "Columbus Crew");

    // Stage 2: only CSF_1 (which has a result) is revealed; CSF_2, CF_1, CUP_1 remain hidden
    assert.equal(out.stage2.hasAnyLocked, true);
    assert.equal(out.stage2.rounds.length, 1);
    assert.equal(out.stage2.rounds[0].slots.length, 1);
    assert.equal(out.stage2.rounds[0].slots[0].slotId, "CSF_1");
    assert.equal(out.stage2.rounds[0].slots[0].isCorrect, true);
    assert.equal(out.stage2.rounds[0].slots[0].ptsEarned, 4);
  });

  it("reveals all Stage 1 picks (marking 2-0 sweep G3 skipped) when Stage 1 locks while keeping Stage 2 hidden", () => {
    const out = getLockedUserPicks({
      userMatchPicks: sampleMatchPicks,
      userGroupPicks: sampleGroupPicks,
      userStage2Picks: sampleStage2Picks,
      matchResults: [{ match_id: "E_S2_G1", stage: "group", result: "team1" }],
      standings: [{ group_code: "E_S2", first_place: "Inter Miami", second_place: "2-0" }],
      stage1Locked: true,
      stage2Locked: false,
    });

    assert.equal(out.stage1.stageLocked, true);
    assert.equal(out.stage1.wildCards.length, 2);
    assert.equal(out.stage1.series.length, 8);
    const eS2 = out.stage1.series.find((s) => s.seriesId === "E_S2");
    assert.equal(eS2.predictedWinner, "Inter Miami");
    assert.equal(eS2.predictedLength, "2-0");
    assert.equal(eS2.winnerCorrect, true);
    assert.equal(eS2.lengthCorrect, true);
    assert.equal(eS2.seriesPtsEarned, 4);
    assert.equal(eS2.games.find((g) => g.gameNum === 3).skippedSweep, true);

    assert.equal(out.stage2.hasAnyLocked, false);
  });

  it("reveals all 7 Stage 2 bracket slots when Stage 2 locks", () => {
    const out = getLockedUserPicks({
      userMatchPicks: [],
      userGroupPicks: [],
      userStage2Picks: sampleStage2Picks,
      matchResults: [
        { match_id: "CSF_1", stage: "CSF", team1: "Nashville SC", team2: "Chicago Fire", result: "team2" },
        { match_id: "CSF_2", stage: "CSF", team1: "Inter Miami", team2: "New England Revolution", result: "team1" },
        { match_id: "CSF_3", stage: "CSF", team1: "Vancouver Whitecaps", team2: "San Jose Earthquakes", result: null },
        { match_id: "CSF_4", stage: "CSF", team1: "FC Dallas", team2: "St. Louis CITY SC", result: null },
      ],
      standings: [],
      stage1Locked: false,
      stage2Locked: true,
    });

    assert.equal(out.stage2.stageLocked, true);
    assert.equal(out.stage2.rounds.length, 3);
    const allSlots = out.stage2.rounds.flatMap((r) => r.slots);
    assert.equal(allSlots.length, 7);
    const csf1 = allSlots.find((s) => s.slotId === "CSF_1");
    assert.equal(csf1.pickedTeam, "Nashville SC");
    assert.equal(csf1.isCorrect, false);
    assert.equal(csf1.actualWinner, "Chicago Fire");
    const cup = allSlots.find((s) => s.slotId === "CUP_1");
    assert.equal(cup.pickedTeam, "Inter Miami");
    assert.equal(cup.hasResult, false);
  });
});

// ── 8. INSIGHTS MATCH PICK BREAKDOWN (groupPicksByTeam) ──────────────────────
describe("Insights match pick breakdown (groupPicksByTeam)", () => {
  const roster = [
    { id: "u1", display_name: "Todd" },
    { id: "u2", display_name: "Alice" },
    { id: "u3", display_name: "Bob" },
    { id: "u4", display_name: "Zoe" },
  ];

  it("groups players by picked team, sorts teams by votes and players alphabetically, and tracks missing players", () => {
    const out = groupPicksByTeam({
      picks: [
        { user_id: "u1", first_place: "Inter Miami", second_place: "2-0" },
        { user_id: "u2", first_place: "Inter Miami", second_place: "2-1" },
        { user_id: "u3", first_place: "Columbus Crew", second_place: "2-1" },
        { user_id: "outsider", first_place: "Columbus Crew", second_place: "2-0" },
      ],
      profiles: roster,
      resolvePick: (p) => (p.first_place ? { team: p.first_place, detail: p.second_place } : null),
    });

    assert.equal(out.totalPicks, 3);
    assert.equal(out.teams.length, 2);
    assert.equal(out.teams[0].team, "Inter Miami");
    assert.equal(out.teams[0].count, 2);
    assert.equal(out.teams[0].pct, 67);
    assert.deepEqual(
      out.teams[0].players.map((p) => [p.displayName, p.detail]),
      [["Alice", "2-1"], ["Todd", "2-0"]]
    );
    assert.equal(out.teams[1].team, "Columbus Crew");
    assert.equal(out.teams[1].count, 1);
    assert.equal(out.teams[1].pct, 33);
    assert.deepEqual(out.noPickPlayers, [{ userId: "u4", displayName: "Zoe" }]);
  });

  it("handles empty picks cleanly and lists all roster players as no-pick", () => {
    const out = groupPicksByTeam({
      picks: [],
      profiles: roster,
      resolvePick: (p) => ({ team: p.picked_team }),
    });
    assert.equal(out.totalPicks, 0);
    assert.equal(out.teams.length, 0);
    assert.equal(out.noPickPlayers.length, 4);
    assert.deepEqual(out.noPickPlayers.map((p) => p.displayName), ["Alice", "Bob", "Todd", "Zoe"]);
  });
});


