import { describe, it, expect } from "vitest";
import { findDailyRowForDate, findWeeklyRowFields, findSkuRows, findMonthlyRowFields, lastFinishedWeekDate } from "./reportPeriod";
import { SheetTab } from "./googleSheets";

// These fixtures are the actual shapes read out of a real generated client
// sheet ("Forensic Files — Amazon Tracker"), not invented ones. Every case
// below is something that produced a wrong or empty report before.

describe("Daily Report tab", () => {
  // The Date column reads "1 August" — a day and a month name with no year,
  // which Date cannot parse on its own.
  const tab: SheetTab = {
    headers: ["Date", "Spend", "Order", "Sales", "Acos", "T.Acos"],
    rows: [
      ["1 August", "1,971", "6", "14,510", "13.58%", "9.20%"],
      ["2 August", "2,263", "7", "7,181", "31.51%", "#DIV/0!"],
      ["3 August", "", "", "", "", ""],
    ],
  };

  it("matches a date written without a year", () => {
    const row = findDailyRowForDate(tab, new Date(2026, 7, 1)); // 1 Aug 2026
    expect(row?.date).toBe("1 August");
    expect(row?.fields.find((f) => f.label === "Sales")?.value).toBe("14,510");
  });

  it("picks the right day, not just the first row", () => {
    expect(findDailyRowForDate(tab, new Date(2026, 7, 2))?.date).toBe("2 August");
  });

  // A blank row exists for every future day of the month. Asked for such a
  // day, the report falls back to the last day that was filled in rather than
  // reporting nothing — the sheets run a day or two behind, so reading only
  // the day asked for meant almost every client came back empty.
  it("falls back to the last day with numbers", () => {
    const row = findDailyRowForDate(tab, new Date(2026, 7, 3));
    expect(row?.date).toBe("2 August");
    expect(row?.fields.find((f) => f.label === "Spend")?.value).toBe("2,263");
  });

  // Old numbers are worse than none: past a week they no longer describe the
  // account, and a client reading them as today's would be misled.
  it("does not reach back further than a week", () => {
    expect(findDailyRowForDate(tab, new Date(2026, 7, 20))).toBeNull();
  });

  // Rows exist for the whole month ahead. One of those going out as today's
  // report would show a client an empty day as their account.
  it("never reads a day later than the one asked for", () => {
    expect(findDailyRowForDate(tab, new Date(2026, 7, 1))?.date).toBe("1 August");
  });

  // The real Daily tab carries a keyword column ("crime solving case files")
  // alongside the metrics. On a day not filled in yet, that was the only
  // surviving field, so the client got a "report" containing one stray phrase.
  it("reports nothing for a day that has only text and no figures", () => {
    const withKeyword: SheetTab = {
      headers: ["Date", "Spend", "Sales", "crime solving case files"],
      rows: [["4 August", "", "", "forensic files"]],
    };
    expect(findDailyRowForDate(withKeyword, new Date(2026, 7, 4))).toBeNull();
  });

  // The fallback must not turn that stray text into a report either: it skips
  // such a day and keeps looking, rather than settling for it.
  it("skips past a text-only day to a real one", () => {
    const withKeyword: SheetTab = {
      headers: ["Date", "Spend", "Sales", "crime solving case files"],
      rows: [
        ["3 August", "1,971", "14,510", "forensic files"],
        ["4 August", "", "", "forensic files"],
      ],
    };
    const row = findDailyRowForDate(withKeyword, new Date(2026, 7, 4));
    expect(row?.date).toBe("3 August");
    expect(row?.fields.find((f) => f.label === "Sales")?.value).toBe("14,510");
  });

  // "#DIV/0!" would otherwise be sent to a client, and the percent rule turns
  // it into "#DIV/0!%".
  it("drops spreadsheet error cells", () => {
    const row = findDailyRowForDate(tab, new Date(2026, 7, 2));
    expect(row?.fields.some((f) => f.value.includes("#DIV/0!"))).toBe(false);
  });
});

describe("Weekly Sales tab", () => {
  // The Week column reads "WEEK 1", not "1".
  const tab: SheetTab = {
    headers: ["Week", "Spend", "Sales", "Acos", "T.Sales"],
    rows: [
      ["WEEK 1", "4,234", "21,690", "19.52%", "45,900"],
      ["WEEK 2", "0", "0", "#DIV/0!", "0"],
      ["", "6.05%", "6.20%", "#DIV/0!", ""],
    ],
  };

  it("matches a week written as 'WEEK 1'", () => {
    const fields = findWeeklyRowFields(tab, "August", 1);
    expect(fields?.find((f) => f.label === "Sales")?.value).toBe("21,690");
  });

  it("matches week 2 separately", () => {
    expect(findWeeklyRowFields(tab, "August", 2)?.find((f) => f.label === "Spend")?.value).toBe("0");
  });

  it("drops error cells from the row it returns", () => {
    expect(findWeeklyRowFields(tab, "August", 2)?.some((f) => f.value.includes("#DIV/0!"))).toBe(false);
  });

  it("returns nothing for a week the sheet has no row for", () => {
    expect(findWeeklyRowFields(tab, "August", 4)).toBeNull();
  });
});

describe("Weekly SKU Sales tab", () => {
  // The real tab stacks one block per week, each starting with its own
  // repeated header row, and has no Week column to separate them.
  const tab: SheetTab = {
    headers: ["ASIN", "Name", "Spend", "Order", "Acos"],
    rows: [
      ["B0FTSMLVJB", "Mini Case - 1", "7306.36", "23", "37.66%"],
      ["B0DNJP2ZRS", "Bollywood Premiere", "1462.48", "5", "17.99%"],
      ["ASIN", "Name", "Spend", "Order", "Acos"], // start of the next week
      ["B0FTSMLVJB", "Mini Case - 1", "7779.85", "34", "27.38%"],
      ["B0DNJP2ZRS", "Bollywood Premiere", "385.82", "2", "#DIV/0!"],
    ],
  };

  // The blocks run Week 1, Week 2, ... down the tab, so the week asked for
  // picks the block by position.
  it("reports the block for the week asked for", () => {
    const week1 = findSkuRows(tab, "August", 1);
    expect(week1).toHaveLength(2);
    expect(week1[0].fields.find((f) => f.label === "Spend")?.value).toBe("7306.36");

    const week2 = findSkuRows(tab, "August", 2);
    expect(week2).toHaveLength(2);
    expect(week2[0].fields.find((f) => f.label === "Spend")?.value).toBe("7779.85");
  });

  it("returns nothing for a week the tab has no block for", () => {
    expect(findSkuRows(tab, "August", 3)).toEqual([]);
  });

  // As the real sheets lay it out: a label row and blank rows between blocks.
  // The label belongs to no product and must not shift which block is which.
  it("ignores the week label and blank rows between blocks", () => {
    const labelled: SheetTab = {
      headers: ["ASIN", "Name", "Spend"],
      rows: [
        ["B0FTSMLVJB", "Mini Case - 1", "100"],
        [],
        ["WEEK 2 ( 8th to 14th Nov)"],
        ["ASIN", "Name", "Spend"],
        ["B0FTSMLVJB", "Mini Case - 1", "200"],
        [],
        ["", "WEEK 3 ( 15th to 21st Nov)"],
        ["ASIN", "Name", "Spend"],
        ["B0FTSMLVJB", "Mini Case - 1", "300"],
      ],
    };
    for (const [week, spend] of [[1, "100"], [2, "200"], [3, "300"]] as const) {
      const rows = findSkuRows(labelled, "November", week);
      expect(rows).toHaveLength(1);
      expect(rows[0].fields.find((f) => f.label === "Spend")?.value).toBe(spend);
    }
  });

  // Before this, the repeated header row came back as a product called "ASIN".
  it("never reports a repeated header row as a product", () => {
    expect(findSkuRows(tab, "August", 1).some((r) => r.sku === "ASIN")).toBe(false);
  });

  it("drops error cells", () => {
    const rows = findSkuRows(tab, "August", 1);
    expect(rows.some((r) => r.fields.some((f) => f.value.includes("#DIV/0!")))).toBe(false);
  });

  // A week not filled in yet can be pre-filled with product names but no
  // figures. Reporting it gave the client a list of names and no numbers.
  it("returns nothing for a week that has names but no figures", () => {
    const withEmptyLast: SheetTab = {
      headers: ["ASIN", "Name", "Spend", "Order"],
      rows: [
        ["B0FTSMLVJB", "Mini Case - 1", "7779.85", "34"],
        ["ASIN", "Name", "Spend", "Order"],
        ["B0FTSMLVJB", "Mini Case - 1", "", ""],
      ],
    };
    expect(findSkuRows(withEmptyLast, "August", 2)).toEqual([]);
    expect(findSkuRows(withEmptyLast, "August", 1)).toHaveLength(1);
  });

  // Not split by week at all, so there is nothing to choose between: whichever
  // week is asked for, the whole tab is the report, as before.
  it("still works on a tab with a single block and no repeated headers", () => {
    const single: SheetTab = { headers: tab.headers, rows: tab.rows.slice(0, 2) };
    expect(findSkuRows(single, "August", 1)).toHaveLength(2);
    expect(findSkuRows(single, "August", 4)).toHaveLength(2);
  });
});

describe("lastFinishedWeekDate", () => {
  const cases: [Date, Date][] = [
    // Week 1 → Week 4 of the month before.
    [new Date(2026, 11, 7), new Date(2026, 10, 25)],
    [new Date(2026, 11, 1), new Date(2026, 10, 25)],
    // Across the year: early January → December's Week 4.
    [new Date(2027, 0, 3), new Date(2026, 11, 25)],
    // Weeks 2–4 → the week before, same month.
    [new Date(2026, 11, 8), new Date(2026, 11, 4)],
    [new Date(2026, 11, 16), new Date(2026, 11, 11)],
    [new Date(2026, 11, 31), new Date(2026, 11, 18)],
  ];
  it.each(cases)("on %s it is a day in the week before", (today, expected) => {
    expect(lastFinishedWeekDate(today)).toEqual(expected);
  });
});

describe("Monthly Summary tab", () => {
  // Fixed rather than the real clock. The year a row belongs to is worked out
  // relative to today, so leaving these to run against whatever day it happens
  // to be would make them start failing in a different month.
  const TODAY = new Date(2026, 8, 3);

  // Same table as the master's, including the two internal columns.
  const tab: SheetTab = {
    headers: ["Month", "Spend", "Order", "Sales", "Acos", "Target Achieved", "Keyword"],
    rows: [
      ["JULY", "45,028", "146", "205,442", "21.91%", "Yes", "detective case"],
      ["August", "4,234", "13", "21,690", "19.52%", "No", "forensic files"],
      ["September", "", "", "", "", "", ""],
    ],
  };

  it("matches the current month", () => {
    const fields = findMonthlyRowFields(tab, "August", 2026, TODAY);
    expect(fields?.find((f) => f.label === "Sales")?.value).toBe("21,690");
  });

  it("is tolerant of capitalisation", () => {
    expect(findMonthlyRowFields(tab, "July", 2026, TODAY)?.find((f) => f.label === "Spend")?.value).toBe("45,028");
  });

  it("reports nothing for a month with no figures yet", () => {
    expect(findMonthlyRowFields(tab, "September", 2026, TODAY)).toBeNull();
  });

  it("returns nothing for a month the sheet has no row for", () => {
    expect(findMonthlyRowFields(tab, "December", 2026, TODAY)).toBeNull();
  });
});

// The same tab on a sheet that has been running for more than twelve months.
// Read off the real "Forensic Files — Amazon Tracker": the Month column runs
// DECEMBER, JANUARY ... Nov, DECEMBER, Jan ... straight down, carrying on past
// December into the next year and carrying no year anywhere in it. Names vary
// between full and abbreviated and between cases, exactly as they do there.
//
// Ecom4all reported this: picking August returned last year's August, because
// the first row headed "Aug" is the one twelve months old.
describe("Monthly Summary tab spanning more than one year", () => {
  const EARLIER = ["DECEMBER", "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "June", "July", "Aug", "Sep", "Oct", "Nov"];
  const LATER = ["DECEMBER", "Jan", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "July", "Aug"];

  // Spend doubles as the marker for which row was picked: 1-12 down the first
  // run of months, 101-109 down the second.
  const run = (months: string[], from: number) =>
    months.map((m, i) => [m, String(from + i), String((from + i) * 1000)]);

  const tab: SheetTab = {
    headers: ["Month", "Spend", "Sales"],
    // Dec 2024, then Jan-Nov 2025, then Dec 2025, then Jan-Aug 2026.
    rows: [...run(EARLIER, 1), ...run(LATER, 101)],
  };

  // Fixed rather than the real clock, so these cases keep meaning the same
  // thing as the sheet ages: the last filled row (Aug) is the current month.
  const TODAY = new Date(2026, 7, 20);

  const spendFor = (month: string, year: number) =>
    findMonthlyRowFields(tab, month, year, TODAY)?.find((f) => f.label === "Spend")?.value;

  it("reports this year's August, not the one twelve months above it", () => {
    expect(spendFor("August", 2026)).toBe("109");
  });

  it("still reports last year's August when that is the year asked for", () => {
    expect(spendFor("August", 2025)).toBe("9");
  });

  // The two Decembers sit either side of a January, so the run of months wraps
  // between them. Getting these right is what proves the year is being read
  // off the order rather than guessed.
  it("tells the two Decembers apart", () => {
    expect(spendFor("December", 2024)).toBe("1");
    expect(spendFor("December", 2025)).toBe("101");
  });

  it("reads the months either side of a wrap as the same year as each other", () => {
    expect(spendFor("November", 2025)).toBe("12");
    expect(spendFor("January", 2025)).toBe("2");
    expect(spendFor("January", 2026)).toBe("102");
  });

  // The shape the fault most likely takes in practice, and the reason the year
  // is checked even when only one row matches: the sheet has last August but
  // nobody has added this August to it yet, so there is exactly one row headed
  // "Aug" and it is twelve months old.
  it("says nothing when this year's row has not been added to the sheet yet", () => {
    const notYet: SheetTab = {
      headers: tab.headers,
      rows: [...run(EARLIER, 1), ...run(LATER.slice(0, 8), 101)], // ends at July
    };
    expect(findMonthlyRowFields(notYet, "August", 2026, TODAY)).toBeNull();
    expect(findMonthlyRowFields(notYet, "July", 2026, TODAY)?.find((f) => f.label === "Spend")?.value).toBe("108");
  });

  // A December report is shared in January, so it is the one month routinely
  // asked for after its year has ended. It needs no special case: the Reports
  // screen picks a month with a year attached.
  it("still reaches December when it is shared the January after", () => {
    // The same sheet carried on to the end of the year, so it has all three
    // Decembers: 2024 at the top, 2025 in the middle, 2026 at the bottom.
    const toYearEnd: SheetTab = {
      headers: tab.headers,
      rows: [...run(EARLIER, 1), ...run(LATER, 101), ...run(["Sep", "Oct", "Nov", "DECEMBER"], 110)],
    };
    const inJanuary = new Date(2027, 0, 5);
    const spendOn = (month: string, year: number) =>
      findMonthlyRowFields(toYearEnd, month, year, inJanuary)?.find((f) => f.label === "Spend")?.value;

    expect(spendOn("December", 2026)).toBe("113");
    // Not either of the Decembers above it, which are a year and two years old.
    expect(spendOn("December", 2025)).toBe("101");
    expect(spendOn("December", 2024)).toBe("1");
    // And the new year's own row does not exist yet, so nothing is reported
    // for it rather than last January's figures.
    expect(findMonthlyRowFields(toYearEnd, "January", 2027, inJanuary)).toBeNull();
  });

  it("reports nothing for a year the sheet does not go back to", () => {
    expect(findMonthlyRowFields(tab, "August", 2023, TODAY)).toBeNull();
  });

  // This is the shape the fault actually took: the current year's row exists
  // but nobody has filled it in yet. Saying so is right; sending the figures
  // from the row above under this year's heading is what was happening.
  it("says nothing rather than falling back a year when this year's row is blank", () => {
    const blankLatest: SheetTab = {
      headers: tab.headers,
      rows: [...run(EARLIER, 1), ...run(LATER.slice(0, 8), 101), ["Aug", "", ""]],
    };
    expect(findMonthlyRowFields(blankLatest, "August", 2026, TODAY)).toBeNull();
    expect(findMonthlyRowFields(blankLatest, "July", 2026, TODAY)?.find((f) => f.label === "Spend")?.value).toBe(
      "108"
    );
  });
});
