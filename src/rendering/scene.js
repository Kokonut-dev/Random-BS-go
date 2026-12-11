// Scene — renderer, sky, lights, ground. PBR + IBL via RoomEnvironment (no HDR download).

import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

function createScene(groundYIn, canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x87b6dc);
  scene.fog = new THREE.Fog(0x9fc4de, 135, 580);

  const camera = new THREE.PerspectiveCamera(64, innerWidth / innerHeight, 0.1, 1500);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new RoomEnvironment();
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;
  scene.environmentIntensity = 0.95;

  const sun = new THREE.DirectionalLight(0xfff4e0, 2.2);
  sun.position.set(90, 140, 50);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -180; sun.shadow.camera.right = 180;
  sun.shadow.camera.top = 180; sun.shadow.camera.bottom = -180;
  sun.shadow.camera.far = 500; sun.shadow.bias = -0.0005;
  scene.add(sun, sun.target);
  scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x4d6b3a, 0.65));
  scene.add(new THREE.AmbientLight(0xffffff, 0.18));

  // Sky dome (gradient shader) + cloud puffs
  {
    const geo = new THREE.SphereGeometry(950, 26, 14);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: {
        top: { value: new THREE.Color(0x2e6ab8) },
        mid: { value: new THREE.Color(0x87b6dc) },
        bot: { value: new THREE.Color(0xd9eaf4) },
        sunDir: { value: new THREE.Vector3(0.6, 0.7, 0.25).normalize() },
        sunCol: { value: new THREE.Color(0xfff6cf) },
      },
      vertexShader: 'varying vec3 vP; varying vec3 vN; void main(){ vP=position; vN=normalize(normalMatrix*normal); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `uniform vec3 top,mid,bot,sunCol; uniform vec3 sunDir; varying vec3 vP; varying vec3 vN;
        void main(){
          float h = normalize(vP).y;
          vec3 c = h>0.12 ? mix(mid,top,smoothstep(0.12,0.60,h)) : mix(bot,mid,smoothstep(-0.10,0.12,h));
          float s = pow(max(0., dot(normalize(vP), sunDir)), 64.) * 0.55;
          c += sunCol * s;
          c = mix(c, bot, smoothstep(0.0,0.14, -h+0.02)*0.35);
          gl_FragColor = vec4(c,1.);
        }`,
    });
    scene.add(new THREE.Mesh(geo, mat));
    const cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: true, opacity: 0.82 });
    for (let i = 0; i < 22; i++) {
      const g = new THREE.Group();
      for (let j = 0; j < 4; j++) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(11 + Math.random() * 13, 10, 8), cloudMat);
        s.position.set(j * 14 - 18, Math.random() * 3, Math.random() * 10 - 5); s.scale.y = 0.42; g.add(s);
      }
      g.position.set((Math.random() - 0.5) * 900, 150 + Math.random() * 70, (Math.random() - 0.5) * 900);
      scene.add(g);
    }
  }

  // Ground
  //
  // The ground has to be BELOW THE LOWEST POINT OF THE TRACK, not below y = 0. The circuit
  // drops 13 m below the start/finish line at the Andretti hairpin, so a plane at y = -0.06
  // cut straight through the infield and the car drove under the scenery for a third of the
  // lap. `groundY` is passed in from the track's own elevation profile.
  {
    const groundY = Number.isFinite(groundYIn) ? groundYIn : -0.06;
    const g = new THREE.Mesh(new THREE.PlaneGeometry(1500, 1500),
      new THREE.MeshStandardMaterial({ color: 0x4c7d3d, roughness: 1, metalness: 0 }));
    g.name = 'ground-base';
    g.rotation.x = -Math.PI / 2; g.position.y = groundY; g.receiveShadow = true; scene.add(g);
    const g2 = new THREE.Mesh(new THREE.PlaneGeometry(1500, 1500),
      new THREE.MeshStandardMaterial({ color: 0x5a8a4a, roughness: 1, metalness: 0, transparent: true, opacity: 0.28 }));
    g2.name = 'ground-overlay';
    g2.rotation.x = -Math.PI / 2; g2.position.y = groundY + 0.04; scene.add(g2);
  }

  return { renderer, scene, camera, sun };
}

export { createScene };
