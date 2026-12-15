import { SheetTab } from "./googleSheets";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// Week 1-3 are always exactly 7 days; Week 4 absorbs whatever's left in the
// month (7-10 days depending on length) -- the client's own convention, not
// a calendar week (Mon-Sun).
export function currentWeekNumber(date: Date): 1 | 2 | 3 | 4 {
  const day = date.getDate();
  if (day <= 7) return 1;
  if (day <= 14) return 2;
  if (day <= 21) return 3;
  return 4;
}

export function currentMonthName(date: Date): string {
  return MONTH_NAMES[date.getMonth()];
}

// Tolerant of case and full-vs-abbreviated month names ("July", "JULY",
// "Jul", "jul" all match) -- the exact convention the real sheets use for
// this column wasn't confirmed, so this matches on the first three letters
// rather than requiring an exact string.
function isSameMonth(cellValue: string, monthName: string): boolean {
  const cell = cellValue.trim().toLowerCase();
  return cell.startsWith(monthName.toLowerCase().slice(0, 3));
}

function findHeaderIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((h) => pattern.test(h));
}

// Spreadsheet error cells (#DIV/0!, #N/A, #REF!, #VALUE!) reach us as text.
// Sending "#DIV/0!" to a client is worse than saying nothing, and the percent
// suffix rule turns it into the even odder "#DIV/0!%", so these are dropped
// from a report entirely rather than passed through.
function isErrorCell(value: string): boolean {
  return value.trim().startsWith("#");
}

// Whether a cell is actually a number: "7306.36", "4,234", "37.66%" yes;
// "Mini Case - 1" or "forensic files" no. Used to tell a row that genuinely
// has this period's figures from one that only carries labels or leftovers.
function looksNumeric(value: string): boolean {
  const cleaned = value.trim().replace(/[,\s%₹$]/g, "");
  return cleaned !== "" && !Number.isNaN(Number(cleaned));
}

// A zero is the sheet saying nothing happened on that line. "Spend: 0,
// Order: 0, Sales: 0" tells a client nothing, so a zero is never ticked to be
// sent — but it is still read out of the sheet and still shown on the Reports
// screen, unticked, so staff can see it is a nought rather than wondering
// whether the line went missing. Where there is nobody to do the ticking, the
// automatic send drops them itself (composeReportMessage).
//
// Blank is not zero — that is dropped in usableFields below. This is only a
// cell that really holds a nought, in any of the ways these sheets write one:
// "0", "0.00", "0%", "0.00%", "₹0".
export function isZeroValue(value: string): boolean {
  const cleaned = value.trim().replace(/[,\s%₹$]/g, "");
  if (cleaned === "") return false;
  const asNumber = Number(cleaned);
  return !Number.isNaN(asNumber) && asNumber === 0;
}

function usableFields(headers: string[], row: string[], skipIndexes: number[]): ReportField[] {
  return headers
    .map((label, i) => ({ label, value: row[i] ?? "" }))
    .filter((f, i) => !skipIndexes.includes(i) && f.value.trim() !== "" && !isErrorCell(f.value));
}

// The Week column is written "WEEK 1" in the real sheets, not "1", so the
// number is pulled out of whatever wording surrounds it.
function weekNumberIn(cellValue: string): number | null {
  const match = cellValue.match(/\d+/);
  return match ? Number(match[0]) : null;
}

// Dates are written "1 August" — a day and a month name, with no year. That
// is not something Date can parse on its own, so the reference year is
// supplied. Anything already parseable (2026-08-01, 01/08/2026) still works.
function parseSheetDate(cellValue: string, referenceDate: Date): Date | null {
  const raw = cellValue.trim();
  if (!raw) return null;

  const direct = new Date(raw);
  if (!Number.isNaN(direct.getTime()) && /\d{4}/.test(raw)) return direct;

  const withYear = new Date(`${raw} ${referenceDate.getFullYear()}`);
  if (!Number.isNaN(withYear.getTime())) return withYear;

  return Number.isNaN(direct.getTime()) ? null : direct;
}

export interface ReportField {
  label: string;
  value: string;
}

// Tab 1 (weekly): one row per (Month, Week no.). If the tab has no Month
// column at all, falls back to matching on Week no. alone -- the caller
// should treat a tab shaped that way as a known limitation, not a crash.
export function findWeeklyRowFields(tab: SheetTab, monthName: string, weekNumber: number): ReportField[] | null {
  const weekIdx = findHeaderIndex(tab.headers, /week/i);
  if (weekIdx === -1) return null;
  const monthIdx = findHeaderIndex(tab.headers, /month/i);

  const row = tab.rows.find((r) => {
    const weekMatches = weekNumberIn(r[weekIdx] ?? "") === weekNumber;
    const monthMatches = monthIdx === -1 || isSameMonth(r[monthIdx] ?? "", monthName);
    return weekMatches && monthMatches;
  });
  if (!row) return null;

  return usableFields(tab.headers, row, [weekIdx, monthIdx]);
}

// Which calendar year each row of a month table belongs to.
//
// The Month column carries no year anywhere in it. The real sheets write
// "DECEMBER", "Jan", "FEBRUARY", "Aug" — one row per month, running straight
// down the table and simply carrying on past December into the next year:
//
//   DECEMBER JANUARY ... Nov | DECEMBER Jan ... July Aug
//   \_______ one year ______/ \_______ the next ______/
//
// So a sheet that has been running for more than twelve months has two rows
// headed "Aug", with nothing in either of them to say which is which. Taking
// the first match sent clients last year's August — reported by Ecom4all,
// and the reason this exists.
//
// The year is worked out from the order instead. The table is chronological,
// so each time the month goes backwards a new year has started; that gives
// every row a year relative to the others. The anchor that turns those into
// calendar years is the last row that actually has figures in it — the most
// recent month the sheet has been filled in for, which is at or before the
// month being asked about.
//
// Rows with no month in them (blank spacers, a stray total) get null and are
// skipped, without breaking the run either side of them.
function monthIndexIn(cellValue: string): number | null {
  const cell = cellValue.trim().toLowerCase();
  if (cell === "") return null;
  // The same first-three-letters rule isSameMonth uses, so the two never
  // disagree about what a cell says.
  const found = MONTH_NAMES.findIndex((m) => cell.startsWith(m.toLowerCase().slice(0, 3)));
  return found === -1 ? null : found;
}

function assignRowYears(tab: SheetTab, monthIdx: number, today: Date): (number | null)[] {
  // Year relative to the first block: 0, then 1 after the first wrap past
  // December, and so on.
  const offsets: (number | null)[] = [];
  let offset = 0;
  let previous: number | null = null;

  for (const row of tab.rows) {
    const month = monthIndexIn(row[monthIdx] ?? "");
    if (month === null) {
      offsets.push(null);
      continue;
    }
    if (previous !== null && month < previous) offset++;
    previous = month;
    offsets.push(offset);
  }

  // The anchor: the last row with a month AND figures beside it. A blank row
  // for a month not filled in yet must not anchor anything — the sheets carry
  // rows for months ahead of themselves, and anchoring on one would push every
  // year in the table out by one.
  let anchorMonth: number | null = null;
  let anchorOffset = 0;
  for (let i = 0; i < tab.rows.length; i++) {
    if (offsets[i] === null) continue;
    const row = tab.rows[i];
    if (!row.some((cell, c) => c !== monthIdx && looksNumeric(cell ?? ""))) continue;
    anchorMonth = monthIndexIn(row[monthIdx] ?? "");
    anchorOffset = offsets[i]!;
  }
  if (anchorMonth === null) return tab.rows.map(() => null);

  // The anchor row is the most recent month anyone has filled in, so it is the
  // most recent occurrence of that month at or before today — this year,
  // unless its month is still ahead of the current one, which puts it in the
  // year before.
  //
  // Deliberately today rather than the month being asked about. Those are the
  // same thing for a report sent on the day, but not when an earlier month is
  // being looked at or re-sent: pinning the table to the year asked for would
  // make every year in it the year asked for, and August 2025 would return
  // August 2026's figures — the reported fault, mirrored.
  const anchorYear = today.getFullYear() - (anchorMonth > today.getMonth() ? 1 : 0);

  return offsets.map((o) => (o === null ? null : anchorYear - (anchorOffset - o)));
}

// Monthly tab: one row per month, matched on the Month column alone. Kept
// separate from the weekly finder because that one requires a Week column,
// which this table does not have.
//
// `year` is the year the report was asked for — the Reports screen picks a
// month with <input type="month">, so it always sends one. `today` is what
// pins the sheet's rows to the calendar, and is separate because an earlier
// month can be looked at or re-sent long after it ended.
//
// The year has to match. It is checked on every sheet, not only on one with
// two rows for the month, because the fault is not really about duplicate
// rows — it is about a row from the wrong year being sent. A sheet that has
// last August but has not had this August added to it yet has exactly one row
// headed "Aug", and returning it is the same fault wearing a different shape.
//
// So a month whose row works out to a different year than the one asked for
// returns nothing. The screen then says the sheet has no row for that period,
// which is true, and the person sending goes and looks at the sheet — where
// the row is genuinely missing. That is the right outcome, and far better than
// a client receiving a year-old figure under this year's heading.
//
// A December report shared in January needs no special case: the Reports
// screen picks a month with a year attached, so asking for December 2026 in
// January 2027 asks for, and gets, that December.
//
// The one assumption underneath all of this is that the table runs in
// chronological order, which is how every sheet is built and how the Apps
// Script copies it. A table sorted some other way would have its years read
// wrongly — and would report nothing rather than the wrong year, which is the
// failure worth having.
//
// findWeeklyRowFields has the same shape of risk, but only on a Weekly tab
// that carries a Month column and more than a year of rows. No sheet seen has
// one — the real Weekly tabs hold the current month's four weeks and no Month
// column at all — so it is deliberately left alone rather than changed blind.
export function findMonthlyRowFields(
  tab: SheetTab,
  monthName: string,
  year: number,
  today: Date = new Date()
): ReportField[] | null {
  const monthIdx = findHeaderIndex(tab.headers, /month/i);
  if (monthIdx === -1) return null;

  const years = assignRowYears(tab, monthIdx, today);
  const row = tab.rows.find((r, i) => years[i] === year && isSameMonth(r[monthIdx] ?? "", monthName));
  if (!row) return null;

  const fields = usableFields(tab.headers, row, [monthIdx]);
  // Same rule as the daily tab: a month with no figures yet is not a report.
  return fields.some((f) => looksNumeric(f.value)) ? fields : null;
}

// The week a weekly report defaults to: the last one that has finished, in the
// client's own week convention (see currentWeekNumber). A week still under way
// has no complete figures, so it is not what "this week's report" means when
// it is sent. Returns a day inside that week, which is what every report is
// asked for with.
//
// In Week 1 of a month that is Week 4 of the month before, so on 3 December it
// is 25 November.
export function lastFinishedWeekDate(today: Date): Date {
  const week = currentWeekNumber(today);
  const dayInWeek = (w: number) => (w - 1) * 7 + 4; // 4th, 11th, 18th, 25th
  if (week === 1) return new Date(today.getFullYear(), today.getMonth() - 1, dayInWeek(4));
  return new Date(today.getFullYear(), today.getMonth(), dayInWeek(week - 1));
}

// SKU tab: one row per SKU rather than one row per period, so this returns
// many groups where the weekly tab returns one. Month/Week columns are
// optional — a sheet that keeps only the current week's SKUs has no need
// for them, and requiring them would mean the tab silently reads as empty.
// When they are present, rows are narrowed to the current period the same
// way findWeeklyRowFields does it.
//
// The SKU column is matched on /sku|asin|item|product/i so the tab doesn't
// have to be titled one exact way — the existing sheets already vary in
// how they name columns, which is why every other matcher here is a regex
// too.
export function findSkuRows(
  tab: SheetTab,
  monthName: string,
  weekNumber: number
): { sku: string; fields: ReportField[] }[] {
  const skuIdx = findHeaderIndex(tab.headers, /sku|asin|item|product/i);
  if (skuIdx === -1) return [];

  const weekIdx = findHeaderIndex(tab.headers, /week/i);
  const monthIdx = findHeaderIndex(tab.headers, /month/i);
  const skuHeader = (tab.headers[skuIdx] ?? "").trim().toLowerCase();

  // The real sheets stack one block per week down a single tab, each block
  // starting with its own repeated header row ("ASIN | Name | Spend | ..."),
  // and carry no Week column to tell the blocks apart. Reading the whole tab
  // therefore reported every week at once, with the header rows themselves
  // appearing as products called "ASIN".
  //
  // So: split on the repeated headers, and report the block for the week asked
  // about.
  const blocks: string[][][] = [[]];
  for (const row of tab.rows) {
    const cell = (row[skuIdx] ?? "").trim();
    if (cell.toLowerCase() === skuHeader) {
      blocks.push([]); // a repeated header row starts the next week's block
      continue;
    }
    blocks[blocks.length - 1].push(row);
  }

  // Which block is which week is read off its position: the first block is
  // Week 1, the second Week 2, and so on. Every real sheet read on 7 Dec holds
  // one month's four weeks top to bottom like that.
  //
  // Not off the "WEEK 2 ( 8th to 14th Nov)" label above a block, which is the
  // obvious alternative and is not reliable: it is missing on some sheets, sits
  // in column B on others, and its month is routinely wrong — the blocks are
  // overwritten in place each month and the labels are not, so one sheet reads
  // "December", "December", "October" down its weeks.
  //
  // That in-place overwrite is also why this no longer takes "the last block
  // with figures in it". Every block always has figures — last month's, until
  // this month's are typed over them — so that rule picked Week 4 all month
  // long and, by mid-month, sent the client the previous month's numbers.
  //
  // A tab with no repeated headers at all is not split by week, so there is
  // nothing to pick between; it is reported whole, as it always was.
  const block = blocks.length === 1 ? blocks[0] : blocks[weekNumber - 1] ?? [];

  // A block pre-filled with product names but no figures yet is a week nobody
  // has filled in. Reporting it would give the client a list of names and no
  // numbers.
  const hasFigures = block.some((r) => r.some((cell, i) => i !== skuIdx && looksNumeric(cell ?? "")));
  if (!hasFigures) return [];

  return block
    .filter((row) => {
      // Only applied when the columns exist — most SKU tabs have neither.
      const weekMatches = weekIdx === -1 || weekNumberIn(row[weekIdx] ?? "") === weekNumber;
      const monthMatches = monthIdx === -1 || isSameMonth(row[monthIdx] ?? "", monthName);
      return weekMatches && monthMatches;
    })
    .map((row) => ({
      sku: (row[skuIdx] ?? "").trim(),
      fields: usableFields(tab.headers, row, [skuIdx, weekIdx, monthIdx]),
    }))
    .filter((r) => r.sku !== "" && r.fields.length > 0);
}

// How far back the daily report will look for the last day someone filled in.
//
// It used to read today's row and only today's row, which meant it almost
// never found anything: the sheets are filled a day or two behind, because
// Amazon's own figures arrive late, so at the hour a report is sent today's
// row is still blank. Every client came back "no data found" and no daily
// report could go out at all.
//
// A week covers a weekend, a holiday, and someone being off. Past that the
// numbers are too old to send as an update, and saying nothing is right.
export const DAILY_LOOK_BACK_DAYS = 7;

// The most recent day in the daily tab that actually has figures, at or
// before the reference date — the one day the Daily Report is about. Compare
// findDailyRowsInWeek below, which surfaces the whole week for someone
// reviewing before a weekly send.
//
// Never a row dated later than the reference date. Blank rows exist for every
// remaining day of the month, and one of those going out as "today" would
// have a client reading an empty day as their account's figures.
//
// Known edge: dates written without a year ("31 December") are read as the
// reference date's year, so in the first days of January this does not reach
// back into the previous month. Rare, and it errs towards sending nothing.
export function findDailyRowForDate(
  tab: SheetTab,
  referenceDate: Date,
  lookBackDays: number = DAILY_LOOK_BACK_DAYS,
  // Narrows a row to the columns that will actually be reported, BEFORE
  // deciding whether it has figures. Parvotsav's Meesho tab (15 Dec) carries
  // Net Sales, which reads "0.00" on every blank future day, so a blank day
  // counted as filled, was then emptied by the report's column list, and the
  // client came back with no report while 13 December sat there filled in.
  keepColumns: (fields: ReportField[]) => ReportField[] = (fields) => fields
): { date: string; fields: ReportField[] } | null {
  const dateIdx = findHeaderIndex(tab.headers, /date/i);
  if (dateIdx === -1) return null;

  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth();
  const day = referenceDate.getDate();
  const latestAllowed = new Date(year, month, day, 23, 59, 59);
  const earliestAllowed = new Date(year, month, day - lookBackDays);

  // A day is filled once its Spend is. The listing counts are typed in early,
  // so on 15 Dec Mankaya's row for that day held them and nothing else, and
  // went out as the day's report with no spend or sales in it. Zero spend is
  // a value. A tab with no Spend column falls back to "any figure".
  const spendIdx = findHeaderIndex(tab.headers, /spend/i);

  let best: { date: string; fields: ReportField[]; on: Date } | null = null;

  for (const row of tab.rows) {
    const parsed = parseSheetDate(row[dateIdx] ?? "", referenceDate);
    if (!parsed || Number.isNaN(parsed.getTime())) continue;
    if (parsed > latestAllowed || parsed < earliestAllowed) continue;
    if (spendIdx !== -1 && !looksNumeric(row[spendIdx] ?? "")) continue;

    const fields = keepColumns(usableFields(tab.headers, row, [dateIdx]));
    // A row can carry a stray text column with no figures beside it (these
    // sheets keep a keyword column alongside the metrics), which once went to
    // a client on its own as a whole day's report. No figures, no day — and
    // the search carries on to the day before.
    if (!fields.some((f) => looksNumeric(f.value))) continue;

    if (!best || parsed > best.on) best = { date: (row[dateIdx] ?? "").trim(), fields, on: parsed };
  }

  return best ? { date: best.date, fields: best.fields } : null;
}

// The daily tab's own table, without the side table that sits to its right.
//
// Several daily tabs keep a second table beside the first, a blank column or
// two away: "date | Account Health | Orders | Sales | Stock | …", filled with
// words ("OKK", "no sales"). Read as one table, its "Orders" and "Sales"
// passed as the agreed Order and Sales columns, and went to clients as
// "Orders: OKK / Sales: okk" (YouBuild, 15 Dec). The report's table ends at
// the first column with no heading.
export function firstTableOnly(tab: SheetTab): SheetTab {
  const end = tab.headers.findIndex((h, i) => i > 0 && (h ?? "").trim() === "");
  if (end === -1) return tab;
  return { ...tab, headers: tab.headers.slice(0, end), rows: tab.rows.map((r) => r.slice(0, end)) };
}

// Where the daily tab's Date column stops running forward, if it does.
//
// The daily tab holds one month and is typed over in place each month, Date
// column included. On 15 Dec YouBuild's read 1–10 December and then
// "11 November, 12 November…", with 11–14 December's figures sitting in those
// rows. The report reads the date, so it took 10 December as the latest day
// and nothing on screen said why that client was four days behind the rest.
//
// A row earlier than the one above it is the break. So is one more than 31
// days after it: dates carry no year, so in January a leftover "11 December"
// reads as December of this year, eleven months ahead rather than one behind.
// Rows with no date are skipped, not treated as a break.
export function findDateBreak(
  tab: SheetTab,
  referenceDate: Date
): { from: string; to: string } | null {
  const dateIdx = findHeaderIndex(tab.headers, /date/i);
  if (dateIdx === -1) return null;

  const MAX_FORWARD_MS = 31 * 24 * 60 * 60 * 1000;
  let previous: { raw: string; on: Date } | null = null;

  for (const row of tab.rows) {
    const raw = (row[dateIdx] ?? "").trim();
    const on = parseSheetDate(raw, referenceDate);
    if (!on || Number.isNaN(on.getTime())) continue;

    if (previous) {
      const gap = on.getTime() - previous.on.getTime();
      if (gap < 0 || gap > MAX_FORWARD_MS) return { from: previous.raw, to: raw };
    }
    previous = { raw, on };
  }
  return null;
}

// Tab 2 (daily): every row whose Date falls within the current week's date
// range gets surfaced (not just one) -- the reviewing human picks which
// date(s) matter, per the "the client will handle it" design.
export function findDailyRowsInWeek(tab: SheetTab, referenceDate: Date): { date: string; fields: ReportField[] }[] {
  const dateIdx = findHeaderIndex(tab.headers, /date/i);
  if (dateIdx === -1) return [];

  const week = currentWeekNumber(referenceDate);
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth();
  const rangeStart = week === 4 ? 22 : (week - 1) * 7 + 1;
  const rangeEnd = week === 4 ? new Date(year, month + 1, 0).getDate() : week * 7;

  return tab.rows
    .map((row) => {
      const raw = row[dateIdx]?.trim();
      const parsed = raw ? new Date(raw) : null;
      const inRange =
        parsed && !Number.isNaN(parsed.getTime()) && parsed.getFullYear() === year && parsed.getMonth() === month
          ? parsed.getDate() >= rangeStart && parsed.getDate() <= rangeEnd
          : false;
      return { raw, row, inRange };
    })
    .filter((r) => r.inRange)
    .map(({ raw, row }) => ({
      date: raw!,
      fields: tab.headers
        .map((label, i) => ({ label, value: row[i] ?? "" }))
        .filter((f, i) => i !== dateIdx && f.value !== ""),
    }));
}
