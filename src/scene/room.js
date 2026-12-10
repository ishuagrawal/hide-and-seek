// The photo, rebuilt as a 3D relief seen from its own camera.
//
// Geometry comes from the metric depth map; shading uses the model's own
// surface normals per pixel; the instance map tells us which pixels belong to
// which object (for knock-to-shake, outline glows, and clean shadow edges).
import * as THREE from "three";
import { sampleNearest, sampleGrid } from "../perception/geometry.js";

export class Room {
  constructor({ photo, normalsImage, depthImage, depth, normals = null, labels, instanceCount, cam, workW, workH, empty = null, bg = null, hiding = null, lampLabels = null }) {
    this.cam = cam;
    this.labels = labels;
    this.workW = workW;
    this.workH = workH;
    this.instanceCount = instanceCount;

    const photoTex = new THREE.CanvasTexture(photo);
    photoTex.colorSpace = THREE.SRGBColorSpace;
    photoTex.anisotropy = 8;
    const normalTex = new THREE.CanvasTexture(normalsImage);
    normalTex.colorSpace = THREE.NoColorSpace;
    const depthTex = new THREE.CanvasTexture(depthImage);
    depthTex.colorSpace = THREE.SRGBColorSpace;
    depthTex.magFilter = depthTex.minFilter = THREE.NearestFilter;

    // Instance ids as a texture (rows flipped so uv.y = 1 is the top).
    const ids = new Uint8Array(workW * workH);
    for (let y = 0; y < workH; y++) {
      for (let x = 0; x < workW; x++) ids[(workH - 1 - y) * workW + x] = Math.min(labels[y * workW + x], 255);
    }
    const idTex = new THREE.DataTexture(ids, workW, workH, THREE.RedFormat, THREE.UnsignedByteType);
    idTex.magFilter = idTex.minFilter = THREE.NearestFilter;
    idTex.needsUpdate = true;

    // Reveal layers: Nano Banana 3's "where could a spider hide?" mask, and its empty room.
    const hide = new Uint8Array(workW * workH);
    if (hiding) for (let y = 0; y < workH; y++) for (let x = 0; x < workW; x++) hide[(workH - 1 - y) * workW + x] = hiding[y * workW + x] ? 255 : 0;
    const hideTex = new THREE.DataTexture(hide, workW, workH, THREE.RedFormat, THREE.UnsignedByteType);
    hideTex.magFilter = hideTex.minFilter = THREE.LinearFilter;
    hideTex.needsUpdate = true;
    // Light fixtures (Nano Banana 3's "lights" segmentation) and which ones are switched on.
    this.lampLabels = lampLabels;
    const lampIds = new Uint8Array(workW * workH);
    if (lampLabels) for (let y = 0; y < workH; y++) for (let x = 0; x < workW; x++) lampIds[(workH - 1 - y) * workW + x] = Math.min(lampLabels[y * workW + x], 255);
    const lampTex = new THREE.DataTexture(lampIds, workW, workH, THREE.RedFormat, THREE.UnsignedByteType);
    lampTex.magFilter = lampTex.minFilter = THREE.NearestFilter;
    lampTex.needsUpdate = true;
    this.lampState = new Uint8Array(256);
    this.lampStateTex = new THREE.DataTexture(this.lampState, 256, 1, THREE.RedFormat, THREE.UnsignedByteType);
    this.lampStateTex.magFilter = this.lampStateTex.minFilter = THREE.NearestFilter;
    this.lampStateTex.needsUpdate = true;
    this.emptyTex = null;
    if (empty) {
      this.emptyTex = new THREE.CanvasTexture(empty);
      this.emptyTex.colorSpace = THREE.SRGBColorSpace;
      this.emptyTex.anisotropy = 8;
    }

    this.uniforms = {
      uNormalMap: { value: normalTex },
      uIdTex: { value: idTex },
      uIdSize: { value: new THREE.Vector2(workW, workH) },
      uDepthVis: { value: depthTex },
      uHideTex: { value: hideTex },
      uLampTex: { value: lampTex },
      uLampState: { value: this.lampStateTex },
      uLampHint: { value: 0 },
      uDarkness: { value: 0 },
      uEmptyTex: { value: this.emptyTex || photoTex },
      uOverlayHide: { value: 0 },
      uOverlayEmpty: { value: 0 },
      uSweepEmpty: { value: 0 },
      uDim: { value: 0 },
      uOutlineProg: { value: 1 },
      uOverlayDepth: { value: 0 },
      uOverlayNormal: { value: 0 },
      uOutlineAll: { value: 0 },
      uSweepDepth: { value: 0 },
      uSweepNormal: { value: 0 },
      uGlowId: { value: -1 },
      uGlow: { value: 0 },
      uShakeId: { value: -1 },
      // Knocks are local: only the part of the object near the knock point reacts.
      uKnockUv: { value: new THREE.Vector2(-9, -9) },
      uKnockR: { value: 0.05 },
      uKnockAspect: { value: workH / workW },
      uKnockT: { value: 0 },
      uShake: { value: new THREE.Vector3() },
      uPeekId: { value: -1 },
      uPeek: { value: 0 },
      uLift: { value: new THREE.Vector3(0, 0.06, 0.02) },
      uTime: { value: 0 },
      uSpotPower: { value: 0 },
      uSpotPos: { value: new THREE.Vector3() },
      uSpotDir: { value: new THREE.Vector3(0, 0, -1) },
      uSpotCosOuter: { value: 0.99 },
      uSpotCosInner: { value: 0.995 },
      uSpotMatrix: { value: new THREE.Matrix4() },
    };

    // Full working-resolution grid mesh so thin furniture (bed rails, chair spindles,
    // chandelier arms, fern fronds) has crisp 1:1 silhouettes with zero downsampling aliasing.
    const gw = workW;
    const gh = workH;
    const positions = new Float32Array(gw * gh * 3);
    const uvs = new Float32Array(gw * gh * 2);
    const inst = new Float32Array(gw * gh);
    const z = new Float32Array(gw * gh);
    const mapN = new Float32Array(gw * gh * 3);
    const p = new THREE.Vector3();
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const i = y * gw + x;
        const u = x / (gw - 1);
        const v = y / (gh - 1);
        z[i] = depth[i];
        inst[i] = labels[i];
        cam.unproject(u, v, z[i], p);
        positions.set([p.x, p.y, p.z], i * 3);
        uvs.set([u, 1 - v], i * 2);
        if (normals) {
          mapN[i * 3] = normals[i * 3];
          mapN[i * 3 + 1] = normals[i * 3 + 1];
          mapN[i * 3 + 2] = normals[i * 3 + 2];
        } else {
          mapN[i * 3 + 2] = 1;
        }
      }
    }
    const full = [];
    const cut = [];
    // Normal-aware silhouette tearing: compare each triangle's actual 3D face normal
    // against both the camera ray and the model's surface normal map. A real steep floor
    // or wall agrees with the normal map and stays watertight; a fake rubber-sheet cliff
    // bridging foreground to background (even within the same instance, e.g. bed rails
    // or foliage) is nearly edge-on to the camera and disagrees with the normal map,
    // so it is torn open cleanly in shadowGeo.
    const tri = (a, b, c) => {
      full.push(a, b, c);
      const za = z[a], zb = z[b], zc = z[c];
      const zmin = Math.min(za, zb, zc);
      const zmax = Math.max(za, zb, zc);
      const ratio = zmax / Math.max(zmin, 1e-3);
      if (ratio > 1.015) {
        const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
        const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
        const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen < 1e-9) return;
        nx /= nLen; ny /= nLen; nz /= nLen;
        // View direction from triangle center toward camera at origin.
        const cx = -(ax + positions[b * 3] + positions[c * 3]);
        const cy = -(ay + positions[b * 3 + 1] + positions[c * 3 + 1]);
        const cz = -(az + positions[b * 3 + 2] + positions[c * 3 + 2]);
        const cLen = Math.hypot(cx, cy, cz) || 1;
        const vx = cx / cLen, vy = cy / cLen, vz = cz / cLen;
        const faceDotView = nx * vx + ny * vy + nz * vz;
        // Average decoded normal across the 3 vertices.
        let mnx = mapN[a * 3] + mapN[b * 3] + mapN[c * 3];
        let mny = mapN[a * 3 + 1] + mapN[b * 3 + 1] + mapN[c * 3 + 1];
        let mnz = mapN[a * 3 + 2] + mapN[b * 3 + 2] + mapN[c * 3 + 2];
        const mLen = Math.hypot(mnx, mny, mnz) || 1;
        mnx /= mLen; mny /= mLen; mnz /= mLen;
        const agree = nx * mnx + ny * mny + nz * mnz;
        const mapDotView = Math.max(
          mapN[a * 3] * vx + mapN[a * 3 + 1] * vy + mapN[a * 3 + 2] * vz,
          mapN[b * 3] * vx + mapN[b * 3 + 1] * vy + mapN[b * 3 + 2] * vz,
          mapN[c * 3] * vx + mapN[c * 3 + 1] * vy + mapN[c * 3 + 2] * vz,
        );
        const mixedIds = inst[a] !== inst[b] || inst[b] !== inst[c];
        // Edge-on cliff or antialiased depth ramp bridging a depth jump while real surfaces face outward:
        if (faceDotView < 0.2 && mapDotView > 0.22 && agree < 0.55) return;
        // Cross-instance depth jump that disagrees with the surface normal (keeps floor contact intact):
        if (mixedIds && ratio > 1.028 && agree < 0.65) return;
        // Strong depth cliff disagreeing with surface normal, or extreme depth jump:
        if ((ratio > 1.09 && agree < 0.58) || ratio > 1.24) return;
      }
      cut.push(a, b, c);
    };
    for (let y = 0; y < gh - 1; y++) {
      for (let x = 0; x < gw - 1; x++) {
        const a = y * gw + x;
        const b = a + 1;
        const c = a + gw;
        const d = c + 1;
        tri(a, c, b);
        tri(b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute("aInst", new THREE.BufferAttribute(inst, 1));
    geo.setIndex(full);
    const shadowGeo = new THREE.BufferGeometry();
    shadowGeo.setAttribute("position", geo.attributes.position);
    shadowGeo.setAttribute("uv", geo.attributes.uv);
    shadowGeo.setAttribute("aInst", geo.attributes.aInst);
    shadowGeo.setIndex(cut);
    // Compute clean geometric normals from ONLY non-cliff triangles so silhouette
    // vertices never get pulled sideways by stretched cliff faces during shadowNormalBias.
    shadowGeo.computeVertexNormals();
    const sNorm = shadowGeo.attributes.normal.array;
    for (let i = 0; i < gw * gh; i++) {
      const k = i * 3;
      if (sNorm[k] * sNorm[k] + sNorm[k + 1] * sNorm[k + 1] + sNorm[k + 2] * sNorm[k + 2] < 0.01) {
        sNorm[k] = mapN[k];
        sNorm[k + 1] = mapN[k + 1];
        sNorm[k + 2] = mapN[k + 2];
      }
    }
    shadowGeo.attributes.normal.needsUpdate = true;
    geo.setAttribute("normal", shadowGeo.attributes.normal);

    const material = new THREE.MeshStandardMaterial({
      map: photoTex,
      emissive: 0xffffff,
      emissiveMap: photoTex,
      emissiveIntensity: 1,
      roughness: 0.82,
      metalness: 0,
    });
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          "#include <common>\nattribute float aInst;\nvarying float vInst;\nuniform float uShakeId;\nuniform vec3 uShake;\nuniform vec2 uKnockUv;\nuniform float uKnockR;\nuniform float uKnockAspect;\nuniform float uPeekId;\nuniform float uPeek;\nuniform vec3 uLift;",
        )
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nvInst = aInst;\nif (abs(aInst - uShakeId) < 0.5) { vec2 kd = (uv - uKnockUv) * vec2(1.0, uKnockAspect); transformed += uShake * smoothstep(uKnockR, uKnockR * 0.25, length(kd)); }\nif (abs(aInst - uPeekId) < 0.5) transformed += uLift * uPeek;",
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          uniform sampler2D uNormalMap;
          uniform sampler2D uIdTex;
          uniform vec2 uIdSize;
          uniform sampler2D uDepthVis;
          uniform sampler2D uHideTex;
          uniform sampler2D uLampTex;
          uniform sampler2D uLampState;
          uniform float uLampHint;
          uniform float uDarkness;
          float lampAt(vec2 uv) { return floor(texture2D(uLampTex, uv).r * 255.0 + 0.5); }
          float lampOnAt(float id) { return texture2D(uLampState, vec2((id + 0.5) / 256.0, 0.5)).r; }
          uniform sampler2D uEmptyTex;
          uniform float uOverlayHide;
          uniform float uOverlayEmpty;
          uniform float uSweepEmpty;
          uniform float uDim;
          uniform float uOutlineProg;
          uniform float uOverlayDepth;
          uniform float uOverlayNormal;
          uniform float uOutlineAll;
          uniform float uSweepDepth;
          uniform float uSweepNormal;
          uniform float uGlowId;
          uniform vec2 uKnockUv;
          uniform float uKnockR;
          uniform float uKnockAspect;
          uniform float uKnockT;
          uniform float uGlow;
          uniform float uTime;
          uniform float uPeekId;
          uniform float uPeek;
          uniform float uSpotPower;
          uniform vec3 uSpotPos;
          uniform vec3 uSpotDir;
          uniform float uSpotCosOuter;
          uniform float uSpotCosInner;
          uniform mat4 uSpotMatrix;
          float idAt(vec2 uv) { return floor(texture2D(uIdTex, uv).r * 255.0 + 0.5); }
          vec3 hue(float id) { return 0.5 + 0.5 * cos(6.28318 * (fract(id * 0.618034) + vec3(0.0, 0.33, 0.67))); }`,
        )
        .replace(
          "#include <normal_fragment_maps>",
          // The model's camera-space normal, per pixel (OpenGL: flip X).
          `vec3 nb = texture2D(uNormalMap, vMapUv).rgb * 2.0 - 1.0;
          nb.x = -nb.x;
          if (length(nb) > 0.4) normal = normalize(nb);`,
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          // Lights out means lights out: in the dark, highlights are squashed so lamps, bulbs,
          // flames and bright windows read as switched off instead of faintly glowing.
          float lampId = lampAt(vMapUv);
          float lampOn = lampId > 0.5 ? lampOnAt(lampId) : 0.0;
          float lumE = dot(emissiveColor.rgb, vec3(0.2126, 0.7152, 0.0722));
          totalEmissiveRadiance *= mix(1.0, min(1.0, 0.12 / max(lumE, 1e-4)), uDarkness);
          // A switched-on fixture glows at full brightness.
          totalEmissiveRadiance = mix(totalEmissiveRadiance, emissiveColor.rgb * 1.15, lampOn);
          // When a lamp can be switched on, every fixture's outline pulses so you know what to click.
          if (uLampHint > 0.0 && lampId > 0.5 && lampOn < 0.5) {
            vec2 lpx = 1.0 / uIdSize;
            float le = 0.0;
            for (int k = 0; k < 8; k++) {
              float a = float(k) * 0.785398;
              le = max(le, step(0.5, abs(lampAt(vMapUv + vec2(cos(a), sin(a)) * lpx * 1.5) - lampId)));
            }
            totalEmissiveRadiance += vec3(1.0, 0.78, 0.42) * (le * 0.9 + 0.06) * uLampHint;
          }
          // Reveal ("what Nano Banana 3 sees"): depth, then normals sweep down over the photo;
          // outlines and hiding spots glow over a dimmed photo; finally the empty room sweeps in.
          float screenV = 1.0 - vMapUv.y;
          vec3 photoLight = totalEmissiveRadiance;
          totalEmissiveRadiance *= 1.0 - uDim;
          float revealD = step(screenV, uSweepDepth);
          float revealN = step(screenV, uSweepNormal);
          float revealE = step(screenV, uSweepEmpty);
          totalEmissiveRadiance = mix(totalEmissiveRadiance, texture2D(uDepthVis, vMapUv).rgb, uOverlayDepth * revealD);
          totalEmissiveRadiance = mix(totalEmissiveRadiance, pow(texture2D(uNormalMap, vMapUv).rgb, vec3(2.2)), uOverlayNormal * revealN);
          // Object outlines straight from the instance segmentation.
          vec2 px = 1.0 / uIdSize;
          float idc = idAt(vMapUv);
          // Peeking: the held object dissolves away, revealing the empty room behind it.
          float peekMatch = step(abs(idc - uPeekId), 0.5);
          float dither = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
          if (peekMatch > 0.5 && dither < uPeek * 0.94) discard;
          totalEmissiveRadiance += vec3(1.0, 0.86, 0.6) * peekMatch * uPeek * 0.35;
          float edge = 0.0;
          for (int k = 0; k < 8; k++) {
            float a = float(k) * 0.785398;
            edge = max(edge, step(0.5, abs(idAt(vMapUv + vec2(cos(a), sin(a)) * px * 1.25) - idc)));
          }
          float isObj = step(0.5, idc);
          float pulse = 0.75 + 0.25 * sin(uTime * 6.0 + idc);
          // Objects draw in one by one (random order), soft pastel fill + crisp line.
          float order = fract(idc * 0.754877666);
          float appear = clamp((uOutlineProg - order) * 14.0, 0.0, 1.0) * isObj * uOutlineAll;
          vec3 tint = mix(hue(idc), vec3(1.0), 0.3);
          float flash = appear * (1.0 - clamp((uOutlineProg - order) * 4.0, 0.0, 1.0));
          totalEmissiveRadiance = mix(totalEmissiveRadiance, photoLight * 0.55 + tint * 0.12, appear * 0.85);
          totalEmissiveRadiance += tint * edge * appear * (1.1 + 0.25 * pulse) + tint * flash * 0.25;
          // Hiding spots: lit back up in warm light against the darkened room, with a crisp rim.
          float hideMask = texture2D(uHideTex, vMapUv).r;
          vec3 warm = photoLight * vec3(1.1, 0.92, 0.68) + vec3(0.04, 0.025, 0.0);
          totalEmissiveRadiance = mix(totalEmissiveRadiance, warm, hideMask * uOverlayHide);
          float hideEdge = clamp(fwidth(hideMask) * 2.5, 0.0, 1.0);
          totalEmissiveRadiance += vec3(1.0, 0.7, 0.32) * hideEdge * uOverlayHide * (0.9 + 0.2 * sin(uTime * 3.0));
          totalEmissiveRadiance = mix(totalEmissiveRadiance, texture2D(uEmptyTex, vMapUv).rgb * emissive, uOverlayEmpty * revealE);
          // A thin bright scan line leads each sweep.
          totalEmissiveRadiance += vec3(1.0, 0.93, 0.8) * 1.4 * (
            exp(-pow((screenV - uSweepDepth) * 160.0, 2.0)) * uOverlayDepth * step(uSweepDepth, 0.999) +
            exp(-pow((screenV - uSweepNormal) * 160.0, 2.0)) * uOverlayNormal * step(uSweepNormal, 0.999) +
            exp(-pow((screenV - uSweepEmpty) * 160.0, 2.0)) * uOverlayEmpty * step(uSweepEmpty, 0.999) * step(0.001, uSweepEmpty));
          vec2 kd = (vMapUv - uKnockUv) * vec2(1.0, uKnockAspect);
          float kdist = length(kd);
          float local = smoothstep(uKnockR, uKnockR * 0.2, kdist);
          // A ring that ripples out from the knock point across the object.
          float ring = exp(-pow((kdist - uKnockR * (0.25 + 0.9 * uKnockT)) / (uKnockR * 0.07), 2.0)) * step(kdist, uKnockR);
          float sameObj = step(abs(idc - uGlowId), 0.5);
          totalEmissiveRadiance += vec3(1.0, 0.85, 0.55) * sameObj * local * (edge * 1.6 + 0.08) * uGlow;
          totalEmissiveRadiance += vec3(1.0, 0.8, 0.5) * sameObj * ring * 0.35 * uGlow;`,
        )
        // The room is lit only by its own photo (emissive) and the flashlight / lamps,
        // never by the ambient light that keeps Itsy visible.
        // Because the flashlight is coaxial with the camera, every visible pixel of the
        // room mesh has unobstructed line-of-sight to the flashlight; skipping the room's
        // self-shadow lookup against spotShadowMap eliminates all 2.5D cliff-triangle and
        // depth-discontinuity black outlines while preserving full SpotLight shadows on
        // Itsy, dust, and volumetric air, plus full PointLight shadows for room lamps.
        .replace(
          "#include <lights_fragment_begin>",
          THREE.ShaderChunk.lights_fragment_begin
            .replace(
              "vec3 irradiance = getAmbientLightIrradiance( ambientLightColor );",
              "vec3 irradiance = vec3( 0.0 );",
            )
            .replace(
              "directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( spotShadowMap[ i ], spotLightShadow.shadowMapSize, spotLightShadow.shadowIntensity, spotLightShadow.shadowBias, spotLightShadow.shadowRadius, vSpotLightCoord[ i ] ) : 1.0;",
              "// Coaxial flashlight: visible room pixels are never occluded by the room itself.",
            ),
        )
        // Smooth photographic highlight rolloff on direct lighting (preserves inverse-square
        // depth contrast without flat-white clipping on close surfaces, and keeps shadows exact),
        // plus subtle shadow-tested volumetric air scattering along the flashlight beam.
        .replace(
          "#include <lights_fragment_end>",
          `#include <lights_fragment_end>
          {
            vec3 directSum = reflectedLight.directDiffuse + reflectedLight.directSpecular;
            reflectedLight.directDiffuse = directSum / (1.0 + directSum * 0.78);
            reflectedLight.directSpecular = vec3(0.0);
          }
          #if defined( USE_SHADOWMAP ) && NUM_SPOT_LIGHT_SHADOWS > 0 && defined( SHADOWMAP_TYPE_PCF )
          if (uSpotPower > 0.01) {
            vec3 surfP = -vViewPosition;
            float surfD = length(surfP);
            vec3 rd = surfP / max(surfD, 1e-4);
            vec3 co = -uSpotPos;
            float dv = dot(rd, uSpotDir);
            float cov = dot(co, uSpotDir);
            float t0 = 0.28;
            float t1 = min(surfD, 11.0);
            if (dv > 1e-5) t0 = max(t0, (0.05 - cov) / dv);
            else if (dv < -1e-5) t1 = min(t1, (0.05 - cov) / dv);
            else if (cov <= 0.05) t1 = 0.0;
            if (t0 < t1) {
              float c2 = uSpotCosOuter * uSpotCosOuter;
              float A = dv * dv - c2;
              float B = dv * cov - c2 * dot(rd, co);
              float C = cov * cov - c2 * dot(co, co);
              float disc = B * B - A * C;
              bool hit = false;
              if (abs(A) < 1e-6) {
                if (B > 0.0) { t0 = max(t0, -C / (2.0 * B)); hit = t0 < t1; }
                else if (B < 0.0) { t1 = min(t1, -C / (2.0 * B)); hit = t0 < t1; }
                else { hit = C >= 0.0; }
              } else if (A < 0.0) {
                if (disc > 0.0) {
                  float sq = sqrt(disc);
                  float r1 = (-B + sq) / A;
                  float r2 = (-B - sq) / A;
                  t0 = max(t0, r1);
                  t1 = min(t1, r2);
                  hit = t0 < t1;
                }
              } else {
                if (disc > 0.0) {
                  float sq = sqrt(disc);
                  float r2 = (-B + sq) / A;
                  if (A * t0 * t0 + 2.0 * B * t0 + C < 0.0) t0 = max(t0, r2);
                }
                hit = t0 < t1;
              }
              if (hit) {
                const int VSTEPS = 12;
                float dt = (t1 - t0) / float(VSTEPS);
                float j = interleavedGradientNoise(gl_FragCoord.xy);
                float vol = 0.0;
                float coneSpan = max(1.0 - uSpotCosOuter, 1e-5);
                for (int k = 0; k < VSTEPS; k++) {
                  float t = t0 + (float(k) + j) * dt;
                  vec3 wp = rd * t;
                  vec3 toP = wp - uSpotPos;
                  float r = length(toP);
                  float cs = dot(toP / max(r, 1e-4), uSpotDir);
                  float rn = clamp((1.0 - cs) / coneSpan, 0.0, 1.0);
                  // Soft Gaussian radial scatter matching the flashlight's optical profile.
                  float ang = exp(-rn * 3.4) * (1.0 - smoothstep(0.65, 1.0, rn));
                  if (ang > 0.002) {
                    vec4 sc = uSpotMatrix * vec4(wp, 1.0);
                    float sh = 1.0;
                    if (sc.w > 0.0) {
                      vec3 sp = sc.xyz / sc.w;
                      if (sp.x >= 0.0 && sp.x <= 1.0 && sp.y >= 0.0 && sp.y <= 1.0 && sp.z >= 0.0 && sp.z <= 1.0) {
                        sh = texture(spotShadowMap[0], vec3(sp.xy, sp.z - 0.0001));
                      }
                    }
                    float nearF = smoothstep(0.28, 0.9, r);
                    vol += sh * ang * nearF * (1.0 / (r * r + 0.85)) * dt;
                  }
                }
                reflectedLight.directDiffuse += vec3(1.0, 0.94, 0.84) * vol * 0.0055 * uSpotPower;
              }
            }
          }
          #endif`,
        );
    };
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.frustumCulled = false;

    // Invisible twin with silhouettes torn open: it only casts shadows.
    // IMPORTANT: Three.js flips FrontSide -> BackSide in the shadow pass, which would cull
    // an open 2.5D depth sheet entirely; DoubleSide ensures every real surface casts shadows
    // from both sides and never leaks light through steep grazing faces.
    const shadowMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side: THREE.DoubleSide });
    shadowMat.shadowSide = THREE.DoubleSide;
    this.shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    this.shadowMesh.castShadow = true;
    this.shadowMesh.frustumCulled = false;
    // For switched-on room lamps (PointLight cube shadow passes), discard the glowing
    // translucent fixture's own triangles so the lampshade doesn't cast solid black wings
    // from its own bulb, while still casting full shadows from the flashlight (SpotLight).
    const pointDistMat = new THREE.MeshDistanceMaterial({ side: THREE.DoubleSide });
    pointDistMat.shadowSide = THREE.DoubleSide;
    pointDistMat.onBeforeCompile = (shader) => {
      shader.uniforms.uLampTex = this.uniforms.uLampTex;
      shader.uniforms.uLampState = this.uniforms.uLampState;
      shader.uniforms.uIdSize = this.uniforms.uIdSize;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec2 vLampUv;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvLampUv = uv;");
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          varying vec2 vLampUv;
          uniform sampler2D uLampTex;
          uniform sampler2D uLampState;
          uniform vec2 uIdSize;
          bool lampShadowSkip(vec2 uv) {
            float lid = floor(texture2D(uLampTex, uv).r * 255.0 + 0.5);
            return lid > 0.5 && texture2D(uLampState, vec2((lid + 0.5) / 256.0, 0.5)).r > 0.5;
          }`,
        )
        .replace(
          "#include <clipping_planes_fragment>",
          `#include <clipping_planes_fragment>
          {
            // Discard the switched-on fixture and its 3-px depth rim so translucent lampshades
            // never cast stray black radial spikes from their own bulb.
            vec2 lp = 3.0 / uIdSize;
            if (lampShadowSkip(vLampUv) ||
                lampShadowSkip(vLampUv + vec2(lp.x, 0.0)) ||
                lampShadowSkip(vLampUv - vec2(lp.x, 0.0)) ||
                lampShadowSkip(vLampUv + vec2(0.0, lp.y)) ||
                lampShadowSkip(vLampUv - vec2(0.0, lp.y))) discard;
          }`,
        );
    };
    this.shadowMesh.customDistanceMaterial = pointDistMat;

    this.group = new THREE.Group();
    this.group.add(this.mesh, this.shadowMesh);
    this.material = material;

    // The room behind the furniture (Nano Banana 3's empty-room image on the
    // filled-in background depth), sitting just behind the photo. It only
    // shows where an object is being peeked.
    this.bgMaterial = null;
    if (empty && bg) {
      const emptyTex = new THREE.CanvasTexture(empty);
      emptyTex.colorSpace = THREE.SRGBColorSpace;
      emptyTex.anisotropy = 8;
      const bpos = new Float32Array(gw * gh * 3);
      const q = new THREE.Vector3();
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          const u = x / (gw - 1);
          const v = y / (gh - 1);
          const zz = Math.max(sampleGrid(bg.depth, bg.w, bg.h, u, v), z[y * gw + x]) * 1.012;
          cam.unproject(u, v, zz, q);
          bpos.set([q.x, q.y, q.z], (y * gw + x) * 3);
        }
      }
      const bgeo = new THREE.BufferGeometry();
      bgeo.setAttribute("position", new THREE.BufferAttribute(bpos, 3));
      bgeo.setAttribute("uv", geo.attributes.uv);
      bgeo.setIndex(full);
      bgeo.computeVertexNormals();
      this.bgMaterial = new THREE.MeshStandardMaterial({ map: emptyTex, emissive: 0xffffff, emissiveMap: emptyTex, roughness: 0.85 });
      this.bgMaterial.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <lights_fragment_begin>",
            THREE.ShaderChunk.lights_fragment_begin.replace(
              "vec3 irradiance = getAmbientLightIrradiance( ambientLightColor );",
              "vec3 irradiance = vec3( 0.0 );",
            ),
          )
          .replace(
            "#include <lights_fragment_end>",
            `#include <lights_fragment_end>
            {
              vec3 directSum = reflectedLight.directDiffuse + reflectedLight.directSpecular;
              reflectedLight.directDiffuse = directSum / (1.0 + directSum * 0.78);
              reflectedLight.directSpecular = vec3(0.0);
            }`,
          );
      };
      this.bgMesh = new THREE.Mesh(bgeo, this.bgMaterial);
      this.bgMesh.receiveShadow = true;
      this.bgMesh.frustumCulled = false;
      this.group.add(this.bgMesh);
    }
    this.peekTarget = 0;
    this.shakeT = -1;
    this.glowT = -1;
  }

  /** Lighting from the photo itself (1 = lights on, ~0.05 = lights out). */
  setAmbient(level, tint = new THREE.Color(1, 1, 1), darkness = 0) {
    this.material.emissive.copy(tint).multiplyScalar(level);
    this.bgMaterial?.emissive.copy(tint).multiplyScalar(level);
    this.uniforms.uDarkness.value = darkness;
  }

  /** Which light fixture (1..n) is at or right next to (u, v), or 0. Thin chandeliers are forgiving. */
  lampAt(u, v, radiusPx = 9) {
    if (!this.lampLabels) return 0;
    const W = this.workW, H = this.workH;
    const cx = Math.round(u * W - 0.5), cy = Math.round(v * H - 0.5);
    let best = 0, bestD = Infinity;
    for (let dy = -radiusPx; dy <= radiusPx; dy++) {
      for (let dx = -radiusPx; dx <= radiusPx; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const id = this.lampLabels[y * W + x];
        const d = dx * dx + dy * dy;
        if (id && d < bestD && d <= radiusPx * radiusPx) [best, bestD] = [id, d];
      }
    }
    return best;
  }

  setLampOn(id, on) {
    this.lampState[id] = on ? 255 : 0;
    this.lampStateTex.needsUpdate = true;
  }

  get canPeek() {
    return Boolean(this.bgMaterial);
  }

  /** Hold-to-peek: lift an object away to see behind it. */
  peek(id) {
    if (id <= 0) return;
    this.uniforms.uPeekId.value = id;
    this.peekTarget = 1;
  }

  unpeek() {
    this.peekTarget = 0;
  }

  get peekAmount() {
    return this.uniforms.uPeek.value;
  }

  get peekId() {
    return this.peekTarget > 0 ? this.uniforms.uPeekId.value : -1;
  }

  objectAt(u, v) {
    return sampleNearest(this.labels, this.workW, this.workH, u, v);
  }

  /** Knock on an object: it wobbles and its outline glows. */
  /** Knock on an object at (u, v): the nearby part of it wobbles and its outline glows there. */
  knock(id, u = 0.5, v = 0.5, radiusUv = 0.08) {
    if (id <= 0) return;
    this.uniforms.uShakeId.value = id;
    this.uniforms.uGlowId.value = id;
    this.uniforms.uKnockUv.value.set(u, 1 - v); // mesh uv has y up
    this.uniforms.uKnockR.value = radiusUv;
    this.shakeAmp = 1;
    this.shakeT = 0;
    this.glowT = 0;
  }

  /** Something small moved behind/among an object: just that bit of it twitches, no glow. */
  rustle(id, u, v, radiusUv = 0.04, amount = 1) {
    if (id <= 0 || this.glowT >= 0) return; // a knock is playing; let it finish
    this.uniforms.uShakeId.value = id;
    this.uniforms.uKnockUv.value.set(u, 1 - v);
    this.uniforms.uKnockR.value = radiusUv;
    this.shakeAmp = 0.35 * amount;
    this.shakeT = 0;
  }

  /** Sync flashlight parameters for shadow-tested volumetric air scattering. */
  setFlashlight(flash) {
    const U = this.uniforms;
    U.uSpotPower.value = flash.on ? flash.power : 0;
    U.uSpotPos.value.copy(flash.position);
    U.uSpotDir.value.copy(flash.dir);
    U.uSpotCosOuter.value = Math.cos(flash.angle);
    U.uSpotCosInner.value = Math.cos(flash.angle * (1 - flash.penumbra * 0.65));
    // Note: flash.spot.shadow.matrix is updated during renderer.shadowMap.render(),
    // which runs right before the main scene pass — so copying it in onBeforeRender
    // or referencing the Matrix4 directly keeps it 100% synced for the current frame.
    U.uSpotMatrix.value = flash.spot.shadow.matrix;
  }

  update(dt) {
    this.uniforms.uTime.value += dt;
    const pk = this.uniforms.uPeek;
    pk.value += (this.peekTarget - pk.value) * (1 - Math.exp(-dt * (this.peekTarget ? 7 : 10)));
    if (!this.peekTarget && pk.value < 0.01) {
      pk.value = 0;
      this.uniforms.uPeekId.value = -1;
    }
    if (this.shakeT >= 0) {
      this.shakeT += dt;
      const t = this.shakeT;
      const amp = 0.012 * (this.shakeAmp ?? 1) * Math.exp(-t * 7) * Math.sin(t * 55);
      this.uniforms.uShake.value.set(amp, Math.abs(amp) * 0.4, 0);
      if (t > 0.7) {
        this.shakeT = -1;
        this.uniforms.uShake.value.set(0, 0, 0);
        this.uniforms.uShakeId.value = -1;
      }
    }
    if (this.glowT >= 0) {
      this.glowT += dt;
      this.uniforms.uGlow.value = Math.max(0, 1 - this.glowT / 0.9);
      this.uniforms.uKnockT.value = Math.min(1, this.glowT / 0.6);
      if (this.glowT > 0.9) this.glowT = -1;
    }
  }
}
