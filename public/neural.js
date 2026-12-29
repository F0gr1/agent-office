// One fixed vector mesh. Only opacity, dash offset and the outer ring animate.
// The two hemispheres are artwork, not model internals or sampled machine data.
const outline =
  'M234 54 C235 22 191 16 171 34 Q145 28 129 51 Q99 51 91 80 Q65 89 65 118 Q43 137 57 163 Q47 186 67 199 Q69 227 98 232 Q118 257 145 241 C167 251 188 229 187 210 Q199 218 212 234 Q226 253 225 279 L239 279 L238 220 Q232 205 235 178 Q238 148 234 127 Q238 101 234 86 Z';
const folds = [
  'M171 34 Q152 63 183 70 T202 108 Q191 125 171 117 T135 133',
  'M91 80 Q130 70 133 93 C135 120 100 106 95 133 Q92 153 113 160 T119 197 Q112 212 88 209',
  'M65 118 Q82 108 88 101',
  'M57 163 Q65 152 80 160 T98 185',
  'M129 51 Q122 67 146 74 T168 99',
  'M98 232 C123 238 141 213 145 190 S179 175 198 155 Q211 138 234 149',
  'M145 241 Q133 221 157 213 T179 184',
  'M187 210 Q184 191 202 181 T222 162',
  'M234 86 C222 70 195 85 194 53',
  'M113 160 Q121 138 151 149 T170 128',
  'M235 178 Q210 198 228 223',
];
const channels = [
  'M12 158 H87 L120 125 L164 144 L200 115 L227 115',
  'M29 101 H115 L147 77 L166 90 L214 49',
  'M9 221 H113 L144 194 L185 199 L206 176 L232 176',
  'M227 244 L203 213 L173 206 L140 155 L84 160 L53 129 H24',
  'M234 76 L187 105 L148 93 L136 145 L171 167 L146 219 L115 225',
];

function mesh() {
  // Jittered triangular lattice keeps the silhouette stable between renders.
  let seed = 711;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let lines = '',
    nodes = '',
    sparks = '';
  let last = [];
  for (let y = 0; y < 24; y++) {
    const row = [];
    for (let x = 0; x < 18; x++) {
      const point = [
        Math.round(32 + (x + rand() * 0.87) * 13),
        Math.round(14 + (y + rand() * 0.88) * 12),
      ];
      const near = [row[x - 1], last[x], last[x + (y % 2 ? 1 : -1)]].filter(Boolean);
      if (near.length) lines += 'M' + point + near.map((p) => 'L' + p + 'M' + point).join('');
      nodes += 'M' + point + 'h.1';
      if (rand() < 0.09) sparks += 'M' + point + 'h.1';
      row.push(point);
    }
    last = row;
  }
  return { lines, nodes, sparks };
}

export function neuralMesh() {
  const { lines, nodes, sparks } = mesh();
  const paths = channels.join(' ');
  const grooves = folds.join(' ');
  return `<svg viewBox="0 0 480 300" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <clipPath id="cortex"><path d="${outline}"/></clipPath>
      <radialGradient id="brain-fade"><stop stop-color="#48ffe3" stop-opacity=".19"/><stop offset="1" stop-color="#00cbad" stop-opacity="0"/></radialGradient>
      <filter id="neon" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="3.4"/></filter>
      <g id="hemisphere" stroke="currentColor" stroke-linejoin="round">
        <g opacity=".35"><path d="${paths}" stroke-width=".75"/>
          <path d="M12 158h1 M29 101h1 M9 221h1 M24 129h1" stroke-linecap="round" stroke-width="4"/>
        </g>
        <path d="${outline}" fill="#062227" stroke-width="6" filter="url(#neon)" opacity=".55"/>
        <path d="${outline}" fill="#051b21" stroke-width="1.6"/>
        <g clip-path="url(#cortex)" stroke-linecap="round">
          <path d="${lines}" stroke-width=".78" opacity=".64"/>
          <path d="${grooves}" stroke="#001216" stroke-width="9" opacity=".84"/>
          <path d="${grooves}" stroke-width="1.8" opacity=".75"/>
          <path d="${nodes}" stroke-width="2.6"/>
          <path d="${sparks}" stroke-width="11" filter="url(#neon)"/>
          <path d="${sparks}" stroke="#e7fffc" stroke-width="4"/>
          <path d="${paths}" stroke-width="1.1" opacity=".84"/>
        </g>
      </g>
    </defs>
    <ellipse cx="240" cy="144" rx="240" ry="149" fill="url(#brain-fade)"/>
    <g stroke="currentColor">
      <circle cx="240" cy="146" r="143" stroke-dasharray="2 8" opacity=".6"/>
      <circle class="orbit" cx="240" cy="146" r="139" stroke-width="2" stroke-dasharray="42 22 2 8 8 72 66 30" opacity=".55"/>
      <path d="M240 0v18 M240 284v16 M0 142h42 M438 142h42 M45 54h10 M50 49v10 M425 54h10 M430 49v10 M45 257h10 M50 252v10 M425 257h10 M430 252v10" opacity=".65"/>
    </g>
    <g class="synapses">
      <use href="#hemisphere"/>
      <use href="#hemisphere" transform="translate(480 0) scale(-1 1)" color="#58caff"/>
    </g>
    <g class="impulses" stroke="white" stroke-width="2.5" stroke-linecap="round">
      <path d="${paths}"/><path d="${paths}" transform="translate(480 0) scale(-1 1)"/>
    </g>
  </svg>`;
}
