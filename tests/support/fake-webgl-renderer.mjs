// Stub for THREE.WebGLRenderer only: real Three classes/scene graph, no GPU.
export class WebGLRenderer {
  constructor() {
    this.domElement = globalThis.document.createElement('canvas');
    this.shadowMap = { enabled: false, type: 0 };
    this.info = { render: {}, memory: {}, programs: [] };
    this.autoClear = true; this.toneMapping = 0; this.toneMappingExposure = 1;
    this.outputColorSpace = ''; this.renderCount = 0; this.xr = { enabled: false, isPresenting: false };
    this.capabilities = { isWebGL2: true, maxTextureSize: 8192, getMaxAnisotropy: () => 16, precision: 'highp' };
    this.properties = { get: () => ({}), remove: () => {} };
    this.state = { buffers: { depth: { setTest() {}, setMask() {} }, stencil: { setTest() {}, setMask() {}, setFunc() {}, setOp() {} }, color: { setMask() {} } } };
  }
  setPixelRatio() {} setSize() {} setClearColor() {} setClearAlpha() {} setScissor() {} setScissorTest() {}
  setViewport() {} setRenderTarget() {} setActiveCubeFace() {} setActiveMipmapLevel() {}
  getSize(t) { return (t && t.set) ? t.set(1280, 720) : { width: 1280, height: 720 }; }
  getPixelRatio() { return 1; } getContext() { return {}; } getRenderTarget() { return null; }
  getActiveCubeFace() { return 0; } getActiveMipmapLevel() { return 0; }
  getClearAlpha() { return 1; }
  getClearColor(t) { return (t && t.setRGB) ? t.setRGB(0, 0, 0) : {}; }
  getClearDepth() { return 1; }
  getViewport(t) { return (t && t.set) ? t.set(0, 0, 1280, 720) : { x: 0, y: 0, width: 1280, height: 720 }; }
  getScissor(t) { return (t && t.set) ? t.set(0, 0, 1280, 720) : { x: 0, y: 0, width: 1280, height: 720 }; }
  getDrawingBufferSize(t) { return (t && t.set) ? t.set(1280, 720) : { x: 1280, y: 720 }; }
  getContextAttributes() { return {}; }
  clear() {} clearColor() {} clearDepth() {} clearStencil() {} dispose() {}
  compile() {} initTexture() {} resetState() {} setAnimationLoop() {}
  copyFramebufferToTexture() {} readRenderTargetPixels() {}
  render(scene, camera) {
    this.renderCount++;
    if (!scene || !camera) throw new Error('render() needs scene + camera');
    camera.updateMatrixWorld(true);
    scene.updateMatrixWorld(true);
  }
}
