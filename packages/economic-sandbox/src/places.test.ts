// Check the geographic scope independently of the catalog. A raw count can
// hide a missing state or country when another has multiple cities.
import { expect, it } from "vitest";
import { PLACES, placeFor } from "./places";

const membersAndObservers = `
AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ
CA CD CF CG CH CI CL CM CN CO CR CU CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR
GA GB GD GE GH GM GN GQ GR GT GW GY HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP KE KG KH KI
KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MR MT MU MV
MW MX MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB
SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TZ UA UG US
UY UZ VA VC VE VN VU WS YE ZA ZM ZW
`.trim().split(/\s+/);

const states = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware",
  "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky",
  "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi", "Missouri",
  "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey", "New Mexico", "New York",
  "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island",
  "South Carolina", "South Dakota", "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "Washington",
  "West Virginia", "Wisconsin", "Wyoming",
];

it("includes every US state and the worldwide sample of countries", () => {
  const regions = PLACES.filter(({ code }) => code === "US").map(({ region }) => region);
  expect(regions).toEqual(expect.arrayContaining(states));
  const codes = PLACES.map(({ code }) => code);
  expect(codes).toEqual(expect.arrayContaining([...membersAndObservers, "TW", "XK"]));
});

it("resolves every pin to a distinct market within the atlas projection", () => {
  for (const place of PLACES) {
    expect(placeFor(place.id)).toBe(place);
    expect(place.city.trim()).toBeTruthy();
    expect(place.region.trim()).toBeTruthy();
    expect(place.country.trim()).toBeTruthy();
    expect(place.lat).toBeGreaterThanOrEqual(-65);
    expect(place.lat).toBeLessThanOrEqual(85);
    expect(Math.abs(place.lon)).toBeLessThanOrEqual(180);
  }
});
