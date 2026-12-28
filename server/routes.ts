/**
 * Where each route goes from each stand. bustimes.org gives a departure only a line and a
 * "direction", which for a circular bus is just "King's Lynn", so the page and the AI
 * assistant both rely on this table. A mistake here sends someone to the wrong place.
 *
 * After any change to it, and when the bus companies change routes, run `npm run check-routes`.
 * It compares the table with the stops of every trip on bustimes.org.
 *
 * Imported by the server and by the page, so keep it free of other imports.
 */
interface Route {
  /** Places that every bus on this route goes to after leaving the stand, in order. */
  goesTo: string[];
  /** Places that only some of its buses go to. Never offer the route for these. */
  sometimes?: string[];
}

const COAST = ['Castle Rising', 'Dersingham', 'Ingoldisthorpe', 'Snettisham', 'Heacham'];
const COAST_TO_LYNN = [...COAST].reverse();
const BEYOND_HUNSTANTON = ['Old Hunstanton', 'Holme next the Sea', 'Thornham', 'Brancaster', 'Burnham Market', 'Wells-next-the-Sea', 'Little Walsingham', 'Fakenham'];

export const ROUTES: Record<string, Record<string, Route>> = {
  // Hunstanton Stand A
  '2900H5315': {
    '33': { goesTo: ['Heacham', 'Docking', 'Great Bircham', 'Hospital', 'Gaywood', "King's Lynn"] },
    '34': { goesTo: [...COAST_TO_LYNN, 'Hospital', 'Gaywood', "King's Lynn"] },
    '35': { goesTo: [...COAST_TO_LYNN, 'Sandringham House', 'South Wootton', "King's Lynn"] },
    '36': { goesTo: [...COAST_TO_LYNN, 'South Wootton', "King's Lynn"] },
  },
  // Hunstanton Stand B
  '2900H5314': {
    '33A': { goesTo: ['Hunstanton'] },
    '33B': { goesTo: ['Old Hunstanton', 'Ringstead', 'Hunstanton'] },
    '36': { goesTo: BEYOND_HUNSTANTON },
  },
  // King's Lynn Stand C
  '2900K13139': {
    '2': { goesTo: ['North Lynn'] },
    '3': { goesTo: ['Gaywood', 'South Wootton', 'North Wootton'] },
  },
  // King's Lynn Stand E
  '2900K13141': {
    '33': {
      goesTo: ['Great Bircham', 'Docking', 'Heacham'],
      sometimes: ['Gaywood', 'Hospital', 'South Wootton', 'Hunstanton'],
    },
    '34': { goesTo: ['Gaywood', 'Hospital', ...COAST, 'Hunstanton'] },
    '35': { goesTo: ['South Wootton', 'Sandringham House', ...COAST, 'Hunstanton'] },
    '36': { goesTo: ['South Wootton', ...COAST, 'Hunstanton', ...BEYOND_HUNSTANTON], sometimes: ['Gaywood'] },
    '44': { goesTo: ['South Wootton', 'Hospital'] },
  },
  // King's Lynn Stand G
  '2900K13143': {
    '41': { goesTo: ['Gaywood', 'Hospital', 'Fairstead'] },
    '42': { goesTo: ['Gaywood', 'Fairstead'] },
  },
  // King's Lynn Stand H
  '2900K13144': {
    '3H': { goesTo: ['South Lynn'] },
    '4': { goesTo: ['Gaywood', 'North Lynn'] },
    '5': { goesTo: ['Gaywood'] },
    '32': { goesTo: ['Middleton', 'East Winch', 'Narborough', 'Swaffham'] },
    '47': { goesTo: ['South Lynn', 'Wiggenhall St Germans'] },
  },
};

/** True only if every bus on this line goes from the stand to the place. An unknown line never does. */
export function goesTo(stand: string, line: string, place: string): boolean {
  const routes = ROUTES[stand];
  return routes !== undefined && Object.hasOwn(routes, line) && routes[line]!.goesTo.includes(place);
}

/** The King's Lynn stands with a route that goes to the place. */
export function lynnStandsFor(place: string): string[] {
  return Object.keys(ROUTES).filter(
    (stand) => stand.startsWith('2900K') && Object.keys(ROUTES[stand]!).some((line) => goesTo(stand, line, place)),
  );
}

/** Where a stand's routes go, in words for the AI assistant. */
export function describeRoutes(stand: string): string {
  return Object.entries(ROUTES[stand] ?? {})
    .map(([line, route]) =>
      `Route ${line} goes to ${route.goesTo.join(', ')}${route.sometimes ? ` (only some go to ${route.sometimes.join(', ')})` : ''}`)
    .join('; ');
}
