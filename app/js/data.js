// data.js — the preset sets and the fixed copy. Every runtime number in the
// app is measured live; what lives here is only what a card needs to SAY
// before anything has run.

export const REPO = 'https://github.com/arrival-space/splat.js';
// the feedback channel in the top bar — empty hides the button, so a build
// never ships a Discord link that goes nowhere
export const DISCORD = 'https://discord.gg/ATWXzHDRbZ';

/** the sign of arrival.space, for what leads there */
export const ARRIVAL_MARK = '<svg class="enter-mark" aria-hidden="true" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M29.3953 17.408C29.3974 15.1319 28.8196 12.8928 27.7163 10.9021C26.6131 8.91129 25.0207 7.23447 23.0896 6.02986C21.1584 4.82525 18.9522 4.13258 16.679 4.01722C14.4059 3.90186 12.1409 4.36762 10.0977 5.37053C8.05453 6.37345 6.3006 7.88044 5.00145 9.7493C3.70229 11.6182 2.90077 13.7872 2.67251 16.0518C2.44426 18.3164 2.7968 20.6018 3.69688 22.6923C4.59695 24.7828 6.01487 26.6095 7.81681 28H11.2131L11.8429 26.5165C11.8418 26.5157 11.8406 26.5152 11.8393 26.5149L18.1329 11.6902L14.4801 11.6916L9.00327 24.5643C7.57173 23.167 6.59147 21.373 6.18883 19.4135C5.78619 17.454 5.97963 15.4188 6.7442 13.5702C7.50878 11.7217 8.80946 10.1445 10.4786 9.04187C12.1477 7.93927 14.1089 7.36183 16.1092 7.38397C18.1095 7.4061 20.0573 8.0268 21.7017 9.16607C23.346 10.3053 24.6115 11.911 25.3349 13.776C26.0584 15.641 26.2068 17.68 25.7609 19.6301C25.3149 21.5802 24.2952 23.3521 22.8331 24.7173L19.6872 17.3043L18.6266 14.7649L16.7468 19.1231L20.6179 28H24.1831C25.8052 26.7518 27.1189 25.1475 28.0226 23.3109C28.9263 21.4744 29.396 19.4548 29.3953 17.408Z" fill="currentColor"/><path d="M12.9377 28.0001H20.6179L16.7468 19.123L12.9377 28.0001Z" fill="#73D8D4"/></svg>';
export const DATA = '../data/';

export const PRESETS = [
  {
    id: 'truck', name: 'Truck',
    spaceId: '42485456_8883',   // the 60-minute signature model (1.04 M splats, 26.6 dB held-out) — View opens it
    kind: 'Standard test set',
    origin: 'The Tanks & Temples benchmark orbit.',
    links: [
      { label: 'Tanks & Temples', url: 'https://www.tanksandtemples.org/' },
      { label: 'image set', url: 'https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/' },
    ],
    // 000061 is the sequence's easter egg — the photographer in frame. Funny,
    // but a person that exists in ONE image only feeds the loss pure error.
    dir: 'truck', pattern: '{i:6}.jpg', start: 1, count: 100, maxCount: 250, skip: [61],
    blurb: 'A parked truck, circled once on foot. Even spacing, constant light, ' +
           'plenty of sideways movement — close to a textbook capture.',
    approx: '~6 min',
  },
  {
    id: 'camping', name: 'Camping',
    wallOnly: true,   // lives on the Community wall (trained sample) — not in the preset row
    kind: 'Handheld phone video',
    origin: 'A phone-video walk — flaws and all.',
    links: [],
    dir: 'camping', pattern: 'frame_{i:5}.jpg', start: 1, count: 113,
    blurb: 'Every frame of a walking video. Neighbouring frames barely differ, so the ' +
           'solver has to chain landmarks across dozens of them.',
    approx: '~8 min',
  },
  {
    id: 'playroom', name: 'Playroom',
    spaceId: '42485456_5971',
    kind: 'Indoor photo set',
    origin: 'Painted playroom walls — a genuinely hard indoor solve.',
    links: [],
    // keep ALL frames: trimming the unplaced ones cascades more failures
    // (207 -> 197 -> 196 -> 192 measured) — even unplaceable frames carry
    // tracks that chain their neighbours together
    dir: 'playroom', list: 'files.json', count: 100, maxCount: 225,
    blurb: 'Indoor, warm light, and a lot of featureless wall. A few blank-wall shots ' +
           'sit out of every solve — they still help chain the rest together.',
    approx: '~12 min',
  },
  {
    id: 'train', name: 'Train',
    spaceId: '42485456_1482',
    kind: 'Standard test set',
    origin: 'The Tanks & Temples Train sequence.',
    links: [
      { label: 'Tanks & Temples', url: 'https://www.tanksandtemples.org/' },
      { label: 'image set', url: 'https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/' },
    ],
    dir: 'train', pattern: '{i:5}.jpg', start: 1, count: 84, maxCount: 301,
    blurb: 'More photos of a harder subject: dark paint, repeating windows, and a seam ' +
           'where the shoot was interrupted and picked up again.',
    approx: '~10 min',
  },
  {
    id: 'bicycle', name: 'Bicycle',
    spaceId: '42485456_4455',
    kind: 'Standard test set',
    origin: 'A Mip-NeRF 360 garden orbit around a bench.',
    links: [
      { label: 'Mip-NeRF 360', url: 'https://jonbarron.info/mipnerf360/' },
    ],
    dir: 'bicycle', list: 'files.json', count: 194,
    blurb: 'Spokes, grass and leaves — the thin geometry that breaks most ' +
           'reconstructions. A couple of photos sit out; the rest chain cleanly.',
    approx: '~6 min',
  },
  {
    id: 'bar', name: 'Bar',
    spaceId: '42485456_4311',   // the v6 showcase (3.5 M live splats, 200k, relocation to the end) — View opens it
    kind: '360 panorama walk',
    badge: '360',
    origin: 'A real bar, walked with a 360 camera (CC BY-NC-SA).',
    links: [
      { label: '360Roam', url: 'https://huajianup.github.io/research/360Roam/' },
    ],
    dir: 'bar360/web', pattern: '0_{i:4}.jpg', start: 0, count: 30, maxCount: 152,
    blurb: 'Equirectangular panoramas, sliced into six-camera rigs on the fly — each pano ' +
           'is one pose looking everywhere at once. Dim light, glass and mirrors included.',
    approx: '~7 min',
  },
  {
    id: 'synthetic', name: 'Synthetic Corner',
    spaceId: '42485456_9715',
    kind: 'Rendered test set',
    origin: '12 rendered views — the clean case.',
    links: [],
    dir: 'synthetic', pattern: 'synthetic_{i:2}.png', start: 0, count: 12,
    blurb: 'Nothing is noisy, nothing is blurry. The cameras are solved from scratch ' +
           'like everywhere else — rendered input just makes every error visible.',
    approx: '~2 min',
  },
];

/** A set made of the visitor's own photographs — the primary path. */
export function ownSet(files, urls) {
  const n = files.length;
  return {
    id: '__own', name: 'Your photos',
    kind: 'Your own photos',
    links: [],
    files, urls, count: n,
    blurb: '',
  };
}

export const HOLD_HELP =
  'One photograph is held back from training and only ever scored, never learned from. ' +
  'Its score is the honest one — it says whether the model understood the scene or ' +
  'memorised the pictures.';
