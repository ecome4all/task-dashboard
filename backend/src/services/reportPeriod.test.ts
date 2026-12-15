import { describe, it, expect } from "vitest";
import { currentWeekNumber, currentMonthName, findWeeklyRowFields, findDailyRowsInWeek, findDateBreak, findDailyRowForDate, firstTableOnly } from "./reportPeriod";

describe("currentWeekNumber", () => {
  it("days 1-7 are week 1", () => {
    expect(currentWeekNumber(new Date(2026, 6, 1))).toBe(1);
    expect(currentWeekNumber(new Date(2026, 6, 7))).toBe(1);
  });

  it("days 8-14 are week 2", () => {
    expect(currentWeekNumber(new Date(2026, 6, 8))).toBe(2);
    expect(currentWeekNumber(new Date(2026, 6, 14))).toBe(2);
  });

  it("days 15-21 are week 3", () => {
    expect(currentWeekNumber(new Date(2026, 6, 15))).toBe(3);
    expect(currentWeekNumber(new Date(2026, 6, 21))).toBe(3);
  });

  it("day 22 through month-end is week 4, however long the month is", () => {
    expect(currentWeekNumber(new Date(2026, 6, 22))).toBe(4);
    expect(currentWeekNumber(new Date(2026, 6, 31))).toBe(4);
    expect(currentWeekNumber(new Date(2026, 1, 28))).toBe(4); // February, non-leap
  });
});

describe("currentMonthName", () => {
  it("returns the full month name", () => {
    expect(currentMonthName(new Date(2026, 0, 15))).toBe("January");
    expect(currentMonthName(new Date(2026, 11, 15))).toBe("December");
  });
});

describe("findWeeklyRowFields", () => {
  const tab = {
    headers: ["Month", "Week no.", "Spend", "Sales", "Acos", "T.Sales", "Ads Sales %", "Organic Sales %"],
    rows: [
      ["July", "1", "12500", "98000", "12.76%", "145000", "67.59%", "32.41%"],
      ["July", "2", "8000", "60000", "13.33%", "90000", "66.67%", "33.33%"],
      ["August", "1", "5000", "40000", "12.50%", "70000", "57.14%", "42.86%"],
    ],
  };

  it("finds the row matching both month and week number", () => {
    const fields = findWeeklyRowFields(tab, "July", 2);
    expect(fields).toEqual([
      { label: "Spend", value: "8000" },
      { label: "Sales", value: "60000" },
      { label: "Acos", value: "13.33%" },
      { label: "T.Sales", value: "90000" },
      { label: "Ads Sales %", value: "66.67%" },
      { label: "Organic Sales %", value: "33.33%" },
    ]);
  });

  it("distinguishes the same week number across different months", () => {
    const julyWeek1 = findWeeklyRowFields(tab, "July", 1);
    const augustWeek1 = findWeeklyRowFields(tab, "August", 1);
    expect(julyWeek1?.find((f) => f.label === "Spend")?.value).toBe("12500");
    expect(augustWeek1?.find((f) => f.label === "Spend")?.value).toBe("5000");
  });

  it("matches month case-insensitively and abbreviated", () => {
    expect(findWeeklyRowFields(tab, "JULY", 1)).not.toBeNull();
    expect(findWeeklyRowFields({ ...tab, rows: [["Jul", "1", "1", "1", "1", "1", "1", "1"]] }, "July", 1)).not.toBeNull();
  });

  it("returns null when no row matches", () => {
    expect(findWeeklyRowFields(tab, "September", 1)).toBeNull();
  });

  it("returns null when the tab has no recognizable Week column", () => {
    expect(findWeeklyRowFields({ headers: ["Foo", "Bar"], rows: [["1", "2"]] }, "July", 1)).toBeNull();
  });
});

describe("findDailyRowsInWeek", () => {
  const tab = {
    headers: ["Date", "Spend", "Active Listing"],
    rows: [
      ["2026-07-01", "1000", "50"],
      ["2026-07-05", "1200", "51"],
      ["2026-07-08", "900", "49"], // week 2, out of range for week 1
      ["2026-06-05", "500", "48"], // same day-of-month, different month
    ],
  };

  it("returns only rows whose date falls in the current week and month", () => {
    const rows = findDailyRowsInWeek(tab, new Date(2026, 6, 3)); // July 3 -> week 1
    expect(rows.map((r) => r.date)).toEqual(["2026-07-01", "2026-07-05"]);
  });

  it("each returned row excludes the Date column itself from its fields", () => {
    const rows = findDailyRowsInWeek(tab, new Date(2026, 6, 3));
    expect(rows[0].fields).toEqual([
      { label: "Spend", value: "1000" },
      { label: "Active Listing", value: "50" },
    ]);
  });

  it("week 4 covers through the actual end of the month", () => {
    const longMonth = {
      headers: ["Date", "Spend"],
      rows: [["2026-07-31", "1"]],
    };
    expect(findDailyRowsInWeek(longMonth, new Date(2026, 6, 25))).toHaveLength(1);
  });
});

describe("findDateBreak", () => {
  const dec15 = new Date(2026, 11, 15);

  // YouBuild's daily tab on 15 Dec: this month's dates typed over last
  // month's only as far as the 10th.
  it("finds where the dates go back to last month", () => {
    const tab = {
      headers: ["Date", "Spend"],
      rows: [
        ["9 December", "342"],
        ["10 December", "468"],
        ["11 November", "309"],
        ["12 November", "358"],
      ],
    };
    expect(findDateBreak(tab, dec15)).toEqual({ from: "10 December", to: "11 November" });
  });

  it("is quiet on a month that runs forward, blank rows included", () => {
    const tab = {
      headers: ["Date", "Spend"],
      rows: [["1 December", "34"], ["", ""], ["2 December", "0"], ["31 December", ""]],
    };
    expect(findDateBreak(tab, dec15)).toBeNull();
  });

  // Dates carry no year, so in January last month's leftover reads as
  // December of this year: eleven months ahead, not one behind.
  it("finds a leftover December in January", () => {
    const tab = {
      headers: ["Date", "Spend"],
      rows: [["10 January", "1"], ["11 December", "2"]],
    };
    expect(findDateBreak(tab, new Date(2027, 0, 12))).toEqual({ from: "10 January", to: "11 December" });
  });

  it("returns nothing for a tab with no Date column", () => {
    expect(findDateBreak({ headers: ["Spend"], rows: [["1"]] }, dec15)).toBeNull();
  });
});

describe("findDailyRowForDate — only reported columns count as figures", () => {
  // Parvotsav's Meesho tab, 15 Dec: Net Sales reads 0.00 on every blank day.
  const tab = {
    headers: ["Date", "Spend", "Sales", "Acos", "Net Sales", "Net TACOS"],
    rows: [
      ["13 December", "603.13", "6,087", "9.91%", "3,394.00", "17.77%"],
      ["14 December", "", "", "#DIV/0!", "0.00", "#DIV/0!"],
      ["15 December", "", "", "#DIV/0!", "0.00", "#DIV/0!"],
    ],
  };
  const dec15 = new Date(2026, 11, 15);
  const reported = (fields: { label: string; value: string }[]) =>
    fields.filter((f) => ["Spend", "Sales", "Acos"].includes(f.label));

  it("skips a blank day whose only number is in a column the report drops", () => {
    expect(findDailyRowForDate(tab, dec15, undefined, reported)?.date).toBe("13 December");
  });

  it("returns only the kept columns", () => {
    expect(findDailyRowForDate(tab, dec15, undefined, reported)?.fields.map((f) => f.label)).toEqual([
      "Spend", "Sales", "Acos",
    ]);
  });
});

describe("firstTableOnly", () => {
  // YouBuild's daily tab, 15 Dec: a side table of words two blank columns
  // to the right, whose "Orders" and "Sales" were sent as figures.
  it("drops everything from the first column with no heading", () => {
    const tab = {
      headers: ["Date", "Spend", "Sales", "", "", "date", "Orders", "Sales"],
      rows: [["10 December", "468", "486", "", "", "3/11/2026", "OKK", "okk"]],
    };
    expect(firstTableOnly(tab)).toEqual({
      headers: ["Date", "Spend", "Sales"],
      rows: [["10 December", "468", "486"]],
    });
  });

  it("leaves a tab with no blank heading alone", () => {
    const tab = { headers: ["Date", "Spend"], rows: [["1 December", "34"]] };
    expect(firstTableOnly(tab)).toBe(tab);
  });
});

describe("findDailyRowForDate — a day counts once its Spend is filled", () => {
  // Mankaya's Amazon tab, 15 Dec: listing counts typed in, nothing else yet.
  const tab = {
    headers: ["Date", "Spend", "Sales", "Active Listing"],
    rows: [
      ["14 December", "0", "0", "18"],
      ["15 December", "", "", "18"],
    ],
  };

  it("skips a day with only the listing counts", () => {
    expect(findDailyRowForDate(tab, new Date(2026, 11, 15))?.date).toBe("14 December");
  });

  it("counts zero spend as filled", () => {
    expect(findDailyRowForDate(tab, new Date(2026, 11, 14))?.date).toBe("14 December");
  });

  it("falls back to any figure on a tab with no Spend column", () => {
    const noSpend = { headers: ["Date", "Sales"], rows: [["15 December", "12"]] };
    expect(findDailyRowForDate(noSpend, new Date(2026, 11, 15))?.date).toBe("15 December");
  });
});
