import { describe, expect, it } from 'vitest';
import { formatDateTime, splitDateTime } from './labels';

describe('formatDateTime（日本時間で出す）', () => {
  it('タイムゾーンなしの値は UTC として読み、9 時間足して JST で出す', () => {
    expect(formatDateTime('2026-12-06T10:32:00.123000')).toBe('2026-12-06 19:32 JST');
  });

  it('空白区切りの値も読む', () => {
    expect(formatDateTime('2026-12-06 01:05:09')).toBe('2026-12-06 10:05 JST');
  });

  it('日付をまたぐ（UTC 15:00 は翌日の 0:00 JST）', () => {
    expect(formatDateTime('2026-12-06T15:00:00')).toBe('2026-12-07 00:00 JST');
    expect(formatDateTime('2026-12-06T14:59:59')).toBe('2026-12-06 23:59 JST');
  });

  it('月末・年末をまたぐ', () => {
    expect(formatDateTime('2026-02-28T20:00:00')).toBe('2026-03-01 05:00 JST');
    expect(formatDateTime('2026-12-31T23:30:00')).toBe('2027-01-01 08:30 JST');
  });

  it('Z や時差の付いた値も、数字を UTC として読む（Memory Service は時差を見ずに文字列で比べるので、それに合わせる）', () => {
    expect(formatDateTime('2026-12-06T10:32:00Z')).toBe('2026-12-06 19:32 JST');
    expect(formatDateTime('2026-12-06T10:32:00+09:00')).toBe('2026-12-06 19:32 JST');
    expect(formatDateTime('2026-12-06T10:32:00-05:00')).toBe('2026-12-06 19:32 JST');
  });

  it('0〜99 年も 1900 年代にしない', () => {
    expect(formatDateTime('0050-06-01T00:00:00')).toBe('0050-06-01 09:00 JST');
  });

  it('秒以下は切り捨てる（四捨五入しない）', () => {
    expect(formatDateTime('2026-12-06T10:32:59.999')).toBe('2026-12-06 19:32 JST');
  });

  it('空は — 、読めない値はそのまま', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
    expect(formatDateTime('')).toBe('—');
    expect(formatDateTime('きのう')).toBe('きのう');
    expect(formatDateTime('2026-13-45T99:99:00')).toBe('2026-13-45T99:99:00');
    expect(formatDateTime('2026-12-06T24:00:00')).toBe('2026-12-06T24:00:00');
    expect(formatDateTime('2026-12-06T10:60:00')).toBe('2026-12-06T10:60:00');
    expect(formatDateTime('2026-02-31T10:00:00')).toBe('2026-02-31T10:00:00');
  });
});

describe('splitDateTime（表で日付と時刻を 2 行に分ける）', () => {
  it('JST の日付と時刻に分ける', () => {
    expect(splitDateTime('2026-12-06T15:00:00')).toEqual({ date: '2026-12-07', time: '00:00 JST' });
  });

  it('読めなければ null', () => {
    expect(splitDateTime(null)).toBeNull();
    expect(splitDateTime('きのう')).toBeNull();
  });
});
