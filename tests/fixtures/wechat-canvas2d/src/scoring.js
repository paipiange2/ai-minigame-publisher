export const ROUND_SECONDS = 6;

export const ORBIT_POINTS = [
  [0.50, 0.48],
  [0.36, 0.44],
  [0.64, 0.50],
  [0.44, 0.60],
  [0.58, 0.42]
];

export function nextPoint(hits) {
  return ORBIT_POINTS[hits % ORBIT_POINTS.length];
}
