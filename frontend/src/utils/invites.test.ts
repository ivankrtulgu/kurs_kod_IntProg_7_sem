import { describe, expect, it } from 'vitest';

import {
  parseInviteeInput,
  tokenizeInviteeInput,
  validateInviteeInput,
} from './invites';

describe('tokenizeInviteeInput', () => {
  it('splits on spaces, commas and semicolons and drops blanks', () => {
    expect(tokenizeInviteeInput(' 12, alice ;  13 ')).toEqual(['12', 'alice', '13']);
  });

  it('strips a leading hash so "#12" means the same as "12"', () => {
    expect(tokenizeInviteeInput('#12')).toEqual(['12']);
  });
});

describe('parseInviteeInput', () => {
  it('treats only digits as ids and keeps names as names', () => {
    expect(parseInviteeInput('12 alice 13')).toEqual({
      user_ids: [12, 13],
      usernames: ['alice'],
    });
  });

  it('splits a mixed line into both fields at once', () => {
    expect(parseInviteeInput('alice 7 bob')).toEqual({
      user_ids: [7],
      usernames: ['alice', 'bob'],
    });
  });

  it('returns empty lists for an empty line', () => {
    expect(parseInviteeInput('   ')).toEqual({ user_ids: [], usernames: [] });
  });
});

describe('validateInviteeInput', () => {
  const MAX = 100;

  it('accepts an id, a name, a mix, and open links alone', () => {
    expect(validateInviteeInput('12', 0, MAX)).toBeNull();
    expect(validateInviteeInput('alice', 0, MAX)).toBeNull();
    expect(validateInviteeInput('12 alice 13', 0, MAX)).toBeNull();
    expect(validateInviteeInput('', 1, MAX)).toBeNull();
  });

  it('refuses a lobby nobody can join', () => {
    // Пустая строка без ссылок — лобби, в который не войдёт никто: барьер
    // состава не наберётся никогда, и закрыть такую сессию невозможно.
    expect(validateInviteeInput('', 0, MAX)).toMatch(/хотя бы одного/);
  });

  it('counts open links towards the same limit', () => {
    expect(validateInviteeInput('12', MAX, MAX)).toMatch(/Не больше/);
  });

  it('rejects a non-positive id', () => {
    expect(validateInviteeInput('0', 0, MAX)).toMatch(/положительное/);
  });

  it('repeats neither an id nor a name', () => {
    expect(validateInviteeInput('12 12', 0, MAX)).toMatch(/дважды/);
    expect(validateInviteeInput('alice alice', 0, MAX)).toMatch(/дважды/);
  });

  it('refuses a negative or fractional count of open links', () => {
    expect(validateInviteeInput('', -1, MAX)).toMatch(/целое число/);
    expect(validateInviteeInput('', 1.5, MAX)).toMatch(/целое число/);
  });
});