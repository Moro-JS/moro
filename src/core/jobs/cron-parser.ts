// Production-grade Cron Expression Parser
// Supports standard 5-field cron syntax + extended macros

export interface CronSchedule {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
}

export interface NextRunResult {
  next: Date;
  delay: number;
}

// Macro definitions for common schedules
const CRON_MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@every-15m': '*/15 * * * *',
  '@every-30m': '*/30 * * * *',
};

// The wall clock at one instant: what a clock on the wall of the schedule's
// time zone shows, which is what the five fields of an expression name.
interface WallClock {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number; // 1-12
  dayOfWeek: number; // 0 (Sunday) - 6
}

const MINUTE_MS = 60_000;
// How far ahead a next run is looked for
const SEARCH_LIMIT_MS = 4 * 366 * 24 * 60 * MINUTE_MS;

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// One formatter per zone for the life of the process: building one costs
// far more than using it.
const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(timeZone: string): Intl.DateTimeFormat {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    // Throws a RangeError for a name that is not an IANA time zone
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    zoneFormats.set(timeZone, format);
  }
  return format;
}

function wallClockIn(format: Intl.DateTimeFormat, time: number): WallClock {
  let minute = 0;
  let hour = 0;
  let dayOfMonth = 1;
  let month = 1;
  let dayOfWeek = 0;
  for (const part of format.formatToParts(time)) {
    if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'day') dayOfMonth = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'weekday') dayOfWeek = WEEKDAYS[part.value] ?? 0;
  }
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function processWallClock(time: number): WallClock {
  const date = new Date(time);
  return {
    minute: date.getMinutes(),
    hour: date.getHours(),
    dayOfMonth: date.getDate(),
    month: date.getMonth() + 1,
    dayOfWeek: date.getDay(),
  };
}

export class CronParser {
  private schedule: CronSchedule;
  private timezone: string | undefined;
  private originalExpression: string;
  private wallClock: (time: number) => WallClock;

  /**
   * @param expression Five fields (minute hour day-of-month month
   *   day-of-week), or a macro such as `@daily`.
   * @param timezone The IANA time zone whose wall clock the fields are read
   *   on, e.g. `'America/Denver'` or `'UTC'`. Left out, they are read on the
   *   clock of the process (its `TZ`). A name that is not a time zone throws.
   *
   * Clock changes are followed minute by minute, as they happen: a wall time
   * a change skips (02:30 on the night clocks go forward) does not occur
   * that day and the schedule does not run for it, and a wall time that
   * occurs twice (01:30 on the night clocks go back) runs twice.
   */
  constructor(expression: string, timezone?: string) {
    this.originalExpression = expression;
    this.timezone = timezone || undefined;

    if (this.timezone) {
      let format: Intl.DateTimeFormat;
      try {
        format = zoneFormat(this.timezone);
      } catch {
        throw new Error(
          `Invalid timezone "${this.timezone}" for cron expression "${expression}": ` +
            `expected an IANA time zone name such as "America/Denver" or "UTC"`
        );
      }
      this.wallClock = time => wallClockIn(format, time);
    } else {
      this.wallClock = processWallClock;
    }

    // Handle macros
    const normalizedExpression = CRON_MACROS[expression.toLowerCase()] || expression;
    this.schedule = this.parse(normalizedExpression);
  }

  /** The time zone the schedule is read in; undefined for the process's own. */
  public getTimezone(): string | undefined {
    return this.timezone;
  }

  /**
   * Parse cron expression into schedule object
   * Format: minute hour dayOfMonth month dayOfWeek
   * Each field can be: *, number, range (1-5), step (*\/2), list (1,3,5)
   */
  private parse(expression: string): CronSchedule {
    const fields = expression.trim().split(/\s+/);

    if (fields.length !== 5) {
      throw new Error(
        `Invalid cron expression "${this.originalExpression}". Expected 5 fields (minute hour day month weekday), got ${fields.length}`
      );
    }

    const [minuteField, hourField, dayField, monthField, weekdayField] = fields;

    return {
      minutes: this.parseField(minuteField, 0, 59, 'minute'),
      hours: this.parseField(hourField, 0, 23, 'hour'),
      daysOfMonth: this.parseField(dayField, 1, 31, 'day of month'),
      months: this.parseField(monthField, 1, 12, 'month'),
      daysOfWeek: this.parseField(weekdayField, 0, 6, 'day of week'),
    };
  }

  /**
   * Parse individual cron field
   */
  private parseField(
    field: string | undefined,
    min: number,
    max: number,
    fieldName: string
  ): number[] {
    if (!field || field.trim() === '') {
      throw new Error(`Empty field for ${fieldName}`);
    }

    // Wildcard - all values
    if (field === '*') {
      return this.range(min, max);
    }

    const values = new Set<number>();

    // Handle comma-separated values
    const parts = field.split(',');

    for (const part of parts) {
      // Step values: */5 or 1-10/2
      if (part.includes('/')) {
        const slashParts = part.split('/');
        const rangeOrWildcard = slashParts[0] ?? '';
        const stepStr = slashParts[1] ?? '';
        const step = parseInt(stepStr, 10);

        if (isNaN(step) || step <= 0) {
          throw new Error(`Invalid step value "${stepStr}" in ${fieldName}`);
        }

        let rangeStart = min;
        let rangeEnd = max;

        if (rangeOrWildcard !== '*') {
          if (rangeOrWildcard.includes('-')) {
            const [start, end] = rangeOrWildcard.split('-').map(v => parseInt(v, 10));
            rangeStart = start ?? min;
            rangeEnd = end ?? max;
          } else {
            rangeStart = parseInt(rangeOrWildcard, 10);
            rangeEnd = max;
          }
        }

        // Only values inside [min, max] are ever kept, so bound the loop to
        // the field instead of walking the whole requested range: an upper
        // bound such as 99999999999 would otherwise block the event loop.
        // The start is advanced in whole steps so the step alignment is kept.
        let first = rangeStart;
        if (first < min) {
          first += Math.ceil((min - first) / step) * step;
        }
        const last = Math.min(rangeEnd, max);

        for (let i = first; i <= last; i += step) {
          values.add(i);
        }
      }
      // Range: 1-5
      else if (part.includes('-')) {
        const [startStr, endStr] = part.split('-');
        const start = parseInt(startStr ?? '', 10);
        const end = parseInt(endStr ?? '', 10);

        if (isNaN(start) || isNaN(end)) {
          throw new Error(`Invalid range "${part}" in ${fieldName}`);
        }

        if (start > end) {
          throw new Error(`Invalid range "${part}" in ${fieldName}: start > end`);
        }

        // Bound the loop to the field (see the step case above)
        const first = Math.max(start, min);
        const last = Math.min(end, max);

        for (let i = first; i <= last; i++) {
          values.add(i);
        }
      }
      // Single value
      else {
        const value = parseInt(part, 10);

        if (isNaN(value)) {
          throw new Error(`Invalid value "${part}" in ${fieldName}`);
        }

        if (value < min || value > max) {
          throw new Error(`Value ${value} out of range [${min}-${max}] in ${fieldName}`);
        }

        values.add(value);
      }
    }

    if (values.size === 0) {
      throw new Error(`No valid values parsed for ${fieldName}`);
    }

    return Array.from(values).sort((a, b) => a - b);
  }

  /**
   * Generate range of numbers [min, max]
   */
  private range(min: number, max: number): number[] {
    const result: number[] = [];
    for (let i = min; i <= max; i++) {
      result.push(i);
    }
    return result;
  }

  /**
   * Calculate next run time from given date
   */
  public getNextRun(from: Date = new Date()): NextRunResult {
    const next = this.calculateNextRun(from);
    const delay = next.getTime() - from.getTime();

    return { next, delay };
  }

  /**
   * Calculate all next N run times
   */
  public getNextRuns(count: number, from: Date = new Date()): Date[] {
    const runs: Date[] = [];
    let current = from;

    for (let i = 0; i < count; i++) {
      const { next } = this.getNextRun(current);
      runs.push(next);
      current = new Date(next.getTime() + 1000); // Move 1 second forward
    }

    return runs;
  }

  /**
   * The first whole minute after `from` whose wall-clock time, in the
   * schedule's zone, every field names.
   *
   * The answer is the one a walk over every minute would give. The walk is
   * shortened where the wall clock shows that nothing was passed over: from
   * a day no field allows to the next midnight, from an hour that is not
   * named to the next one. Each jump is taken only when the clock reads what
   * it would with no clock change inside it; around a change the minutes are
   * read one by one.
   */
  private calculateNextRun(from: Date): Date {
    const { minutes, hours, daysOfMonth, months, daysOfWeek } = this.schedule;
    const read = this.wallClock;

    let time = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
    const limit = time + SEARCH_LIMIT_MS;
    let clock = read(time);

    while (time <= limit) {
      const dayNamed =
        months.includes(clock.month) &&
        daysOfMonth.includes(clock.dayOfMonth) &&
        daysOfWeek.includes(clock.dayOfWeek);

      if (dayNamed && hours.includes(clock.hour)) {
        if (minutes.includes(clock.minute)) return new Date(time);
        time += MINUTE_MS;
        clock = read(time);
        continue;
      }

      if (!dayNamed) {
        const toMidnight = ((24 - clock.hour) * 60 - clock.minute) * MINUTE_MS;
        const landed = read(time + toMidnight);
        if (landed.hour === 0 && landed.minute === 0) {
          time += toMidnight;
          clock = landed;
          continue;
        }
      }

      const toNextHour = (60 - clock.minute) * MINUTE_MS;
      const landed = read(time + toNextHour);
      if (landed.minute === 0 && landed.hour === (clock.hour + 1) % 24) {
        time += toNextHour;
        clock = landed;
      } else {
        time += MINUTE_MS;
        clock = read(time);
      }
    }

    throw new Error(
      `Could not find next run time for cron expression "${this.originalExpression}" within 4 years`
    );
  }

  /**
   * Validate if expression is valid
   */
  public static validate(expression: string): { valid: boolean; error?: string } {
    try {
      new CronParser(expression);
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Get human-readable description
   */
  public describe(): string {
    if (CRON_MACROS[this.originalExpression.toLowerCase()]) {
      return this.originalExpression;
    }

    const parts: string[] = [];

    // Minutes
    if (this.schedule.minutes.length === 60) {
      parts.push('every minute');
    } else if (this.schedule.minutes.length === 1) {
      parts.push(`at minute ${this.schedule.minutes[0]}`);
    } else {
      parts.push(`at minutes ${this.schedule.minutes.join(', ')}`);
    }

    // Hours
    if (this.schedule.hours.length !== 24) {
      if (this.schedule.hours.length === 1) {
        parts.push(`at hour ${this.schedule.hours[0]}`);
      } else {
        parts.push(`at hours ${this.schedule.hours.join(', ')}`);
      }
    }

    return parts.join(', ');
  }

  /**
   * Get schedule details
   */
  public getSchedule(): CronSchedule {
    return { ...this.schedule };
  }
}
