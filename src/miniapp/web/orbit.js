const paths = {
  orbit:'<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="12" ry="4" transform="rotate(-35 12 12)"/><circle cx="12" cy="12" r="1"/>',
  collapse:'<path d="m5 9 7 7 7-7"/>',
  settings:'<path d="M4 7h3m5 0h8M4 17h8m5 0h3"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>',
  add:'<circle cx="9" cy="8" r="4"/><path d="M2 20v-1a7 6 0 0 1 14 0v1m0-11h6m-3-3v6"/>',
  external:'<path d="M13 4h7v7m0-7L10 14m-1-9H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  speaker:'<path d="M3 9h4l5-4v14l-5-4H3zM16 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14"/>',
  silent:'<path d="M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6"/>',
  mic:'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3"/>',
  muted:'<path d="M9 5a3 3 0 0 1 6 0v6m4 0v1a7 7 0 0 1-.5 2.5M5 11v1a7 7 0 0 0 11 5.7M12 19v3M3 3l18 18"/>',
  interrupt:'<path d="M4 10v4m4-8v12m4-15v18m4-14v10m4-7v4"/>',
  stop:'<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" stroke="none"/>',
  attach:'<path d="M20 11.5l-7.8 7.8a4.6 4.6 0 01-6.5-6.5l8.2-8.2a3 3 0 014.3 4.3l-8.3 8.3a1.4 1.4 0 01-2-2l7.6-7.6"/>',
  send:'<path d="M12 19V5M5 12l7-7 7 7"/>',
  screen:'<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  camera:'<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/>',
};
export const icon = key => `<svg aria-hidden="true" viewBox="0 0 24 24">${paths[key]}</svg>`;

// A ribbon of offset contours; animate the two layers, not individual paths.
let serial = 0;
export function orb() {
  const id = `ribbon-${++serial}`;
  const strands = Array.from({ length:24 }, (_, i) => {
    const t = i / 23;
    return `<ellipse cx="60" cy="60" rx="50" ry="${22 + t * 19}" transform="rotate(${145*t} 60 60)"/>`;
  }).join('');
  return `<span class="orb" aria-hidden="true"><svg viewBox="0 0 120 120">
    <defs><linearGradient id="${id}" x2=".8" y2="1"><stop stop-color="#aaffee"/><stop offset=".38" stop-color="#27edda"/><stop offset=".67" stop-color="#659cff"/><stop offset="1" stop-color="#c09bff"/></linearGradient></defs>
    <g stroke="url(#${id})">${strands}</g><g stroke="url(#${id})">${strands}</g>
  </svg></span>`;
}
