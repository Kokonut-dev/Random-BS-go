// Fixed-timestep loop: physics @ 120 Hz, render @ RAF.
// Input is sampled once per frame and held for every physics step in that frame,
// so steering and physics are no longer frame-rate dependent.

class FixedLoop {
  constructor(stepFn, renderFn, hz = 120) {
    this.stepFn = stepFn; this.renderFn = renderFn;
    this.dt = 1 / hz; this.acc = 0; this.last = 0;
    this.running = false; this.fps = 60; this.stepCount = 0;
    this._raf = null; this._lastFpsT = 0; this._frames = 0;
  }
  start() {
    if (this.running) return;
    this.running = true; this.last = performance.now();
    const tick = (now) => {
      if (!this.running) return;
      let frameDt = (now - this.last) / 1000;
      this.last = now;
      if (frameDt > 0.1) frameDt = 0.1; // tab-switch clamp
      this.acc += frameDt;
      let steps = 0;
      while (this.acc >= this.dt && steps < 6) {
        this.stepFn(this.dt);
        this.acc -= this.dt; steps++; this.stepCount++;
      }
      if (steps === 6) this.acc = 0; // drop backlog instead of spiralling
      this._frames++;
      if (now - this._lastFpsT >= 500) {
        this.fps = Math.round(this._frames * 1000 / (now - this._lastFpsT));
        this._frames = 0; this._lastFpsT = now;
      }
      this.renderFn(this.acc / this.dt);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; if (this._raf) cancelAnimationFrame(this._raf); }
}

export { FixedLoop };
