// CPU particle simulation. One LayerSim per Layer holds a struct-of-arrays buffer
// (`data`, stride = sum of field components). Alive particles occupy [0, count);
// death is a swap-remove. Each frame: process emissions (spawn), then age + run
// the evolver pipeline. Particles born this frame evolve only for the part of the
// frame after their spawn instant (the engine's EvolveNewborns pass).
//
// Emissions are the spawn engine (CActionInstanceParticleSpawnerBase): a root layer
// gets one emission per loop, and events (OnDeath, script triggers) queue emissions at
// a world position. Duration 0 is an instant Burst; otherwise a Stream places its
// particles at even sub-frame instants, flux-modulated by an attribute and/or a curve.
import { TurbulenceSampler } from './curves.js';

const f32 = Math.fround;
const MAX = 20000;      // per-layer particle cap

// Collision surface properties the engine uses when the scene supplies none
// (IParticleScene defaults): restitution 1 combined by Multiply, friction 0 by Average.
const SURF = { rest: 1, fS: 0, fK: 0, restMode: 'Multiply', fricMode: 'Average' };
function combine(mode, a, b) {
  switch (mode) {
    case 'Average': return (a + b) * 0.5;
    case 'Multiply': return a * b;
    case 'Min': return Math.min(a, b);
    case 'Max': return Math.max(a, b);
    default: return a;
  }
}
const MAX_EMISSIONS = 128;
export const FLOOR_DROP = 1;   // preview ground, this far below the emitter

export class System {
  constructor(effect, rng = Math.random) {
    this.effect = effect;
    this.rng = rng;
    this.warn = effect.warn || ((message) => console.warn(`pkfx: ${message}`));
    // World offset applied to root spawns. The preview moves this when the user drags
    // the emitter; localspace-attached layers follow it via emitterDelta.
    this.emitter = new Float32Array(3);
    this._emitterPrev = new Float32Array(3);
    this.emitterDelta = new Float32Array(3);
    // camera position and target, set by the viewer; axial Rotation and view.* read them
    this.camPos = null;
    this.camTarget = null;
    /* The game world stands in for as an invisible ground 1 unit below the effect: the
       engine asks its scene for the first hit along a ray, and world collisions (the
       Collisions evolver without a Collider, Physics WorldInteractionMode) land here.
       Effects sit on a character or mount, above the ground; a floor at the effect's own
       height caught anything launched downward at the origin. */
    this.sceneIntersect = (o, d, len) => {
      const y0 = this.emitter[1] - FLOOR_DROP;
      if (!(d[1] < 0) || o[1] < y0) return null;
      const t = (o[1] - y0) / -d[1];
      return t <= len ? { t, n: [0, 1, 0] } : null;
    };
    this.attributes = effect.attributes || {};
    this.layers = effect.layers.map((l) => { const ls = new LayerSim(l, rng); ls.sys = this; ls.attributes = this.attributes; return ls; });
    // every turbulence sampler needs the running time for animation
    this._turb = [];
    for (const ls of this.layers) for (const s of Object.values(ls.L.samplers)) if (s instanceof TurbulenceSampler) this._turb.push(s);
    this.time = 0;
    this.clock = 0;   // scene.Time: total seconds, not reset when the effect restarts
    // spatial layers: name -> [{ p, f }]. Double-buffered like CParticleSpatialStorage_MainMemory
    // ::Update: SpatialInsertion writes `_spatialNext` while Flocking and spatialLayers.* read
    // `spatial`, the previous frame's inserts; the buffers swap at the start of each frame.
    // (La Creatura: the editor caps its legs at 10, which only the swap reproduces.)
    this.spatial = new Map();
    this._spatialNext = new Map();
    // the engine's action clock: single precision, put right when it drifts by over 1 ms
    this._from = this._now = this._exact = 0;
    this.nextId = 0;  // SelfIDs, and (negated) spawner-instance ids for ribbon grouping
    this.reset();
  }

  reset() {
    this.time = 0;
    this.nextId = 0;
    const picks = pickAlternatives(this.layers.map((l) => l.L.spawn).filter(Boolean), this.rng);
    const rolls = new Map();
    for (const l of this.layers) {
      l.clear();
      const spec = l.L.spawn;
      if (!spec) continue;
      if (spec.group && picks.get(spec.group.id) !== spec.group.alt) continue;
      l.queueEmission(spec, null, null, null, rolls, null, true);
    }
  }

  update(dt) {
    this.dt = dt;
    this.time += dt;
    this.clock += dt;
    this._from = this._now;
    this._exact += f32(dt);
    this._now = f32(this._now + f32(dt));
    if (Math.abs(this._exact - this._now) > 1e-3) this._now = f32(this._exact);
    this.emitterDelta[0] = this.emitter[0] - this._emitterPrev[0];
    this.emitterDelta[1] = this.emitter[1] - this._emitterPrev[1];
    this.emitterDelta[2] = this.emitter[2] - this._emitterPrev[2];
    this._emitterPrev.set(this.emitter);
    for (const t of this._turb) t.time = this.time;
    const sp = this.spatial; this.spatial = this._spatialNext; this._spatialNext = sp; sp.clear();

    for (const l of this.layers) { l._fresh = false; l.spawnTick(dt); }
    /* Events raised while layers evolve (script triggers, OnDeath, collisions) start their
       action at once: the executor runs an instance whose start time has come immediately
       (FUN_1805e81a0), so its particles spawn this frame and get their newborn evolve now. */
    for (const l of this.layers) l.update(dt, false);
    for (let pass = 0; pass < 4; pass++) {
      let any = false;
      for (const l of this.layers) if (l._fresh) { l._fresh = false; l.spawnTick(0, true); }
      for (const l of this.layers) if (l._bornPending) { l._bornPending = false; any = true; l.update(dt, true); }
      if (!any) break;
    }
    let anyAlive = false, anyPending = false;
    for (const l of this.layers) {
      if (l.count > 0) anyAlive = true;
      if (l.emissions.length) anyPending = true;
    }
    if (!anyAlive && !anyPending) this.reset();
  }
}

class LayerSim {
  constructor(layer, rng) {
    this.L = layer; this.rng = rng;
    this.stride = layer.stride;
    this.data = new Float32Array(MAX * this.stride);
    this.count = 0;
    this.emissions = [];
    this._prev = layer.prevFields || [];
    this._bornPending = false;
    this._ctx = this.makeCtx();
  }
  clear() { this.count = 0; this.emissions = []; }

  // Position plus every float3 field with a translate/full transform filter: what the
  // spawn transform and Localspace move
  tfFields() {
    return this._tfFields || (this._tfFields = this.L.fields.map((f) => f.name).filter((n) => {
      const fi = this.L.fieldIndex[n];
      return n === 'Position' || (fi.comp === 3 && (fi.tf === 'full' || fi.tf === 'translate'));
    }));
  }
  offsetTf(i, o) {
    if (!(o[0] || o[1] || o[2])) return;
    for (const n of this.tfFields()) { const v = this.getAt(i, n); this.setAt(i, n, [v[0] + o[0], v[1] + o[1], v[2] + o[2]]); }
  }

  // Position plus every float3 field with a rotate/full filter: what a spawn rotation turns
  rotFields() {
    return this._rotFields || (this._rotFields = this.L.fields.map((f) => f.name).filter((n) => {
      const fi = this.L.fieldIndex[n];
      return n === 'Position' || (fi.comp >= 3 && (fi.tf === 'full' || fi.tf === 'rotate'));
    }));
  }
  wideRotFields() {
    return this._wideRotFields || (this._wideRotFields = this.rotFields().filter((n) => this.L.fieldIndex[n].comp === 4));
  }
  // rows r0, r1, r2 are where local X, Y, Z land
  rotateTf(i, [r0, r1, r2]) {
    for (const n of this.rotFields()) {
      const v = this.getAt(i, n), x = v[0] || 0, y = v[1] || 0, z = v[2] || 0;
      this.setAt(i, n, [x * r0[0] + y * r1[0] + z * r2[0], x * r0[1] + y * r1[1] + z * r2[1], x * r0[2] + y * r1[2] + z * r2[2], 0]);
    }
  }
  // Where the event that led to particle i happened, as rows X, Y, Z and place; null when
  // the spawner stands where the effect does
  ownFrame(i) {
    if (!this.field('__own')) return null;
    const v = this.getAt(i, '__own');
    return v[0] ? [1, 4, 7, 10].map((k) => [v[k], v[k + 1], v[k + 2]]) : null;
  }
  intoFrame(i, ev, [x, y, z, p]) {
    const at = (r) => -(p[0] * r[0] + p[1] * r[1] + p[2] * r[2]);
    this.outOfFrame(i, ev, [[x[0], y[0], z[0]], [x[1], y[1], z[1]], [x[2], y[2], z[2]], [at(x), at(y), at(z)]]);
  }
  outOfFrame(i, ev, [r0, r1, r2, p]) {
    const moved = ev.translate ? this.tfFields() : [], turned = ev.rotate ? this.rotFields() : [];
    for (const n of new Set([...turned, ...moved])) {
      const v = this.getAt(i, n), [x, y, z] = v;
      if (turned.includes(n)) for (let k = 0; k < 3; k++) v[k] = x * r0[k] + y * r1[k] + z * r2[k];
      if (moved.includes(n)) for (let k = 0; k < 3; k++) v[k] += p[k];
      this.setAt(i, n, v);
    }
  }

  // Spawn frame of an oriented trail's child, from the parent's axes
  spawnBasis(i, ev) {
    const axis = (n) => { const fi = n && this.field(n); return fi && fi.comp >= 3 && (fi.decl != null || n === 'Position') ? this.getAt(i, n) : null; };
    const front = axis(ev.fwdField), up = axis(ev.upField);
    return front ? facing(front, up) : up ? standing(up) : null;
  }

  // last frame's value of every position field a collision or trail spawner reads
  savePrev(i) { for (const [pf, name] of this._prev) this.setAt(i, name, this.getAt(i, pf)); }

  field(name) { return this.L.fieldIndex[name]; }
  lifeRatio(i) { return this.getAt(i, '__lr')[0]; }

  // Start an emission of `spec` at world `origin` (null -> the moving emitter),
  // optionally seeding spawned particles with an inherited velocity and turning them by
  // `rot` (a trigger's axes). `rolls` shares each action node's random delay between
  // the spawners one start of it reaches. `first`: the effect itself starts.
  queueEmission(spec, origin, vel0, parentSnap, rolls = new Map(), rot = null, first = false, ago = 0) {
    if (this.emissions.length >= MAX_EMISSIONS) return;
    const rng = this.rng;
    const waits = spec.delays.map(([d, rd, id, own, top]) => {
      if (rd && !rolls.has(id)) rolls.set(id, 1 + (rng() * 2 - 1) * rd);
      return [d * (rd ? rolls.get(id) : 1), own, first && top];
    });
    let dur = f32(spec.duration);
    if (isFinite(dur) && dur > 0 && spec.durationDeviation > 0) dur *= 1 + (rng() - 0.5) * spec.durationDeviation;
    let rate = spec.count;
    if (!spec.infinite && spec.totalMode && dur > 0) {
      rate = spec.fluxCurve && spec.fluxCurve.integral ? spec.count * this._curveI(spec) / dur : spec.count * f32(1 / dur);
    }
    this.emissions.push({
      id: -(++this.sys.nextId), spec, duration: dur, burst: dur === 0, rate,
      waits, ago, due: null, own: false, age: 0,
      acc: 1 - spec.firstDelay, roll: -1, emitted: 0,
      origin: origin ? [origin[0], origin[1], origin[2]] : null,
      vel0: vel0 || null,
      parentSnap: parentSnap || null,
      rot,
      flux: 1,
      fresh: true,
    });
    this._fresh = true;
  }

  // Holds an emission back for its next Delay, counted from the end of this frame; the
  // Delay of the effect's own first action counts from the frame's start.
  _wait(e) {
    if (!e.waits.length) return false;
    const [delay, own, top] = e.waits.shift();
    e.due = f32((top ? this.sys._from : this.sys._now) + f32(delay - e.ago)); e.own = own;
    e.ago = Math.max(this.sys._now - e.due, 0);
    return e.ago > 0 ? this._wait(e) : true;
  }

  _curveI(spec) {
    const c = spec.fluxCurve, t = c.curve.t;
    if (spec._I == null) spec._I = t.length ? c.integral(t[0], t[t.length - 1]) : 0;
    return spec._I;
  }

  _attrFlux(spec) {
    if (!spec.fluxAttr) return 1;
    const a = this.attributes && this.attributes[spec.fluxAttr];
    // a declared default of 0 means "off until the game drives it" — preview at 1
    return a && a[0] ? a[0] : 1;
  }

  /* The spawner's layer script (Evaluator, `Run()`), run every frame of the emission:
     its Flux output scales the stream rate and the burst count (FUN_18073f4f0), and
     children read spawner.SpawnCount scaled by it. A script that fails leaves Flux 1. */
  _layerFlux(e) {
    const sc = e.spec.layerScript;
    if (!sc) return 1;
    const v = {
      Flux: [1], Age: [e.age], Life: [e.duration], SpawnCount: [e.spec.count], EmittedCount: [e.emitted],
      LifeRatio: [isFinite(e.duration) && e.duration > 0 ? e.age / e.duration : 0],
    };
    const ctx = {
      getField: (n) => v[n] || null, setField: (n, x) => { v[n] = x; }, hasField: (n) => n in v,
      attribute: (n) => (this.attributes && this.attributes[n]) || null,
      sampler: (n) => this.L.samplers[n] || null,
      spawnerField: (n) => v[n] || [0],
      rand: (a, b) => a + this.rng() * (b - a),
    };
    try { sc.run(ctx); } catch { return (e.flux = 1); }
    return (e.flux = Number.isFinite(v.Flux[0]) ? v.Flux[0] : 1);
  }

  // Particles a stream owes this frame at its base rate (FUN_180740830): dt without a
  // curve; with one, the curve integrated over the frame (or sampled mid-frame, or its
  // keys summed), mapped so FluxFunctionTiledRelativeDuration repeats fit the duration.
  _curveFlux(e, dt) {
    const spec = e.spec, c = spec.fluxCurve;
    if (!c || !c.integral) return dt;
    const f = isFinite(e.duration) ? spec.fluxTile / e.duration : 1 / spec.fluxTile;
    if (!(f > 0) || !isFinite(f)) return dt;
    const frac = (x) => x - Math.floor(x);
    if (!spec.fluxIntegrate && !spec.fluxDiscrete) {
      let x = f * Math.min(e.age + dt * 0.5, e.duration);
      x = spec.fluxTiling ? frac(x) : Math.min(x, 1);
      return (c.sample([x])[0] || 0) * dt;
    }
    const x0 = spec.fluxTiling ? frac(f * e.age) : Math.min(f * e.age, 1);
    let x1 = x0 + f * dt;
    if (!spec.fluxTiling) x1 = Math.min(x1, 1);
    const part = spec.fluxDiscrete ? (a, b) => c.keySum(a, b) : (a, b) => c.integral(a, b);
    let sum;
    if (x1 <= 1) sum = part(x0, x1);
    else {
      const whole = Math.floor(x1) - 1;
      sum = part(x0, 1) + whole * this._curveI(spec) + part(0, x1 - Math.floor(x1));
    }
    return spec.fluxDiscrete ? sum : sum / f;
  }

  /* An action starts at once with a zero-length step: bursts appear with age 0, streams
     begin with the next frame. A delayed one starts in the first frame that begins at or
     after its due time; a spawner's own Delay gives it that whole frame, a folder's starts
     its children anew, with a zero-length step. `freshOnly`: run just those queued
     during this frame. */
  spawnTick(dt, freshOnly) {
    const done = [];
    for (const e of this.emissions) {
      if (freshOnly && !e.fresh) continue;
      let fdt = dt;
      if (e.fresh) {
        e.fresh = false;
        if (this._wait(e)) continue;
        fdt = e.ago;
      } else if (e.due !== null) {
        if (this.sys._from < e.due) continue;
        e.due = null;
        if (!e.own) { if (this._wait(e)) continue; fdt = e.ago; }
      }
      const spec = e.spec;
      const lf = this._layerFlux(e);
      if (e.burst) {
        // CActionInstanceParticleSpawnerBaseBurst: truncated count, no curve flux,
        // every particle pre-aged by how far into the frame the burst was due
        let m = spec.countDeviation > 0 ? 1 + (this.rng() - 0.5) * spec.countDeviation : 1;
        m *= this._attrFlux(spec) * lf;
        const n = Math.trunc(spec.count * m);
        for (let k = 0; k < n; k++) this.spawnFrom(e, n > 1 ? Math.min(k / (n - 1), 1) : 0, k, 0, fdt, 1);
        done.push(e);
        continue;
      }
      // CActionInstanceParticleSpawnerBaseStream
      if (fdt > 0) {
        // single precision, as in the engine: it decides whether a particle due at the
        // very end of the emission still comes
        const cf = f32(f32(this._attrFlux(spec) * lf * f32(this._curveFlux(e, fdt))) * f32(e.rate));
        const time = f32(fdt), rem = Math.min(time, f32(e.duration - e.age));
        if (cf > 1e-10 && rem > 0) {
          const iv = f32(time / cf);
          const emit = (tk) => {
            const age = f32(tk + e.age), lr = f32(age * f32(1 / e.duration));
            this.spawnFrom(e, lr, e.emitted, age, time - tk, tk / time);
          };
          if (!(spec.countDeviation > 0)) {
            const tot = f32(f32(rem * f32(1 / time)) * f32(e.acc + cf)), n = Math.max(0, Math.floor(tot));
            let t = f32(f32(1 - e.acc) * iv);
            for (let k = 0; k < n; k++, t = f32(t + iv)) emit(t = Math.min(t, time));
            e.acc = tot - Math.floor(tot);
          } else {
            // count deviation jitters the spacing of each particle
            const d = spec.countDeviation, lo = Math.max(0, 1 - d * 0.5), hi = Math.min(2, 1 + d * 0.5);
            const U = () => lo + (hi - lo) * this.rng();
            let roll = e.roll < 0 ? U() : e.roll;
            let t = roll * iv * (1 - e.acc);
            let guard = 0;
            while (t <= rem && guard++ < 100000) { emit(t); roll = U(); t += roll * iv; }
            e.acc = (rem - (t - roll * iv)) / (roll * iv);
            e.roll = roll;
          }
        }
      }
      e.age = f32(e.age + f32(fdt));
      if (e.age >= e.duration) done.push(e);
    }
    if (done.length) this.emissions = this.emissions.filter((e) => !done.includes(e));
  }

  // Fresh particle slot: defaults, bookkeeping, then the FlipBook SetupStream (before
  // the spawn script, so a script that picks TextureID wins).
  _newParticle(lr, sEC, sAge, preAge, grp) {
    const i = this.count;
    this.data.fill(0, i * this.stride, (i + 1) * this.stride);
    this.setAt(i, 'Life', [1]);
    // a Color the effect declares starts at 0 like every declared field; one it never
    // declares is the renderer's missing stream, white
    if (this.L.fieldIndex.Color.decl == null) this.setAt(i, 'Color', [1, 1, 1, 1]);
    this.setAt(i, '__rand', [this.rng()]);
    this.setAt(i, '__sLR', [lr]);
    this.setAt(i, '__sEC', [sEC]);
    this.setAt(i, '__sAge', [sAge]);
    this.setAt(i, '__born', [1]);
    this.setAt(i, '__dt', [preAge]);
    this.setAt(i, '__sid', [++this.sys.nextId]);
    this.setAt(i, '__grp', [grp]);
    if (!this._flipbooks) {
      this._flipbooks = []; this._trails = [];
      const walk = (list) => {
        for (const ev of list) {
          if (ev.type === 'flipbook') this._flipbooks.push(ev);
          else if (ev.type === 'spawner') this._trails.push(ev);
          else if (ev.children) walk(ev.children);
        }
      };
      walk(this.L.evolvers);
    }
    for (const ev of this._flipbooks) this.setAt(i, ev.outField, [ev.randomize ? this.rng() * ev.scale + ev.base : ev.base]);
    for (const ev of this._trails) this.setAt(i, ev.accField, [1 - ev.firstDelay]);
    this.count++;
    this._bornPending = true;
    return i;
  }

  // spawn one particle for emission `e`. `lr`/`sEC`/`sAge` are what spawner.* reads,
  // `preAge` is its in-frame dt, `lerpT` where along this frame's emitter motion it left.
  spawnFrom(e, lr, sEC, sAge, preAge, lerpT) {
    if (this.count >= MAX) return;
    const i = this._newParticle(lr, sEC, sAge, preAge, e.id);
    e.emitted++;
    if (e.origin && this.field('__own')) this.setAt(i, '__own', [1, ...(e.rot || STILL).flat(), ...e.origin]);
    const parent = e.parentSnap ? { snap: e.parentSnap } : null, spawnCount = e.spec.count * e.flux;
    if (!this._spawnScript(i, 'run', parent, spawnCount)) return;
    // place: at the emission origin (event position), else along the emitter's motion,
    // unless a Localspace carries the layer along
    let base = e.origin;
    if (!base) {
      const m = this.sys.emitter, d = this.sys.emitterDelta, back = e.spec.interpolate && !this.L.carried ? 1 - lerpT : 0;
      base = [m[0] - d[0] * back, m[1] - d[1] * back, m[2] - d[2] * back];
    }
    if (e.rot) this.rotateTf(i, e.rot);
    this.offsetTf(i, base);   // spawn-script positions are relative to the spawn point
    // Trove never tells an effect how fast it moves, so a root spawn inherits nothing
    const vel0 = e.vel0;
    if (vel0) {
      const v = this.getAt(i, 'Velocity');
      this.setAt(i, 'Velocity', [v[0] + vel0[0], v[1] + vel0[1], v[2] + vel0[2]]);
    }
    this._finishSpawn(i, parent, spawnCount);
  }

  // spawn a particle at a parent particle's world position (trail child). The child's
  // spawn script may read parent.<field>; its Position is relative to the parent.
  spawnAt(pos, parentLS, parentIdx, seq, lr, sAge, preAge, rot) {
    if (this.count >= MAX) return;
    const i = this._newParticle(lr, seq, sAge, preAge, parentLS ? parentLS.getAt(parentIdx, '__sid')[0] : 0);
    const parent = { ls: parentLS, i: parentIdx };
    if (parentLS && this.field('__own')) this.setAt(i, '__own', parentLS.getAt(parentIdx, '__own'));
    if (!this._spawnScript(i, 'run', parent, 0)) return;
    if (rot) this.rotateTf(i, rot);
    this.offsetTf(i, pos);
    if (this.L.inheritVelocity && parentLS) {
      const pv = parentLS.getAt(parentIdx, 'Velocity');
      const v = this.getAt(i, 'Velocity');
      const f = this.L.inheritVelocity;
      this.setAt(i, 'Velocity', [v[0] + pv[0] * f, v[1] + pv[1] * f, v[2] + pv[2] * f]);
    }
    this._finishSpawn(i, parent, 0);
  }

  // Run the spawn script's Eval (`fn` 'run') or PostEval on the newest particle; false
  // when the script killed it, which removes it.
  _spawnScript(i, fn, parent, spawnCount) {
    const sc = this.L.spawnScript;
    if (!sc) return true;
    const ctx = this.bindCtx(i, 0, 0);
    ctx._spawnCount = spawnCount;
    ctx._ago = this.getAt(i, '__dt')[0];
    ctx._parent = parent;
    try { if (fn === 'run') sc.run(ctx); else sc.runFn(fn, ctx); } catch (err) { warnOnce(this, 'spawn', err); }
    ctx._parent = null; ctx._ago = 0;
    if (ctx._dead) { this.count--; return false; }
    return true;
  }

  /* SetupStream's tail and _Spawn (FUN_1807323f0): PostEval after placement and inherited
     velocity, then OnSpawn. A particle born with no life still fires OnSpawn, and dies
     at once through the newborn pass, firing OnDeath without ever evolving. */
  _finishSpawn(i, parent, spawnCount) {
    if (this.L.postEval && !this._spawnScript(i, 'PostEval', parent, spawnCount)) return;
    this.savePrev(i);
    this.fireEvent('OnSpawn', i);
    if (!(this.getAt(i, 'Life')[0] > 0)) { this.fireEvent('OnDeath', i); this.kill(i); }
  }

  // Queue this layer's event emissions for particle i (OnSpawn/OnDeath + script events).
  // The parent's fields are snapshotted so child spawn scripts can read parent.<field>
  // even after the parent dies, except through a folder, which passes none. OnSpawn
  // carries no velocity, so it inherits nothing. Each firing starts the action anew:
  // one pick per random-children group, one roll per random delay. Children spawn in the
  // frame `rot`, or facing along the particle's Velocity; OnSpawn's are not turned. `ago`:
  // how far before the end of this frame it happened.
  fireEvent(name, i, at, over, rot = null, ago = 0) {
    const targets = this.L.events && this.L.events[name];
    if (!targets) return;
    const pos = at && at.length >= 3 ? at : this.getAt(i, 'Position');
    const picks = pickAlternatives(targets.map((t) => t.spec), this.rng), rolls = new Map();
    let snap = null;
    if (!rot && name !== 'OnSpawn') rot = facing(this.getAt(i, 'Velocity'));
    for (const t of targets) {
      const child = this.sys.layers[t.layer];
      if (!child) continue;
      if (t.spec.group && picks.get(t.spec.group.id) !== t.spec.group.alt) continue;
      if (!snap) {
        snap = {}; for (const f of this.L.fields) snap[f.name] = this.getAt(i, f.name);
        snap.LifeRatio = [this.lifeRatio(i)];
        if (over) Object.assign(snap, over);
      }
      let vel0 = null;
      if (child.L.inheritVelocity && name !== 'OnSpawn') {
        const pv = snap.Velocity || [0, 0, 0];
        const f = child.L.inheritVelocity;
        vel0 = [pv[0] * f, pv[1] * f, pv[2] * f];
      }
      child.queueEmission(t.spec, pos, vel0, t.noParent ? null : snap, rolls, rot, false, ago);
    }
  }

  /* Age + evolve. Newborns use their own in-frame dt; `bornOnly` runs just them. Every
     frame adds dt / Life to LifeRatio in single precision, and a particle dies once that
     reaches 1. In a layer with events, a trail or collisions it first evolves through what was left of
     its life, so OnDeath and the trail see where it really ended. */
  update(dt, bornOnly) {
    const L = this.L;
    if (!bornOnly) this._bornPending = false;
    // old particles skip an evolver's frames by its UpdateRate, counted per layer
    let round = null;
    for (let i = 0; i < this.count; i++) {
      const born = this.getAt(i, '__born')[0] > 0;
      if (bornOnly && !born) continue;
      const pdt = born ? this.getAt(i, '__dt')[0] : dt;
      const life = this.getAt(i, 'Life')[0] || 1, inv = f32(1 / life);
      const lifeRatio = f32((born ? 0 : this.lifeRatio(i)) + f32(inv * f32(pdt)));
      if (!born && round === null) round = this._rounds = (this._rounds ?? -1) + 1;
      this._round = born ? 0 : round;
      if (lifeRatio >= 1) {
        if (L.endsInFull) {
          const rest = Math.max(0, (1 - lifeRatio) * life + pdt);
          this.setAt(i, 'Age', [life]); this.setAt(i, '__lr', [1]);
          this._last = true;
          this.runEvolvers(L.evolvers, i, rest, 1, this.bindCtx(i, rest, 1));
          this._last = false;
          this.fireEvent('OnDeath', i);
        }
        this.kill(i); i--; continue;
      }
      this.setAt(i, 'Age', [lifeRatio * life]); this.setAt(i, '__lr', [lifeRatio]);
      const ctx = this.bindCtx(i, pdt, lifeRatio);
      this.runEvolvers(L.evolvers, i, pdt, lifeRatio, ctx);
      if (ctx._dead || this.lifeRatio(i) > 1) { this.fireEvent('OnDeath', i); this.kill(i); i--; continue; }
      // safety: cull runaways (data-stiff springs diverge under explicit integration)
      const pp = this.getAt(i, 'Position');
      if (!isFinite(pp[0]) || !isFinite(pp[1]) || !isFinite(pp[2]) ||
          Math.abs(pp[0]) > 1e5 || Math.abs(pp[1]) > 1e5 || Math.abs(pp[2]) > 1e5) { this.kill(i); i--; continue; }
      this.savePrev(i);
      if (born) this.setAt(i, '__born', [0]);
    }
  }

  // A kill() does not stop the frame: the engine runs every remaining evolver (so a later
  // trail Spawner still emits) and removes the particle in its post pass.
  runEvolvers(list, i, dt, lifeRatio, ctx) {
    for (const ev of list) {
      if (!ev.every || this._round % ev.every === 0) this.runEvolver(ev, i, dt, lifeRatio, ctx);
      else if (ev.children) this.runEvolvers(ev.children, i, dt, lifeRatio, ctx);
    }
  }

  runEvolver(ev, i, dt, lifeRatio, ctx) {
    switch (ev.type) {
      case 'physics': {
        // CParticleKernelCPU_Evolver_Physics. k = Drag * inverse mass; Drag 0 ignores wind.
        // Adaptive strategy: Fast at dt <= IntegrationDtTreshold (0.02), Stable otherwise.
        // The Fast and Stable bodies only take a constant dt and acceleration; anything
        // per-particle (the newborn pass, an Accel or Force field) falls through to the
        // Stable tail loop of FUN_18075a050, whatever the strategy.
        const v = this.getAt(i, ev.velName), p = this.getAt(i, ev.posField);
        const massF = this.field(ev.massField);
        const im = massF ? this.getAt(i, ev.massField)[0] : ev.mass;
        let ax = ev.accel[0], ay = ev.accel[1], az = ev.accel[2];
        const accF = this.field(ev.accelField), forceF = this.field(ev.forceField);
        if (accF) { const q = this.getAt(i, ev.accelField); ax += q[0]; ay += q[1]; az += q[2]; }
        if (forceF) { const q = this.getAt(i, ev.forceField); ax += im * q[0]; ay += im * q[1]; az += im * q[2]; }
        const k = ev.drag * im;
        const stable = ev.strategy === 'Stable' || accF || forceF || this.getAt(i, '__born')[0] > 0 ||
          (ev.strategy !== 'Fast' && dt > ev.dtThresh);
        if (ev.drag === 0 || k === 0) {
          const v0x = v[0], v0y = v[1], v0z = v[2];
          v[0] += ax * dt; v[1] += ay * dt; v[2] += az * dt;
          if (stable) { p[0] += 0.5 * dt * (v0x + v[0]); p[1] += 0.5 * dt * (v0y + v[1]); p[2] += 0.5 * dt * (v0z + v[2]); }
          else { p[0] += v[0] * dt; p[1] += v[1] * dt; p[2] += v[2] * dt; }
        } else {
          let wx = 0, wy = 0, wz = 0, windStream = false;
          if (ev.constVel) { wx = ev.constVel[0]; wy = ev.constVel[1]; wz = ev.constVel[2]; }
          // a VelocityFieldField overrides the sampler (FUN_18075b100)
          if (this.field(ev.windField)) { const q = this.getAt(i, ev.windField); wx += q[0]; wy += q[1]; wz += q[2]; windStream = true; }
          else if (ev.velField) {
            const s = this.L.samplers[ev.velField];
            if (s && s.sampleCurl) { const t = s.sampleCurl(p); wx += t[0]; wy += t[1]; wz += t[2]; windStream = true; }
          }
          const kd = k * dt;
          const e = k > 0.1 ? Math.exp(-kd) : (kd * 0.5 - 1) * kd + 1;
          if (stable) {
            // exact solution of dv/dt = a + k(w - v)
            const c1 = k > 0.1 ? (1 - e) / k : dt - (1 - kd / 3) * dt * 0.5 * kd;
            const c2 = (dt - c1) / k;
            const v0x = v[0], v0y = v[1], v0z = v[2];
            p[0] += c1 * v0x + c2 * ax + k * c2 * wx; p[1] += c1 * v0y + c2 * ay + k * c2 * wy; p[2] += c1 * v0z + c2 * az + k * c2 * wz;
            v[0] = e * v0x + c1 * ax + (1 - e) * wx; v[1] = e * v0y + c1 * ay + (1 - e) * wy; v[2] = e * v0z + c1 * az + (1 - e) * wz;
          } else {
            const c = k > 0.1 ? (1 - e) / k : dt - (1 - kd / 3) * dt * 0.5 * kd;
            const ux = v[0] + ax * dt - wx, uy = v[1] + ay * dt - wy, uz = v[2] + az * dt - wz;
            // FUN_18075a5c0's loop for a constant zero wind and mass steps the position
            // with last frame's velocity, leaving this frame's acceleration out
            if (!windStream && !massF && !wx && !wy && !wz) { p[0] += c * v[0]; p[1] += c * v[1]; p[2] += c * v[2]; }
            else { p[0] += c * ux + wx * dt; p[1] += c * uy + wy * dt; p[2] += c * uz + wz * dt; }
            v[0] = e * ux + wx; v[1] = e * uy + wy; v[2] = e * uz + wz;
          }
        }
        this.setAt(i, ev.velName, v); this.setAt(i, ev.posField, p);
        break;
      }
      case 'field': {
        if (ev.curve.valid === false) break;
        // InvLife is ours as Life
        if (ev.field === 'LifeRatio' || ev.field === 'InvLife') {
          const v = ev.curve.sample([lifeRatio])[0], life = this.getAt(i, 'Life')[0] || 1;
          if (ev.field === 'LifeRatio') this.setAt(i, 'Age', [v * life]), this.setAt(i, '__lr', [v]);
          else if (v > 0) this.setAt(i, 'Life', [1 / v]), this.setAt(i, 'Age', [lifeRatio / v]);
          break;
        }
        const fi = this.field(ev.field); if (!fi) break;
        // a Size nothing declared is the renderer's float
        if ((fi.decl ?? (ev.field === 'Size' ? 1 : fi.comp)) !== ev.dim) break;
        const val = ev.curve.sample([lifeRatio]);
        const out = broadcastTo(val, fi.comp);
        this.setAt(i, ev.field, out);
        break;
      }
      case 'rotation': {
        if (!ev.coeff) break;
        let speed;
        if (ev.axial) {
          // spin by how much the axis field points along the view ray
          const cam = this.sys.camPos; if (!cam || !this.field(ev.axialField)) break;
          const p = this.getAt(i, ev.posField), a = this.getAt(i, ev.axialField);
          const dx = p[0] - cam[0], dy = p[1] - cam[1], dz = p[2] - cam[2];
          const l = Math.hypot(dx, dy, dz); if (!(l > 0)) break;
          speed = (dx * a[0] + dy * a[1] + dz * a[2]) / l;
        } else {
          if (!this.field(ev.speedField)) break;
          speed = this.getAt(i, ev.speedField)[0];
        }
        if (speed) {
          const r = this.getAt(i, ev.angleField); r[0] += speed * ev.coeff * dt;
          this.setAt(i, ev.angleField, r);
        }
        break;
      }
      case 'damper': {
        // CParticleKernelCPU_Evolver_Damper: v *= exp(-rate*dt), then lift to MinSpeed
        const fi = this.field(ev.field); if (!fi) break;
        const v = this.getAt(i, ev.field);
        const f = Math.exp(-ev.rate * dt), ms = ev.minSpeed;
        if (!ms) { this.setAt(i, ev.field, v.map((x) => x * f)); break; }
        if (fi.comp === 1) { const y = v[0] * f; this.setAt(i, ev.field, [Math.abs(y) >= ms ? y : (v[0] < 0 ? -ms : ms)]); break; }
        let m2 = 0; for (const x of v) m2 += x * x;
        if (m2 * f * f > ms * ms) { this.setAt(i, ev.field, v.map((x) => x * f)); break; }
        if (m2 <= 1e-10) { const o = new Array(v.length).fill(0); o[0] = ms; this.setAt(i, ev.field, o); break; }
        const sc = ms / Math.sqrt(m2);
        this.setAt(i, ev.field, v.map((x) => x * sc));
        break;
      }
      case 'flipbook': {
        // frame = cursor*scale + base, looped via frac when LoopCount != 1
        if (!ev.cursorOk) break;
        const c = ev.cursor === 'LifeRatio' ? lifeRatio : this.getAt(i, ev.cursor)[0];
        let x = c;
        if (ev.loop !== 1) { x = c * ev.loop; x -= Math.trunc(x); }
        this.setAt(i, ev.outField, [x * ev.scale + ev.base]);
        break;
      }
      case 'spawner': {
        // trail (CParticleKernelCPU_Evolver_Spawner): children spaced evenly along this
        // frame's path, each pre-aged by the rest of the frame after its instant
        let m;
        if (ev.metric === 'Time') m = dt;
        else if (ev.metric === 'Distance') {
          const p = this.getAt(i, ev.posField), q = this.getAt(i, ev.prevField);
          const [x, y, z] = p.map((v, k) => f32(v - q[k]));
          m = Math.sqrt(f32(f32(f32(x * x) + f32(y * y)) + f32(z * z)));
        } else break;
        let flux = 1;
        if (ev.flux) {
          const x = ev.tile * lifeRatio;
          flux = ev.flux.sample([ev.tile <= 1 ? Math.min(x, 1) : x - Math.floor(x)])[0];
          if (!(flux >= 1e-8)) break;
        }
        const count = f32(f32(flux / f32(ev.interval)) * f32(m));
        if (!(count > 1e-10 && count < 1e5)) break;
        const acc0 = this.getAt(i, ev.accField)[0], tot = f32(acc0 + count), n = Math.floor(tot);
        this.setAt(i, ev.accField, [tot - n]);
        if (!n) break;
        const child = this.sys.layers[ev.child];
        if (!child) break;
        const p = this.getAt(i, ev.posField), q = this.getAt(i, ev.prevField);
        const rot = ev.oriented ? this.spawnBasis(i, ev) : null;
        const life = this.getAt(i, 'Life')[0] || 1, age0 = this.getAt(i, 'Age')[0] - dt;
        let sEC = this.getAt(i, ev.countField)[0];
        for (let k = 0; k < n; k++) {
          const f = (k + 1 - acc0) / count, tk = Math.min(f * dt, dt);
          const pos = [q[0] + (p[0] - q[0]) * f, q[1] + (p[1] - q[1]) * f, q[2] + (p[2] - q[2]) * f];
          child.spawnAt(pos, this, i, sEC++, (age0 + tk) / life, age0 + tk, dt - tk, rot);
        }
        this.setAt(i, ev.countField, [sEC]);
        break;
      }
      case 'localspace': {
        // CParticleKernelCPU_Evolver_Localspace: the viewer only translates the emitter, so
        // local = world - E(enter), children run on local values, world = local + E(leave).
        // E(Previous) is last frame's emitter; newborns and a last partial step always
        // enter with Current.
        const enterCur = ev.enterCur || this._last || this.getAt(i, '__born')[0] > 0;
        // the matrix leaves nothing of the fourth part of a float4 that turns: such a Color loses its alpha
        if (ev.rotate && (ev.children.length || enterCur !== ev.leaveCur)) for (const n of this.wideRotFields()) { const v = this.getAt(i, n); v[3] = 0; this.setAt(i, n, v); }
        const own = ev.spawnerTf && this.ownFrame(i);
        if (own) {
          if (!ev.children.length) break;
          this.intoFrame(i, ev, own);
          this.runEvolvers(ev.children, i, dt, lifeRatio, ctx);
          this.outOfFrame(i, ev, own);
          break;
        }
        if (!ev.translate) { if (ev.children.length) this.runEvolvers(ev.children, i, dt, lifeRatio, ctx); break; }
        const E = this.sys.emitter, d = this.sys.emitterDelta;
        const ex = enterCur ? 0 : d[0], ey = enterCur ? 0 : d[1], ez = enterCur ? 0 : d[2];
        const lx = ev.leaveCur ? 0 : d[0], ly = ev.leaveCur ? 0 : d[1], lz = ev.leaveCur ? 0 : d[2];
        const tf = this.tfFields();
        if (!ev.children.length) {
          // no children: only the enter/leave difference moves anything
          const mx = ex - lx, my = ey - ly, mz = ez - lz;
          if (mx || my || mz) for (const n of tf) { const v = this.getAt(i, n); this.setAt(i, n, [v[0] + mx, v[1] + my, v[2] + mz]); }
          break;
        }
        for (const n of tf) { const v = this.getAt(i, n); this.setAt(i, n, [v[0] - (E[0] - ex), v[1] - (E[1] - ey), v[2] - (E[2] - ez)]); }
        this.runEvolvers(ev.children, i, dt, lifeRatio, ctx);
        for (const n of tf) { const v = this.getAt(i, n); this.setAt(i, n, [v[0] + (E[0] - lx), v[1] + (E[1] - ly), v[2] + (E[2] - lz)]); }
        break;
      }
      case 'attractor': {
        // CParticleKernelCPU_Evolver_Attractor: Force toward the shape SURFACE, signed
        // distance d (negative inside), Physical (inverse square) or Finite falloff
        const s = ev.shape ? this.L.samplers[ev.shape] : null;
        if (!s || !s.project) break;
        const pr = s.project(this.getAt(i, ev.posField));
        if (!pr) break;
        const [vx, vy, vz, d] = pr;
        const ad = Math.abs(d);
        let g = 0;
        if (ad > 1e-10) {
          const ds = ev.repulse ? ad : d;
          if (ev.finite) {
            const st = Math.max(ev.steepness, 0.001), R = Math.max(ev.influence, 1e-6);
            const c = (1 - st * st) / (1 + st * st), q = d * d * (st / R) * (st / R);
            g = ev.force * Math.max(0, ((1 - q) / (1 + q) - c) / (1 - c)) / ds;
          } else {
            g = ev.force / ds / ((ad + 1) * (ad + 1));
          }
        }
        this.setAt(i, ev.forceField, [vx * g, vy * g, vz * g]);
        break;
      }
      case 'projection': {
        // CParticleKernelCPU_Evolver_Projection: Position onto the shape's surface
        if (!(dt > 0)) break;
        const s = ev.shape ? this.L.samplers[ev.shape] : null;
        if (!s || !s.project) break;
        const p = this.getAt(i, ev.posField);
        const pr = s.project(p, !!ev.pcField);
        if (!pr) break;
        this.setAt(i, ev.posField, [p[0] + pr[0], p[1] + pr[1], p[2] + pr[2]]);
        if (ev.pcField && pr.pc) this.setAt(i, ev.pcField, pr.pc);
        break;
      }
      case 'collide': {
        // CParticleKernelCPU_Evolver_PhysicsCollisions: ray from last frame's position to
        // this one; on a hit, bounce with restitution/friction and move on for the rest
        // of the frame. Velocity is derived from the positions, not read.
        if (!(dt > 0)) break;
        let query = null;
        if (ev.collider) {
          const s = this.L.samplers[ev.collider];
          if (s && s.rayHit) query = (o, d, l) => s.rayHit(o, d, l);
        } else query = this.sys.sceneIntersect;
        if (!query) break;
        let P0 = this.getAt(i, ev.prevField), P1 = this.getAt(i, ev.posField), rdt = dt;
        for (let it = 0; it < ev.maxIter; it++) {
          const dx = P1[0] - P0[0], dy = P1[1] - P0[1], dz = P1[2] - P0[2], len = Math.hypot(dx, dy, dz);
          let flags = this.getAt(i, '__cflags')[0] | 0;
          const dir = len * len > 1e-12 ? [dx / len, dy / len, dz / len] : null;
          const hit = dir ? query(P0, dir, len) : null;
          if (!hit || !(hit.t <= len)) { this.setAt(i, '__cflags', [flags & 0x7f]); break; }
          const t = hit.t, nl = Math.hypot(hit.n[0], hit.n[1], hit.n[2]) || 1;
          const N = [hit.n[0] / nl, hit.n[1] / nl, hit.n[2] / nl];
          const H = [P0[0] + dir[0] * t, P0[1] + dir[1] * t, P0[2] + dir[2] * t];
          const V = [dx / rdt, dy / rdt, dz / rdt], vl = Math.hypot(V[0], V[1], V[2]);
          const Vd = vl > 0 ? [V[0] / vl, V[1] / vl, V[2] / vl] : [0, 0, 0];
          const rem = (1 - t / len) * rdt;
          const m = this.field(ev.massField) ? this.getAt(i, ev.massField)[0] : ev.mass;
          // the counter rises on every hit; the particle dies on hit BouncesBeforeDeath+1
          let die = ev.die, first = true;
          if (!die) {
            if (ev.maxBounces !== 0) { if ((flags & 0x7f) < ev.maxBounces) flags++; else die = true; }
            first = !(flags & 0x80);
          }
          this.setAt(i, '__cflags', [flags | 0x80]);
          const Pn = [H[0] + N[0] * ev.offset, H[1] + N[1] * ev.offset, H[2] + N[2] * ev.offset];
          let e = (this.field(ev.restField) ? this.getAt(i, ev.restField)[0] : 1) * ev.rest;
          const mu = (this.field(ev.fricField) ? this.getAt(i, ev.fricField)[0] : 1) * ev.friction;
          let muS = mu, muK = mu;
          if (!ev.ignoreSurface) {
            const rm = ev.restCombine === 'Surface' ? SURF.restMode : ev.restCombine;
            const fm = ev.fricCombine === 'Surface' ? SURF.fricMode : ev.fricCombine;
            e = combine(rm, e, SURF.rest); muS = combine(fm, mu, SURF.fS); muK = combine(fm, mu, SURF.fK);
          }
          e = Math.max(e, 0);
          if (ev.ndotv) e *= -(Vd[0] * N[0] + Vd[1] * N[1] + Vd[2] * N[2]);
          const Vn = V[0] * N[0] + V[1] * N[1] + V[2] * N[2];
          const Vt = [V[0] - Vn * N[0], V[1] - Vn * N[1], V[2] - Vn * N[2]], vt = Math.hypot(Vt[0], Vt[1], Vt[2]);
          const T = vt > 1e-8 ? [Vt[0] / vt, Vt[1] / vt, Vt[2] / vt] : [0, 0, 0];
          const im = m > 1e-8 ? 1 / m : m;
          const jn = (1 + e) * Vn * im;
          let jt = vt * im;
          if (ev.coulomb) { const a = Math.abs(Vn * im); if (a * muS < jt) jt = a * muK; } else jt *= 1 - e;
          const J = [(jn * N[0] + jt * T[0]) * m, (jn * N[1] + jt * T[1]) * m, (jn * N[2] + jt * T[2]) * m];
          const vs = this.getAt(i, ev.velField);
          const vPost = [vs[0] - J[0], vs[1] - J[1], vs[2] - J[2]];
          this.setAt(i, ev.velField, vPost);
          let P = Pn;
          if (!die && !(it === ev.maxIter - 1 && ev.stopFinal)) {
            P = [Pn[0] + (V[0] - J[0]) * rem, Pn[1] + (V[1] - J[1]) * rem, Pn[2] + (V[2] - J[2]) * rem];
          }
          this.setAt(i, ev.posField, P);
          if (first) {
            if (this.field(ev.countField)) this.setAt(i, ev.countField, [this.getAt(i, ev.countField)[0] + 1]);
            const f = { ContactSurface: () => standing(N), PreContactVelocity: () => facing(V), PostContactVelocity: () => facing(vPost) }[ev.eventFrame];
            this.fireEvent(ev.event, i, Pn, { Velocity: ev.eventPostVel ? vPost : V }, f ? f() : [[1, 0, 0], [0, 1, 0], [0, 0, 1]], rem);
          }
          // the response writes LifeRatio = 1, which the post-evolve kill (> 1) lets through:
          // the particle shows at the contact point this frame and dies at the next pre-kill
          if (die) { this.setAt(i, 'Age', this.getAt(i, 'Life')); this.setAt(i, '__lr', [1]); break; }
          P0 = Pn; P1 = P; rdt = rem;
        }
        break;
      }
      case 'limitdist': {
        // CParticleKernelCPU_Evolver_LimitDistance: direction to the surface from 6 distance
        // samples, move by the larger of the hard and soft corrections; Position only
        if (!(dt > 0)) break;
        const s = ev.sampler ? this.L.samplers[ev.sampler] : null;
        if (!s || !s.distance) break;
        const p = this.getAt(i, ev.posField), h = ev.h, V = [0, 0, 0];
        let dp = 0, dm = 0, ok = true;
        for (let k = 0; k < 3 && ok; k++) {
          const a = [p[0], p[1], p[2]], b = [p[0], p[1], p[2]];
          a[k] += h; b[k] -= h;
          dp = s.distance(a); dm = s.distance(b);
          if (dp == null || dm == null) ok = false;
          else V[k] = (dm * dm - dp * dp) / (4 * h);
        }
        if (!ok) break;
        const d = (dp + dm) * 0.5;                  // the engine keeps the z pair's mean
        const sg = d < 0 || Object.is(d, -0) ? -1 : 1;
        const hard = sg * (Math.max(0, d - ev.hardMax) - Math.max(0, ev.hardMin - d));
        const soft = sg * (Math.max(0, d - ev.max) - Math.max(0, ev.min - d)) * (1 - Math.exp(-ev.softness * dt));
        const amt = Math.max(hard, soft);
        const L2 = V[0] * V[0] + V[1] * V[1] + V[2] * V[2];
        if (!(L2 > 0) || !isFinite(L2) || !amt) break;
        const k = amt / Math.sqrt(L2);
        this.setAt(i, ev.posField, [p[0] + V[0] * k, p[1] + V[1] * k, p[2] + V[2] * k]);
        break;
      }
      case 'containment': {
        // Homing pulls with an impulse ramping in over the border, Wrap scales the absolute
        // position (an engine quirk kept as is), WrapBox wraps per axis, Bounce flips velocity
        if (!(dt > 0)) break;
        const p = this.getAt(i, ev.posField), [cx, cy, cz] = ev.center, R = ev.radius;
        if (ev.mode === 2) {
          const w = (x, c) => { const u = (x - c) * (0.5 / R) + 0.5; return (u - Math.floor(u)) * 2 * R + c - R; };
          this.setAt(i, ev.posField, [w(p[0], cx), w(p[1], cy), w(p[2], cz)]);
          break;
        }
        const dx = cx - p[0], dy = cy - p[1], dz = cz - p[2], d2 = dx * dx + dy * dy + dz * dz;
        if (!(d2 > R * R)) break;
        const d = Math.sqrt(d2);
        if (ev.mode === 1) { const k = (d - R * 1.99999) / d; this.setAt(i, ev.posField, [p[0] * k, p[1] * k, p[2] * k]); break; }
        if (!this.field(ev.velField)) break;
        const v = this.getAt(i, ev.velField);
        if (ev.mode === 0) {
          const t = Math.min(Math.max((d - R) / ev.border, 0), 1), k = ev.impulse * dt * t * t / d;
          this.setAt(i, ev.velField, [v[0] + dx * k, v[1] + dy * k, v[2] + dz * k]);
        } else if (v[0] * dx + v[1] * dy + v[2] * dz < 0) this.setAt(i, ev.velField, [-v[0], -v[1], -v[2]]);
        break;
      }
      case 'spatialinsert': {
        let list = this.sys._spatialNext.get(ev.layer);
        if (!list) this.sys._spatialNext.set(ev.layer, list = []);
        const f = {};
        for (const n of ev.fields) if (this.field(n)) f[n] = this.getAt(i, n);
        list.push({ p: this.getAt(i, ev.posField), f, self: this.getAt(i, '__sid')[0] });
        break;
      }
      case 'flocking': {
        // CParticleKernelCPU_Evolver_Flocking: separation / alignment / cohesion over the
        // spatial layer's entries in range, added to Velocity, then speed-clamped
        const list = this.sys.spatial.get(ev.layer);
        if (!list || !list.length) break;
        const P = this.getAt(i, ev.posField), V = this.getAt(i, ev.velField), self = this.getAt(i, '__sid')[0];
        const vl = Math.hypot(V[0], V[1], V[2]);
        if (!(vl > 0)) break;                         // engine: cos angle is NaN, nothing counts
        const sep = [0, 0, 0], ali = [0, 0, 0], coh = [0, 0, 0], mean = [0, 0, 0];
        let nS = 0, nA = 0, nC = 0, nAll = 0, left = ev.maxN;
        const R2 = ev.rMax * ev.rMax;
        for (const e of list) {
          if (left === 0) break;
          if (e.self === self) continue;
          const dx = e.p[0] - P[0], dy = e.p[1] - P[1], dz = e.p[2] - P[2], dsq = dx * dx + dy * dy + dz * dz;
          if (dsq > R2) continue;
          if (left > 0) left--;
          const inv = 1 / Math.sqrt(dsq + 1e-8), dir = [dx * inv, dy * inv, dz * inv];
          const cosA = (dir[0] * V[0] + dir[1] * V[1] + dir[2] * V[2]) / vl;
          if (dsq <= ev.r2[0] && cosA >= ev.cs[0]) { sep[0] -= dx / dsq; sep[1] -= dy / dsq; sep[2] -= dz / dsq; nS++; }
          if (dsq <= ev.r2[1] && cosA >= ev.cs[1]) { const vn = e.f.Velocity || [0, 0, 0]; ali[0] += vn[0]; ali[1] += vn[1]; ali[2] += vn[2]; nA++; }
          if (dsq <= ev.r2[2] && cosA >= ev.cs[2]) { coh[0] += e.p[0]; coh[1] += e.p[1]; coh[2] += e.p[2]; nC++; }
          mean[0] += dir[0]; mean[1] += dir[1]; mean[2] += dir[2]; nAll++;
        }
        if (!nAll) break;
        const nrm = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return l > 0 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 0]; };
        const S = nS ? nrm(sep.map((x) => x / nS)) : [0, 0, 0];
        const A = nA ? nrm(ali.map((x, k) => x / nA - V[k])) : [0, 0, 0];
        const C = nC ? nrm(coh.map((x, k) => x / nC - P[k])) : [0, 0, 0];
        const nv = V.map((x, k) => x + dt * (ev.wS * S[k] + ev.wA * A[k] + ev.wC * C[k]));
        const sp = Math.hypot(nv[0], nv[1], nv[2]);
        const clamp = sp > ev.maxSpeed ? ev.maxSpeed / sp : sp < ev.minSpeed && sp > 0 ? ev.minSpeed / sp : 1;
        this.setAt(i, ev.velField, nv.map((x) => x * clamp));
        if (this.field(ev.meanField)) this.setAt(i, ev.meanField, [mean[0] / nAll, mean[1] / nAll, mean[2] / nAll, 1 / nAll]);
        break;
      }
      case 'script': {
        if (ev.disabled) break;
        try { ev.script.run(ctx); }
        catch (err) {
          if (++ev.errors >= 3) ev.disabled = true;
          warnOnce(this, 'evolve', err);
        }
        break;
      }
      // 'unsupported' -> no-op
    }
  }

  kill(i) {
    const last = this.count - 1;
    if (i !== last) {
      const a = i * this.stride, b = last * this.stride;
      this.data.copyWithin(a, b, b + this.stride);
    }
    this.count--;
  }

  // ---- field accessors ----
  getAt(i, name) {
    const fi = this.L.fieldIndex[name]; if (!fi) return [0];
    const base = i * this.stride + fi.offset; const o = new Array(fi.comp);
    for (let k = 0; k < fi.comp; k++) o[k] = this.data[base + k];
    return o;
  }
  setAt(i, name, val) {
    const fi = this.L.fieldIndex[name]; if (!fi) return;
    const base = i * this.stride + fi.offset;
    for (let k = 0; k < fi.comp; k++) this.data[base + k] = val[k] ?? val[0] ?? 0;
  }

  // ---- script context ----
  makeCtx() {
    const self = this;
    return {
      _i: 0, _dt: 0, _lr: 0, _dead: false, _parent: null, _spawnCount: 0, _ago: 0,
      getField(name) {
        if (name === 'LifeRatio') return [self._ctx._lr];
        if (name === 'dt') return [self._ctx._dt];
        const fi = self.L.fieldIndex[name]; if (!fi) return null;
        let v = self.getAt(self._ctx._i, name);
        // Size is kept as two for the renderer, a script sees the declared width
        if (name === 'Size') v = v.slice(0, fi.decl ?? 1);
        if (fi.int) v.i = true;
        return v;
      },
      setField(name, val) {
        const fi = self.L.fieldIndex[name];
        self.setAt(self._ctx._i, name, fi && fi.int && !val.pc ? val.map(Math.trunc) : val);
      },
      hasField(name) { return !!self.L.fieldIndex[name]; },
      sampler(name) { return self.L.samplers[name] || null; },
      attribute(name) { return (self.attributes && self.attributes[name]) || null; },
      parentField(name) {
        const p = self._ctx._parent;
        if (!p) return [0, 0, 0];
        if (p.snap) return p.snap[name] || [0, 0, 0];
        if (name === 'LifeRatio') return [p.ls.lifeRatio(p.i)];
        return p.ls.getAt(p.i, name);
      },
      spawnerField(name) {
        const c = self._ctx;
        if (name === 'LifeRatio') return self.getAt(c._i, '__sLR');
        if (name === 'EmittedCount') { const v = self.getAt(c._i, '__sEC'); v.i = true; return v; }
        if (name === 'Age') return self.getAt(c._i, '__sAge');
        if (name === 'SpawnCount') return [c._spawnCount || (self.L.spawn ? self.L.spawn.count : 0)];
        return [0];
      },
      // EventName.trigger(cond[, position, axis1, axis2]): queue the event's child emission,
      // turned by the frame the axes give
      triggerEvent(name, args) {
        const cond = args && args.length ? args[0][0] : 1;
        // a particle already killed this frame (LifeRatio past 1) triggers nothing
        if (!cond || self._ctx._dead) return;
        const rot = args && args.length >= 3 ? facing(args[2], args[3]) : null;
        self.fireEvent(name, self._ctx._i, args && args.length >= 2 ? args[1] : null, null, rot);
      },
      rand(a, b) { return a + self.rng() * (b - a); },
      // vrand(a, b): uniform direction, radius between min and max (so vrand(-k, k) is ON
      // the sphere of radius k, vrand(0, k) fills the ball)
      vrand(a, b) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        const p = hi === 0 ? 0 : (lo / hi + 1) / 3;
        const r = lo + (hi - lo) * Math.pow(self.rng(), p);
        const y = r - 2 * self.rng() * r, rho = Math.sqrt(Math.max(r * r - y * y, 0)), t = 2 * Math.PI * self.rng();
        return [rho * Math.cos(t), y, rho * Math.sin(t)];
      },
      // a spawn script sees the time its particle was born, which can lie inside the frame
      sceneField(name) { return name === 'Time' ? [self.sys.clock - self._ctx._ago] : [0]; },
      // view.direction()/position()/distance(p): the preview camera (set by the viewer)
      view(member, args) {
        const e = self.sys.camPos, t = self.sys.camTarget;
        if (!e) return [0];
        if (member === 'position') return [e[0], e[1], e[2]];
        if (member === 'distance') { const p = args[0] || [0, 0, 0]; return [Math.hypot((p[0] || 0) - e[0], (p[1] || 0) - e[1], (p[2] || 0) - e[2])]; }
        if (member === 'direction' && t) {
          const d = [t[0] - e[0], t[1] - e[1], t[2] - e[2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
          return [d[0] / l, d[1] / l, d[2] / l];
        }
        return [0];
      },
      // spatialLayers.<Layer>.neighborCount(pos, radius): entries within radius
      spatialCount(layer, pos, r) {
        const list = self.sys.spatial.get(layer);
        if (!list || !pos) return 0;
        let n = 0; const r2 = r * r;
        for (const e of list) { const dx = e.p[0] - pos[0], dy = e.p[1] - pos[1], dz = e.p[2] - pos[2]; if (dx * dx + dy * dy + dz * dz <= r2) n++; }
        return n;
      },
      kill() { self._ctx._dead = true; },
      trigger() {},
      warn(message) { self.sys.warn(`layer ${self.L.name}: ${message}`); },
    };
  }
  bindCtx(i, dt, lifeRatio) { const c = this._ctx; c._i = i; c._dt = dt; c._lr = lifeRatio; c._dead = false; c._parent = null; c._spawnCount = 0; return c; }
}

// One weighted pick per WithRandomChilds group among `specs` (FUN_1805f1090): an
// alternative's weight counts once however many spawners it holds; weight 0 never wins.
function pickAlternatives(specs, rng) {
  const groups = new Map();
  for (const { group: g } of specs) {
    if (!g) continue;
    if (!groups.has(g.id)) groups.set(g.id, new Map());
    groups.get(g.id).set(g.alt, g.weight);
  }
  const picks = new Map();
  for (const [id, alts] of groups) {
    let total = 0; for (const w of alts.values()) total += w;
    let r = rng() * total, pick = -1;
    if (total > 0) for (const [alt, w] of alts) { if (w > 0 && (r -= w) < 0) { pick = alt; break; } }
    picks.set(id, pick);
  }
  return picks;
}

const STILL = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
/* Spawn frames, rows = where local X, Y, Z land. `facing`: Z = front (world Z when it has
   no length); with an up axis X = normalize(cross(up, Z)), else Y = world Y minus its part
   along Z, with Z nudged by 0.01 so a vertical front still resolves. `standing`: Y = up. */
const unit = (v, other) => { const l = Math.hypot(v[0] || 0, v[1] || 0, v[2] || 0); return l > 3.2e-7 ? [(v[0] || 0) / l, (v[1] || 0) / l, (v[2] || 0) / l] : other; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function facing(front, up) {
  const z = unit(front, [0, 0, 1]);
  if (up) {
    const x = unit(cross(unit(up, [0, 1, 0]), z), [0, 0, 0]);
    return [x, cross(z, x), z];
  }
  const y = unit([-z[0] * z[1], (z[2] + 0.01) * z[2] + z[0] * z[0], -(z[2] + 0.01) * z[1]], [0, 0, 0]);
  return [cross(y, z), y, z];
}
function standing(up) {
  const y = unit(up, [0, 1, 0]);
  const x = unit([(y[1] + 0.01) * y[1] + y[2] * y[2], -(y[1] + 0.01) * y[0], -y[2] * y[0]], [0, 0, 0]);
  return [x, y, cross(x, y)];
}

function warnOnce(ls, phase, err) {
  if (ls._warned) return;
  ls._warned = true;
  ls.sys.warn(`${phase} script error in layer ${ls.L.name}: ${err.message}`);
}

function broadcastTo(v, comp) {
  if (v.length === comp) return v;
  if (v.length === 1) return new Array(comp).fill(v[0]);
  const o = new Array(comp); for (let k = 0; k < comp; k++) o[k] = v[k] ?? v[v.length - 1] ?? 0; return o;
}
