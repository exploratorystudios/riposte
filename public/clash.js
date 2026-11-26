/* clash.js — visual effects engine for RIPOSTE.
 * 1) BG: a fullscreen WebGL fragment shader (drifting ember fog) behind everything.
 * 2) ClashFX: a canvas-2D particle + shockwave system for the reveal "Clash".
 * Both degrade gracefully (BG falls back to a CSS-ish gradient if WebGL is absent).
 */

/* =========================================================================
 *  WEBGL BACKGROUND SHADER
 * ========================================================================= */
const BG = (() => {
  const canvas = document.getElementById('bg-canvas');
  let gl, program, startTime, raf;
  let uTime, uRes, uFlash;
  let flash = 0;

  const VERT = `
    attribute vec2 p;
    void main() { gl_Position = vec4(p, 0.0, 1.0); }
  `;

  // Moody dark-steel fog with slow gold embers and a vignette.
  const FRAG = `
    precision highp float;
    uniform vec2 uRes;
    uniform float uTime;
    uniform float uFlash;

    // hash / value noise
    float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453); }
    float noise(vec2 p){
      vec2 i = floor(p), f = fract(p);
      vec2 u = f*f*(3.0-2.0*f);
      return mix(mix(hash(i+vec2(0,0)), hash(i+vec2(1,0)), u.x),
                 mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), u.x), u.y);
    }
    float fbm(vec2 p){
      float v = 0.0, a = 0.5;
      for(int i=0;i<5;i++){ v += a*noise(p); p *= 2.03; a *= 0.5; }
      return v;
    }

    void main(){
      vec2 uv = gl_FragCoord.xy / uRes.xy;
      vec2 p = uv;
      p.x *= uRes.x / uRes.y;

      float t = uTime * 0.04;
      float fog = fbm(p*2.2 + vec2(t, t*0.6));
      fog += 0.5 * fbm(p*4.5 - vec2(t*0.8, t));

      // base dark steel-to-black gradient
      vec3 base = mix(vec3(0.02,0.025,0.045), vec3(0.05,0.05,0.075), uv.y);
      // gold fog tint
      vec3 gold = vec3(0.85,0.66,0.30);
      vec3 col = base + gold * pow(fog, 3.0) * 0.18;

      // rising embers
      float embers = 0.0;
      for(int i=0;i<3;i++){
        float fi = float(i);
        vec2 ep = p * (3.0 + fi) ;
        ep.y += uTime * (0.10 + fi*0.05);
        ep.x += sin(uTime*0.3 + fi)*0.2;
        float n = noise(ep);
        embers += smoothstep(0.93, 1.0, n) * (0.6 - fi*0.15);
      }
      col += gold * embers * 1.4;

      // central glow + clash flash
      float d = distance(uv, vec2(0.5,0.5));
      col += gold * (0.05 / (d+0.25));
      col += vec3(1.0,0.92,0.7) * uFlash * (0.18/(d+0.18));

      // vignette
      col *= smoothstep(1.15, 0.35, d);

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn(gl.getShaderInfoLog(s)); return null;
    }
    return s;
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(innerWidth * dpr);
    canvas.height = Math.floor(innerHeight * dpr);
    if (gl) gl.viewport(0, 0, canvas.width, canvas.height);
  }

  function init() {
    gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) { canvas.style.background = 'radial-gradient(circle at 50% 40%, #14121f, #05060a)'; return; }
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) { canvas.style.background = 'radial-gradient(circle at 50% 40%, #14121f, #05060a)'; return; }
    program = gl.createProgram();
    gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program);
    gl.useProgram(program);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    uTime = gl.getUniformLocation(program, 'uTime');
    uRes = gl.getUniformLocation(program, 'uRes');
    uFlash = gl.getUniformLocation(program, 'uFlash');

    resize();
    window.addEventListener('resize', resize);
    startTime = performance.now();
    loop();
  }

  function loop() {
    raf = requestAnimationFrame(loop);
    if (!gl) return;
    flash *= 0.90;
    gl.uniform1f(uTime, (performance.now() - startTime) / 1000);
    gl.uniform2f(uRes, canvas.width, canvas.height);
    gl.uniform1f(uFlash, flash);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  return {
    init,
    pulse(v = 1) { flash = Math.min(2, flash + v); },
  };
})();

/* =========================================================================
 *  CLASH PARTICLE / SHOCKWAVE ENGINE (canvas 2D)
 * ========================================================================= */
const ClashFX = (() => {
  let canvas, ctx, raf;
  let particles = [];
  let shockwaves = [];
  let slashes = [];
  let flashAlpha = 0;
  let shakeRef = null; // element to shake
  let running = false;

  function init(canvasEl, shakeTarget) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d');
    shakeRef = shakeTarget;
    resize();
    window.addEventListener('resize', resize);
  }

  function resize() {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(r.width * dpr));
    canvas.height = Math.max(1, Math.floor(r.height * dpr));
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function rand(a, b) { return a + Math.random() * (b - a); }

  function spawnSparks(x, y, opts) {
    const n = opts.count;
    for (let i = 0; i < n; i++) {
      const ang = opts.angle != null
        ? opts.angle + rand(-opts.spread, opts.spread)
        : rand(0, Math.PI * 2);
      const speed = rand(opts.speedMin, opts.speedMax);
      particles.push({
        x, y,
        vx: Math.cos(ang) * speed,
        vy: Math.sin(ang) * speed,
        life: 1, decay: rand(0.012, 0.03),
        size: rand(opts.sizeMin, opts.sizeMax),
        color: opts.color,
        gravity: opts.gravity ?? 0.05,
        trail: opts.trail,
        spark: opts.spark,
      });
    }
  }

  // Public: trigger a clash burst. opts:
  //   x,y (CSS px within canvas), color, intensity (0..1+), type, riposte
  function burst(opts) {
    const x = opts.x, y = opts.y;
    const I = opts.intensity ?? 1;
    const color = opts.color || '#ffd27a';

    flashAlpha = Math.min(1, 0.45 + 0.4 * I);
    BG.pulse(0.8 + I);

    // central shockwave ring(s)
    shockwaves.push({ x, y, r: 8, max: 180 + 160 * I, life: 1, decay: 0.022, color, width: 5 + 4 * I });
    if (opts.riposte) {
      shockwaves.push({ x, y, r: 4, max: 240 * I + 120, life: 1, decay: 0.018, color: '#f4d488', width: 3 });
    }

    // radial spark burst
    spawnSparks(x, y, {
      count: Math.floor(60 + 90 * I),
      speedMin: 2, speedMax: 9 + 8 * I,
      sizeMin: 1, sizeMax: 3.5,
      color, gravity: 0.06, trail: true, spark: true,
    });
    // white-hot core
    spawnSparks(x, y, {
      count: 24, speedMin: 1, speedMax: 5,
      sizeMin: 1.5, sizeMax: 4, color: '#fff6e0', gravity: 0.02, trail: false, spark: true,
    });

    // blade-slash streaks
    const slashCount = opts.riposte ? 3 : 2;
    for (let i = 0; i < slashCount; i++) {
      const ang = rand(-0.5, 0.5) + (i % 2 ? Math.PI * 0.25 : -Math.PI * 0.25);
      slashes.push({ x, y, ang, len: 0, maxLen: rand(120, 220) * (0.7 + I), life: 1, decay: 0.05, color: i === 0 ? '#fff' : color });
    }

    screenShake(8 + 14 * I);
    ensureRunning();
  }

  // directional spray (e.g. blood/impact toward the loser)
  function spray(x, y, angle, opts = {}) {
    spawnSparks(x, y, {
      count: opts.count || 30,
      angle, spread: opts.spread || 0.5,
      speedMin: 4, speedMax: 12,
      sizeMin: 1.5, sizeMax: 4,
      color: opts.color || '#e2574a',
      gravity: 0.12, trail: true, spark: true,
    });
    ensureRunning();
  }

  function screenShake(mag) {
    if (!shakeRef) return;
    const start = performance.now();
    const dur = 380;
    function step() {
      const t = (performance.now() - start) / dur;
      if (t >= 1) { shakeRef.style.transform = ''; return; }
      const m = mag * (1 - t);
      shakeRef.style.transform = `translate(${rand(-m, m)}px, ${rand(-m, m)}px)`;
      requestAnimationFrame(step);
    }
    step();
  }

  function ensureRunning() {
    if (!running) { running = true; loop(); }
  }

  function loop() {
    raf = requestAnimationFrame(loop);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';

    // flash
    if (flashAlpha > 0.001) {
      ctx.globalCompositeOperation = 'source-over';
      const g = ctx.createRadialGradient(w/2, h/2, 0, w/2, h/2, Math.max(w, h) * 0.6);
      g.addColorStop(0, `rgba(255,245,220,${flashAlpha})`);
      g.addColorStop(1, 'rgba(255,245,220,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      flashAlpha *= 0.86;
      ctx.globalCompositeOperation = 'lighter';
    }

    // shockwaves
    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const s = shockwaves[i];
      s.r += (s.max - s.r) * 0.10;
      s.life -= s.decay;
      if (s.life <= 0) { shockwaves.splice(i, 1); continue; }
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.strokeStyle = withAlpha(s.color, s.life);
      ctx.lineWidth = s.width * s.life;
      ctx.shadowBlur = 20; ctx.shadowColor = s.color;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    // slashes
    for (let i = slashes.length - 1; i >= 0; i--) {
      const s = slashes[i];
      s.len += (s.maxLen - s.len) * 0.35;
      s.life -= s.decay;
      if (s.life <= 0) { slashes.splice(i, 1); continue; }
      const dx = Math.cos(s.ang), dy = Math.sin(s.ang);
      ctx.beginPath();
      ctx.moveTo(s.x - dx * s.len / 2, s.y - dy * s.len / 2);
      ctx.lineTo(s.x + dx * s.len / 2, s.y + dy * s.len / 2);
      ctx.strokeStyle = withAlpha(s.color, s.life);
      ctx.lineWidth = 3 * s.life + 0.5;
      ctx.shadowBlur = 16; ctx.shadowColor = s.color;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    // particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.vy += p.gravity;
      p.vx *= 0.985; p.vy *= 0.985;
      p.x += p.vx; p.y += p.vy;
      p.life -= p.decay;
      if (p.life <= 0) { particles.splice(i, 1); continue; }
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = p.color;
      if (p.spark) { ctx.shadowBlur = 8; ctx.shadowColor = p.color; }
      if (p.trail) {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 1.5, p.y - p.vy * 1.5);
        ctx.lineWidth = p.size;
        ctx.strokeStyle = p.color;
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    if (particles.length === 0 && shockwaves.length === 0 && slashes.length === 0 && flashAlpha <= 0.001) {
      running = false; cancelAnimationFrame(raf);
      ctx.clearRect(0, 0, w, h);
    }
  }

  function withAlpha(hex, a) {
    // accepts #rrggbb
    const h = hex.replace('#', '');
    const r = parseInt(h.substring(0, 2), 16);
    const g = parseInt(h.substring(2, 4), 16);
    const b = parseInt(h.substring(4, 6), 16);
    return `rgba(${r},${g},${b},${Math.max(0, a)})`;
  }

  return { init, burst, spray, screenShake };
})();

window.BG = BG;
window.ClashFX = ClashFX;
