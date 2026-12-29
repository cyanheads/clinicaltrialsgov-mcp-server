/**
 * @fileoverview Match patient demographics to candidate clinical trials.
 * The search applies age, location and a fuzzy condition match, plus any query
 * text and sex, recruitment or healthy-volunteer filters. It never checks the
 * patient against free-text criteria.
 * @module mcp-server/tools/definitions/find-eligible.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { unitAgeBoundsEnabled } from '@/config/server-config.js';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import { normalizeAreaNames } from '@/services/clinical-trials/field-search.js';
import {
  type CountParams,
  isStudyCount,
  type RawStudyShape,
  type StudyLocation,
} from '@/services/clinical-trials/types.js';
import { conditionMatchScore } from '../utils/condition-match.js';
import { expandCoteDIvoire, joinOperands, quoteSexAll } from '../utils/expression-syntax.js';
import {
  contactLine,
  countLabel,
  formatEchoValue,
  formatRemainingStudyFields,
  inlineText,
  oneLine,
  UNCAPPED_FIELDS,
} from '../utils/format-helpers.js';
import {
  capRadius,
  haversineMi,
  type LocationWithDistance,
  MAX_RADIUS,
  type NearPoint,
  nearGeoFilter,
  plainDecimal,
  radiusCapNotice,
  roundMi,
  sitesByDistance,
} from '../utils/geo-helpers.js';
import { cityOfOwnState } from '../utils/known-cities.js';
import { cityField } from '../utils/location-list.js';
import {
  foldedKey,
  foldedWords,
  registryCountry,
  registryState,
  resolvableCountry,
  type Territory,
  territoryIn,
  territoryOf,
} from '../utils/place-names.js';
import {
  blankValueMessage,
  firstBlankListParam,
  firstBlankParam,
  omitEmptyStrings,
  queryTermContent,
  quoteLocationLiteral,
  quoteLocationPart,
} from '../utils/query-helpers.js';
import {
  accentNotice,
  blankRangeSideRejection,
  conditionQueries,
  impossibleDateRejection,
  toIndexedText,
  underFilters,
} from '../utils/query-text.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';
import { unaccentLatin } from '../utils/text-fold.js';

/**
 * Appended to the shared blank_value message: this tool's query builder strips
 * `"` (#145), and invisible format characters carry no content.
 */
const QUOTES_ARE_NOT_CONTENT =
  'Double-quote (") characters are stripped before the query is built and do not count as content, nor do invisible format characters such as zero-width spaces, so a value of only these and whitespace is blank too.';

/** How the caveat on returned candidates ends. */
const REVIEW_EACH =
  'Review each with clinicaltrials_get_study_record (nctId) before treating it as a match.';

/**
 * The sentence for conditions whose unaccented spellings do not fit in the
 * search request (#244). `hasQuery` when query takes up room in it too.
 */
function spellingsLeftOut(hasQuery: boolean): string {
  return `ClinicalTrials.gov can match different studies for a name written with and without its accents, and only the spellings given were searched: with the unaccented ones added, the request would be longer than ClinicalTrials.gov accepts. Split conditions across several calls${hasQuery ? ' or shorten query' : ''} to search both.`;
}

/**
 * Most candidates one call fetches and returns. Every candidate's site list is
 * scored and bounded and every one renders in full, so the cap holds the
 * response down; `maxResults` above it is served at the cap and disclosed, with
 * the searchCriteria replay reaching the rest (#153).
 */
const MAX_RESULTS_PER_CALL = 50;

/**
 * Units `age` can be given in. Each is sent upstream as written (`7 months`):
 * ClinicalTrials.gov converts across units when it compares an age to a
 * registered bound (`6 Months`), so nothing is converted here.
 */
const AGE_UNITS = ['years', 'months', 'weeks', 'days'] as const;
type AgeUnit = (typeof AGE_UNITS)[number];

/** Days in each age unit, for judging an age in years. */
const DAYS_PER_AGE_UNIT: Record<AgeUnit, number> = {
  years: 365.25,
  months: 365.25 / 12,
  weeks: 7,
  days: 1,
};

/**
 * The largest `age` each unit accepts: 120 years as ClinicalTrials.gov reads
 * units, on a 7-day week, a 30-day month, and a 360-day year — 43,200 days, of
 * which 6,171 whole weeks fit. One past each reads past 120 years upstream.
 * Unlike {@link DAYS_PER_AGE_UNIT}, this follows upstream's scale, not the
 * calendar: it bounds what is sent, not how old the patient is.
 */
const MAX_AGE_IN_UNIT: Record<AgeUnit, number> = {
  years: 120,
  months: 1440,
  weeks: 6171,
  days: 43_200,
};

/**
 * The bound `age` had in every unit before {@link MAX_AGE_IN_UNIT}, and still
 * has under `CT_UNIT_AGE_BOUNDS=false`.
 */
const LEGACY_MAX_AGE = 120;

/**
 * Whether `age` takes {@link MAX_AGE_IN_UNIT} (`CT_UNIT_AGE_BOUNDS`, default
 * on). Read once, here: the input schema is built when this file loads, and
 * off advertises and enforces the 0–120 `age` in every unit unchanged.
 */
const UNIT_AGE_BOUNDS = unitAgeBoundsEnabled();

/** Calls whose `age` passed {@link LEGACY_MAX_AGE}: the per-unit bounds in use. */
const ageAboveLegacyMaxCalls = createCounter(
  'clinicaltrials.find_eligible.age_above_120',
  'clinicaltrials_find_eligible calls accepted with an age above 120 in months, weeks, or days under per-unit age bounds',
  '{calls}',
);

/**
 * Reads an `ageUnit` the way a caller writes it: case-insensitive, singular or
 * plural, surrounding whitespace ignored. A blank is an omitted unit. Anything
 * that is not a string passes through for the enum to reject.
 */
function normalizeAgeUnit(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const unit = value.trim().toLowerCase();
  if (unit === '') return undefined;
  return unit.endsWith('s') ? unit : `${unit}s`;
}

/**
 * An optional location part as ClinicalTrials.gov indexes it, or undefined when
 * it carries no content once `"`, invisible characters, and whitespace go.
 */
function optionalLocationPart(part: string | undefined): string | undefined {
  const text = part && toIndexedText(part);
  return text && queryTermContent(text) ? text : undefined;
}

interface UserLocation {
  city?: string | undefined;
  country: string;
  state?: string | undefined;
}

/**
 * The territory a location is in, which the registry files as a country of its own, and
 * at some sites under its country: Hong Kong, China. The state names it, the city where
 * no state is given, or the country itself, which `isCountry` says.
 */
function requestedTerritory({
  city,
  country,
  state,
}: UserLocation): (Territory & { isCountry: boolean }) | undefined {
  const holder = queryTermContent(country);
  const part = queryTermContent(state ?? city ?? '');
  const within = part ? territoryIn(part, holder) : undefined;
  if (within) return { ...within, isCountry: false };
  const territory = territoryOf(holder);
  return territory && { ...territory, isCountry: true };
}

/** The tests one study's sites are scored against. */
interface SiteMatchLocation {
  /** Whether city and state credit goes only to sites that pass `inCountry`. */
  gated: boolean;
  /** Whether a site is in the requested city; see `samePlaceAs`. */
  inCity: (site: StudyLocation) => boolean;
  /** Whether a site is in the requested country; see `countryGate`. */
  inCountry: (site: StudyLocation) => boolean;
  /** Whether a site is in the requested state (`samePlaceAs`) or territory (`territoryGate`). */
  inState: (site: StudyLocation) => boolean;
}

/** The distinct folded words of a place name; see `foldedWords`. */
export function placeWords(name: string): Set<string> {
  return new Set(foldedWords(name));
}

/**
 * A test for whether a place name is one of the requested place's: the same folded
 * words in the same order (`foldedWords`), so `Washington DC` matches the registry's
 * `Washington D.C.`, and `Bronx` its `The Bronx`. A sequence rather than a set, so
 * `Baden-Baden` is not `Baden`. A name that folds to no words never matches, so a
 * requested `-` cannot match a blank site field, and an absent request or site name
 * never matches. Memoized per distinct site spelling, since the sort scores every
 * site of every candidate repeatedly.
 */
function samePlaceAs(requested: readonly string[]): (name: string | undefined) => boolean {
  const key = (name: string) => foldedWords(name).join(' ').replace(/^the /, '');
  const wanted = new Set(requested.map(key).filter((name) => name !== ''));
  if (wanted.size === 0) return () => false;
  const seen = new Map<string, boolean>();
  return (name) => {
    if (name === undefined) return false;
    let hit = seen.get(name);
    if (hit === undefined) {
      hit = wanted.has(key(name));
      seen.set(name, hit);
    }
    return hit;
  };
}

/**
 * A test for whether a site's country carries every word of the requested
 * country, folded (`placeWords`) — `Korea` matches the registry's `South
 * Korea`, `México` its `Mexico`. Word containment rather than equality: the
 * registry's spelling of a country rarely matches what a patient types. The
 * handler passes a synonym's registry spelling (`registryCountry`), so `USA`
 * passes on `United States` (#172). A site that publishes no country fails.
 * Memoized per distinct site spelling, since one request scores every site of
 * every candidate — thousands — across a few countries.
 */
function countryGate(requested: string): (site: StudyLocation) => boolean {
  const wanted = placeWords(requested);
  const seen = new Map<string, boolean>();
  return ({ country }) => {
    if (country === undefined) return false;
    let hit = seen.get(country);
    if (hit === undefined) {
      const words = placeWords(country);
      hit = wanted.size <= words.size && [...wanted].every((w) => words.has(w));
      seen.set(country, hit);
    }
    return hit;
  };
}

/**
 * A test for whether a site is in a territory: filed under it as a country, or under
 * its country with one of the territory's `marks` in its city, state, or facility, as the
 * query asks. Memoized per distinct spelling, as `countryGate` is.
 */
function territoryGate({ country, marks, name }: Territory): (site: StudyLocation) => boolean {
  const isFiledAsCountry = countryGate(name);
  const isInHolder = countryGate(country);
  const names = marks.map((mark) => ` ${foldedKey(mark)} `);
  const seen = new Map<string, boolean>();
  const isNamedIn = (field: string | undefined) => {
    if (field === undefined) return false;
    let hit = seen.get(field);
    if (hit === undefined) {
      const text = ` ${foldedKey(field)} `;
      hit = names.some((marked) => text.includes(marked));
      seen.set(field, hit);
    }
    return hit;
  };
  return (site) =>
    isFiledAsCountry(site) ||
    (isInHolder(site) && [site.city, site.state, site.facility].some(isNamedIn));
}

/**
 * How closely a site's geography matches the user's stated location. City
 * dominates, then state, then country, so the score doubles as a match tier:
 * every site sharing the study's best score matched at the same level. The
 * country point goes to every site passing `user.inCountry`, so `Korea` earns
 * it on `South Korea` (#166).
 *
 * When `user.gated`, city and state points go only to sites that pass
 * `user.inCountry`. A study qualifies on its whole site list, so the city it
 * matched on can be a foreign namesake (London, UK for a London, Canada
 * request); scored on the name alone, that site would outrank every in-country
 * site and become the tier (#159).
 */
function locationGeoScore(loc: StudyLocation, user: SiteMatchLocation): number {
  const inCountry = user.inCountry(loc);
  let score = inCountry ? 1 : 0;
  if (inCountry || !user.gated) {
    if (user.inCity(loc)) score += 4;
    if (user.inState(loc)) score += 2;
  }
  return score;
}

/**
 * Whether a site can enroll a patient who is searching for a trial. Only
 * `RECRUITING` qualifies: `ENROLLING_BY_INVITATION` admits invited participants
 * only, `NOT_YET_RECRUITING` has not opened, and the remaining statuses
 * (`ACTIVE_NOT_RECRUITING`, `SUSPENDED`, `WITHDRAWN`, `TERMINATED`,
 * `COMPLETED`) are closed. Same definition the study-level `recruitingOnly`
 * filter applies upstream.
 */
function isRecruiting(loc: StudyLocation): boolean {
  return loc.status === 'RECRUITING';
}

/**
 * Score a study location against the user's stated location. Higher = better
 * match. Geography dominates; recruiting status breaks ties between
 * geographically-equivalent sites.
 */
function locationMatchScore(loc: StudyLocation, user: SiteMatchLocation): number {
  return locationGeoScore(loc, user) + (isRecruiting(loc) ? 0.5 : 0);
}

/** A site whose published coordinates can be measured from. */
type GeoLocated = StudyLocation & { geoPoint: { lat: number; lon: number } };

function hasGeoPoint(loc: StudyLocation): loc is GeoLocated {
  return loc.geoPoint != null;
}

/**
 * Pick the one recruiting site to admit when none of a candidate's shown sites
 * recruits (#114) or, under location.near, when none of them is in the
 * requested country while a site there recruits (#210); undefined when the
 * study registers no recruiting site. The home-country preference below makes
 * the second case always admit a site at home.
 *
 * Recruiting sites in the requested country (`inCountry`, the gate's word test,
 * so `Korea` keeps them in South Korea) are the candidates when there are any:
 * distance alone would send a patient who named their country across a border
 * (Seattle → Vancouver, BC) while a site at home recruits. Of those, the nearest
 * by great-circle distance to the closest of `origins`: the sites of the whole
 * matched tier, measured before the locationLimit cap, since the cap bounds
 * payload, not which sites the patient is near — or, under location.near, the
 * patient's point (#205). Ties keep match order. Candidates that publish no
 * coordinates cannot be measured and sit out, as in the other geo-aware tools.
 * With no origin or no measurable candidate, the first candidate in match order
 * is admitted and carries no distanceMi, so nothing downstream presents it as
 * the nearest.
 */
function admitRecruitingSite(
  sites: StudyLocation[],
  inCountry: (site: StudyLocation) => boolean,
  origins: { lat: number; lon: number }[],
): LocationWithDistance | undefined {
  const open = sites.filter(isRecruiting);
  const home = open.filter(inCountry);
  const candidates = home.length > 0 ? home : open;
  let nearest: { distanceMi: number; loc: GeoLocated } | undefined;
  if (origins.length > 0) {
    for (const loc of candidates.filter(hasGeoPoint)) {
      const distanceMi = Math.min(...origins.map((o) => haversineMi(o, loc.geoPoint)));
      if (!nearest || distanceMi < nearest.distanceMi) nearest = { distanceMi, loc };
    }
  }
  if (!nearest) return candidates[0];
  return { ...nearest.loc, distanceMi: roundMi(nearest.distanceMi) };
}

/** What a candidate's site list was bounded to, and how to retrieve the rest. */
interface LocationSummary {
  /** True when the list leaves out sites that matched the requested location, cut by the locationLimit cap. */
  locationsTruncated: boolean;
  /** Sites matching the requested location, before the cap. */
  matchedLocations: number;
  /**
   * Present when one recruiting site was added because no site the cap kept is
   * recruiting or, under location.near, none of them is in the requested country
   * while a site there recruits (#210) — the nearest by distance when
   * coordinates allow (it then carries distanceMi), otherwise the first in match
   * order.
   */
  nearestRecruitingSiteAdded?: true;
  /** Tool that returns the study's complete site list. */
  retrieveFullStudyWith: 'clinicaltrials_get_study_record';
  /** Every site the study registers upstream. */
  totalLocations: number;
}

/** A candidate's bounded site list, and its summary when the bound dropped sites. */
interface BoundSites {
  locations: LocationWithDistance[];
  summary?: LocationSummary;
}

/**
 * The capped sites plus any admitted recruiting site, with a summary only when
 * the result is genuinely smaller than the upstream list — reporting a bound
 * that dropped nothing would imply a filter ran where none did. `matchedShown`
 * counts the matched sites the list carries, the admitted one included when it
 * is one of them.
 */
function boundResult(
  total: number,
  matchedLocations: number,
  matchedShown: number,
  capped: LocationWithDistance[],
  admitted: LocationWithDistance | undefined,
): BoundSites {
  const locations = admitted ? [...capped, admitted] : capped;
  if (locations.length === total) return { locations };
  return {
    locations,
    summary: {
      totalLocations: total,
      matchedLocations,
      locationsTruncated: matchedLocations > matchedShown,
      ...(admitted ? { nearestRecruitingSiteAdded: true } : {}),
      retrieveFullStudyWith: 'clinicaltrials_get_study_record',
    },
  };
}

/**
 * Bound a candidate's site list to the sites that answer the caller's question.
 *
 * A location-constrained eligibility query qualifies a *study*, but the study
 * still carries every site it has ever registered — hundreds of them, dominating
 * both the payload and the answer with sites nowhere near the patient. Keep the
 * sites that matched at the narrowest level the caller's location reached (city,
 * else state, else country), then cap what survives.
 *
 * Geography alone decides the tier, so a tier can hold nothing but closed sites
 * while the study's one open site sits further out — a patient-matching answer
 * whose every shown site can enroll no one (#114). When that happens, admit one
 * recruiting site alongside the tier, the nearest one by distance when the sites
 * publish coordinates (#138), in the requested country when one recruits there.
 * Admitting one site keeps the local answer local;
 * widening to that site's whole tier would trade a city-precise answer for a
 * statewide dump and reinflate the payload this bound exists to hold down.
 */
function boundLocations(
  sortedLocations: StudyLocation[],
  user: SiteMatchLocation,
  limit: number,
): BoundSites {
  let best = 0;
  for (const loc of sortedLocations) best = Math.max(best, locationGeoScore(loc, user));
  // best === 0 keeps every site: a study can qualify upstream on a facility or
  // ZIP match with no city/state/country hit, and dropping all of its sites
  // would answer with a candidate that appears to have nowhere to enroll.
  const matched = sortedLocations.filter((loc) => locationGeoScore(loc, user) === best);
  const capped = matched.slice(0, limit);
  // The recruiting tie-break sorts any open matched site to the front of the
  // tier, so a cap showing no open site means the tier holds none: every
  // candidate sits below it. Nothing is admitted when best === 0 (the tier is
  // every site) or when the study registers no recruiting site at all — both
  // leave the tier answer exactly as it was.
  const admitted = capped.some(isRecruiting)
    ? undefined
    : admitRecruitingSite(
        sortedLocations,
        user.inCountry,
        matched.filter(hasGeoPoint).map((site) => site.geoPoint),
      );
  // An admitted site is never a matched one: no matched site recruits.
  return boundResult(sortedLocations.length, matched.length, capped.length, capped, admitted);
}

/**
 * `boundLocations` for location.near (#205): the sites that answer the
 * caller's question are those within the radius of the patient's point,
 * nearest first (`sitesByDistance`, the pass clinicaltrials_get_study_record's
 * nearLocation runs), capped at the limit. Upstream's filter.geo can admit a
 * study on a site this measurement puts just past the radius, so when none
 * measures inside, the nearest measured site stands in and the list is never
 * empty; a study whose sites publish no coordinates keeps them all, capped, as
 * an unmatched study does in `boundLocations`. Sites are in distance order, not
 * recruiting order, so a recruiting site within the radius can sit past the
 * cap; the admission rule is the same, measured from the point, and the site it
 * admits can be that one, shown again.
 *
 * The sites kept lie in range in any country, while ClinicalTrials.gov matches
 * location.country on any one site of the study, so every site kept can be
 * across a border while one at home recruits. That is the second admission
 * trigger (#210): no site kept passes `inCountry`, the test the home-country
 * preference uses, and a recruiting site that passes it exists. Both triggers
 * go through the one admitRecruitingSite call, home country first, so a
 * candidate meeting both gets the site either alone would pick, never two, and
 * never a site already kept. Without location.near the matched tier is in the
 * requested country whenever a site there is (`gatedMatch`), so
 * `boundLocations` needs no second trigger.
 */
function boundNearLocations(
  sites: StudyLocation[],
  near: NearPoint,
  inCountry: (site: StudyLocation) => boolean,
  limit: number,
): BoundSites {
  const { measured, withinRadius } = sitesByDistance(sites, near);
  const kept: LocationWithDistance[] =
    measured.length > 0 ? measured.slice(0, Math.max(withinRadius, 1)) : sites;
  const capped = kept.slice(0, limit);
  const admit =
    !capped.some(isRecruiting) ||
    (!capped.some(inCountry) && sites.some((site) => isRecruiting(site) && inCountry(site)));
  const admitted = admit ? admitRecruitingSite(sites, inCountry, [near]) : undefined;
  // The radius test sitesByDistance applies, on the exact distance.
  const admittedInRange =
    admitted?.geoPoint != null && haversineMi(near, admitted.geoPoint) <= near.radiusMi;
  const inRangeShown = Math.min(capped.length, withinRadius) + (admittedInRange ? 1 : 0);
  return boundResult(sites.length, withinRadius, inRangeShown, capped, admitted);
}

/**
 * One returned site as `content[]` text: its place, its own status (which can
 * differ from the study's, so a NOT_YET_RECRUITING site never reads as open,
 * #91), and the distance it was measured at — an added recruiting site's from
 * the nearest matched site (#138), or every site's from the patient under
 * location.near (#205). `distanceFrom` names that origin.
 */
function siteLine(loc: LocationWithDistance, distanceFrom: string): string {
  const place = inlineText(
    [loc.facility, loc.city, loc.state, loc.country].filter(Boolean).join(', '),
  );
  const status = loc.status ? ` [${loc.status}]` : '';
  const distance = loc.distanceMi != null ? ` (${loc.distanceMi} mi from ${distanceFrom})` : '';
  return `${place}${status}${distance}`;
}

/**
 * The `Sites:` line's clause on the added recruiting site, always the last of
 * the `listed` sites. Without location.near the matched tier sorts its
 * recruiting sites first, so a cap that shows none open leaves none of the
 * matched sites recruiting. Under location.near the cap keeps sites in distance
 * order, so a site in range past it can recruit and be the one added: the
 * clause names the sites listed before it, never the sites in range (#205). The
 * added site is the nearest recruiting one in the requested country, which a
 * nearer one across a border can beat on distance, so "nearest" carries its
 * country rule (admitRecruitingSite), and is claimed only when `measured`, the
 * added site carrying distanceMi (#138).
 *
 * Under location.near a site is also added when none of the sites listed is in
 * the requested country while a site there recruits (#210). The first trigger
 * fires only when no listed site recruits, so a recruiting site among
 * `listedBefore` means the second fired alone, and the clause names the
 * country. When both fire, the first trigger's clause stands; the site it
 * describes is the one at home either way.
 */
function addedSiteClause(
  underNear: boolean,
  measured: boolean,
  listedBefore: StudyLocation[],
): string {
  if (!underNear) {
    return measured
      ? '; none of them is recruiting, so the nearest recruiting site in the requested country is included, or the nearest anywhere when none recruits there'
      : '; none of them is recruiting, so one recruiting site from a wider area is included (picked by match order — coordinates to measure distance are missing)';
  }
  const noneListed = (what: string) =>
    listedBefore.length === 1
      ? `the first site listed is not ${what}`
      : `none of the first ${listedBefore.length} sites listed is ${what}`;
  if (listedBefore.some(isRecruiting)) {
    const before = noneListed('in the requested country');
    return measured
      ? `; ${before}, so the recruiting site there nearest the patient is added last`
      : `; ${before}, so one recruiting site there is added last (picked by match order — coordinates to measure distance are missing)`;
  }
  const before = noneListed('recruiting');
  return measured
    ? `; ${before}, so the recruiting site in the requested country nearest the patient is added last, or the nearest anywhere when none recruits there`
    : `; ${before}, so one recruiting site is added last (picked by match order — coordinates to measure distance are missing)`;
}

/** One count of the funnel, under every filter up to its own. */
interface FunnelStage {
  /** The `funnel` key its count is returned under. */
  key: 'conditionMatched' | 'locationMatched' | 'queryMatched' | 'statusMatched';
  /** What its studies match, as a notice says it: "298 studies match the condition". */
  matched: string;
  params: CountParams;
}

/** A stage whose count was obtained. */
type CountedStage = FunnelStage & { count: number };

/**
 * Count the funnel's stages in order, each once the one before it has answered,
 * and stop at the first that fails: a request sent after a failure would only
 * wait behind it (#176). The search has been answered by then, and every count
 * sends a subset of its parameters, so no failure here is the caller's to fix
 * and none takes the candidates with it; it is logged, and the stages from it on
 * are missing from the result (#237).
 *
 * @throws what the count rejected with, once the caller has cancelled.
 */
async function countStages(
  stages: FunnelStage[],
  count: (params: CountParams) => Promise<number>,
  ctx: Context,
): Promise<CountedStage[]> {
  const counted: CountedStage[] = [];
  for (const stage of stages) {
    try {
      counted.push({ ...stage, count: await count(stage.params) });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      ctx.log.warning('Funnel count failed, candidates returned without it', {
        missing: stages.slice(counted.length).map(({ key }) => key),
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }
  return counted;
}

/** The sentence that names the funnel counts a failed request left out, never an empty list. */
function missingCountsSentence(missing: string[]): string {
  const names = new Intl.ListFormat('en').format(missing);
  return `The funnel ${missing.length === 1 ? `count ${names} is` : `counts ${names} are`} missing: a count request failed after the search was answered.`;
}

/** Dot-notation prefixes already rendered by the eligible formatter. */
const ELIGIBLE_RENDERED = new Set([
  'protocolSection.identificationModule',
  'protocolSection.statusModule.overallStatus',
  'protocolSection.designModule',
  'protocolSection.sponsorCollaboratorsModule.leadSponsor',
  'protocolSection.conditionsModule',
  'protocolSection.armsInterventionsModule',
  'protocolSection.descriptionModule.briefSummary',
  'protocolSection.eligibilityModule',
  'protocolSection.contactsLocationsModule',
  // Rendered by the Sites line, not the field dump — otherwise it reads as a
  // stray upstream field rather than the bound the handler applied.
  'locationSummary',
]);

/**
 * Fields requested for eligibility evaluation; sent as `fixedFields`, unchecked
 * against the metadata. Contacts are requested as their two groups, never leaf
 * by leaf: each group returns every key a contact registers (name, role, phone,
 * phoneExt, email), and a long conditions list puts the request beside
 * ClinicalTrials.gov's 8,177-byte limit, which the leaf names of a site's
 * contacts (141 bytes) would push past, failing as `request_too_long` (#202).
 */
const ELIGIBLE_FIELDS = [
  'NCTId',
  'BriefTitle',
  'BriefSummary',
  'OverallStatus',
  'Phase',
  'LeadSponsorName',
  'EnrollmentCount',
  'Condition',
  'InterventionName',
  'MinimumAge',
  'MaximumAge',
  'Sex',
  'HealthyVolunteers',
  'LocationFacility',
  'LocationCity',
  'LocationState',
  'LocationCountry',
  'LocationStatus',
  'LocationGeoPoint',
  'LocationContact',
  'CentralContact',
];

export const findEligible = tool('clinicaltrials_find_eligible', {
  description:
    "Find candidate clinical trials for a patient profile. Provide age, sex, conditions, and location to get studies with their demographic limits, contact information, and recruiting locations. Add query to require a biomarker or treatment beside the condition, such as KRAS G12C with non-small cell lung cancer. The search matches age, location, ClinicalTrials.gov's fuzzy condition query, and query when given. It filters by sex unless sex is ALL, by recruitment status when recruitingOnly is true, and by acceptance of healthy volunteers when healthyVolunteer is true. Free-text inclusion/exclusion criteria are not checked against the patient, and a candidate can exclude the requested condition, or name what query asks for in order to exclude it, so review each one's criteria with clinicaltrials_get_study_record before treating it as a match. Results are re-ranked so studies whose own condition matches a requested condition surface above tangential matches from ClinicalTrials.gov's fuzzy condition search. Each candidate returns only the sites matching the requested location (capped by locationLimit), not the study's full registered site list — a large trial can register hundreds of sites worldwide. Give location.near (the patient's lat, lon, and a radiusMi) in place of city and state to match by travel distance: candidates then return their sites within the radius, nearest first, each with distanceMi from the patient. When none of a candidate's matched sites is recruiting, one recruiting site is added so an enrollable site is never hidden behind a closer closed one: the one nearest the matched sites (under location.near, the patient) by their published coordinates, in the requested country whenever a site there recruits, carrying distanceMi, or the first in match order when coordinates are missing. Under location.near that one site is also added when none of a candidate's listed sites is in location.country and one of its sites there recruits, so a recruiting site in the patient's country is never hidden behind sites across a border. Fetch a study's complete record with clinicaltrials_get_study_record.",
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A conditions entry or location.country was supplied blank — empty, whitespace-only, or made only of `"` characters, invisible format characters such as zero-width spaces, and whitespace, since `"` is stripped before the query is built — or conditions was an empty list. Also when query was supplied as only whitespace or invisible format characters; an empty string there is read as query omitted.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'location_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'location.near was given together with a location.city or location.state that has content.',
      recovery:
        'Drop location.city and location.state and keep location.near with location.country to match sites by distance from the patient, or drop location.near to match by city and state.',
    },
    {
      reason: 'field_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A conditions entry or query carries an AREA[] expression naming a field ClinicalTrials.gov does not recognize or cannot search by value, or putting a valid field where upstream refuses it: a study-level field or a DISTANCE[] or RANGE[] term inside SEARCH[Location](…), RANGE[] on a field that is not a date, number, or age, or DISTANCE[] on any field but LocationGeoPoint.',
      recovery: RECOVERY_HINTS.field_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'enum_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A conditions entry or query carries an AREA[] expression with a value ClinicalTrials.gov does not accept for that enum field, such as AREA[Phase]PHASE9.',
      recovery: RECOVERY_HINTS.enum_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'query_parse_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A conditions entry or query uses syntax the upstream Essie parser rejects — such as `(asthma)OR`, whose OR has no second term, or, in query, a `[` that is not the argument of an operator such as AREA[…], an unmatched `(`, or an unterminated quote — or carries a DISTANCE[] operand it cannot read: a latitude or longitude that is not a number or is out of range, a radius under 1, past 500 mi or 805 km, or with no mi or km unit, or no radius at all — or a RANGE[] with a blank side (such as RANGE[2015-01-01,] instead of MIN/MAX) or a bound that is not a date on the calendar, such as 2024-13-01 — or an age with no unit or an unrecognized unit (such as 0 or 18 yrs instead of 0 years or 18 years), or a date format ClinicalTrials.gov cannot read (such as 20150101 instead of yyyy-MM-dd). It is also the reason when ClinicalTrials.gov names no cause: it only repeats the conditions or query as sent, with no SEARCH[Location](…) in it, or answers a bare “Search error”.',
      recovery: RECOVERY_HINTS.query_parse_error,
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The conditions list, query, or location makes the request URL longer than ClinicalTrials.gov accepts — several hundred conditions in one call, or a query of several thousand characters.',
      recovery: RECOVERY_HINTS.request_too_long,
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 429, and no other could follow: the retries were spent, the call’s time budget ran out, or this server’s own request queue had no place in time.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'This server’s own request queue had no place within the call’s time budget for the search, or for the field-name read that an AREA[] expression in query makes before it, so that request was not sent.',
      recovery: RECOVERY_HINTS.request_queue_full,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov did not answer within the call’s time budget, which covers every request, retry, and wait the call makes, or too little of that budget was left to send the next request. Once the search is answered, a funnel count the budget has no room for is left out of funnel instead.',
      recovery: RECOVERY_HINTS.retry_deadline_exceeded,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 504 (gateway timeout) or 408 (request timeout), or sent no answer to it within the per-attempt timeout, and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget.',
      recovery: RECOVERY_HINTS.upstream_timeout,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The eligibility search returned no valid totalCount, or the last attempt failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape) — and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget. Also when ClinicalTrials.gov answered with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
      recovery: RECOVERY_HINTS.upstream_unavailable,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'ClinicalTrials.gov refused the request with a status its API does not use for a bad query — HTTP 501, a 3xx, or a 4xx such as 401, 403, or 410 — or answered with an HTML error page in place of its own 404.',
      recovery: RECOVERY_HINTS.upstream_rejected,
      retryable: false,
      thrownBy: 'service',
    },
  ],

  // The result count's generic name, as on clinicaltrials_search_studies; max_results already folds onto maxResults.
  inputAliases: { limit: 'maxResults' },

  input: z
    .object({
      age: UNIT_AGE_BOUNDS
        ? z
            .number()
            .int()
            .min(0)
            .describe(
              `Patient age as a whole number in ageUnit (years unless ageUnit says otherwise), at most 120 years: ${MAX_AGE_IN_UNIT.years} years, ${MAX_AGE_IN_UNIT.months} months, ${MAX_AGE_IN_UNIT.weeks} weeks, or ${MAX_AGE_IN_UNIT.days} days.`,
            )
        : z
            .number()
            .int()
            .min(0)
            .max(LEGACY_MAX_AGE)
            .describe(
              'Patient age as a whole number in ageUnit (years unless ageUnit says otherwise).',
            ),
      ageUnit: z
        .preprocess(normalizeAgeUnit, z.enum(AGE_UNITS).optional())
        .describe(
          'Unit age is given in: years (default), months, weeks, or days; case and singular forms are accepted. Use a smaller unit for an infant or young child whose eligibility window is narrower than a year — age 7 with ageUnit "months" matches a study registered for 6 Months to 8 Months, which no whole number of years reaches. ClinicalTrials.gov compares ages across units on a 7-day week, a 30-day month, and a 360-day year, so a day or week count taken from a birth date reads about 5 days older per year of age than the calendar age; give an older child or adult in months or years.',
        ),
      sex: z
        .enum(['FEMALE', 'MALE', 'ALL'])
        .describe(
          "Patient's biological sex. Use 'ALL' to include studies regardless of sex restrictions.",
        ),
      conditions: z
        .array(z.string())
        .describe(
          'Medical conditions or diagnoses, e.g. ["Type 2 Diabetes", "Hypertension"]. Entries are combined with OR, so a biomarker or treatment to require beside a diagnosis goes in query. A name with accents is also searched without them (Sjögren as Sjogren), since ClinicalTrials.gov can match different studies for each. Double quotes are stripped. An entry is then quoted as a phrase, with backslashes doubled, when it contains whitespace, ends in a backslash, or would be misread as query syntax: unmatched unescaped parentheses or square brackets, a `( )` group holding no letter or digit (HER2(+)), a `[` that follows no operator name such as AREA (HER2[2+]), or nothing but an uppercase operator word, with or without parentheses or commas around it (ALL, AND, OR, NOT, MISSING, TILT, AREA, SEARCH, RANGE, DISTANCE, EXPANSION, EXPAND, COVERAGE, COVER). Other entries retain their punctuation and query syntax, so AREA[Condition]melanoma is searched as an expression, except that one of these operator words standing alone as an operand is quoted in place, so ALL(relapsed) is sent as "ALL"(relapsed), and a comma between two groups is sent as AND, so (asthma),(COPD) is sent as (asthma) AND (COPD); AND, OR, NOT, and MISSING as an AREA[…] value stay bare. An entry with no whitespace and matched delimiters that holds an operator such as AREA[…], or joins groups with AND, OR, or NOT, stays an expression whatever its parts: (asthma)OR(HER2(+)) is not quoted, and an accented word in it is searched only as written. NCT IDs with nothing beside them are sent in parentheses: bare, ClinicalTrials.gov would look them up and ignore every other filter. Returned studies are re-ranked so those whose own condition list names a requested condition rank above tangential matches the upstream fuzzy search pulls in via the MeSH umbrella.',
        ),
      query: z
        .string()
        .optional()
        .describe(
          'Text a study must match as well as a condition, such as a biomarker or treatment: "KRAS G12C" with the condition non-small cell lung cancer. It is combined with conditions by AND. ClinicalTrials.gov matches it in a study\'s titles, summary, conditions, keywords, interventions, and outcomes, and in its sponsor, site, and design fields, but not in its eligibility criteria. It is not an eligibility check: a study can name a biomarker in order to exclude it. AREA[EligibilityCriteria](KRAS G12C) searches the criteria. The syntax is that of query on clinicaltrials_search_studies, and double quotes are kept: terms separated by spaces or `,` must all match, themselves or as a synonym of the concept they name together; uppercase AND, OR, and NOT combine terms, AND binding before OR, and `( )` group them; `[ ]` hold only the argument of an uppercase operator, as in AREA[FieldName]value or AREA[FieldName]RANGE[min, max], and a bracket anywhere else fails unless quoted, as in "HER2[2+]". An AREA[] field name off only by case is corrected, dates in RANGE[] are written yyyy-MM-dd, and NCT IDs with nothing beside them are sent in parentheses, so the other filters still apply.',
        ),
      location: z
        .object({
          country: z
            .string()
            .describe(
              'Country name, e.g. "United States". Common synonyms rank sites as the registry spelling does: USA and US as United States, UK and England as United Kingdom, Czech Republic as Czechia, Republic of Korea as South Korea, and PR, GU, VI, AS, and MP as the US territories, which the registry files as countries. A territory (Hong Kong, Réunion) also matches sites filed under the country it belongs to that name it. A spelling ClinicalTrials.gov matches no study under is sent as one it resolves: UAE as United Arab Emirates, U.S. as US, and the United States without its article.',
            ),
          state: z
            .string()
            .optional()
            .describe(
              'State or province, compared with the state the site files. A US state or DC abbreviation (WA, DC) is compared as its full name when the country is the United States or a synonym for it. With city also given, a site that files no state still matches; without city, only sites filing this state match. A territory of the country (Puerto Rico, Hong Kong) matches sites filed under it as a country, and sites filed under the country that name it.',
            ),
          city: z.string().optional().describe('City name.'),
          near: z
            .object({
              lat: z.number().min(-90).max(90).describe('Latitude in decimal degrees.'),
              lon: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
              radiusMi: z
                .number()
                .min(1)
                .default(50)
                .describe(
                  'Radius in miles around the point, at least 1; decimals are allowed. Default 50; there is no maximum, but no two points on Earth lie more than 12,451 mi apart, so a larger radius is sent as 12451, which reaches the same sites, and the notice says so.',
                ),
            })
            .strict()
            .optional()
            .describe(
              "The patient's coordinates and how far they can travel, as `{ lat, lon, radiusMi }`. A study qualifies when one of its sites lies within radiusMi of the point, and each candidate returns its sites within the radius, nearest first, each carrying distanceMi from the point. Replaces city and state: giving either with near fails as location_conflict. Country stays required and is still sent, but ClinicalTrials.gov matches it on any one of the study's sites, separately from the radius, so a candidate's sites within the radius can all lie in another country; each site carries its own country, and when none of the sites listed is in location.country while one of the study's sites there recruits, one recruiting site there is added — the nearest the point, with its distanceMi, when coordinates allow. Nothing here geocodes, so look the coordinates up first. Distances use the registry's site coordinates, typically a city centroid, and a site that publishes none is never within the radius.",
            ),
        })
        .strict()
        .describe(
          "Patient location as `{ country (required), state?, city?, near? }`. Country is required; state and city narrow the match, or near replaces them with a radius around the patient. Every part given but near must hold for the same study site: country and state are compared with the site's filed country and state, while city is matched against the site's whole location text, so a site filed under a borough or neighbouring town that names the city still counts. New York and Quebec City, which every site in their state names, are matched in the city field instead, sites filed under a borough or neighborhood included. near's radius is matched on its own, so a study can qualify on a site in the country and a different site within the radius.",
        ),
      healthyVolunteer: z
        .boolean()
        .default(false)
        .describe(
          'Whether the patient is a healthy volunteer. When true, only studies accepting healthy volunteers are queried.',
        ),
      recruitingOnly: z
        .boolean()
        .default(true)
        .describe('Only include actively recruiting studies.'),
      maxResults: z
        .number()
        .int()
        .min(1)
        .default(10)
        .describe(
          `Maximum candidates to return. Default 10; a larger value returns at most ${MAX_RESULTS_PER_CALL} and says so in truncated/shown/cap when more studies match, and the searchCriteria replay through clinicaltrials_search_studies pages the rest.`,
        ),
      locationLimit: z
        .number()
        .int()
        .min(1)
        .default(10)
        .describe(
          "Cap on the sites returned per candidate. Each candidate keeps only the sites matching the requested location at the narrowest level that matched (city, else state, else country), capped at this many; the rest of the study's registered sites are omitted. Under location.near the matched sites are those within radiusMi in any country, nearest first, or the nearest measured site when none measures inside. The cap governs those matched sites — when none of the sites it keeps is recruiting, or under location.near none of them is in location.country while a site there recruits, one recruiting site is added on top of it (the nearest to any matched site, measured before this cap, when coordinates allow — under location.near, the nearest to the point, which can be a site within the radius that the cap cut — in the requested country whenever a site there recruits), so a candidate can carry one site more than this. Raise it to see more nearby sites — there is no upper bound, and a limit past the matched sites returns all of them — or fetch the complete site list with clinicaltrials_get_study_record. Each candidate reports totalLocations / matchedLocations / locationsTruncated / nearestRecruitingSiteAdded in locationSummary only when the bound actually dropped sites.",
        ),
    })
    /**
     * The per-unit age bound, at the root because it reads ageUnit. It runs
     * whenever the arguments are an object and age and ageUnit parsed without
     * an aborting issue, as a bound on the age field itself would, so an error
     * in another field does not hide it. Its issue carries the keys of the
     * field bound's issue, in that order, so 121 years is refused byte for byte
     * as before. Off, the age field's own max(120) is the bound, and an issue
     * here would repeat it.
     */
    .superRefine(
      ({ age, ageUnit = 'years' }, ctx) => {
        const maximum = MAX_AGE_IN_UNIT[ageUnit];
        if (age > maximum)
          ctx.addIssue({
            origin: 'number',
            code: 'too_big',
            maximum,
            input: age,
            inclusive: true,
            path: ['age'],
          });
      },
      {
        when: ({ issues }) =>
          UNIT_AGE_BOUNDS &&
          !issues.some(
            ({ continue: continues, path = [] }) =>
              continues !== true &&
              (path.length === 0 || path[0] === 'age' || path[0] === 'ageUnit'),
          ),
      },
    ),

  output: z.object({
    studies: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        "Candidate studies with their demographic limits (age, sex, healthy volunteers), contacts, and location fields — matched on age, location, the fuzzy condition search, query when given, and any active sex, recruitment or healthy-volunteer filters. Free-text inclusion/exclusion criteria are not checked against the patient and are not in these records, so review each candidate with clinicaltrials_get_study_record. Each candidate's protocolSection.contactsLocationsModule.locations is BOUNDED to the sites matching the requested location (capped at locationLimit) plus, when none of the sites kept is recruiting (under location.near, also when none of them is in location.country while a site there recruits), one added recruiting site — not the study's full registered site list. Each returned site keeps every contact it registers in contacts[] (name, role, phone, phoneExt, email — the keys the registry has); a site with no contacts has no contacts key. The added site is the one nearest any matched site by published coordinates, taken from the requested country whenever a site there recruits, and carries distanceMi (miles to that nearest matched site); when the matched or recruiting sites publish no coordinates it is the first in match order and carries no distanceMi. Under location.near, the returned sites are those within radiusMi of the point in any country (location.country is matched on some site of the study, not necessarily these), nearest first, each carrying distanceMi, miles from the point; when none measures inside the radius the nearest measured site stands alone, past it, and when no site publishes coordinates the sites are kept, capped, with no distanceMi. The added recruiting site is then the one nearest the point, taken from the requested country whenever a site there recruits, its distanceMi from the point, so it can lie past the radius, or within it when the cap cut it, and locationSummary.matchedLocations counts the sites within the radius, in any country, so it can be 0. A candidate whose sites were bounded also carries a top-level locationSummary object — { totalLocations, matchedLocations, locationsTruncated, nearestRecruitingSiteAdded?, retrieveFullStudyWith } — absent when nothing was dropped; nearestRecruitingSiteAdded is present only when that extra site was added (the key keeps its name in the match-order fallback). Fetch a study's complete record and site list with clinicaltrials_get_study_record.",
      ),
    totalCount: z.number().optional().describe('Total matching studies from the API.'),
    near: z
      .object({
        lat: z.number().describe('Latitude in decimal degrees.'),
        lon: z.number().describe('Longitude in decimal degrees.'),
        radiusMi: z.number().describe('Radius in miles.'),
      })
      .optional()
      .describe(
        "Echo of location.near, present only when it was given: each candidate's sites were bounded to radiusMi of this point, apart from the fallbacks and the added recruiting site studies describes, and every site's distanceMi is miles from it. radiusMi is the radius sent: 12451 when the one requested was past it, which the notice names.",
      ),
  }),

  // Agent-facing context — search echo, funnel diagnostics, and no-match guidance.
  enrichment: {
    searchCriteria: z
      .object({
        conditions: z.array(z.string()).describe('Conditions searched.'),
        location: z
          .string()
          .describe(
            'The exact locationQuery string sent: the parts AND-joined inside SEARCH[Location](…) so every part must match the same site. The city is a search term, quoted unless it is a single run of letters and digits other than an uppercase operator word (Toronto stays bare; "Winston-Salem", "L\'Aquila", and "ALL" are quoted), except that New York and Quebec City are AREA[LocationCity](…) with the boroughs and neighborhoods their sites are filed under; the state is AREA[LocationState]"…", ORed with AREA[LocationState]MISSING when a city is given, and those two bring their own when none is; the country is AREA[LocationCountry]"…", ORed with the same spelling without diacritics when it carries any (México also tries Mexico), and a country given under a name that matches no study is written as one that does (UAE as United Arab Emirates). A territory takes the place of the state that names it, as AREA[LocationCountry] with its own name, ORed with the country it belongs to beside its name, or a town only it has, as text. Any embedded double quote is stripped and any backslash in a quoted value doubled. Pass as locationQuery to clinicaltrials_search_studies to reproduce the location filter beyond the maxResults cap.',
          ),
        age: z.number().describe('Patient age, in ageUnit when present, else in years.'),
        ageUnit: z
          .enum(AGE_UNITS)
          .optional()
          .describe(
            'The unit age was given in. Present only for months, weeks, or days; absent means years.',
          ),
        sex: z.string().describe('Patient sex.'),
        conditionQuery: z
          .string()
          .optional()
          .describe(
            'The exact conditionQuery string sent (OR-joined, with the quoting, unaccented spellings, and parentheses described for conditions). Pass as conditionQuery to clinicaltrials_search_studies to reproduce the full match set beyond the maxResults cap.',
          ),
        query: z
          .string()
          .optional()
          .describe(
            'The exact query string sent, with the AREA[] corrections and parentheses described for query. Pass as query to clinicaltrials_search_studies, beside conditionQuery. Absent without query.',
          ),
        statusFilter: z
          .array(z.string())
          .optional()
          .describe(
            'The status filter applied (["RECRUITING"] when recruitingOnly). Pass as statusFilter to clinicaltrials_search_studies. Absent when recruitingOnly is false.',
          ),
        advancedFilter: z
          .string()
          .optional()
          .describe(
            'The exact AREA[] advancedFilter (age range, plus sex/healthy-volunteer when constrained) sent upstream. Pass as advancedFilter to clinicaltrials_search_studies to reproduce the demographic constraints.',
          ),
        geoFilter: z
          .string()
          .optional()
          .describe(
            'The exact geoFilter value sent for location.near, distance(lat,lon,radiusMi) with an mi suffix, numbers in plain decimal. Pass as geoFilter to clinicaltrials_search_studies, beside locationQuery, to reproduce the radius. Absent without location.near.',
          ),
      })
      .describe(
        'Normalized search criteria applied to this eligibility query, including the exact upstream query strings needed to reproduce the full match set via clinicaltrials_search_studies (replay with includeUnknownEnrollment=true, which find_eligible always sets).',
      ),
    funnel: z
      .object({
        conditionMatched: z
          .number()
          .optional()
          .describe('Studies matching the condition query alone (broadest stage).'),
        queryMatched: z
          .number()
          .optional()
          .describe('Studies matching condition + query, anywhere. Absent without query.'),
        locationMatched: z
          .number()
          .optional()
          .describe(
            'Studies matching condition + location, and query when given, the location.near radius included — diagnoses geographic narrowing.',
          ),
        statusMatched: z
          .number()
          .optional()
          .describe(
            'Studies matching condition, query when given, location including any radius, and recruitment status. Absent when recruitingOnly is false.',
          ),
        healthyVolunteer: z
          .literal(true)
          .optional()
          .describe('Present when the final stage also requires acceptance of healthy volunteers.'),
        demographicsMatched: z
          .number()
          .describe(
            'Studies matching all filters, including age, sex and any healthy-volunteer requirement. Equal to totalCount.',
          ),
      })
      .describe(
        'Cumulative study counts after condition, query (when given), location, recruitment status (when filtered) and demographic criteria. When a count request fails after the search was answered, its count and every later one but demographicsMatched are absent, never 0, and the notice names them.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        "When no studies matched, recovery guidance that identifies which filter stage collapsed and suggests how to broaden. When studies are returned, one caveat for the whole response names the filters applied and explains that inclusion/exclusion criteria were not checked. When maxResults was above the tool's per-call cap and more studies match, a sentence follows stating the requested, served, and total counts and pointing at the searchCriteria replay. When a count request failed after the search was answered, a sentence names the funnel counts missing, and, if no studies matched and no count obtained is 0, says to repeat the call, since the collapsed stage is unknown. When only one spelling of an accented word was searched — it is in query or in a condition written as query syntax, or the unaccented spellings did not fit in the request — a sentence says so. When location.near.radiusMi was past 12,451 mi, a closing sentence names it as requested and says it was sent as 12451.",
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        "True when maxResults was above the tool's per-call cap and more studies match than were returned. Absent otherwise.",
      ),
    shown: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Candidates returned when truncated is true.'),
    cap: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "The tool's per-call cap, served in place of the requested maxResults when truncated is true.",
      ),
  },

  enrichmentTrailer: {
    searchCriteria: {
      render: (sc) => {
        const lines = [
          `**Search:** conditions=${formatEchoValue(sc.conditions)} | location=${formatEchoValue(sc.location)} | age=${sc.age}${sc.ageUnit ? ` ${formatEchoValue(sc.ageUnit)}` : ''} | sex=${formatEchoValue(sc.sex)}`,
        ];
        // Echo the exact upstream query strings so a content[]-only caller can
        // reproduce the full match set (find_eligible returns only maxResults) by
        // replaying them through clinicaltrials_search_studies. Every sub-field's
        // VALUE must render here or it reaches structuredContent but not content[],
        // and each renders through formatEchoValue so it reads back as sent (#177).
        const repro: string[] = [];
        if (sc.conditionQuery) repro.push(`conditionQuery=${formatEchoValue(sc.conditionQuery)}`);
        if (sc.query) repro.push(`query=${formatEchoValue(sc.query)}`);
        // location IS an applied upstream filter (queryLocn) — without it in the
        // repro set a caller replays a broader, all-locations query (#91-C).
        if (sc.location) repro.push(`locationQuery=${formatEchoValue(sc.location)}`);
        if (sc.statusFilter?.length) repro.push(`statusFilter=${formatEchoValue(sc.statusFilter)}`);
        if (sc.advancedFilter) repro.push(`advancedFilter=${formatEchoValue(sc.advancedFilter)}`);
        // The location.near radius, an applied upstream filter like location (#205).
        if (sc.geoFilter) repro.push(`geoFilter=${formatEchoValue(sc.geoFilter)}`);
        if (repro.length) {
          // find_eligible always queries with includeUnknownEnrollment=true (eligibility
          // ignores enrollment-count quality); search_studies defaults it false and drops
          // the unknown-enrollment sentinel, so a faithful replay must set it too (#91-C).
          repro.push('includeUnknownEnrollment=true');
          lines.push(`**Reproduce via clinicaltrials_search_studies:** ${repro.join(' | ')}`);
        }
        return lines.join('\n');
      },
    },
    funnel: {
      render: (f) => {
        // Condition and location are always counted, so a missing one is said to
        // be. The query and status steps are optional, and only their counts show
        // here whether they were asked for, so when one of those is missing the
        // notice below names it instead.
        const steps = [
          f.conditionMatched === undefined
            ? 'condition not counted'
            : `${f.conditionMatched} condition`,
          ...(f.queryMatched === undefined ? [] : [`${f.queryMatched} + query`]),
          f.locationMatched === undefined
            ? 'location not counted'
            : `${f.locationMatched} + location`,
          ...(f.statusMatched === undefined ? [] : [`${f.statusMatched} + status`]),
          `${f.demographicsMatched} + age/sex${f.healthyVolunteer ? '/healthy volunteer' : ''}`,
        ];
        return `**Funnel:** ${steps.join(' → ')}`;
      },
    },
    // A notice renders as authored Markdown, and the no-match notice quotes the
    // caller's conditions, so the whole notice is escaped here and quoted line
    // by line. Escaping in the handler would put the escapes in
    // structuredContent too (#177).
    notice: {
      render: (notice: string) =>
        escapeMarkdownInline(notice)
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
    },
  },

  async handler(rawInput, ctx) {
    // query is the one optional text at the top level; an exact '' in it is a
    // form field left empty, read as omitted.
    const input = omitEmptyStrings(rawInput);
    // A blank condition or country is dropped before the upstream query is
    // built, so the call would answer with trials unrelated to anything the
    // caller asked for. Reject in the handler — a schema-only rejection
    // surfaces as a bare -32602 with no reason and no recovery hint. Blankness
    // is judged on what quoteQueryTerm and quoteLocationPart emit: a value of
    // only `"` and whitespace reaches upstream as no operand or a bare `" "`
    // phrase (#145).
    //
    // Every free-text value is read as ClinicalTrials.gov indexes it from here
    // on, so the checks, the query, the site and condition matching, and the
    // echo all see the text that is sent (#243).
    const conditions = input.conditions.map(toIndexedText);
    const country = toIndexedText(input.location.country);
    const givenText = input.query && toIndexedText(input.query);
    const blankParam =
      firstBlankListParam({ conditions: conditions.map(queryTermContent) }) ??
      firstBlankParam({ 'location.country': queryTermContent(country) });
    if (blankParam) {
      throw ctx.fail('blank_value', `${blankValueMessage(blankParam)} ${QUOTES_ARE_NOT_CONTENT}`, {
        param: blankParam,
      });
    }
    // query is sent as written, its double quotes included, so only whitespace
    // and invisible characters, gone by now, leave it blank.
    if (firstBlankParam({ query: givenText })) {
      throw ctx.fail('blank_value', blankValueMessage('query'), { param: 'query' });
    }

    // An optional city or state with no content is unset, as an empty string
    // already was — never forwarded as `" "` or an empty AND operand (#145). A
    // country upstream matches no study under (UAE, the United States, U.S.) is
    // read as the name it does resolve, here so the query, the ranking, and the
    // echo agree (#264).
    const location: UserLocation = {
      country: resolvableCountry(country),
      city: optionalLocationPart(input.location.city),
      state: optionalLocationPart(input.location.state),
    };
    const territory = requestedTerritory(location);
    const givenQuery = conditionQueries(conditions);
    const rangeInputs = { conditions: givenQuery.asGiven, query: givenText };
    const rangeRejection =
      blankRangeSideRejection(rangeInputs) ?? impossibleDateRejection(rangeInputs);
    if (rangeRejection) {
      const { hint, literals, message, param, value } = rangeRejection;
      throw ctx.fail(
        'query_parse_error',
        message,
        { param, value, recovery: { hint } },
        { literals },
      );
    }
    // Upstream matches filter.geo and SEARCH[Location] independently, so a
    // radius beside a city or state either narrows back to that place or
    // qualifies a study on two different sites — one in the city, another near
    // the point (#159). The radius replaces them. Judged after the #145 unset
    // above, so a city or state with no content does not conflict.
    const requestedNear = input.location.near;
    if (requestedNear && (location.city || location.state)) {
      const parts = [location.city && 'location.city', location.state && 'location.state']
        .filter(Boolean)
        .join(' and ');
      throw ctx.fail(
        'location_conflict',
        `location.near cannot be combined with ${parts}: ClinicalTrials.gov matches the radius and the place name independently, so together they can qualify a study on two different sites. Drop ${parts} to search by distance, or drop location.near.`,
      );
    }
    // A radius past every distance on Earth reaches the same sites as the cap,
    // and upstream refuses one too large to hold in meters, so it is sent as
    // the cap (#211). This one applied near feeds filter.geo on each location request,
    // the site pass, and the echo, so none of them can disagree; only the
    // notice names the radius as requested.
    const near = requestedNear && {
      ...requestedNear,
      radiusMi: capRadius(requestedNear.radiusMi, 'mi'),
    };
    const radiusCap =
      requestedNear && requestedNear.radiusMi > MAX_RADIUS.mi
        ? radiusCapNotice(`location.near.radiusMi ${requestedNear.radiusMi}`, 'mi')
        : undefined;
    // Sites are scored, bounded, and admitted against the text the query
    // carries, not the raw value: a quoted part finds a study through its bare
    // form, so it must match that study's sites the same way (#155). A country
    // or US state synonym upstream resolves (USA, UK, WA) is compared as the
    // registry spelling it resolves to, so its sites rank as that spelling's
    // do; the query and its echo keep the caller's spelling wherever upstream
    // resolves it (#172).
    const comparedCountry = registryCountry(queryTermContent(location.country));
    const inComparedCountry = countryGate(comparedCountry);
    const inTerritory = territory && territoryGate(territory);
    // Part of a country, a territory is home and so is the rest of it. A country by
    // itself, it is home alone (#276).
    const inRequestedCountry = !inTerritory
      ? inComparedCountry
      : territory.isCountry
        ? inTerritory
        : (site: StudyLocation) => inTerritory(site) || inComparedCountry(site);
    const comparedCity = location.city && queryTermContent(location.city);
    const comparedState =
      location.state && registryState(queryTermContent(location.state), comparedCountry);
    // New York and Quebec: their sites are filed under a borough or a neighborhood
    // too, which counts as the city in the query and the ranking alike (#275).
    const ownState =
      comparedCity === undefined
        ? undefined
        : cityOfOwnState(comparedCity, comparedCountry, comparedState);
    const sameCity = samePlaceAs(ownState?.names ?? (comparedCity ? [comparedCity] : []));
    const sameOwnState = samePlaceAs(ownState ? [ownState.state] : []);
    const sameState = samePlaceAs(comparedState ? [comparedState] : []);
    const isStateTerritory = territory !== undefined && !territory.isCountry;
    const gatedMatch: SiteMatchLocation = {
      // Elmhurst is a borough's neighborhood in New York, and a city in Illinois.
      inCity: ({ city, state }) => sameCity(city) && (!ownState || !state || sameOwnState(state)),
      inState: isStateTerritory && inTerritory ? inTerritory : ({ state }) => sameState(state),
      inCountry: inRequestedCountry,
      gated: true,
    };
    // Upstream also resolves country spellings neither the synonym table nor
    // the gate's word test carries (CZ for Czechia), so a study can qualify on
    // sites the gate rejects. When none of a study's sites passes the gate, the
    // gate would score every site 0 and keep the whole list, so that study's
    // city and state points go ungated.
    const ungatedMatch: SiteMatchLocation = { ...gatedMatch, gated: false };

    const service = getClinicalTrialsService();

    // query is prepared as clinicaltrials_search_studies prepares its own. AREA[]
    // names can go last here, with no country field to add after them. Only a
    // query that holds one reads the field metadata, so any other call sends its
    // search and counts alone (#192).
    const essie = await normalizeAreaNames(
      { query: givenText && joinOperands(expandCoteDIvoire(quoteSexAll(givenText))) },
      () => service.getAreaIndex(ctx),
      ctx.log,
    );
    const query = essie.query && underFilters(essie.query);

    // Each component is preserved as a literal phrase and joined with an
    // explicit AND. A comma-joined multiword location reached upstream as loose
    // tokens and scored zero against studies that list exactly that site, so
    // the tool reported no trials in a location that has them — and told the
    // patient to drop the location. Quoting alone is not enough: the comma
    // separator fails outright once components are quoted.
    //
    // SEARCH[Location](…) binds every part to the same site. A bare AND matches
    // the parts across a study's whole site list, so London + Canada admitted a
    // study whose London site is in the UK and whose Canadian site is in
    // Toronto (#159).
    //
    // State and country are bound to their own fields (#164). As search terms
    // they matched any field of a site: a state named like a city or facility
    // (Washington D.C., Washington University in St. Louis) admitted studies with
    // no site there, Mexico matched New Mexico, and Czech Republic, UK, and USA
    // missed most of their country, whose synonyms resolve only through AREA[].
    // Both operands are always quoted — a bare MISSING would match the sites that
    // file no state. When a city is given, a site that files no state passes:
    // the city locates it, and a blank state cannot contradict the requested
    // one. Without a city the state is the only locator below the country, so it
    // stays strict. The state field folds diacritics (São Paulo,
    // Sao Paulo); the country field resolves synonyms (UK, Türkiye) but folds
    // none — México matches no study while Mexico matches every Mexican site —
    // so a country carrying diacritics is also tried without them, on the same
    // site field.
    //
    // The city stays a search term: AREA[LocationCity] drops genuine sites whose
    // city field holds a borough (Harrow, state London; The Bronx) or a
    // neighbouring town whose facility carries the city's name (Burien, for
    // Seattle). quoteLocationPart quotes it unless it is a single run of letters
    // and digits that is not an operator word: inside the wrapper a bare
    // hyphenated part (Winston-Salem) under-matches, a bare `(`, `)`, `[`, or `]`
    // would close the wrapper early, and a bare `ALL` would drop the city from
    // the query (#230).
    //
    // New York and Quebec go to the city field with their boroughs and
    // neighborhoods, since as text every site in the state matches the name: a site
    // in Buffalo passed for New York City (#275). They bring their own state where
    // none is given, or a Jamaica and a Manhattan elsewhere would pass.
    //
    // A territory takes the place of the state that names it. The registry files its
    // sites under it as a country, or under its country with its name in some other
    // field, Hong Kong's one way at 4,850 studies and the other at 1,003. The name is
    // asked for there, since a site that files no state may be anywhere in the
    // country: Saint-Denis is by Paris as well as on Réunion (#276).
    //
    // One string feeds the search, the location and status
    // counts, and the searchCriteria echo, so they cannot diverge; query.locn
    // accepts it, so the echo replays as locationQuery.
    const locationParts: string[] = [];
    if (location.city) {
      locationParts.push(ownState ? cityField(ownState.names) : quoteLocationPart(location.city));
    }
    const searchedState = isStateTerritory ? undefined : (location.state ?? ownState?.state);
    if (searchedState) {
      const state = `AREA[LocationState]${quoteLocationLiteral(searchedState)}`;
      locationParts.push(location.city ? `(${state} OR AREA[LocationState]MISSING)` : state);
    }
    const countryArea = (country: string) =>
      `AREA[LocationCountry]${quoteLocationLiteral(country)}`;
    if (territory) {
      const { country: holder, isCountry, marks, name } = territory;
      const names = marks.map(quoteLocationPart);
      const isNamed = names.length > 1 ? `(${names.join(' OR ')})` : names.join('');
      locationParts.push(
        `(${countryArea(name)} OR (${isNamed} AND ${countryArea(isCountry ? holder : location.country)}))`,
      );
    } else {
      const plainCountry = unaccentLatin(location.country);
      locationParts.push(
        plainCountry === location.country
          ? countryArea(location.country)
          : `(${countryArea(location.country)} OR ${countryArea(plainCountry)})`,
      );
    }
    const locationQuery = `SEARCH[Location](${locationParts.join(' AND ')})`;
    // The location.near radius rides beside the country on the same
    // requests the location does, and on the echo, so the funnel's location
    // stage counts it and the replay reproduces it (#205). Numbers go in plain
    // decimal: upstream rejects exponent notation (1e-7).
    const geoFilter = near ? nearGeoFilter(near) : undefined;

    const statusFilter = input.recruitingOnly ? ['RECRUITING'] : undefined;

    /**
     * Each age bound is ORed with its MISSING counterpart. An
     * `AREA[Field]RANGE[…]` predicate matches only studies that publish that
     * field, so a closed range alone drops every study registered as "18 Years
     * and older" — it carries a minimumAge and no maximumAge, the most
     * permissive eligibility shape in the registry and the majority of
     * recruiting trials. An absent bound is unbounded, not disqualifying.
     *
     * The widening cannot over-admit: `MISSING` and `RANGE[…]` are mutually
     * exclusive on the same field (a study either publishes it or it doesn't),
     * so a study admitted through the MISSING arm never had a declared bound to
     * violate.
     *
     * Neither the Sex nor the HealthyVolunteers arm takes this treatment. An
     * unrestricted study registers a literal `Sex: ALL` rather than omitting
     * the field, and an unstated healthy-volunteer policy is not an
     * affirmative yes.
     */
    const ageUnit = input.ageUnit ?? 'years';
    const ageTerm = `${input.age} ${ageUnit}`;
    // Only per-unit bounds admit an age past 120 (in months, weeks, or days);
    // CT_UNIT_AGE_BOUNDS=false rejects it at the schema.
    if (input.age > LEGACY_MAX_AGE) {
      ctx.log.info('Age above 120 accepted under per-unit bounds', { age: input.age, ageUnit });
      ageAboveLegacyMaxCalls.add(1, { 'clinicaltrials.age_unit': ageUnit });
    }
    const advancedParts: string[] = [
      `(AREA[MinimumAge]RANGE[MIN, ${ageTerm}] OR AREA[MinimumAge]MISSING)`,
      `(AREA[MaximumAge]RANGE[${ageTerm}, MAX] OR AREA[MaximumAge]MISSING)`,
    ];
    if (input.sex !== 'ALL') {
      // Quoted, ALL is the value of the field; bare, it is every study (#242).
      advancedParts.push(`(AREA[Sex]"ALL" OR AREA[Sex]${input.sex})`);
    }
    if (input.healthyVolunteer) {
      advancedParts.push('AREA[HealthyVolunteers]true');
    }
    // Name the joined filter so both the upstream call and the searchCriteria echo
    // reuse the identical string — the echo is the reproducible query (#91-C).
    const advancedFilter = advancedParts.join(' AND ');

    /**
     * The filters of the funnel's condition, query, and location stages, each
     * adding its own to those before it. ClinicalTrials.gov ANDs query.term with
     * query.cond, each side as a whole, so an OR in one never frees the other.
     */
    const conditionStage = (queryCond: string) => ({ queryCond, includeUnknownEnrollment: true });
    const queryStage = (queryCond: string) => ({
      ...conditionStage(queryCond),
      ...(query ? { queryTerm: query } : {}),
    });
    const locationStage = (queryCond: string) => ({
      ...queryStage(queryCond),
      queryLocn: locationQuery,
      ...(geoFilter ? { filterGeo: geoFilter } : {}),
    });
    /** The main search, under every filter. */
    const searchFor = (queryCond: string) => ({
      ...locationStage(queryCond),
      filterOverallStatus: statusFilter,
      filterAdvanced: advancedFilter,
      fields: ELIGIBLE_FIELDS,
      // A fixed list: checking it against the field metadata buys nothing.
      fixedFields: true,
      pageSize: Math.min(input.maxResults, MAX_RESULTS_PER_CALL),
      countTotal: true,
    });
    // An accented name and its unaccented spelling each find studies the other
    // misses, so both are sent (#244). They never cost a list its answer: when
    // the search, the longest request of the call, has no room for them all,
    // none goes and the notice says so.
    const { asGiven, bothSpellings } = givenQuery;
    const spellingsFit = bothSpellings === asGiven || service.searchFits(searchFor(bothSpellings));
    const conditionQuery = underFilters(spellingsFit ? bothSpellings : asGiven);
    // The two parameters take the other spelling in different ways: conditions
    // as one more entry, query as one more operand of an OR.
    const spellingNotices = [
      spellingsFit
        ? accentNotice(
            { conditions: conditionQuery },
            'Add the entry again in the other spelling to cover both.',
          )
        : spellingsLeftOut(query !== undefined),
      accentNotice({ query }),
    ];

    ctx.log.info('Finding eligible studies', {
      conditions,
      ...(query ? { query } : {}),
      location: locationQuery,
      ...(geoFilter ? { geoFilter } : {}),
      age: input.age,
      ageUnit,
      sex: input.sex,
    });

    const result = await service.searchStudies(searchFor(conditionQuery), ctx);
    // Unlike a continuation page, this first page always requests the full count.
    const demographicsMatched = result.totalCount;
    if (!isStudyCount(demographicsMatched)) {
      throw ctx.fail(
        'upstream_unavailable',
        'ClinicalTrials.gov returned no valid totalCount for the eligibility search.',
        { path: '/studies' },
      );
    }
    const located = `condition${query ? ' + query' : ''} + location`;
    const stages: FunnelStage[] = [
      {
        key: 'conditionMatched',
        matched: 'the condition',
        params: conditionStage(conditionQuery),
      },
    ];
    if (query) {
      stages.push({
        key: 'queryMatched',
        matched: 'condition + query',
        params: queryStage(conditionQuery),
      });
    }
    stages.push({
      key: 'locationMatched',
      matched: located,
      params: locationStage(conditionQuery),
    });
    if (statusFilter) {
      stages.push({
        key: 'statusMatched',
        matched: `${located} + status`,
        params: { ...locationStage(conditionQuery), filterOverallStatus: statusFilter },
      });
    }
    const counted = await countStages(stages, (params) => service.countStudies(params, ctx), ctx);
    const missing = stages.slice(counted.length).map(({ key }) => key);
    /** Where the counts first reach 0, or -1. */
    const zeroAt = counted.findIndex(({ count }) => count === 0);

    // These sentences close whichever notice the response carries (#153's rule).
    // An empty result whose counts stop above 0 says nothing about which filter
    // emptied it, so the caller is sent back for the rest of the counts (#237).
    const isEmpty = result.studies.length === 0;
    const unaffected = isEmpty
      ? 'The empty result is not affected.'
      : 'The candidates and totalCount are not affected.';
    const closing = [
      missing.length > 0
        ? `${missingCountsSentence(missing)} ${isEmpty && zeroAt === -1 ? 'Repeat the call to see which filter removed every study.' : unaffected}`
        : undefined,
      ...spellingNotices,
      radiusCap,
    ];
    const withClosing = (notice: string) => [notice, ...closing].filter(Boolean).join(' ');

    ctx.log.info('Eligibility search complete', {
      returned: result.studies.length,
      totalCount: result.totalCount,
    });

    // Re-rank studies so those whose own condition list names a requested
    // condition surface above tangential upstream matches. query.cond is a
    // fuzzy relevance search that pulls in trials matching only through a
    // distant MeSH ancestor (a bleeding-disorder trial under the
    // "Cardiovascular Disease" umbrella); without this, such a trial can land
    // at rank #1. Stable sort preserves upstream relevance order within a tier,
    // and recall is unchanged — nothing is dropped, only reordered.
    const ranked = result.studies
      .map((study) => ({
        study,
        score: conditionMatchScore(
          (study as RawStudyShape).protocolSection?.conditionsModule?.conditions ?? [],
          conditions,
        ),
      }))
      .sort((a, b) => b.score - a.score);

    // Sort each study's locations by match to the user's input, then bound the
    // list to the sites that answer the question. A location-constrained query
    // qualifies a study, but the study carries every site it ever registered —
    // one candidate can publish 963 sites against 6 near the patient, which
    // buries the answer and dominates the payload. The bound is applied here,
    // once, before either output channel sees the record, so structuredContent
    // and format() render the same sites (#46, #91). Stable sort preserves
    // upstream order for sites with equal match scores. Under location.near the
    // radius decides instead, nearest first, and candidate order is untouched
    // (#205). Site coordinates are requested only to measure distances — the
    // admitted site's (#138), and every site's under location.near — and are
    // dropped here, so neither channel carries a leaf the other never renders.
    const studies: Record<string, unknown>[] = ranked.map(({ study }) => {
      const raw = study as RawStudyShape;
      const locationsModule = raw.protocolSection?.contactsLocationsModule;
      const upstream = locationsModule?.locations;
      if (!upstream?.length) return study;
      let bound: BoundSites;
      if (near) {
        bound = boundNearLocations(upstream, near, inRequestedCountry, input.locationLimit);
      } else {
        const siteMatchLocation = upstream.some(inRequestedCountry) ? gatedMatch : ungatedMatch;
        const sorted = [...upstream].sort(
          (a, b) =>
            locationMatchScore(b, siteMatchLocation) - locationMatchScore(a, siteMatchLocation),
        );
        bound = boundLocations(sorted, siteMatchLocation, input.locationLimit);
      }
      const { locations, summary } = bound;
      return {
        ...study,
        protocolSection: {
          ...raw.protocolSection,
          contactsLocationsModule: {
            ...locationsModule,
            locations: locations.map(({ geoPoint: _measuredOnly, ...loc }) => loc),
          },
        },
        ...(summary ? { locationSummary: summary } : {}),
      };
    });

    // Always enrich with search echo and funnel diagnostics. The searchCriteria
    // echo carries the exact upstream query strings (conditionQuery/statusFilter/
    // advancedFilter) so callers can reproduce the full match set via
    // clinicaltrials_search_studies past find_eligible's maxResults cap (#91-C).
    ctx.enrich({
      searchCriteria: {
        conditions,
        location: locationQuery,
        age: input.age,
        // Echoed only off the default, so a years call reads exactly as before.
        ...(ageUnit !== 'years' ? { ageUnit } : {}),
        sex: input.sex,
        conditionQuery,
        ...(query ? { query } : {}),
        ...(statusFilter ? { statusFilter } : {}),
        advancedFilter,
        ...(geoFilter ? { geoFilter } : {}),
      },
      funnel: {
        ...Object.fromEntries(counted.map(({ key, count }) => [key, count])),
        demographicsMatched,
        ...(input.healthyVolunteer ? { healthyVolunteer: true } : {}),
      },
    });

    if (result.studies.length === 0) {
      // The notice follows the funnel stage that collapsed and names only steps
      // that widen that stage: a later stage's filter cannot help, and a step
      // the request already takes sends the caller round in a circle.
      const noticeParts: string[] = [
        `No studies found for "${conditions.join(', ')}"${query ? ` with query "${query}"` : ''} matching the specified criteria.`,
      ];

      const matches = ({ count, matched }: CountedStage) =>
        `${countLabel(count, 'study matches', 'studies match')} ${matched}`;
      /** What the collapsed stage did to the studies the one before it matched. */
      const lost = (one: string, many: string) => {
        const before = counted.at(zeroAt === -1 ? -1 : zeroAt - 1) as CountedStage;
        return `${matches(before)}, but ${before.count === 1 ? one : many}`;
      };
      const collapsed = counted[zeroAt]?.key;
      if (collapsed === 'conditionMatched') {
        // The condition-only count applies no other filter.
        noticeParts.push(
          `No study matches the condition alone, before ${query ? 'query or ' : ''}any location, age, sex, healthy-volunteer, or status filter, so relaxing those cannot help. Add a synonym, a broader term, or a MeSH term as another conditions entry (entries are ORed), or use fewer words: an entry with spaces matches as a phrase.`,
        );
        // A diagnosis and a biomarker in one phrase match no study's condition.
        // Nothing here can tell which words those are, only that there are several.
        if (!query && conditions.some((condition) => /\s/.test(queryTermContent(condition)))) {
          noticeParts.push(
            'A biomarker or treatment named in the same entry belongs in query, which is combined with conditions by AND.',
          );
        }
      } else if (collapsed === 'queryMatched') {
        noticeParts.push(
          `${lost('it does not', 'none')} also match query. Try another name in query, join alternatives there with OR, or omit query.`,
        );
      } else if (collapsed === 'locationMatched') {
        noticeParts.push(`${lost('it is not', 'none are')} in the specified location.`);
        if (near?.radiusMi === MAX_RADIUS.mi) {
          // At the cap the radius already reaches every site, so only a replay
          // without the country reaches farther (#211).
          noticeParts.push(
            'The radius already reaches every site that publishes coordinates, so to search past the country, replay searchCriteria through clinicaltrials_search_studies with its geoFilter, without locationQuery, and with includeUnknownEnrollment=true.',
          );
        } else if (near) {
          noticeParts.push(
            `Widen location.near.radiusMi past ${plainDecimal(near.radiusMi)} to reach sites farther from the patient.`,
          );
        } else if (location.city || (location.state && !isStateTerritory)) {
          // A radius around the patient reaches the neighbouring towns a city
          // misses and across the state line a state stops at (#205). The rest of
          // the country is far from a territory of it, whose sites are filed under
          // its own name (#276).
          const wider = isStateTerritory
            ? `Remove city/state and set country to ${territory.name}, as the registry files it, to search all of it, or replace city/state`
            : 'Remove city/state to search the whole country, or replace them';
          noticeParts.push(
            `${wider} with location.near — the patient's coordinates and a radiusMi, default 50 — to match sites by distance.`,
          );
        } else {
          // The country is this tool's widest location, and location.near still
          // sends it, so only a radius replayed without it reaches past it and
          // across its borders. Nothing here geocodes, so the caller does.
          noticeParts.push(
            "To widen the search past the country, geocode the patient's location and replay searchCriteria through clinicaltrials_search_studies with geoFilter=distance(lat,lon,radius), the radius carrying a mi or km suffix (distance(47.6,-122.3,50mi)), in place of locationQuery and with includeUnknownEnrollment=true.",
          );
        }
      } else if (collapsed === 'statusMatched') {
        noticeParts.push(
          `${lost('it is not', 'none are')} recruiting. Set recruitingOnly=false to include other study statuses.`,
        );
      } else if (missing.length > 0) {
        // No count reached 0 and some are missing, so no filter can be blamed.
        const last = counted.at(-1);
        if (last) noticeParts.push(`${matches(last)}.`);
      } else {
        noticeParts.push(
          `${lost('it does not', 'none')} pass the age/sex${input.healthyVolunteer ? '/healthy volunteer' : ''} filters.`,
        );
        // Judged in years whatever unit the age came in; a years age keeps its
        // bare number in the note.
        const ageYears = (input.age * DAYS_PER_AGE_UNIT[ageUnit]) / DAYS_PER_AGE_UNIT.years;
        if (ageYears <= 1 || ageYears >= 100)
          noticeParts.push(
            `Age ${ageUnit === 'years' ? input.age : ageTerm} is at the extreme of typical trial ranges. Few trials enroll this age group.`,
          );
        if (input.sex !== 'ALL')
          noticeParts.push('Studies open to all sexes are already included.');
        if (input.healthyVolunteer)
          noticeParts.push(
            'Many studies do not accept healthy volunteers. Set healthyVolunteer=false if the patient has a relevant condition.',
          );
      }
      ctx.enrich.notice(withClosing(noticeParts.join(' ')));
    } else {
      // Once per response, never per study: the caveat applies to every
      // candidate equally and would otherwise scale with the result count (#147).
      // The cap withheld candidates only when the caller asked past it and more
      // studies match; its sentence follows the caveat in the one notice. An
      // empty result lost nothing to the cap, so the no-match notice never
      // carries it.
      const filters = ['age'];
      if (input.sex !== 'ALL') filters.push('sex');
      filters.push('location');
      if (statusFilter) filters.push('recruitment status');
      if (input.healthyVolunteer) filters.push('acceptance of healthy volunteers');
      // query can search the criteria as text (AREA[EligibilityCriteria]), which
      // checks nothing about the patient, so beside it the caveat says that much.
      const caveat = query
        ? `Candidates are matched on ${filters.join(', ')}, a fuzzy condition search, and a text match on query only. Inclusion/exclusion criteria were not checked against the patient, and a candidate can exclude the requested condition or name what query asks for in order to exclude it. ${REVIEW_EACH}`
        : `Candidates are matched on ${filters.join(', ')}, and a fuzzy condition search only. Inclusion/exclusion criteria were not checked, and a candidate can exclude the requested condition. ${REVIEW_EACH}`;
      const shown = result.studies.length;
      if (input.maxResults > MAX_RESULTS_PER_CALL && demographicsMatched > shown) {
        ctx.enrich.truncated({
          shown,
          cap: MAX_RESULTS_PER_CALL,
          guidance: withClosing(
            `${caveat} Requested maxResults ${input.maxResults} is above this tool's per-call cap of ${MAX_RESULTS_PER_CALL}, so this response holds ${shown} of ${demographicsMatched} candidates. Replay searchCriteria through clinicaltrials_search_studies with includeUnknownEnrollment=true to page through the rest.`,
          ),
        });
      } else {
        ctx.enrich.notice(withClosing(caveat));
      }
    }

    return {
      studies,
      totalCount: result.totalCount,
      // The echo format() reads to say where each distance is measured from.
      ...(near ? { near } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    const count = result.studies.length;

    if (count === 0) {
      lines.push('No candidate studies found.');
    } else {
      lines.push(
        result.totalCount !== undefined && result.totalCount > count
          ? `Found ${result.totalCount} candidate studies (showing ${count})`
          : `Found ${count} candidate ${count === 1 ? 'study' : 'studies'}`,
      );
    }
    // Under location.near every distance is from the patient's point, which
    // the site lines name; without it only an added site carries one, measured
    // from the nearest matched site (#138, #205). Upstream matches the country
    // and filter.geo on separate sites, so a candidate's sites in range can all
    // be across a border while its in-country site is far away; the header says
    // so once, and that such a candidate also lists one recruiting site at home
    // (#210), which carries no locationSummary when it completes the list; each
    // site line names its country.
    const { near } = result;
    if (near) {
      lines.push(
        `Sites within ${plainDecimal(near.radiusMi)} mi of the patient at ${plainDecimal(near.lat)},${plainDecimal(near.lon)} (location.near), nearest first, in any country: ClinicalTrials.gov matches location.country on any one site of a study, separately from the radius, so a candidate's sites in range can all lie in another country. When none of a candidate's listed sites is in location.country and one of its sites there recruits, one recruiting site there is added last, the nearest the patient when coordinates allow.`,
      );
    }
    const distanceFrom = near ? 'the patient' : 'the nearest matched site';

    if (count > 0) {
      lines.push('');
      for (const study of result.studies) {
        const s = study as RawStudyShape;
        const nctId = s.protocolSection?.identificationModule?.nctId ?? 'Unknown';
        const title = inlineText(s.protocolSection?.identificationModule?.briefTitle) ?? 'Untitled';
        const status = s.protocolSection?.statusModule?.overallStatus ?? '';
        const elig = s.protocolSection?.eligibilityModule ?? {};
        const locs = s.protocolSection?.contactsLocationsModule?.locations ?? [];

        // Plain registry text goes through inlineText, which folds its line breaks
        // and escapes it, so no value forges a heading or a candidate and each
        // reads back as structuredContent holds it (#180, #248). A line that also
        // carries an NCT ID or an enum value is folded whole, since those can hold
        // a break too. The summary, a prose field under its own label and one of
        // MARKUP_FIELDS, stays as it came.
        lines.push(oneLine(`**${nctId}**: ${title} [${status}]`));

        // Study metadata
        const phases = s.protocolSection?.designModule?.phases;
        const enrollment = s.protocolSection?.designModule?.enrollmentInfo?.count;
        const sponsor = s.protocolSection?.sponsorCollaboratorsModule?.leadSponsor?.name;
        const conditions = s.protocolSection?.conditionsModule?.conditions;
        const interventions = s.protocolSection?.armsInterventionsModule?.interventions;
        const studyMeta: string[] = [];
        if (phases?.length) studyMeta.push(phases.join('/'));
        if (enrollment != null) studyMeta.push(`N=${enrollment}`);
        if (sponsor) studyMeta.push(inlineText(sponsor));
        if (conditions?.length) studyMeta.push(inlineText(conditions.join(', ')));
        if (studyMeta.length) lines.push(`  ${oneLine(studyMeta.join(' | '))}`);
        if (interventions?.length) {
          // Render every intervention name — content[] must match the full list
          // carried in structuredContent, not a first-3 preview (#91).
          const names = interventions.map((i) => i.name).filter(Boolean);
          if (names.length) lines.push(`  Interventions: ${inlineText(names.join(', '))}`);
        }
        const summary = s.protocolSection?.descriptionModule?.briefSummary;
        // Render the full summary — structuredContent carries it complete, so a
        // 200-char content[] clip left content-only clients with a partial value (#91).
        if (summary) lines.push(`  Summary: ${summary}`);

        // Demographic limits only — the free-text inclusion/exclusion criteria
        // are never requested, so the label must not read as an eligibility check.
        const eligParts: string[] = [];
        const minAge = inlineText(elig.minimumAge);
        const maxAge = inlineText(elig.maximumAge);
        if (minAge && maxAge) eligParts.push(`Age: ${minAge}–${maxAge}`);
        else if (minAge) eligParts.push(`Age: ≥${minAge}`);
        else if (maxAge) eligParts.push(`Age: ≤${maxAge}`);
        if (elig.sex) eligParts.push(`Sex: ${elig.sex}`);
        if (elig.healthyVolunteers != null)
          eligParts.push(`Healthy Volunteers: ${elig.healthyVolunteers ? 'Yes' : 'No'}`);
        if (eligParts.length)
          lines.push(oneLine(`  Demographic criteria: ${eligParts.join(' | ')}`));

        // Disclose the bound the handler applied, so a content[]-only reader knows
        // the site list is the near-the-patient subset rather than the full one,
        // and knows how to reach the rest. Every locationSummary value renders
        // here — absent from the record means nothing was dropped (#80).
        const locationSummary = (study as { locationSummary?: LocationSummary }).locationSummary;
        if (locationSummary) {
          const truncated = locationSummary.locationsTruncated ? ', list truncated' : '';
          // "Nearest" is claimed only when the admitted site, always the last,
          // was measured — it then carries distanceMi, rendered on the site
          // itself below (#138). Under location.near the other sites carry one
          // too, so only the admitted site's own counts (#205).
          const measured = (locs.at(-1) as LocationWithDistance | undefined)?.distanceMi != null;
          const admitted = locationSummary.nearestRecruitingSiteAdded
            ? addedSiteClause(near !== undefined, measured, locs.slice(0, -1))
            : '';
          // Under location.near the matched sites are the ones in range, in any
          // country, so the count names the radius, never the requested
          // location; with none in range it says what stands in (#205).
          const matchedCount = locationSummary.matchedLocations;
          const firstMeasured = (locs[0] as LocationWithDistance | undefined)?.distanceMi != null;
          const standIn = firstMeasured
            ? ', so the nearest measured site is shown'
            : ': no site publishes coordinates, so the sites are shown unmeasured';
          const matched = !near
            ? `${matchedCount} match the requested location`
            : `${matchedCount} within ${plainDecimal(near.radiusMi)} mi of the patient${matchedCount > 0 ? '' : standIn}`;
          lines.push(
            oneLine(
              `  Sites: showing ${locs.length} of ${locationSummary.totalLocations} registered (${matched}${truncated}${admitted}). Full site list: ${locationSummary.retrieveFullStudyWith} with ${nctId}.`,
            ),
          );
        }

        // Locations are sorted by match-score and bounded in the handler, so the
        // most relevant sites (typically the user's city/state) lead. Render
        // every site the record carries — a first-3 preview with a "(+N more)"
        // tail left content-only clients unable to see the rest (#91), and the
        // bound itself belongs at the handler boundary where both channels see
        // it, never in one channel's formatter (#46). Each site takes its own
        // line, followed by every contact it registers, one line apiece (#202):
        // no per-site bound, as in clinicaltrials_get_study_record, since
        // maxResults and locationLimit already size the response.
        if (locs.length > 0) {
          lines.push('  Locations:');
          for (const loc of locs as LocationWithDistance[]) {
            lines.push(oneLine(`    - ${siteLine(loc, distanceFrom)}`));
            for (const contact of loc.contacts ?? []) {
              const line = contactLine(contact);
              if (line) lines.push(`      Contact: ${line}`);
            }
          }
        }

        // Central contacts — render all; the full set rides in structuredContent (#91).
        const centralContacts = s.protocolSection?.contactsLocationsModule?.centralContacts ?? [];
        if (centralContacts.length > 0) {
          const contactStr = centralContacts.map((c) => contactLine(c, ', ')).join(' | ');
          lines.push(`  Contact: ${contactStr}`);
        }
        // Lift both caps on the field-dump fallback so any remaining requested leaf
        // reaches content[] at full length, matching structuredContent (#91, mirrors #89).
        lines.push(
          ...formatRemainingStudyFields(
            study as Record<string, unknown>,
            ELIGIBLE_RENDERED,
            UNCAPPED_FIELDS,
          ),
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
