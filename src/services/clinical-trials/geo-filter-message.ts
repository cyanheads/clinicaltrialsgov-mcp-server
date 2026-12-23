/**
 * @fileoverview The message every `geo_invalid` rejection leads with. The search
 * handler's local gate and the service's upstream-400 branch share it so the
 * wording cannot drift between the two paths. Kept in its own module so tests
 * that mock the service module still reach it.
 * @module services/clinical-trials/geo-filter-message
 */

/** A number as a caller may write it, its exponent captured when it has one. */
const NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?`;

/**
 * A `distance(lat,lon,radius)` value read loosely enough to name its fault: any
 * case, spacing, sign, exponent, and unit. Captures each number's exponent, the
 * radius with its minus sign, and the unit.
 */
const LOOSE_FORM = new RegExp(
  String.raw`^\s*distance\s*\(\s*[+\-\u2212]?${NUMBER}\s*,\s*[+\-\u2212]?${NUMBER}\s*,\s*(?:\+|([-\u2212]))?(${NUMBER})\s*([^\s\d,()][^,()]*)?\)\s*$`,
  'i',
);

/** Every spelling of miles and of kilometers the tools rewrite to `mi` or `km`, as pattern source. */
export const MILE_UNITS = 'mi|miles?';
export const KILOMETER_UNITS = 'km|kms|kilomet(?:er|re)s?';

/** The units `filter.geo` takes, in any of those spellings. */
const RADIUS_UNIT = new RegExp(String.raw`^(?:${MILE_UNITS}|${KILOMETER_UNITS})\.?$`, 'i');

/**
 * Say what is wrong with a `geoFilter` value, quoting it as written: the format,
 * then each fault the value is close enough to the format to show. A radius with
 * no unit is the only one read as meters, so only it is told so.
 */
export function geoFilterShapeMessage(geoFilter: string): string {
  const sentences = [
    `Invalid value for \`geoFilter\`: '${geoFilter}'. Format must be distance(lat,lon,radius) with a \`mi\` or \`km\` suffix on the radius and every number in plain decimal digits — e.g. "distance(47.6062,-122.3321,50mi)".`,
  ];
  const parts = LOOSE_FORM.exec(geoFilter);
  if (parts) {
    const [, latExponent, lonExponent, minus, radius, radiusExponent, unit] = parts;
    if (latExponent || lonExponent || radiusExponent) {
      sentences.push(
        'Exponent notation such as 1e3 or 1e-7 is rejected at any size: write the number out in digits, as in 1000mi.',
      );
    }
    if (minus) sentences.push(`The radius must be greater than 0 (got -${radius}).`);
    const givenUnit = unit?.trim();
    if (!givenUnit) {
      sentences.push(
        'A bare radius is rejected: it is read as meters, so it matches only sites geocoded to the center point.',
      );
    } else if (!RADIUS_UNIT.test(givenUnit)) {
      sentences.push(
        `The radius unit '${givenUnit}' is not accepted: give the radius in miles (mi) or kilometers (km).`,
      );
    }
  }
  return sentences.join(' ');
}
