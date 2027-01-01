import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { normaliseTime, TIME_PATTERN } from "../lib/time-input";

// A small date-and-time range picker built from the design system, in place
// of the browser's datetime-local popup. Pick the first and last day on the
// calendar (a grid with arrow, Home/End and PageUp/PageDown keys), then type
// the times. Hidden `from` and `to` inputs carry "YYYY-MM-DDTHH:MM" in local
// time, so the enclosing form reads them like datetime-local values.

const pad = (value: number) => String(value).padStart(2, "0");
export const dayKey = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const timeOf = (date: Date) =>
  `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const parseDay = (key: string) => {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
};
const addDays = (key: string, days: number) => {
  const date = parseDay(key);
  date.setDate(date.getDate() + days);
  return dayKey(date);
};
const addMonths = (key: string, months: number) => {
  const date = parseDay(key),
    day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, last));
  return dayKey(date);
};
/** Monday-first weekday index, 0–6. */
const weekday = (key: string) => (parseDay(key).getDay() + 6) % 7;
const longDate = (key: string) =>
  parseDay(key).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
const WEEKDAYS = [
  ["Mo", "Monday"],
  ["Tu", "Tuesday"],
  ["We", "Wednesday"],
  ["Th", "Thursday"],
  ["Fr", "Friday"],
  ["Sa", "Saturday"],
  ["Su", "Sunday"],
] as const;

export function DateTimeRange({
  initialFrom,
  initialTo,
  today = new Date(),
}: {
  initialFrom: Date;
  initialTo: Date;
  today?: Date;
}) {
  const todayKey = dayKey(today);
  const [start, setStart] = useState(dayKey(initialFrom));
  const [end, setEnd] = useState<string | null>(dayKey(initialTo));
  const [fromTime, setFromTime] = useState(timeOf(initialFrom));
  const [toTime, setToTime] = useState(timeOf(initialTo));
  const [focused, setFocused] = useState(dayKey(initialTo));
  const [direction, setDirection] = useState<"next" | "previous" | null>(null);
  const grid = useRef<HTMLTableElement>(null);
  const monthId = useId();
  const month = focused.slice(0, 7);
  const last = end ?? start;

  const weeks = useMemo(() => {
    const first = `${month}-01`;
    let cursor = addDays(first, -weekday(first));
    const rows: string[][] = [];
    do {
      rows.push(Array.from({ length: 7 }, (_, i) => addDays(cursor, i)));
      cursor = addDays(cursor, 7);
    } while (cursor.slice(0, 7) === month);
    return rows;
  }, [month]);

  const move = (next: string, focus = true) => {
    if (next > todayKey) next = todayKey;
    // Another month is another table. Its day must have the focus before the
    // next key arrives, or that key is lost.
    flushSync(() => {
      if (next.slice(0, 7) !== month)
        setDirection(next > focused ? "next" : "previous");
      setFocused(next);
    });
    if (focus)
      grid.current?.querySelector<HTMLElement>(`[data-day="${next}"]`)?.focus();
  };
  const choose = (key: string) => {
    if (key > todayKey) return;
    setFocused(key);
    if (end === null && key >= start) setEnd(key);
    else {
      setStart(key);
      setEnd(null);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    const step: Record<string, () => string> = {
      ArrowLeft: () => addDays(focused, -1),
      ArrowRight: () => addDays(focused, 1),
      ArrowUp: () => addDays(focused, -7),
      ArrowDown: () => addDays(focused, 7),
      Home: () => addDays(focused, -weekday(focused)),
      End: () => addDays(focused, 6 - weekday(focused)),
      PageUp: () => addMonths(focused, event.shiftKey ? -12 : -1),
      PageDown: () => addMonths(focused, event.shiftKey ? 12 : 1),
    };
    if (step[event.key]) {
      event.preventDefault();
      move(step[event.key]());
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(focused);
    }
  };
  const monthLabel = parseDay(`${month}-01`).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });

  return (
    <div className="date-range">
      <div className="date-range-ends">
        {(
          [
            ["From", start, fromTime, setFromTime, "from"],
            ["To", last, toTime, setToTime, "to"],
          ] as const
        ).map(([label, day, time, setTime, name]) => (
          <div key={name} className="date-range-end field">
            <span className="date-range-label">{label}</span>
            <strong>{longDate(day)}</strong>
            <input
              aria-label={`${label} time, 24-hour`}
              className="date-range-time"
              inputMode="numeric"
              autoComplete="off"
              required
              pattern={TIME_PATTERN}
              maxLength={5}
              placeholder="HH:MM"
              data-format="Use 24-hour time, like 09:30 or 0930."
              value={time}
              onChange={(event) => setTime(event.target.value)}
              onBlur={(event) => setTime(normaliseTime(event.target.value))}
            />
            <input
              type="hidden"
              name={name}
              value={`${day}T${normaliseTime(time)}`}
            />
          </div>
        ))}
      </div>
      <div className="date-range-calendar">
        <div className="date-range-month">
          <button
            type="button"
            className="icon-button"
            aria-label="Previous month"
            onClick={() => move(addMonths(focused, -1), false)}
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <h3 id={monthId} aria-live="polite">
            {monthLabel}
          </h3>
          <button
            type="button"
            className="icon-button"
            aria-label="Next month"
            disabled={month >= todayKey.slice(0, 7)}
            onClick={() => move(addMonths(focused, 1), false)}
          >
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
        <table
          ref={grid}
          role="grid"
          aria-labelledby={monthId}
          className="date-range-grid"
          data-direction={direction ?? undefined}
          key={month}
          onKeyDown={onKeyDown}
        >
          <thead>
            <tr>
              {WEEKDAYS.map(([short, full]) => (
                <th key={short} scope="col" abbr={full}>
                  {short}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week) => (
              <tr key={week[0]}>
                {week.map((key) => {
                  const outside = key.slice(0, 7) !== month,
                    future = key > todayKey,
                    edge = key === start || key === last,
                    inside = key > start && key < last;
                  return (
                    <td
                      key={key}
                      role="gridcell"
                      data-day={key}
                      tabIndex={key === focused ? 0 : -1}
                      aria-selected={edge || inside}
                      aria-disabled={future || undefined}
                      aria-current={key === todayKey ? "date" : undefined}
                      aria-label={longDate(key)}
                      className={[
                        outside && "outside",
                        edge && "edge",
                        inside && "inside",
                        key === start && "range-start",
                        key === last && "range-end",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => choose(key)}
                    >
                      <span aria-hidden="true">{Number(key.slice(8))}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="date-range-hint" aria-live="polite">
          {end === null
            ? "Now choose the last day."
            : "Choose a first day, then a last day."}
        </p>
      </div>
    </div>
  );
}
