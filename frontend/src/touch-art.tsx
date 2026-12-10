import { memo, useId, type CSSProperties } from 'react';

// The Still Here illustration from reference/prototype.html.
export const TouchArt = memo(function TouchArt() {
  const id = useId();
  const paint = (color: string) => 'url(#' + id + '-' + color + ')';
  return (
    <svg className="touch-illustration" aria-hidden="true" viewBox="0 0 400 222" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id={id + "-sage"} x1="0" y1="1" x2="1" y2="0"><stop stopColor="#758f80"/><stop offset=".62" stopColor="#b5c8af"/><stop offset="1" stopColor="#e1e6ce"/></linearGradient><linearGradient id={id + "-rose"} x1="1" y1="0" x2="0" y2="1"><stop stopColor="#ad7c73"/><stop offset=".55" stopColor="#d6a398"/><stop offset="1" stopColor="#efc7b5"/></linearGradient><radialGradient id={id + "-glow"}><stop stopColor="#fff5d9" stopOpacity=".95"/><stop offset=".18" stopColor="#f6dfb1" stopOpacity=".68"/><stop offset=".55" stopColor="#f6dfb1" stopOpacity=".18"/><stop offset="1" stopColor="#f6dfb1" stopOpacity="0"/></radialGradient></defs>
<g className="orbit-breathe"><circle className="orbit-outline" cx="202" cy="78" r="34"/><circle className="orbit-outline" cx="202" cy="78" r="61" stroke-dasharray="2 7"/><ellipse className="orbit-outline" cx="200" cy="96" rx="115" ry="65" transform="rotate(-20 200 96)"/><g className="orbit-rot"><circle className="orbital-mark" cx="200" cy="30" r="2.5"/><circle className="orbital-mark" cx="249" cy="126" r="1.6"/></g></g><circle cx="70" cy="40" r="1.5" className="orbital-mark"/><circle cx="333" cy="147" r="1.5" className="orbital-mark"/><circle cx="287" cy="183" r="1" className="orbital-mark"/>
<g className="left-arrival"><g className="left-breathe" strokeLinecap="round" strokeLinejoin="round">
{/* The small and ring fingers sit behind the palm. Their rounded ends and bent joints remain visible. */}
<path d="M75 143 C79 128 90 112 102 101 C111 92 121 87 130 84 C136 82 141 85 140 90 C139 96 128 101 120 108 L107 129 L100 149Z" fill="#8fa997" stroke="#7f9986" strokeWidth=".65"/>
<path d="M96 137 C103 122 110 107 120 94 C126 85 132 81 140 78 C145 76 150 78 151 82 C153 87 147 91 142 96 C135 102 132 113 128 126 L121 143Z" fill="#a9bda4" stroke="#829c89" strokeWidth=".7"/>
{/* Middle finger, gently curved toward the palm, seen in profile. */}
<path d="M123 143 C130 131 137 118 140 104 C142 92 139 82 144 72 C147 66 151 64 155 66 C160 68 159 75 158 81 C157 89 161 97 158 109 C156 125 149 139 140 151Z" fill={paint("sage")} stroke="#829b86" strokeWidth=".75"/>
<path d="M148 70 C149 66 154 65 156 68 L156 75 Q152 77 148 74Z" fill="#bd8c80" opacity=".8"/>
{/* Palm and wrist, continuing into the long relaxed index finger. */}
<path d="M-15 203 C10 191 33 177 51 160 C65 145 70 127 84 116 C98 105 111 101 125 97 C133 95 138 97 138 102 C138 107 131 111 124 114 L111 121 C120 124 130 124 139 121 C152 114 163 103 175 94 L192 81 C196 77 201 75 204 78 C207 81 204 85 199 89 L185 102 C175 111 169 120 160 131 C151 143 149 157 136 169 C125 180 106 183 89 189 C57 201 23 224 -15 244Z" fill={paint("sage")} stroke="#799381" strokeWidth=".9"/>
{/* Thumb crosses the palm; base, thenar pad and joint transitions. */}
<path d="M76 155 C84 143 94 128 105 121 C115 114 127 111 133 103" fill="none" stroke="#78927f" strokeOpacity=".6" strokeWidth=".9"/>
<path d="M108 121 C116 125 121 132 119 139 C117 149 108 156 101 159 M127 129 C133 129 139 126 145 122 M123 151 C133 147 139 140 144 134 M91 171 Q111 173 123 161" fill="none" stroke="#738f7c" strokeOpacity=".55" strokeWidth=".9"/>
<path d="M126 94 Q132 91 135 95 Q135 99 130 102 L126 101Z" fill="#bf8e82" opacity=".76"/>
<path d="M194 81 Q200 76 203 79 Q204 81 201 84 L197 86Z" fill="#c18e81" opacity=".85"/>
<path d="M174 98 L178 103 M160 113 L163 117 M145 86 L154 88" stroke="#78917e" strokeWidth=".8" opacity=".42" fill="none"/>
<path d="M-8 217 C24 201 48 184 67 165" fill="none" stroke="#e1e6ce" strokeOpacity=".23" strokeWidth="1.2"/>
</g></g>
<g className="right-arrival"><g className="right-breathe" strokeLinecap="round" strokeLinejoin="round">
{/* Little finger and ring finger behind the other fingers. */}
<path d="M292 50 C283 61 276 77 270 88 C265 98 260 107 255 113 C252 118 253 123 258 123 C264 123 272 112 277 105 L295 79 C302 70 308 62 311 56Z" fill="#b78479" stroke="#a77469" strokeWidth=".7"/>
<path d="M276 44 C265 57 258 68 250 81 L238 102 C235 108 235 114 240 116 C247 119 252 109 256 104 L274 81 C281 72 287 62 294 55Z" fill="#c18e82" stroke="#a8786e" strokeWidth=".7"/>
{/* Middle finger: bends at the knuckle, relaxed below the index. */}
<path d="M258 39 C246 49 235 61 227 74 C220 85 216 93 211 102 C208 108 210 113 215 113 C221 112 225 104 229 99 L247 78 C256 69 263 64 272 58 L283 45Z" fill={paint("rose")} stroke="#a8786e" strokeWidth=".8"/>
{/* Back of hand and index finger, with a continuous anatomical wrist line. */}
<path d="M416 12 C388 13 361 16 337 12 C318 8 301 5 286 5 C269 4 254 12 239 22 C225 31 214 42 204 53 C198 61 193 69 194 74 C195 79 200 82 205 78 C210 74 214 68 220 63 L238 50 C248 42 257 39 265 36 C263 44 260 53 260 59 C264 69 277 76 291 78 C310 80 325 73 342 70 C367 66 391 67 416 69Z" fill={paint("rose")} stroke="#ae7d72" strokeWidth=".85"/>
{/* Thumb follows the natural curve from the wrist across the palm. */}
<path d="M304 25 C288 32 279 44 269 55 C261 65 254 78 250 86 C246 95 247 103 254 106 C261 110 267 106 272 99 L284 84 C289 78 294 75 300 75 C309 62 313 45 304 25Z" fill={paint("rose")} stroke="none"/><path d="M304 25 C288 32 279 44 269 55 C261 65 254 78 250 86 C246 95 247 103 254 106 C261 110 267 106 272 99 L284 84 C289 78 294 75 300 75" fill="none" stroke="#a8786e" strokeOpacity=".65" strokeWidth=".85"/>
<path d="M245 48 Q251 43 257 44 M222 62 L227 67 M208 55 L213 59 M236 79 L241 82 M263 85 L269 89 M276 17 Q285 20 291 28 M306 18 Q315 30 315 40" fill="none" stroke="#a8786e" strokeOpacity=".46" strokeWidth=".9"/>
<path d="M195 72 Q194 77 200 79 L205 75 Q204 71 201 70Z" fill="#f0c7b1" opacity=".7"/>
<path d="M251 91 C254 86 260 86 265 90 L261 100 Q255 104 251 100Z" fill="#edc0ac" opacity=".75"/>
<path d="M343 20 Q375 25 403 21" stroke="#f1d0bc" strokeOpacity=".27" strokeWidth="1.2" fill="none"/>
</g></g>
<circle className="contact-ring" cx="202" cy="78" r="39"/><circle className="contact-ring second" cx="202" cy="78" r="39"/><circle className="contact-light" cx="202" cy="78" r="21" fill={paint("glow")}/><g className="tiny-love" style={{ "--dx": "-14px" } as CSSProperties}><path d="M202 81 C198 78 194 75 196 72 C198 69 201 71 202 73 C204 70 208 69 209 73 C210 76 205 79 202 81Z"/></g><g className="tiny-love h2" style={{ "--dx": "19px" } as CSSProperties}><path d="M202 81 C198 78 194 75 196 72 C198 69 201 71 202 73 C204 70 208 69 209 73 C210 76 205 79 202 81Z"/></g></svg>
  );
});
