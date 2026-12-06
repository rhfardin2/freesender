/** Best-effort time zone for a lead, so sends land in their morning. */

const US: Record<string, string> = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago", CA: "America/Los_Angeles",
  CO: "America/Denver", CT: "America/New_York", DE: "America/New_York", DC: "America/New_York", FL: "America/New_York",
  GA: "America/New_York", HI: "Pacific/Honolulu", ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis",
  IA: "America/Chicago", KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York",
  MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago", MS: "America/Chicago",
  MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago", NV: "America/Los_Angeles", NH: "America/New_York",
  NJ: "America/New_York", NM: "America/Denver", NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago",
  OH: "America/New_York", OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York",
  SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago", UT: "America/Denver",
  VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles", WV: "America/New_York", WI: "America/Chicago",
  WY: "America/Denver",
};

const US_NAMES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE",
  nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC",
  "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};

const CANADA: Record<string, string> = {
  ab: "America/Edmonton", alberta: "America/Edmonton", bc: "America/Vancouver", "british columbia": "America/Vancouver",
  mb: "America/Winnipeg", manitoba: "America/Winnipeg", nb: "America/Moncton", "new brunswick": "America/Moncton",
  nl: "America/St_Johns", newfoundland: "America/St_Johns", ns: "America/Halifax", "nova scotia": "America/Halifax",
  on: "America/Toronto", ontario: "America/Toronto", pe: "America/Halifax", "prince edward island": "America/Halifax",
  qc: "America/Toronto", quebec: "America/Toronto", sk: "America/Regina", saskatchewan: "America/Regina",
};

const AUSTRALIA: Record<string, string> = {
  nsw: "Australia/Sydney", "new south wales": "Australia/Sydney", vic: "Australia/Melbourne", victoria: "Australia/Melbourne",
  qld: "Australia/Brisbane", queensland: "Australia/Brisbane", sa: "Australia/Adelaide", "south australia": "Australia/Adelaide",
  wa: "Australia/Perth", "western australia": "Australia/Perth", tas: "Australia/Hobart", tasmania: "Australia/Hobart",
  nt: "Australia/Darwin", "northern territory": "Australia/Darwin", act: "Australia/Sydney",
};

const COUNTRY: Record<string, string> = {
  "united kingdom": "Europe/London", uk: "Europe/London", gb: "Europe/London", england: "Europe/London", scotland: "Europe/London",
  wales: "Europe/London", "northern ireland": "Europe/London", ireland: "Europe/Dublin", ie: "Europe/Dublin",
  "new zealand": "Pacific/Auckland", nz: "Pacific/Auckland", germany: "Europe/Berlin", de: "Europe/Berlin",
  france: "Europe/Paris", fr: "Europe/Paris", spain: "Europe/Madrid", es: "Europe/Madrid", italy: "Europe/Rome", it: "Europe/Rome",
  netherlands: "Europe/Amsterdam", nl: "Europe/Amsterdam", belgium: "Europe/Brussels", sweden: "Europe/Stockholm",
  norway: "Europe/Oslo", denmark: "Europe/Copenhagen", switzerland: "Europe/Zurich", portugal: "Europe/Lisbon",
  "united arab emirates": "Asia/Dubai", uae: "Asia/Dubai", singapore: "Asia/Singapore", sg: "Asia/Singapore",
  india: "Asia/Kolkata", bangladesh: "Asia/Dhaka", bd: "Asia/Dhaka", "south africa": "Africa/Johannesburg",
  bahamas: "America/Nassau", jamaica: "America/Jamaica", barbados: "America/Barbados", "cayman islands": "America/Cayman",
  bermuda: "Atlantic/Bermuda", "puerto rico": "America/Puerto_Rico", mexico: "America/Mexico_City",
};

/**
 * Large cities, for sheets that give a city but no state. Only used when the
 * country is missing or is the US, Canada or Australia, so a London in Ontario
 * cannot be mistaken for London, UK (a UK country wins first).
 */
const CITY: Record<string, string> = {
  // US Central
  chicago: "America/Chicago", houston: "America/Chicago", dallas: "America/Chicago", austin: "America/Chicago",
  "san antonio": "America/Chicago", "fort worth": "America/Chicago", "el paso": "America/Denver", nashville: "America/Chicago",
  memphis: "America/Chicago", "new orleans": "America/Chicago", "kansas city": "America/Chicago", "st. louis": "America/Chicago",
  "saint louis": "America/Chicago", "st louis": "America/Chicago", milwaukee: "America/Chicago", minneapolis: "America/Chicago",
  "oklahoma city": "America/Chicago", tulsa: "America/Chicago", omaha: "America/Chicago", "des moines": "America/Chicago",
  madison: "America/Chicago", birmingham: "America/Chicago", "baton rouge": "America/Chicago", "corpus christi": "America/Chicago",
  plano: "America/Chicago", arlington: "America/Chicago", "little rock": "America/Chicago", "sioux falls": "America/Chicago",
  // US Mountain
  denver: "America/Denver", "salt lake city": "America/Denver", albuquerque: "America/Denver", "colorado springs": "America/Denver",
  boise: "America/Boise", phoenix: "America/Phoenix", tucson: "America/Phoenix", scottsdale: "America/Phoenix", mesa: "America/Phoenix",
  // US Pacific, Alaska, Hawaii
  "los angeles": "America/Los_Angeles", "san francisco": "America/Los_Angeles", "san diego": "America/Los_Angeles",
  "san jose": "America/Los_Angeles", sacramento: "America/Los_Angeles", seattle: "America/Los_Angeles", portland: "America/Los_Angeles",
  "las vegas": "America/Los_Angeles", oakland: "America/Los_Angeles", fresno: "America/Los_Angeles", "long beach": "America/Los_Angeles",
  spokane: "America/Los_Angeles", tacoma: "America/Los_Angeles", reno: "America/Los_Angeles", irvine: "America/Los_Angeles",
  anchorage: "America/Anchorage", honolulu: "Pacific/Honolulu",
  // US Eastern (the default anyway, listed so a city alone still marks the lead as American)
  "new york": "America/New_York", "new york city": "America/New_York", nyc: "America/New_York", boston: "America/New_York",
  miami: "America/New_York", atlanta: "America/New_York", philadelphia: "America/New_York", washington: "America/New_York",
  detroit: "America/Detroit", charlotte: "America/New_York", orlando: "America/New_York", tampa: "America/New_York",
  // Canada
  vancouver: "America/Vancouver", calgary: "America/Edmonton", edmonton: "America/Edmonton", winnipeg: "America/Winnipeg",
  regina: "America/Regina", saskatoon: "America/Regina", halifax: "America/Halifax", montreal: "America/Toronto", ottawa: "America/Toronto",
  toronto: "America/Toronto",
  // Australia
  perth: "Australia/Perth", adelaide: "Australia/Adelaide", brisbane: "Australia/Brisbane", melbourne: "Australia/Melbourne",
  sydney: "Australia/Sydney", hobart: "Australia/Hobart", darwin: "Australia/Darwin", canberra: "Australia/Sydney",
};

const US_ZONES = new Set([...Object.values(US), "America/Phoenix", "America/Boise", "America/Detroit", "America/Indiana/Indianapolis", "Pacific/Honolulu", "America/Anchorage"]);

const US_ALIASES = new Set(["us", "usa", "u.s.", "u.s.a.", "united states", "united states of america", "america"]);
const CA_ALIASES = new Set(["ca", "can", "canada"]);
const AU_ALIASES = new Set(["au", "aus", "australia"]);

const HINTS: [RegExp, string][] = [
  [/\b(uk|gmt|bst|london|britain)\b/i, "Europe/London"],
  [/\b(eastern|us east|est|edt|et)\b/i, "America/New_York"],
  [/\b(central|us central|cst|cdt|ct)\b/i, "America/Chicago"],
  [/\b(mountain|mst|mdt|mt)\b/i, "America/Denver"],
  [/\b(pacific|us west|pst|pdt|pt)\b/i, "America/Los_Angeles"],
  [/\b(aest|aedt|sydney)\b/i, "Australia/Sydney"],
  [/\b(awst|perth)\b/i, "Australia/Perth"],
  [/\b(atlantic|caribbean|ast)\b/i, "America/Puerto_Rico"],
];

export function isTimezone(zone: string): boolean {
  if (!zone.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** City lookup restricted to the country's own zones, so "Perth, US" never lands in Australia. */
function cityZone(city: string, allowed: (zone: string) => boolean): string | undefined {
  const zone = CITY[city.trim().toLowerCase().replace(/\s+/g, " ")];
  return zone && allowed(zone) ? zone : undefined;
}

/**
 * Whether US holidays apply to a lead: US country, or no country and a US time
 * zone, or nothing known at all (the safe side for a US-focused list).
 */
export function observesUsHolidays(country: string | null | undefined, timezone: string | null | undefined): boolean {
  const c = country?.trim().toLowerCase() ?? "";
  if (c) return US_ALIASES.has(c);
  if (timezone) return US_ZONES.has(timezone);
  return true;
}

export function guessTimezone(input: { country?: string | null; state?: string | null; city?: string | null; hint?: string | null }): string | null {
  const hint = input.hint?.trim() ?? "";
  if (hint && isTimezone(hint)) return hint;
  const country = input.country?.trim().toLowerCase() ?? "";
  const state = input.state?.trim() ?? "";
  const city = input.city?.trim() ?? "";
  const stateLower = state.toLowerCase();
  const usCode = state.length === 2 ? state.toUpperCase() : US_NAMES[stateLower];

  if (AU_ALIASES.has(country)) return AUSTRALIA[stateLower] ?? cityZone(city, (z) => z.startsWith("Australia/")) ?? "Australia/Sydney";
  if (CA_ALIASES.has(country)) return CANADA[stateLower] ?? cityZone(city, (z) => z.startsWith("America/") && !US_ZONES.has(z)) ?? "America/Toronto";
  if (US_ALIASES.has(country)) return (usCode && US[usCode]) || cityZone(city, (z) => US_ZONES.has(z)) || "America/New_York";
  if (country && COUNTRY[country]) return COUNTRY[country]!;
  if (hint) for (const [pattern, zone] of HINTS) if (pattern.test(hint)) return zone;
  if (!country) {
    // No country given: a full state/province name is unambiguous enough; a 2-letter code is assumed to be a US state.
    if (US_NAMES[stateLower]) return US[US_NAMES[stateLower]!]!;
    if (CANADA[stateLower] && stateLower.length > 2) return CANADA[stateLower]!;
    if (AUSTRALIA[stateLower] && stateLower.length > 3) return AUSTRALIA[stateLower]!;
    if (usCode && US[usCode]) return US[usCode]!;
    const fromCity = cityZone(city, () => true);
    if (fromCity) return fromCity;
  }
  return null;
}
