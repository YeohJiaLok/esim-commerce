/**
 * A destination is the set of countries a product covers. The provider gives us
 * `countryCodeList`; we key destinations by the sorted codes so "HK|MO" and "MO|HK"
 * are the same destination.
 */
export interface DestinationDef {
  id: string;
  name: string;
  countryCodes: string[];
  sortOrder: number;
}

const KNOWN: Record<string, { name: string; sortOrder: number }> = {
  CN: { name: 'China', sortOrder: 10 },
  'HK-MO': { name: 'Hong Kong & Macau', sortOrder: 20 },
  SG: { name: 'Singapore', sortOrder: 30 },
  TH: { name: 'Thailand', sortOrder: 40 },
  VN: { name: 'Vietnam', sortOrder: 50 },
};

const COUNTRY_NAMES: Record<string, string> = {
  CN: 'China', HK: 'Hong Kong', MO: 'Macau', SG: 'Singapore', TH: 'Thailand', VN: 'Vietnam',
};

export function destinationIdFor(countryCodes: string[]): string {
  return [...countryCodes].map((c) => c.toUpperCase()).sort().join('-');
}

export function destinationFor(countryCodes: string[]): DestinationDef {
  const id = destinationIdFor(countryCodes);
  const known = KNOWN[id];
  const codes = id.split('-');
  return {
    id,
    name: known?.name ?? codes.map((c) => COUNTRY_NAMES[c] ?? c).join(' & '),
    countryCodes: codes,
    sortOrder: known?.sortOrder ?? 100,
  };
}
