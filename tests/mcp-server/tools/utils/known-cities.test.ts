/**
 * @fileoverview Tests for what is known of cities: the names, the regions each has sites
 * in, and the cities with a state's name. `location-query.test.ts` proves the lists.
 * @module tests/mcp-server/tools/utils/known-cities
 */

import { describe, expect, it } from 'vitest';
import {
  cityNamesIn,
  cityOfOwnState,
  hasSitesIn,
  isKnownCity,
} from '@/mcp-server/tools/utils/known-cities.js';

describe('known cities (#274, #275)', () => {
  it.each(['Boston', 'saint louis', 'St. Louis', 'Montréal', 'Sao Paulo', 'Winston-Salem', 'NYC'])(
    'knows %s',
    (city) => {
      expect(isKnownCity(city)).toBe(true);
    },
  );

  it.each(['', 'Boston Heights', 'Indiana Pennsylvania', 'Texas', 'constructor'])(
    'does not know %j',
    (place) => {
      expect(isKnownCity(place)).toBe(false);
    },
  );

  it.each([
    ['Houston', 'TX'],
    ['paris', 'tx'],
    ['Paris', 'FR'],
    ['Berlin', 'DE'],
    ['New Delhi', 'IN'],
    ['Washington D.C.', 'D.C.'],
    ['San Juan', 'PR'],
    ['San Juan', 'Puerto Rico'],
    ['Houston', 'Texas'],
    ['Houston', 'United States'],
    ['Paris', 'U.S.A.'],
    ['Toronto', 'Ontario'],
    ['Toronto', 'Canada'],
    ['Perth', 'Western Australia'],
    ['Seattle', 'Washington'],
    ['Edinburgh', 'Scotland'],
    ['Istanbul', 'Türkiye'],
    ['Tbilisi', 'Georgia'],
    ['Seoul', 'South Korea'],
  ])('has sites of %s in %s', (city, code) => {
    expect(hasSitesIn(city, code)).toBe(true);
  });

  it.each([
    ['Houston', 'VA'],
    ['Palermo', 'PA'],
    ['Curitiba', 'PR'],
    ['Istanbul', ''],
    ['Nowhere', 'TX'],
    ['Denver', 'New York'],
    ['Boston', 'Texas'],
    ['Seoul', 'United States'],
    ['Lyon', 'USA'],
    ['Hamburg', 'Delaware'],
    ['Hamburg', 'United States'],
    ['Berlin', 'France'],
    ['Perth', 'United States'],
  ])('has none of %s in %j', (city, code) => {
    expect(hasSitesIn(city, code)).toBe(false);
  });

  it.each([
    ['New York', 'New York', 25],
    ['new york city', 'New York', 25],
    ['Québec', 'Quebec', 3],
    ['Washington', 'Pennsylvania', 1],
    ['Washington', 'Missouri', 1],
    ['Washington', 'Illinois', 1],
    ['Washington', 'North Carolina', 1],
    ['Delaware', 'Ohio', 1],
    ['Indiana', 'Pennsylvania', 1],
    ['Oregon', 'Ohio', 1],
    ['Oregon', 'Wisconsin', 1],
    ['Virginia', 'Minnesota', 1],
    ['Wyoming', 'Michigan', 1],
    ['Wyoming', 'Minnesota', 1],
  ])('files %s in %s under %i names', (city, state, count) => {
    expect(cityNamesIn(city, [state])).toHaveLength(count);
  });

  it.each([
    ['New York', 'New Jersey'],
    ['Washington', 'Washington'],
    ['Texas', 'Texas'],
  ])('knows no city %s in %s', (city, state) => {
    expect(cityNamesIn(city, [state])).toBeUndefined();
  });

  it.each([
    ['New York', 'United States', undefined, 'New York'],
    ['NYC', 'USA', 'NY', 'New York'],
    ['Quebec City', 'Canada', 'QC', 'Quebec'],
    ['New York', 'United States', 'Texas', undefined],
    ['New York', 'Canada', undefined, undefined],
    // In no state of its own name.
    ['Washington', 'United States', undefined, undefined],
    ['Boston', 'United States', undefined, undefined],
  ])('gives %s in %s with the state %s its own state: %s', (city, country, state, own) => {
    expect(cityOfOwnState(city, country, state)?.state).toBe(own);
  });
});
