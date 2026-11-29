// @ts-nocheck
import { CronParser } from '../../../../src/core/jobs/cron-parser.js';

describe('CronParser', () => {
  describe('Cron Expression Parsing', () => {
    it('should parse wildcard expression', () => {
      const parser = new CronParser('* * * * *');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toHaveLength(60);
      expect(schedule.hours).toHaveLength(24);
      expect(schedule.daysOfMonth).toHaveLength(31);
      expect(schedule.months).toHaveLength(12);
      expect(schedule.daysOfWeek).toHaveLength(7);
    });

    it('should parse specific values', () => {
      const parser = new CronParser('5 10 15 6 3');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([5]);
      expect(schedule.hours).toEqual([10]);
      expect(schedule.daysOfMonth).toEqual([15]);
      expect(schedule.months).toEqual([6]);
      expect(schedule.daysOfWeek).toEqual([3]);
    });

    it('should parse comma-separated lists', () => {
      const parser = new CronParser('0,15,30,45 * * * *');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0, 15, 30, 45]);
    });

    it('should parse ranges', () => {
      const parser = new CronParser('1-5 * * * *');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([1, 2, 3, 4, 5]);
    });

    it('should parse step values', () => {
      const parser = new CronParser('*/15 * * * *');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0, 15, 30, 45]);
    });

    it('should parse step values with ranges', () => {
      const parser = new CronParser('10-30/5 * * * *');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([10, 15, 20, 25, 30]);
    });

    it('should parse complex expressions', () => {
      const parser = new CronParser('0,30 9-17 * * 1-5');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0, 30]);
      expect(schedule.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
      expect(schedule.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    });
  });

  describe('Cron Macros', () => {
    it('should parse @yearly macro', () => {
      const parser = new CronParser('@yearly');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0]);
      expect(schedule.hours).toEqual([0]);
      expect(schedule.daysOfMonth).toEqual([1]);
      expect(schedule.months).toEqual([1]);
    });

    it('should parse @monthly macro', () => {
      const parser = new CronParser('@monthly');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0]);
      expect(schedule.hours).toEqual([0]);
      expect(schedule.daysOfMonth).toEqual([1]);
    });

    it('should parse @weekly macro', () => {
      const parser = new CronParser('@weekly');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0]);
      expect(schedule.hours).toEqual([0]);
      expect(schedule.daysOfWeek).toEqual([0]);
    });

    it('should parse @daily macro', () => {
      const parser = new CronParser('@daily');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0]);
      expect(schedule.hours).toEqual([0]);
    });

    it('should parse @hourly macro', () => {
      const parser = new CronParser('@hourly');
      const schedule = parser.getSchedule();

      expect(schedule.minutes).toEqual([0]);
    });
  });

  describe('Next Run Calculation', () => {
    it('should calculate next run for every minute', () => {
      const parser = new CronParser('* * * * *');
      const from = new Date('2025-01-01T12:00:30Z');
      const { next } = parser.getNextRun(from);

      expect(next.getMinutes()).toBe(1);
      expect(next.getSeconds()).toBe(0);
    });

    it('should calculate next run for specific time', () => {
      const parser = new CronParser('0 14 * * *');
      const from = new Date('2025-01-01T12:00:00Z');
      const { next } = parser.getNextRun(from);

      expect(next.getHours()).toBe(14);
      expect(next.getMinutes()).toBe(0);
    });

    it('should roll over to next day if time has passed', () => {
      const parser = new CronParser('0 10 * * *');
      const from = new Date('2025-01-01T15:00:00Z');
      const { next } = parser.getNextRun(from);

      // Should be next day or same day depending on timezone
      expect(next.getTime()).toBeGreaterThan(from.getTime());
      expect(next.getHours()).toBe(10);
    });

    it('should calculate multiple next runs', () => {
      const parser = new CronParser('0 * * * *');
      const from = new Date('2025-01-01T12:00:00Z');
      const runs = parser.getNextRuns(3, from);

      expect(runs).toHaveLength(3);
      // Each run should be 1 hour apart
      expect(runs[1].getTime() - runs[0].getTime()).toBe(3600000);
      expect(runs[2].getTime() - runs[1].getTime()).toBe(3600000);
    });
  });

  describe('Validation', () => {
    it('should validate correct expressions', () => {
      const result = CronParser.validate('0 12 * * *');
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject invalid field count', () => {
      const result = CronParser.validate('0 12 *');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('Expected 5 fields');
    });

    it('should reject invalid values', () => {
      const result = CronParser.validate('60 * * * *');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('out of range');
    });

    it('should reject invalid step values', () => {
      const result = CronParser.validate('*/0 * * * *');
      expect(result.valid).toBe(false);
    });
  });

  describe('Description', () => {
    it('should describe simple expression', () => {
      const parser = new CronParser('30 14 * * *');
      const description = parser.describe();

      expect(description).toContain('minute 30');
      expect(description).toContain('hour 14');
    });

    it('should describe macros', () => {
      const parser = new CronParser('@daily');
      const description = parser.describe();

      expect(description).toBe('@daily');
    });
  });

  describe('Edge Cases', () => {
    it('should handle February edge case', () => {
      const parser = new CronParser('0 0 29 2 *');
      const from = new Date('2025-01-01T00:00:00Z');
      const { next } = parser.getNextRun(from);

      // Should find next Feb 29 (leap year)
      expect(next.getMonth()).toBe(1); // February
      expect(next.getDate()).toBe(29);
    });

    it('should handle end of month', () => {
      const parser = new CronParser('0 0 31 * *');
      const from = new Date('2025-02-01T00:00:00Z');
      const { next } = parser.getNextRun(from);

      // Should skip February (no 31st)
      expect(next.getMonth()).toBe(2); // March
      expect(next.getDate()).toBe(31);
    });

    it('should handle year boundary', () => {
      const parser = new CronParser('0 0 1 1 *');
      const from = new Date('2025-12-31T23:00:00Z');
      const { next } = parser.getNextRun(from);

      expect(next.getFullYear()).toBe(2026);
      expect(next.getMonth()).toBe(0); // January
      expect(next.getDate()).toBe(1);
    });
  });

  function timed<T>(fn: () => T): { result: T; ms: number } {
    const start = process.hrtime.bigint();
    const result = fn();
    return { result, ms: Number(process.hrtime.bigint() - start) / 1e6 };
  }

  const range = (from: number, to: number, step = 1): number[] => {
    const values: number[] = [];
    for (let i = from; i <= to; i += step) values.push(i);
    return values;
  };

  describe('Range bounds', () => {
    it('parses a range with a large upper bound without walking it', () => {
      const { result, ms } = timed(() => new CronParser('0-999999999 * * * *').getSchedule());
      expect(result.minutes).toEqual(range(0, 59));
      expect(ms).toBeLessThan(250);
    });

    it.each([
      '0-99999999999 * * * *',
      '0-99999999999999999999 * * * *',
      `0-${'9'.repeat(400)} * * * *`,
      '* 0-99999999999999999999 * * *',
      '* * 1-99999999999999999999 * *',
      '0-99999999999999999999/1 * * * *',
      '5-99999999999999999999/7 * * * *',
      '0/1 0-99999999999999999999/2 * * *',
    ])('validate(%j) returns promptly', expression => {
      const { result, ms } = timed(() => CronParser.validate(expression));
      expect(result.valid).toBe(true);
      expect(ms).toBeLessThan(250);
    });

    it('does not hang when both bounds are far outside the field', () => {
      const cases = [
        '99999999999-99999999999999999999 * * * *',
        `${'9'.repeat(400)}-${'9'.repeat(400)} * * * *`,
        '99999999999-99999999999999999999/1 * * * *',
      ];
      for (const expression of cases) {
        const { result, ms } = timed(() => CronParser.validate(expression));
        // No value falls inside the field, which is an error
        expect(result.valid).toBe(false);
        expect(result.error).toContain('No valid values parsed for minute');
        expect(ms).toBeLessThan(250);
      }
    });

    it('keeps the values of ranges that reach past the field bounds', () => {
      // The part of a range that lies outside the field is ignored
      expect(new CronParser('50-70 * * * *').getSchedule().minutes).toEqual(range(50, 59));
      expect(new CronParser('* 20-30 * * *').getSchedule().hours).toEqual(range(20, 23));
      expect(new CronParser('* * 0-5 * *').getSchedule().daysOfMonth).toEqual(range(1, 5));
      expect(new CronParser('* * * 0-3 *').getSchedule().months).toEqual(range(1, 3));
      expect(new CronParser('10,50-70 * * * *').getSchedule().minutes).toEqual([
        10,
        ...range(50, 59),
      ]);
    });

    it('keeps the step alignment when the start is below the field minimum', () => {
      // Day of month starts at 1: 0-10/2 yields 2,4,6,8,10 (0 is skipped, the
      // step still counts from 0), not 1,3,5,7,9.
      expect(new CronParser('* * 0-10/2 * *').getSchedule().daysOfMonth).toEqual([2, 4, 6, 8, 10]);
      expect(new CronParser('* * 0-31/5 * *').getSchedule().daysOfMonth).toEqual([
        5, 10, 15, 20, 25, 30,
      ]);
      expect(new CronParser('* * * 0/4 *').getSchedule().months).toEqual([4, 8, 12]);
    });

    it('expands ordinary steps and ranges', () => {
      expect(new CronParser('*/15 * * * *').getSchedule().minutes).toEqual([0, 15, 30, 45]);
      expect(new CronParser('10-30/5 * * * *').getSchedule().minutes).toEqual([10, 15, 20, 25, 30]);
      expect(new CronParser('7/20 * * * *').getSchedule().minutes).toEqual([7, 27, 47]);
      expect(new CronParser('1-5 * * * *').getSchedule().minutes).toEqual([1, 2, 3, 4, 5]);
      expect(new CronParser('* * * * 1-5').getSchedule().daysOfWeek).toEqual([1, 2, 3, 4, 5]);
      expect(new CronParser('30-90/20 * * * *').getSchedule().minutes).toEqual([30, 50]);
    });

    it('rejects reversed, non-numeric, zero-step and out-of-field expressions', () => {
      expect(CronParser.validate('5-1 * * * *').valid).toBe(false);
      expect(CronParser.validate('a-b * * * *').valid).toBe(false);
      expect(CronParser.validate('*/0 * * * *').valid).toBe(false);
      expect(CronParser.validate('60 * * * *').valid).toBe(false);
      expect(CronParser.validate('70-80 * * * *').valid).toBe(false);
    });
  });

  // An expression names wall-clock times. Which wall clock is the job's
  // `timezone`; without one it is the clock of the process.
  describe('Time zones', () => {
    // Every run in [from, to), as ISO minutes
    const runs = (expression: string, timezone: string | undefined, from: string, to: string) => {
      const parser = new CronParser(expression, timezone);
      const out: string[] = [];
      let at = new Date(Date.parse(from) - 60_000);
      for (;;) {
        at = parser.getNextRun(at).next;
        if (at.getTime() >= Date.parse(to)) return out;
        out.push(at.toISOString().slice(0, 16) + 'Z');
      }
    };

    // The same answers whatever the zone of the process
    it('reads the fields on the wall clock of the given zone', () => {
      // Friday 9:00 in Denver is 16:00 UTC in winter, 15:00 in summer
      expect(
        new CronParser('0 9 * * 5', 'America/Denver')
          .getNextRun(new Date('2026-11-29T12:00:00Z'))
          .next.toISOString()
      ).toBe('2026-12-04T16:00:00.000Z');
      expect(
        runs('0 9 * * *', 'America/Denver', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')
      ).toEqual(['2026-12-01T16:00Z']);
      expect(
        runs('0 9 * * *', 'America/Denver', '2026-07-01T00:00:00Z', '2026-07-02T00:00:00Z')
      ).toEqual(['2026-07-01T15:00Z']);
      expect(
        runs('0 9 * * *', 'Asia/Tokyo', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')
      ).toEqual(['2026-12-01T00:00Z']);
      // 'UTC' is a zone like any other, not a synonym for the process clock
      expect(runs('0 9 * * *', 'UTC', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')).toEqual([
        '2026-12-01T09:00Z',
      ]);
      // A zone forty-five minutes off the hour
      expect(
        runs('0 9 * * *', 'Asia/Kathmandu', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')
      ).toEqual(['2026-12-01T03:15Z']);
    });

    it('follows clock changes as they happen', () => {
      // Clocks go forward in Denver on 2027-03-14: 02:30 does not occur
      expect(
        runs('30 2 * * *', 'America/Denver', '2027-03-13T00:00:00Z', '2027-03-16T00:00:00Z')
      ).toEqual(['2027-03-13T09:30Z', '2027-03-15T08:30Z']);
      // and back on 2026-11-01: 01:30 occurs twice
      expect(
        runs('30 1 * * *', 'America/Denver', '2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z')
      ).toEqual([
        '2026-10-31T07:30Z',
        '2026-11-01T07:30Z',
        '2026-11-01T08:30Z',
        '2026-11-02T08:30Z',
      ]);
      // An hourly job runs for every hour the day has: 25, then 23
      expect(
        runs('0 * * * *', 'America/Denver', '2026-11-01T06:00:00Z', '2026-11-02T06:59:00Z')
      ).toHaveLength(25);
      expect(
        runs('0 * * * *', 'America/Denver', '2027-03-14T07:00:00Z', '2027-03-15T05:59:00Z')
      ).toHaveLength(23);
    });

    // The zone of the process must not change the answer for a job that
    // names its zone, and is the answer for a job that names none. A process
    // has one zone for its whole life, so each is a process of its own.
    it('gives a zoned schedule the same runs in any process zone, and an unzoned one the process clock', () => {
      const { execFileSync } = require('child_process');
      const path = require('path');
      // As a file: URL, which is what an import of an absolute path needs
      // on Windows
      const parserFile = require('url').pathToFileURL(
        path.resolve(__dirname, '../../../../src/core/jobs/cron-parser.ts')
      ).href;
      const script = `
        import { CronParser } from ${JSON.stringify(parserFile)};
        const next = (expression, zone, from) =>
          new CronParser(expression, zone).getNextRun(new Date(from)).next.toISOString();
        console.log(JSON.stringify({
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          denver: next('0 9 * * 5', 'America/Denver', '2026-11-29T12:00:00Z'),
          denverFallBack: new CronParser('30 1 * * *', 'America/Denver')
            .getNextRuns(3, new Date('2026-10-31T12:00:00Z')).map(d => d.toISOString()),
          utc: next('0 9 * * *', 'UTC', '2026-11-30T12:00:00Z'),
          unzoned: next('0 9 * * *', undefined, '2026-11-30T12:00:00Z'),
        }));
      `;
      const inZone = (TZ: string) =>
        JSON.parse(
          execFileSync(process.execPath, [require.resolve('tsx/cli'), '-e', script], {
            env: { ...process.env, TZ },
            encoding: 'utf8',
          })
        );

      const nineInTheMorning = {
        UTC: '2026-12-01T09:00:00.000Z',
        'America/New_York': '2026-11-30T14:00:00.000Z',
        'Asia/Tokyo': '2026-12-01T00:00:00.000Z',
      };
      for (const [zone, unzoned] of Object.entries(nineInTheMorning)) {
        expect(inZone(zone)).toEqual({
          zone,
          denver: '2026-12-04T16:00:00.000Z',
          denverFallBack: [
            '2026-11-01T07:30:00.000Z',
            '2026-11-01T08:30:00.000Z',
            '2026-11-02T08:30:00.000Z',
          ],
          utc: '2026-12-01T09:00:00.000Z',
          unzoned,
        });
      }
    }, 30000);

    it('reads no zone, and an empty name, as the clock of the process', () => {
      const from = new Date('2026-11-30T12:00:00Z');
      const unzoned = new CronParser('0 9 * * *');

      expect(unzoned.getTimezone()).toBeUndefined();
      expect(unzoned.getNextRun(from).next.getHours()).toBe(9);
      expect(unzoned.getNextRun(from).next.getMinutes()).toBe(0);
      expect(new CronParser('0 9 * * *', '').getNextRun(from).next).toEqual(
        unzoned.getNextRun(from).next
      );
    });

    it('refuses a name that is not a time zone', () => {
      expect(() => new CronParser('0 9 * * *', 'Mars/Olympus_Mons')).toThrow(
        /Invalid timezone "Mars\/Olympus_Mons"/
      );
      expect(new CronParser('0 9 * * *', 'America/Denver').getTimezone()).toBe('America/Denver');
    });

    // The search jumps over days and hours no field names. Its answers must
    // be those of a walk over every minute, including across clock changes,
    // in zones whose changes are not a whole hour or do not fall on the hour.
    it('finds the runs a minute-by-minute walk finds', () => {
      const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const walk = (expression: string, timeZone: string, from: number, to: number) => {
        const schedule = new CronParser(expression).getSchedule();
        const format = new Intl.DateTimeFormat('en-US', {
          timeZone,
          hourCycle: 'h23',
          weekday: 'short',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: 'numeric',
        });
        const out: number[] = [];
        for (let t = from; t < to; t += 60_000) {
          const p = Object.fromEntries(format.formatToParts(t).map(x => [x.type, x.value]));
          if (
            schedule.minutes.includes(+p.minute) &&
            schedule.hours.includes(+p.hour % 24) &&
            schedule.daysOfMonth.includes(+p.day) &&
            schedule.months.includes(+p.month) &&
            schedule.daysOfWeek.includes(WEEKDAY[p.weekday])
          ) {
            out.push(t);
          }
        }
        return out;
      };
      const search = (expression: string, timeZone: string, from: number, to: number) => {
        const parser = new CronParser(expression, timeZone);
        const out: number[] = [];
        let at = new Date(from - 60_000);
        for (;;) {
          at = parser.getNextRun(at).next;
          if (at.getTime() >= to) return out;
          out.push(at.getTime());
        }
      };

      const DAY = 24 * 60 * 60_000;
      // Four days around a change of clocks in each zone
      const windows: Array<[string, string]> = [
        ['America/Denver', '2027-03-14T00:00:00Z'], // forward an hour at 02:00
        ['America/Denver', '2026-11-01T00:00:00Z'], // back an hour at 02:00
        ['Europe/London', '2027-03-28T00:00:00Z'], // forward at 01:00 UTC
        ['Australia/Lord_Howe', '2026-10-03T12:00:00Z'], // forward half an hour
        ['Australia/Lord_Howe', '2027-04-03T12:00:00Z'], // back half an hour
        ['America/Santiago', '2026-09-06T00:00:00Z'], // forward at midnight
        ['Asia/Kathmandu', '2026-06-01T00:00:00Z'], // no changes, UTC+5:45
      ];
      const expressions = [
        '* * * * *',
        '*/7 * * * *',
        '30 2 * * *',
        '15,45 0-3 * * *',
        '0 0 * * *',
        '59 23 * * *',
        '0 9 * * 1-5',
        '5 4 1,15 * *',
        '0 */6 * 3,4,10,11 0',
      ];
      for (const [zone, around] of windows) {
        const from = Date.parse(around) - 2 * DAY;
        const to = Date.parse(around) + 2 * DAY;
        for (const expression of expressions) {
          expect({ zone, expression, runs: search(expression, zone, from, to) }).toEqual({
            zone,
            expression,
            runs: walk(expression, zone, from, to),
          });
        }
      }
    });

    it('finds a run that is years away, and gives up on one that never comes', () => {
      const from = new Date('2026-12-01T00:00:00Z');
      for (const zone of [undefined, 'America/Denver']) {
        const leapDay = new CronParser('0 0 29 2 *', zone).getNextRun(from).next;
        expect(leapDay.getTime()).toBeGreaterThan(Date.parse('2028-02-28T00:00:00Z'));
        expect(leapDay.getTime()).toBeLessThan(Date.parse('2028-03-01T12:00:00Z'));
        expect(() => new CronParser('0 0 31 2 *', zone).getNextRun(from)).toThrow(
          /Could not find next run time/
        );
      }
    });
  });
});
