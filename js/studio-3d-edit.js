/**
 * Studio3DEdit — Panel de Herramientas y Gizmos 3D estilo Roblox Studio
 * Herramientas:
 *  - 'select' (1): Seleccionar caras/capas en 3D con marco de selección
 *  - 'move'   (2): Gizmo de flechas 3D (Rojo X, Verde Y, Centro libre) + Snap en mm
 *  - 'scale'  (3): Gizmo de tiradores 3D en bordes/esquinas + sonido dinámico "dots"
 *  - 'rotate' (4): Gizmo de anillo circular 3D + Snap angular (5°/15°/45°/90°)
 * También soporta Drag & Drop de imágenes directo sobre caras 3D y Shift/Alt+Scroll.
 */
(function () {
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const dragPlane = new THREE.Plane();
  const hitPoint3D = new THREE.Vector3();

  const state3D = {
    active: false,
    tool: 'move',           // 'select' | 'move' | 'scale' | 'rotate' | 'bucket'
    precisionMode: false,   // true = sensibilidad 0.25x + pasos decimales milimétricos
    showDims: false,        // true = muestra cotas reales en cm sobre los lados de la cara seleccionada
    snapMoveEnabled: true,
    snapMoveMm: 1,          // 0 (libre), 1, 2, 5 mm
    snapRotEnabled: true,
    snapRotDeg: 15,         // 0 (libre), 5, 15, 45, 90 deg
    isDragging: false,
    dragMode: null,         // 'moveX' | 'moveY' | 'moveFree' | 'scale' | 'rotate'
    dragFace: null,
    dragLayer: null,
    dragStartLocal: null,   // { x, z } en espacio local del panel
    dragStartLayer: null,
    dragStartDist: 1,
    dragStartAngle: 0,
    lastSnapX: false,
    lastSnapY: false,
    lastSnapRot: null
  };

  let api = null;
  let gizmoRoot = null;
  let gizmoParentPanel = null;
  let gizmoHandles = []; // meshes clickeables del gizmo con userData.handleType
  let dimAnchorW = null; // Vector3 local para proyectar etiqueta de ancho en cm
  let dimAnchorH = null; // Vector3 local para proyectar etiqueta de alto en cm
  const _dimProj = new THREE.Vector3();

  function init(bridgeApi) {
    api = bridgeApi;
    gizmoRoot = new THREE.Group();
    gizmoRoot.name = 'Studio3DGizmo';
    gizmoRoot.renderOrder = 999;
    setupRibbonUI();
    setup3DEvents();
    setupKeyboardTools();
  }

  function isEditingActive() {
    return state3D.active && api && api.getAppMode && api.getAppMode() === 'studio';
  }

  function setActive(val) {
    state3D.active = !!val;
    if (!val) {
      state3D.isDragging = false;
      state3D.dragMode = null;
      detachGizmo();
      const dom = api && api.getRendererDom && api.getRendererDom();
      if (dom) dom.style.cursor = '';
    } else {
      rebuildGizmo();
      const dom = api && api.getRendererDom && api.getRendererDom();
      if (dom) dom.style.cursor = state3D.tool === 'bucket' ? 'crosshair' : '';
    }
    syncOverlayUI();
  }

  function setTool(tool) {
    if (!['select', 'move', 'scale', 'rotate', 'bucket'].includes(tool)) return;
    state3D.tool = tool;
    rebuildGizmo();
    syncOverlayUI();
    const dom = api && api.getRendererDom && api.getRendererDom();
    if (dom) dom.style.cursor = tool === 'bucket' ? 'crosshair' : '';
  }

  function detachGizmo() {
    if (gizmoParentPanel && gizmoRoot) {
      gizmoParentPanel.remove(gizmoRoot);
      gizmoParentPanel = null;
    }
  }

  function clearGizmoChildren() {
    gizmoHandles = [];
    const disposedMats = new Set();
    while (gizmoRoot.children.length > 0) {
      const ch = gizmoRoot.children[0];
      gizmoRoot.remove(ch);
      ch.traverse(obj => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach(m => {
            if (m && !disposedMats.has(m)) {
              disposedMats.add(m);
              m.dispose();
            }
          });
        }
      });
    }
  }

  function makeMat(hex, opacity = 0.96) {
    return new THREE.MeshBasicMaterial({
      color: hex,
      transparent: opacity < 1,
      opacity,
      depthTest: false,
      side: THREE.DoubleSide
    });
  }

  function makeLineMat(hex) {
    return new THREE.LineBasicMaterial({ color: hex, depthTest: false });
  }

  /**
   * Convierte posición de capa (layer.x, layer.y en %) a coordenadas locales (lx, lz) del panel 3D.
   */
  function facePctToLocal(f, pctX, pctY) {
    const [x0, x1, y0, y1] = f.b;
    const uFace = 0.5 + (pctX || 0) / 100;
    const vFace = 0.5 + (pctY || 0) / 100;
    const uTex = f.dh ? (1 - uFace) : uFace;
    const vTex = f.dv ? (1 - vFace) : vFace;
    const lx = x0 + uTex * (x1 - x0);
    const lz = -(y0 + vTex * (y1 - y0));
    return { lx, lz };
  }

  /**
   * Reconstruye la geometría 3D del Gizmo sobre la cara activa y capa seleccionada.
   */
  function rebuildGizmo() {
    if (!api || !gizmoRoot) return;
    if (!state3D.active) { detachGizmo(); return; }

    const f = api.getActiveFace();
    const lyr = api.getSelectedLayer();
    const panels = api.getPanels();
    if (!f || !panels || !panels[f.k]) { detachGizmo(); return; }

    const panel = panels[f.k];
    if (gizmoParentPanel !== panel) {
      detachGizmo();
      panel.add(gizmoRoot);
      gizmoParentPanel = panel;
    }

    clearGizmoChildren();

    // Micro-offset hacia afuera de la cara (Lado A: -Y, Lado B: +Y)
    const normalSign = f.meshKey === 'outer' ? -1 : 1;
    const ySurf = normalSign * 0.85;
    const dirX = f.dh ? -1 : 1;
    const dirZ = f.dv ? 1 : -1;

    // 0. MARCO 3D GRUESO DE SELECCIÓN ESTILO ROBLOX STUDIO (barras reales BoxGeometry sobre los bordes)
    const faceMesh = panel.userData && panel.userData[f.meshKey];
    if (faceMesh && faceMesh.geometry) {
      const borderHex = state3D.tool === 'select'
        ? 0x00e5ff
        : (state3D.tool === 'bucket'
          ? new THREE.Color(window.StudioColorWheel ? window.StudioColorWheel.getColor() : '#facc15').getHex()
          : 0xfacc15);

      const frameGroup = new THREE.Group();
      frameGroup.rotation.copy(faceMesh.rotation);
      frameGroup.scale.copy(faceMesh.scale);
      frameGroup.position.set(faceMesh.position.x, normalSign * 0.62, faceMesh.position.z);

      const edgesGeo = new THREE.EdgesGeometry(faceMesh.geometry);
      const posAttr = edgesGeo.attributes.position;
      const barMat = new THREE.MeshBasicMaterial({
        color: borderHex,
        depthTest: false,
        transparent: true,
        opacity: 0.95
      });

      const thickness = 1.15;
      const a = new THREE.Vector3(), b = new THREE.Vector3(), mid = new THREE.Vector3(), dir = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i += 2) {
        a.fromBufferAttribute(posAttr, i);
        b.fromBufferAttribute(posAttr, i + 1);
        const len = a.distanceTo(b);
        if (len < 0.2) continue;
        mid.addVectors(a, b).multiplyScalar(0.5);
        dir.subVectors(b, a);
        const bar = new THREE.Mesh(new THREE.BoxGeometry(len + thickness * 0.6, thickness, thickness * 0.5), barMat);
        bar.position.copy(mid);
        bar.rotation.z = Math.atan2(dir.y, dir.x);
        bar.renderOrder = 996;
        frameGroup.add(bar);
      }
      edgesGeo.dispose();
      gizmoRoot.add(frameGroup);
    }

    // 0B. COTAS 3D DE DIMENSIONES REALES EN CM (si state3D.showDims está activo)
    dimAnchorW = null;
    dimAnchorH = null;
    if (state3D.showDims && f.b) {
      const [bx0, bx1, by0, by1] = f.b;
      const off = 4.2; // separación visual desde los bordes de la cara (mm)
      const tick = 1.6;
      const yDim = normalSign * 1.1;
      const dimMat = makeLineMat(0x22d3ee);

      // Cota Horizontal (Ancho real f.w en cm) sobre el borde superior (z = -by1 - off)
      const zTop = -(by1 + off);
      const wLine = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(bx0, yDim, zTop), new THREE.Vector3(bx1, yDim, zTop),
          new THREE.Vector3(bx0, yDim, zTop - tick), new THREE.Vector3(bx0, yDim, zTop + tick),
          new THREE.Vector3(bx1, yDim, zTop - tick), new THREE.Vector3(bx1, yDim, zTop + tick)
        ]),
        dimMat
      );
      wLine.renderOrder = 997;
      gizmoRoot.add(wLine);
      dimAnchorW = new THREE.Vector3((bx0 + bx1) / 2, yDim, zTop - 2.5);

      // Cota Vertical (Alto real f.h en cm) al costado derecho (x = bx1 + off)
      const xSide = bx1 + off;
      const hLine = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(xSide, yDim, -by0), new THREE.Vector3(xSide, yDim, -by1),
          new THREE.Vector3(xSide - tick, yDim, -by0), new THREE.Vector3(xSide + tick, yDim, -by0),
          new THREE.Vector3(xSide - tick, yDim, -by1), new THREE.Vector3(xSide + tick, yDim, -by1)
        ]),
        dimMat
      );
      hLine.renderOrder = 997;
      gizmoRoot.add(hLine);
      dimAnchorH = new THREE.Vector3(xSide + 3.0, yDim, -(by0 + by1) / 2);
    }

    if (!lyr || lyr.visible === false) return;

    const { lx, lz } = facePctToLocal(f, lyr.x, lyr.y);
    const { dw, dh } = window.StudioLayers.getLayerDrawSize(lyr, f.w, f.h);
    // Usar el tamaño real proporcional de la capa (sin recortarlo por f.w/f.h cuando está rotada 90°)
    const hw = Math.max(2, Math.min(160, dw / 2));
    const hh = Math.max(2, Math.min(160, dh / 2));
    const rad = ((lyr.rot || 0) * Math.PI) / 180;

    // Grupo centrado en la posición de la capa sobre el plano XZ del panel
    const anchor = new THREE.Group();
    anchor.position.set(lx, ySurf, lz);
    gizmoRoot.add(anchor);

    // 1. Marco delimitador de la capa (siempre visible, rotado según layer.rot)
    const boxPts = [
      [-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh], [-hw, -hh]
    ].map(([px, py]) => {
      const rx = px * Math.cos(rad) - py * Math.sin(rad);
      const ry = px * Math.sin(rad) + py * Math.cos(rad);
      return new THREE.Vector3(rx * dirX, 0, ry * dirZ);
    });
    const boxLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(boxPts),
      makeLineMat(state3D.tool === 'select' ? 0x38bdf8 : 0xf59e0b)
    );
    boxLine.renderOrder = 998;
    anchor.add(boxLine);

    if (lyr.locked || state3D.tool === 'select' || state3D.tool === 'bucket') return;

    // 2. HERRAMIENTA MOVE (4 Flechas simétricas hacia afuera estilo Roblox Studio + hitboxes amplias)
    if (state3D.tool === 'move') {
      const arrowLen = Math.max(7, Math.min(10.5, Math.min(f.w, f.h) * 0.24));
      const hitMat = makeMat(0xffffff, 0.001);

      const addArrowX = sign => {
        const s = dirX * sign;
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, arrowLen, 10), makeMat(0xef4444));
        shaft.rotation.z = -Math.PI / 2;
        shaft.position.set(s * (arrowLen / 2), 0, 0);
        shaft.renderOrder = 1000;
        anchor.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(1.75, 3.6, 12), makeMat(0xef4444));
        cone.rotation.z = s > 0 ? -Math.PI / 2 : Math.PI / 2;
        cone.position.set(s * (arrowLen + 1.5), 0, 0);
        cone.renderOrder = 1001;
        anchor.add(cone);

        // Hitbox amplia invisible para agarre cómodo
        const hit = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.4, arrowLen + 5, 8), hitMat);
        hit.rotation.z = -Math.PI / 2;
        hit.position.set(s * ((arrowLen + 2) / 2), 0, 0);
        hit.userData.handleType = 'moveX';
        anchor.add(hit);
        gizmoHandles.push(hit);
      };

      const addArrowY = sign => {
        const s = dirZ * sign;
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, arrowLen, 10), makeMat(0x22c55e));
        shaft.rotation.x = Math.PI / 2;
        shaft.position.set(0, 0, s * (arrowLen / 2));
        shaft.renderOrder = 1000;
        anchor.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(1.75, 3.6, 12), makeMat(0x22c55e));
        cone.rotation.x = s > 0 ? Math.PI / 2 : -Math.PI / 2;
        cone.position.set(0, 0, s * (arrowLen + 1.5));
        cone.renderOrder = 1001;
        anchor.add(cone);

        // Hitbox amplia invisible para agarre cómodo
        const hit = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.4, arrowLen + 5, 8), hitMat);
        hit.rotation.x = Math.PI / 2;
        hit.position.set(0, 0, s * ((arrowLen + 2) / 2));
        hit.userData.handleType = 'moveY';
        anchor.add(hit);
        gizmoHandles.push(hit);
      };

      // 4 flechas hacia afuera (+X, -X, +Y, -Y)
      addArrowX(1);
      addArrowX(-1);
      addArrowY(1);
      addArrowY(-1);

      // Esfera Central (Mover libre en 2 ejes) con radio de agarre más grande
      const centerBall = new THREE.Mesh(new THREE.SphereGeometry(2.5, 14, 14), makeMat(0xf59e0b));
      centerBall.renderOrder = 1002;
      anchor.add(centerBall);

      const centerHit = new THREE.Mesh(new THREE.SphereGeometry(4.6, 10, 10), hitMat);
      centerHit.userData.handleType = 'moveFree';
      anchor.add(centerHit);
      gizmoHandles.push(centerHit);
    }

    // 3. HERRAMIENTA SCALE (4 esferas azules en lados para deformar ancho/alto + 4 cubos dorados en esquinas proporcionales)
    if (state3D.tool === 'scale') {
      const sideX = [[hw, 0], [-hw, 0]];
      const sideY = [[0, hh], [0, -hh]];
      const cornerPts = [[hw, hh], [-hw, hh], [hw, -hh], [-hw, -hh]];
      const hitMat = makeMat(0xffffff, 0.001);

      const addSideHandle = (px, py, hType, hex, sign) => {
        const rx = px * Math.cos(rad) - py * Math.sin(rad);
        const ry = px * Math.sin(rad) + py * Math.cos(rad);
        const ball = new THREE.Mesh(new THREE.SphereGeometry(2.0, 12, 12), makeMat(hex));
        ball.position.set(rx * dirX, 0, ry * dirZ);
        ball.renderOrder = 1001;
        anchor.add(ball);

        const hit = new THREE.Mesh(new THREE.SphereGeometry(4.4, 8, 8), hitMat);
        hit.position.set(rx * dirX, 0, ry * dirZ);
        hit.userData.handleType = hType;
        hit.userData.handleSign = sign;
        anchor.add(hit);
        gizmoHandles.push(hit);
      };

      // Nodos laterales X (estirar solo ese borde) y Y (estirar solo arriba o solo abajo)
      addSideHandle(hw, 0, 'scaleX', 0x3b82f6, 1);
      addSideHandle(-hw, 0, 'scaleX', 0x3b82f6, -1);
      addSideHandle(0, hh, 'scaleY', 0x06b6d4, 1);
      addSideHandle(0, -hh, 'scaleY', 0x06b6d4, -1);

      // Esquinas doradas (escala proporcional anclada en la esquina opuesta)
      const cornerSpecs = [
        [hw, hh, 1, 1],
        [-hw, hh, -1, 1],
        [hw, -hh, 1, -1],
        [-hw, -hh, -1, -1]
      ];
      cornerSpecs.forEach(([px, py, sx, sy]) => {
        const rx = px * Math.cos(rad) - py * Math.sin(rad);
        const ry = px * Math.sin(rad) + py * Math.cos(rad);
        const cube = new THREE.Mesh(new THREE.BoxGeometry(2.8, 2.8, 2.8), makeMat(0xf59e0b));
        cube.position.set(rx * dirX, 0, ry * dirZ);
        cube.renderOrder = 1002;
        anchor.add(cube);

        const hit = new THREE.Mesh(new THREE.SphereGeometry(4.5, 8, 8), hitMat);
        hit.position.set(rx * dirX, 0, ry * dirZ);
        hit.userData.handleType = 'scale';
        hit.userData.handleSignX = sx;
        hit.userData.handleSignY = sy;
        anchor.add(hit);
        gizmoHandles.push(hit);
      });
    }

    // 4. HERRAMIENTA ROTATE (Anillo circular 3D celeste + tirador de ángulo)
    if (state3D.tool === 'rotate') {
      const ringR = Math.max(10, Math.min(24, Math.hypot(hw, hh) * 0.85));
      const torus = new THREE.Mesh(
        new THREE.TorusGeometry(ringR, 0.75, 10, 48),
        makeMat(0x0ea5e9, 0.92)
      );
      torus.rotation.x = Math.PI / 2;
      torus.userData.handleType = 'rotate';
      torus.renderOrder = 1000;
      anchor.add(torus);
      gizmoHandles.push(torus);

      // Hit-ring más grueso invisible para agarrar fácilmente
      const hitRing = new THREE.Mesh(
        new THREE.TorusGeometry(ringR, 2.6, 8, 32),
        makeMat(0x0ea5e9, 0.01)
      );
      hitRing.rotation.x = Math.PI / 2;
      hitRing.userData.handleType = 'rotate';
      anchor.add(hitRing);
      gizmoHandles.push(hitRing);

      // Esfera indicadora del ángulo actual sobre el anillo
      const hx = Math.sin(rad) * ringR * dirX;
      const hz = Math.cos(rad) * ringR * dirZ;
      const knob = new THREE.Mesh(new THREE.SphereGeometry(2.2, 14, 14), makeMat(0xf59e0b));
      knob.position.set(hx, 0, hz);
      knob.userData.handleType = 'rotate';
      knob.renderOrder = 1002;
      anchor.add(knob);
      gizmoHandles.push(knob);
    }
  }

  function setupRibbonUI() {
    document.querySelectorAll('.rblx-tool-btn').forEach(btn => {
      btn.onclick = () => {
        if (window.StudioAudio) window.StudioAudio.playAction('click');
        setTool(btn.dataset.rtool);
      };
    });

    const precBtn = document.getElementById('rblx-precision-btn');
    if (precBtn) {
      precBtn.onclick = () => togglePrecisionMode();
    }
    const dimsBtn = document.getElementById('rblx-toggle-dims');
    if (dimsBtn) {
      dimsBtn.onclick = () => toggleDims();
    }

    const snapMChk = document.getElementById('rblx-snap-move-chk');
    const snapMSel = document.getElementById('rblx-snap-move-val');
    const snapRChk = document.getElementById('rblx-snap-rot-chk');
    const snapRSel = document.getElementById('rblx-snap-rot-val');
    if (snapMChk) snapMChk.onchange = e => { state3D.snapMoveEnabled = e.target.checked; };
    if (snapMSel) snapMSel.onchange = e => { state3D.snapMoveMm = parseFloat(e.target.value) || 0; };
    if (snapRChk) snapRChk.onchange = e => { state3D.snapRotEnabled = e.target.checked; };
    if (snapRSel) snapRSel.onchange = e => { state3D.snapRotDeg = parseFloat(e.target.value) || 0; };

    const lidSlider = document.getElementById('s3d-lid-slider');
    if (lidSlider) {
      lidSlider.oninput = e => {
        api.setLidOpen(parseFloat(e.target.value));
        const lbl = document.getElementById('s3d-lid-val');
        if (lbl) lbl.textContent = `${Math.round(e.target.value)}°`;
      };
    }

    // Acciones rápidas del Ribbon (Duplicar, Centrar, Subir/Bajar capa, Flip, Eliminar)
    const bindAction = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };

    bindAction('rblx-act-dup', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr) return;
      api.pushHistory();
      window.StudioLayers.ensureFaceLayers(f);
      const clone = { ...lyr, id: window.StudioLayers.genId(lyr.type), x: (lyr.x || 0) + 6, y: (lyr.y || 0) - 6, name: `${lyr.name} copia` };
      f.layers.push(clone);
      api.selectLayer(clone.id);
      api.onFaceMutated([f], false);
      rebuildGizmo();
      if (window.StudioAudio) window.StudioAudio.playAction('add');
    });

    bindAction('rblx-act-center', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr || lyr.locked) return;
      api.pushHistory();
      lyr.x = 0; lyr.y = 0;
      api.onFaceMutated([f], false);
      rebuildGizmo();
      if (window.StudioAudio) window.StudioAudio.playSnap();
    });

    bindAction('rblx-act-flip', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr || lyr.locked) return;
      api.pushHistory();
      lyr.fh = !lyr.fh;
      api.onFaceMutated([f], false);
      if (window.StudioAudio) window.StudioAudio.playAction('click');
    });

    bindAction('rblx-act-zup', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr) return;
      window.StudioLayers.ensureFaceLayers(f);
      const idx = f.layers.indexOf(lyr);
      if (idx >= 0 && idx < f.layers.length - 1) {
        api.pushHistory();
        [f.layers[idx], f.layers[idx + 1]] = [f.layers[idx + 1], f.layers[idx]];
        api.onFaceMutated([f], false);
        if (window.StudioAudio) window.StudioAudio.playAction('click');
      }
    });

    bindAction('rblx-act-zdown', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr) return;
      window.StudioLayers.ensureFaceLayers(f);
      const idx = f.layers.indexOf(lyr);
      if (idx > 0) {
        api.pushHistory();
        [f.layers[idx], f.layers[idx - 1]] = [f.layers[idx - 1], f.layers[idx]];
        api.onFaceMutated([f], false);
        if (window.StudioAudio) window.StudioAudio.playAction('click');
      }
    });

    bindAction('rblx-act-del', () => {
      const f = api.getActiveFace(), lyr = api.getSelectedLayer();
      if (!f || !lyr) return;
      api.pushHistory();
      const cleaned = cleanupContinuations(lyr.id);
      f.layers = f.layers.filter(l => l.id !== lyr.id);
      api.selectLayer(f.layers.length ? f.layers[f.layers.length - 1].id : null);
      api.onFaceMutated([...new Set([f, ...cleaned])], false);
      api.updateCoverageUI();
      rebuildGizmo();
      if (window.StudioAudio) window.StudioAudio.playAction('delete');
    });
  }

  function togglePrecisionMode(forceVal) {
    state3D.precisionMode = typeof forceVal === 'boolean' ? forceVal : !state3D.precisionMode;
    syncOverlayUI();
    window.dispatchEvent(new CustomEvent('studio:precision-changed', { detail: state3D.precisionMode }));
    if (window.StudioAudio) window.StudioAudio.playAction('click');
    if (api && api.showToast) {
      api.showToast(state3D.precisionMode
        ? 'Modo Precisión ACTIVO (0.25× · 0.2 mm · 0.5°)'
        : 'Modo Precisión desactivado (normal)');
    }
  }

  function toggleDims(forceVal) {
    state3D.showDims = typeof forceVal === 'boolean' ? forceVal : !state3D.showDims;
    rebuildGizmo();
    syncOverlayUI();
    updateDimensionLabels();
    if (window.StudioAudio) window.StudioAudio.playAction('click');
    if (api && api.showToast) {
      api.showToast(state3D.showDims ? 'Cotas reales en cm activadas (M)' : 'Cotas reales ocultas');
    }
  }

  function updateDimensionLabels() {
    const layerEl = document.getElementById('s3d-dims-layer');
    const elW = document.getElementById('s3d-dim-w');
    const elH = document.getElementById('s3d-dim-h');
    const elLyr = document.getElementById('s3d-dim-layer');
    if (!layerEl || !elW || !elH) return;

    if (!state3D.active || !state3D.showDims || !gizmoParentPanel || !api) {
      layerEl.classList.add('hidden');
      return;
    }

    const f = api.getActiveFace();
    const dom = api.getRendererDom();
    const camera = api.getCamera();
    if (!f || !dom || !camera) { layerEl.classList.add('hidden'); return; }

    const wrap = document.getElementById('studio-3d-edit-wrap');
    const domRect = dom.getBoundingClientRect();
    const wrapRect = wrap ? wrap.getBoundingClientRect() : domRect;
    const offX = domRect.left - wrapRect.left;
    const offY = domRect.top - wrapRect.top;

    layerEl.classList.remove('hidden');
    gizmoParentPanel.updateWorldMatrix(true, false);

    const place = (el, localVec, text) => {
      if (!localVec) { el.classList.add('hidden'); return; }
      _dimProj.copy(localVec).applyMatrix4(gizmoParentPanel.matrixWorld).project(camera);
      if (_dimProj.z > 1) { el.classList.add('hidden'); return; }
      el.classList.remove('hidden');
      el.textContent = text;
      el.style.left = `${offX + (_dimProj.x * 0.5 + 0.5) * domRect.width}px`;
      el.style.top = `${offY + (-_dimProj.y * 0.5 + 0.5) * domRect.height}px`;
    };

    const wCm = (f.w / 10).toFixed(1).replace(/\.0$/, '');
    const hCm = (f.h / 10).toFixed(1).replace(/\.0$/, '');
    place(elW, dimAnchorW, `↔ ${wCm} cm (${f.w} mm)`);
    place(elH, dimAnchorH, `↕ ${hCm} cm (${f.h} mm)`);

    // Mostrar también el tamaño físico real en cm del asset seleccionado
    if (elLyr) {
      const lyr = api.getSelectedLayer();
      if (lyr && lyr.visible !== false) {
        const { dw, dh } = window.StudioLayers.getLayerDrawSize(lyr, f.w, f.h);
        elLyr.classList.remove('hidden');
        elLyr.textContent = `Asset real: ${(dw / 10).toFixed(1)} × ${(dh / 10).toFixed(1)} cm`;
      } else {
        elLyr.classList.add('hidden');
      }
    }
  }

  function setupKeyboardTools() {
    window.addEventListener('keydown', e => {
      if (!isEditingActive()) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '1') { setTool('select'); if (window.StudioAudio) window.StudioAudio.playAction('click'); }
      else if (e.key === '2') { setTool('move'); if (window.StudioAudio) window.StudioAudio.playAction('click'); }
      else if (e.key === '3') { setTool('scale'); if (window.StudioAudio) window.StudioAudio.playAction('click'); }
      else if (e.key === '4') { setTool('rotate'); if (window.StudioAudio) window.StudioAudio.playAction('click'); }
      else if (e.key === '5') { setTool('bucket'); if (window.StudioAudio) window.StudioAudio.playAction('click'); }
      else if (e.key.toLowerCase() === 'p') { togglePrecisionMode(); }
      else if (e.key.toLowerCase() === 'm') { toggleDims(); }
    });
  }

  function syncOverlayUI() {
    const bar = document.getElementById('studio-3d-ribbon');
    if (bar) bar.classList.toggle('hidden', !state3D.active);

    const dimsBtn = document.getElementById('rblx-toggle-dims');
    if (dimsBtn) {
      dimsBtn.className = `flex items-center gap-1 px-2 py-1 rounded-lg border text-[10px] font-bold transition ${
        state3D.showDims
          ? 'border-cyan-500/60 bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 shadow-sm'
          : 'border-stone-200 dark:border-zinc-700 bg-stone-100 dark:bg-zinc-800 text-stone-600 dark:text-zinc-300 hover:border-amber-500'
      }`;
    }

    const precBtn = document.getElementById('rblx-precision-btn');
    if (precBtn) {
      precBtn.className = `flex items-center gap-1 px-2 py-0.5 rounded-md border font-bold transition ${
        state3D.precisionMode
          ? 'border-emerald-500 bg-emerald-600 text-white shadow-sm'
          : 'border-stone-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-stone-600 dark:text-zinc-300 hover:border-emerald-500'
      }`;
    }

    document.querySelectorAll('.rblx-tool-btn').forEach(btn => {
      const active = btn.dataset.rtool === state3D.tool;
      btn.className = `rblx-tool-btn flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] transition ${
        active
          ? 'bg-amber-600 text-white font-bold shadow-sm'
          : 'text-stone-700 dark:text-zinc-200 hover:bg-stone-200/70 dark:hover:bg-zinc-700/70 font-semibold'
      }`;
    });

    const badge = document.getElementById('s3d-face-badge');
    if (badge && api) {
      const f = api.getActiveFace();
      const lyr = api.getSelectedLayer();
      badge.textContent = f
        ? `${f.n} · ${lyr ? (lyr.type === 'text' ? (lyr.text || 'Texto').slice(0, 12) : (lyr.name || 'Capa').slice(0, 14)) : 'Fondo base'}`
        : 'Clic en una cara 3D';
    }
  }

  function setRayFromClient(clientX, clientY) {
    const dom = api.getRendererDom();
    const camera = api.getCamera();
    const rect = dom.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    return true;
  }

  function intersectPanelPlane(panel, clientX, clientY) {
    if (!setRayFromClient(clientX, clientY)) return null;
    panel.updateWorldMatrix(true, false);
    const originWorld = new THREE.Vector3(0, 0, 0).applyMatrix4(panel.matrixWorld);
    const normalWorld = new THREE.Vector3(0, 1, 0).transformDirection(panel.matrixWorld).normalize();
    dragPlane.setFromNormalAndCoplanarPoint(normalWorld, originWorld);
    if (!raycaster.ray.intersectPlane(dragPlane, hitPoint3D)) return null;
    const inv = new THREE.Matrix4().copy(panel.matrixWorld).invert();
    const localPt = hitPoint3D.clone().applyMatrix4(inv);
    return { x: localPt.x, z: localPt.z };
  }

  function raycastExternalFace(clientX, clientY) {
    if (!setRayFromClient(clientX, clientY)) return null;
    const panels = api.getPanels();
    const activeFaces = api.getActiveExternalFaces();
    const targets = [];
    const meshToFace = new Map();
    activeFaces.forEach(f => {
      const grp = panels[f.k];
      if (!grp || !grp.visible) return;
      const mesh = grp.userData && grp.userData[f.meshKey];
      if (mesh) { targets.push(mesh); meshToFace.set(mesh, f); }
    });
    const hits = raycaster.intersectObjects(targets, false);
    if (!hits.length) return null;
    return { face: meshToFace.get(hits[0].object), hit: hits[0] };
  }

  /**
   * Hit-test de capas (de arriba hacia abajo) sobre una cara 3D dado el impacto del Raycaster.
   */
  function hitTestLayerOnFace(f, hit) {
    if (!f || !hit || !hit.uv || !f.b) return null;
    window.StudioLayers.ensureFaceLayers(f);
    if (!f.layers.length) return null;

    const [x0, x1, y0, y1] = f.b;
    const uTex = (hit.uv.x - x0) / Math.max(0.0001, x1 - x0);
    const vTex = (hit.uv.y - y0) / Math.max(0.0001, y1 - y0);
    const uFace = f.dh ? (1 - uTex) : uTex;
    const vFace = f.dv ? (1 - vTex) : vTex;

    const clickXmm = (uFace - 0.5) * f.w;
    const clickYmm = (vFace - 0.5) * f.h;

    for (let i = f.layers.length - 1; i >= 0; i--) {
      const lyr = f.layers[i];
      if (lyr.visible === false) continue;
      const cx = ((lyr.x || 0) / 100) * f.w;
      const cy = ((lyr.y || 0) / 100) * f.h;
      const { dw, dh } = window.StudioLayers.getLayerDrawSize(lyr, f.w, f.h);
      const rad = -((lyr.rot || 0) * Math.PI) / 180;
      const dx = clickXmm - cx;
      const dy = clickYmm - cy;
      const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
      if (Math.abs(lx) <= dw / 2 + 1.5 && Math.abs(ly) <= dh / 2 + 1.5) {
        return lyr;
      }
    }
    return null;
  }

  function cleanupContinuations(layerId) {
    if (!api || !layerId) return [];
    const wrapId = `wrap_${layerId}`;
    const touched = [];
    api.getActiveExternalFaces().forEach(af => {
      window.StudioLayers.ensureFaceLayers(af);
      const before = af.layers.length;
      af.layers = af.layers.filter(l => l.id !== wrapId);
      if (af.layers.length !== before) touched.push(af);
    });
    return touched;
  }

  /**
   * Sincroniza la continuación sin costuras de una capa hacia caras coplanares vecinas
   * (ej. Espalda Cuerpo <-> Espalda Tapa <-> Espalda Bolsillo, y Frente Cuerpo <-> Frente Tapa <-> Frente Bolsillo)
   * conservando el tamaño físico exacto en milímetros al cruzar bordes.
   */
  function syncCoplanarContinuations(sourceFace, lyr) {
    if (!api || !sourceFace || !lyr || String(lyr.id).startsWith('wrap_')) return [];
    const faces = api.getActiveExternalFaces();
    const hasPocket = faces.some(f => f.k === 'pocketBack');

    const backWall = hasPocket
      ? [
          { k: 'pocketBack', x0: 0,  y0: 5,  w: 27, h: 83 },
          { k: 'lidBack',    x0: 27, y0: 0,  w: 55, h: 22 },
          { k: 'back',       x0: 27, y0: 22, w: 55, h: 66 }
        ]
      : [
          { k: 'lidBack',    x0: 0,  y0: 0,  w: 55, h: 22 },
          { k: 'back',       x0: 0,  y0: 22, w: 55, h: 66 }
        ];

    const frontWall = hasPocket
      ? [
          { k: 'lidFront',    x0: 0,  y0: 0,  w: 55, h: 26 },
          { k: 'front',       x0: 0,  y0: 26, w: 55, h: 62 },
          { k: 'pocketFront', x0: 55, y0: 5,  w: 27, h: 83 }
        ]
      : [
          { k: 'lidFront',    x0: 0,  y0: 0,  w: 55, h: 26 },
          { k: 'front',       x0: 0,  y0: 26, w: 55, h: 62 }
        ];

    const wall = backWall.some(s => s.k === sourceFace.k)
      ? backWall
      : (frontWall.some(s => s.k === sourceFace.k) ? frontWall : null);
    if (!wall) return [];

    const srcSpec = wall.find(s => s.k === sourceFace.k);
    const wallCx = srcSpec.x0 + (0.5 + (lyr.x || 0) / 100) * sourceFace.w;
    const wallCy = srcSpec.y0 + (0.5 - (lyr.y || 0) / 100) * sourceFace.h;
    const { dw, dh } = window.StudioLayers.getLayerDrawSize(lyr, sourceFace.w, sourceFace.h);
    const maxR = Math.hypot(dw, dh) / 2;

    const wrapId = `wrap_${lyr.id}`;
    const touched = [];

    wall.forEach(spec => {
      if (spec.k === sourceFace.k) return;
      const other = faces.find(x => x.k === spec.k);
      if (!other) return;
      window.StudioLayers.ensureFaceLayers(other);

      // Si la capa está oculta, remover cualquier continuación espejo
      if (lyr.visible === false) {
        const existingIdx = other.layers.findIndex(l => l.id === wrapId);
        if (existingIdx >= 0) {
          other.layers.splice(existingIdx, 1);
          touched.push(other);
        }
        return;
      }

      const overlaps =
        (wallCx + maxR) > spec.x0 && (wallCx - maxR) < (spec.x0 + spec.w) &&
        (wallCy + maxR) > spec.y0 && (wallCy - maxR) < (spec.y0 + spec.h);

      const existingIdx = other.layers.findIndex(l => l.id === wrapId);
      if (!overlaps) {
        if (existingIdx >= 0) {
          other.layers.splice(existingIdx, 1);
          touched.push(other);
        }
        return;
      }

      // Calcular tamaño base que tendría esta capa en `other` con scaleX=1, scaleY=1
      const probe = { ...lyr, scaleX: 1, scaleY: 1 };
      const baseOther = window.StudioLayers.getLayerDrawSize(probe, other.w, other.h);
      const sxOther = dw / Math.max(0.1, baseOther.dw);
      const syOther = dh / Math.max(0.1, baseOther.dh);

      const twin = {
        ...lyr,
        id: wrapId,
        name: `${lyr.name || 'Capa'} (cont.)`,
        x: Math.round((((wallCx - spec.x0) / other.w) - 0.5) * 1000) / 10,
        y: Math.round((0.5 - ((wallCy - spec.y0) / other.h)) * 1000) / 10,
        scaleX: sxOther,
        scaleY: syOther,
        crop: lyr.crop ? [...lyr.crop] : null
      };

      if (existingIdx >= 0) other.layers[existingIdx] = twin;
      else other.layers.push(twin);
      touched.push(other);
    });

    return touched;
  }

  function setup3DEvents() {
    const dom = api.getRendererDom();
    if (!dom) return;

    dom.addEventListener('mousedown', e => {
      if (!isEditingActive() || e.button !== 0) return;

      // 0. MODO BALDE DE PINTURA (5): clic en cualquier cara 3D pinta su base con el color activo
      if (state3D.tool === 'bucket') {
        const res = raycastExternalFace(e.clientX, e.clientY);
        if (res && res.face) {
          e.stopImmediatePropagation();
          const hex = window.StudioColorWheel ? window.StudioColorWheel.getColor() : '#1a242e';
          api.pushHistory();
          res.face.fillColor = hex;
          res.face.bgColor = hex;
          api.selectFaceFrom3D(res.face.k);
          api.onFaceMutated([res.face], false);
          api.updateCoverageUI();
          if (window.StudioAudio) window.StudioAudio.playAction('add');
          api.showToast(`Cara "${res.face.n}" pintada (${hex.toUpperCase()})`);
          syncOverlayUI();
        }
        return;
      }

      // 1. Prioridad máxima: verificar si tocó un handle del Gizmo 3D
      if (gizmoHandles.length > 0 && setRayFromClient(e.clientX, e.clientY)) {
        const gHits = raycaster.intersectObjects(gizmoHandles, false);
        if (gHits.length > 0) {
          const handleType = gHits[0].object.userData.handleType;
          const f = api.getActiveFace();
          const lyr = api.getSelectedLayer();
          const panel = f && api.getPanels()[f.k];
          if (f && lyr && panel && !lyr.locked) {
            const localPt = intersectPanelPlane(panel, e.clientX, e.clientY);
            if (localPt) {
              e.stopImmediatePropagation();
              api.pushHistory();
              state3D.isDragging = true;
              state3D.dragMode = handleType;
              state3D.dragSign = gHits[0].object.userData.handleSign || 1;
              state3D.dragSignX = gHits[0].object.userData.handleSignX || 1;
              state3D.dragSignY = gHits[0].object.userData.handleSignY || 1;
              state3D.dragFace = f;
              state3D.dragLayer = lyr;
              state3D.dragStartLocal = localPt;
              state3D.dragStartLayer = { ...lyr };
              const startSize = window.StudioLayers.getLayerDrawSize(lyr, f.w, f.h);
              state3D.dragStartDw = Math.max(4, startSize.dw);
              state3D.dragStartDh = Math.max(4, startSize.dh);
              const center = facePctToLocal(f, lyr.x, lyr.y);
              state3D.dragStartDist = Math.max(2, Math.hypot(localPt.x - center.lx, localPt.z - center.lz));
              const dirX = f.dh ? -1 : 1;
              const dirZ = f.dv ? 1 : -1;
              state3D.dragStartAngle = Math.atan2((localPt.x - center.lx) * dirX, (localPt.z - center.lz) * dirZ);
              state3D.lastSnapX = false;
              state3D.lastSnapY = false;
              state3D.lastSnapRot = null;
              if (window.StudioAudio) {
                window.StudioAudio.resetScaleTracker(lyr.scale || 100);
                window.StudioAudio.resetRotateTracker(lyr.rot || 0);
              }
              dom.style.cursor = 'grabbing';
              return;
            }
          }
        }
      }

      // 2. Si no tocó un gizmo, verificar si hizo clic en una cara o en un asset/imagen sobre la cara 3D
      const res = raycastExternalFace(e.clientX, e.clientY);
      if (res && res.face) {
        let targetFace = res.face;
        let hitLayer = hitTestLayerOnFace(res.face, res.hit);

        // Si tocó una continuación espejo (wrap_<id>), redirigir automáticamente a la capa maestra original
        if (hitLayer && String(hitLayer.id).startsWith('wrap_')) {
          const origId = String(hitLayer.id).slice(5);
          for (const af of api.getActiveExternalFaces()) {
            window.StudioLayers.ensureFaceLayers(af);
            const orig = af.layers.find(l => l.id === origId);
            if (orig) {
              targetFace = af;
              hitLayer = orig;
              break;
            }
          }
        }

        const cur = api.getActiveFace();
        const faceChanged = !cur || cur.k !== targetFace.k;
        const curLyr = api.getSelectedLayer();
        const nextLayerId = hitLayer ? hitLayer.id : null;
        const layerChanged = (curLyr ? curLyr.id : null) !== nextLayerId;

        if (faceChanged) {
          api.selectFaceFrom3D(targetFace.k);
        }
        // Distinción clara: clic en asset selecciona el asset; clic en fondo vacío deselecciona el asset (selecciona solo la cara/fondo)
        api.selectLayer(nextLayerId);

        if (faceChanged || layerChanged) {
          rebuildGizmo();
          syncOverlayUI();
          if (window.StudioAudio) window.StudioAudio.playAction('click');
        }
      }
    }, true);

    window.addEventListener('mousemove', e => {
      if (!state3D.isDragging || !state3D.dragFace || !state3D.dragLayer) return;
      const f = state3D.dragFace;
      const lyr = state3D.dragLayer;
      const panel = api.getPanels()[f.k];
      if (!panel) return;
      const pt = intersectPanelPlane(panel, e.clientX, e.clientY);
      if (!pt) return;

      const dirX = f.dh ? -1 : 1;
      const dirZ = f.dv ? 1 : -1;

      if (state3D.dragMode === 'moveX' || state3D.dragMode === 'moveY' || state3D.dragMode === 'moveFree') {
        // Si arrastramos con la esfera central (moveFree), permitir cruzar libremente a CUALQUIER cara 3D de la caja!
        if (state3D.dragMode === 'moveFree') {
          const hitAny = raycastExternalFace(e.clientX, e.clientY);
          if (hitAny && hitAny.face && hitAny.face.k !== f.k && hitAny.hit && hitAny.hit.uv) {
            const newFace = hitAny.face;
            // Limpiar posibles continuaciones viejas en la pared anterior
            const oldWrapId = `wrap_${lyr.id}`;
            const allFaces = api.getActiveExternalFaces();
            const dirtyFaces = [f, newFace];
            allFaces.forEach(af => {
              window.StudioLayers.ensureFaceLayers(af);
              const wi = af.layers.findIndex(x => x.id === oldWrapId);
              if (wi >= 0) { af.layers.splice(wi, 1); dirtyFaces.push(af); }
            });

            // Conservar el tamaño físico en mm al pasar a la nueva cara
            const { dw, dh } = window.StudioLayers.getLayerDrawSize(lyr, f.w, f.h);
            const probe = { ...lyr, scaleX: 1, scaleY: 1 };
            const baseNew = window.StudioLayers.getLayerDrawSize(probe, newFace.w, newFace.h);
            lyr.scaleX = Math.max(0.15, Math.min(4, dw / Math.max(0.1, baseNew.dw)));
            lyr.scaleY = Math.max(0.15, Math.min(4, dh / Math.max(0.1, baseNew.dh)));

            // Mover la capa de f -> newFace justo bajo el cursor
            window.StudioLayers.ensureFaceLayers(f);
            window.StudioLayers.ensureFaceLayers(newFace);
            f.layers = f.layers.filter(x => x.id !== lyr.id);
            newFace.layers.push(lyr);

            const [x0, x1, y0, y1] = newFace.b;
            const uTex = (hitAny.hit.uv.x - x0) / Math.max(0.0001, x1 - x0);
            const vTex = (hitAny.hit.uv.y - y0) / Math.max(0.0001, y1 - y0);
            const uFace = newFace.dh ? (1 - uTex) : uTex;
            const vFace = newFace.dv ? (1 - vTex) : vTex;
            lyr.x = Math.round((uFace - 0.5) * 1000) / 10;
            lyr.y = Math.round((vFace - 0.5) * 1000) / 10;

            // Re-anclar drag a la nueva cara
            state3D.dragFace = newFace;
            const newPanel = api.getPanels()[newFace.k];
            state3D.dragStartLocal = intersectPanelPlane(newPanel, e.clientX, e.clientY) || { x: 0, z: 0 };
            state3D.dragStartLayer = { ...lyr };

            api.selectFaceFrom3D(newFace.k);
            api.selectLayer(lyr.id);
            const contTouched = syncCoplanarContinuations(newFace, lyr);
            api.onFaceMutated([...new Set([...dirtyFaces, ...contTouched])], false);
            api.updateCoverageUI();
            rebuildGizmo();
            syncOverlayUI();
            if (window.StudioAudio) window.StudioAudio.playSnap();
            return;
          }
        }

        const sens = state3D.precisionMode ? 0.25 : 1;
        const dxMm = (pt.x - state3D.dragStartLocal.x) * dirX * sens;
        const dyMm = (pt.z - state3D.dragStartLocal.z) * dirZ * sens;

        let nxMm = (state3D.dragStartLayer.x / 100) * f.w + (state3D.dragMode === 'moveY' ? 0 : dxMm);
        let nyMm = (state3D.dragStartLayer.y / 100) * f.h + (state3D.dragMode === 'moveX' ? 0 : dyMm);

        // Snap a incrementos en mm (en Modo Precisión usa 0.2 mm si el snap estaba en >= 1 mm)
        const effMoveSnap = state3D.precisionMode
          ? (state3D.snapMoveMm > 0 ? Math.min(state3D.snapMoveMm, 0.2) : 0)
          : state3D.snapMoveMm;
        if (state3D.snapMoveEnabled && effMoveSnap > 0 && !e.altKey) {
          nxMm = Math.round(nxMm / effMoveSnap) * effMoveSnap;
          nyMm = Math.round(nyMm / effMoveSnap) * effMoveSnap;
        }

        // Imán al centro exacto (0,0) (umbral más fino en Modo Precisión)
        const centerThresh = state3D.precisionMode ? 0.35 : 1.2;
        const snappedX = Math.abs(nxMm) < centerThresh && state3D.dragMode !== 'moveY';
        const snappedY = Math.abs(nyMm) < centerThresh && state3D.dragMode !== 'moveX';
        if (snappedX) nxMm = 0;
        if (snappedY) nyMm = 0;
        if ((snappedX && !state3D.lastSnapX) || (snappedY && !state3D.lastSnapY)) {
          if (window.StudioAudio) window.StudioAudio.playSnap();
        }
        state3D.lastSnapX = snappedX;
        state3D.lastSnapY = snappedY;

        lyr.x = Math.max(-180, Math.min(180, Math.round((nxMm / f.w) * 1000) / 10));
        lyr.y = Math.max(-180, Math.min(180, Math.round((nyMm / f.h) * 1000) / 10));
        const contTouched = syncCoplanarContinuations(f, lyr);
        api.onFaceMutated([f, ...contTouched], true);
        rebuildGizmo();
      } else if (state3D.dragMode === 'scale') {
        // Escala proporcional anclada en la esquina opuesta fija
        const center = facePctToLocal(f, state3D.dragStartLayer.x, state3D.dragStartLayer.y);
        const rotRad = ((state3D.dragStartLayer.rot || 0) * Math.PI) / 180;
        const vdx = (pt.x - center.lx) * dirX;
        const vdy = (pt.z - center.lz) * dirZ;
        const curLocalX = vdx * Math.cos(-rotRad) - vdy * Math.sin(-rotRad);
        const curLocalY = vdx * Math.sin(-rotRad) + vdy * Math.cos(-rotRad);

        const sx = state3D.dragSignX || 1;
        const sy = state3D.dragSignY || 1;
        const startW = state3D.dragStartDw;
        const startH = state3D.dragStartDh;
        const oppX = -sx * (startW / 2);
        const oppY = -sy * (startH / 2);

        // Proyección sobre la diagonal desde la esquina opuesta (con sensibilidad 0.25x en Modo Precisión)
        const diagX = sx * startW;
        const diagY = sy * startH;
        const diagLenSq = Math.max(1, diagX * diagX + diagY * diagY);
        const rawRatio = Math.max(0.1, ((curLocalX - oppX) * diagX + (curLocalY - oppY) * diagY) / diagLenSq);
        const sens = state3D.precisionMode ? 0.25 : 1;
        const ratio = Math.max(0.1, 1 + (rawRatio - 1) * sens);

        const minS = lyr.type === 'sticker' ? 5 : 10;
        const maxS = 300;
        const rawScale = state3D.dragStartLayer.scale * ratio;
        const nextScale = state3D.precisionMode
          ? Math.max(minS, Math.min(maxS, Math.round(rawScale * 5) / 5)) // paso 0.2%
          : Math.max(minS, Math.min(maxS, Math.round(rawScale)));
        if (nextScale !== lyr.scale) {
          const actualRatio = nextScale / Math.max(1, state3D.dragStartLayer.scale);
          const shiftLocalX = sx * startW * (actualRatio - 1) / 2;
          const shiftLocalY = sy * startH * (actualRatio - 1) / 2;
          const shiftMmX = shiftLocalX * Math.cos(rotRad) - shiftLocalY * Math.sin(rotRad);
          const shiftMmY = shiftLocalX * Math.sin(rotRad) + shiftLocalY * Math.cos(rotRad);

          lyr.scale = nextScale;
          lyr.x = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.x + (shiftMmX / f.w) * 100) * 10) / 10));
          lyr.y = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.y + (shiftMmY / f.h) * 100) * 10) / 10));
          if (window.StudioAudio) window.StudioAudio.onScaleChange(nextScale, minS, maxS, 2);
          const contTouched = syncCoplanarContinuations(f, lyr);
          api.onFaceMutated([f, ...contTouched], true);
          rebuildGizmo();
        }
      } else if (state3D.dragMode === 'scaleX' || state3D.dragMode === 'scaleY') {
        // Estiramiento anclado en el borde opuesto (como Roblox Studio: estira solo el borde que agarras)
        const center = facePctToLocal(f, state3D.dragStartLayer.x, state3D.dragStartLayer.y);
        const rotRad = ((state3D.dragStartLayer.rot || 0) * Math.PI) / 180;
        const vdx = (pt.x - center.lx) * dirX;
        const vdy = (pt.z - center.lz) * dirZ;
        // Proyección con signo en el sistema local rotado de la capa
        const curLocalX = vdx * Math.cos(-rotRad) - vdy * Math.sin(-rotRad);
        const curLocalY = vdx * Math.sin(-rotRad) + vdy * Math.cos(-rotRad);
        const sign = state3D.dragSign || 1;
        const sens = state3D.precisionMode ? 0.25 : 1;

        if (state3D.dragMode === 'scaleX') {
          const startW = state3D.dragStartDw;
          const oppEdge = -sign * (startW / 2);
          const rawW = Math.max(4, sign * (curLocalX - oppEdge));
          const newW = Math.max(4, startW + (rawW - startW) * sens);
          const baseSX = state3D.dragStartLayer.scaleX ?? 1;
          const nextSX = Math.max(0.2, Math.min(4.0, Math.round(baseSX * (newW / startW) * 1000) / 1000));
          const actualNewW = startW * (nextSX / baseSX);
          const shiftLocalX = sign * (actualNewW - startW) / 2;
          const shiftMmX = shiftLocalX * Math.cos(rotRad);
          const shiftMmY = shiftLocalX * Math.sin(rotRad);

          if (nextSX !== (lyr.scaleX ?? 1)) {
            lyr.scaleX = nextSX;
            lyr.x = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.x + (shiftMmX / f.w) * 100) * 10) / 10));
            lyr.y = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.y + (shiftMmY / f.h) * 100) * 10) / 10));
            if (window.StudioAudio) window.StudioAudio.onScaleChange(Math.round(nextSX * 100), 20, 400, 3);
            const contTouched = syncCoplanarContinuations(f, lyr);
            api.onFaceMutated([f, ...contTouched], true);
            rebuildGizmo();
          }
        } else {
          const startH = state3D.dragStartDh;
          const oppEdge = -sign * (startH / 2);
          const rawH = Math.max(4, sign * (curLocalY - oppEdge));
          const newH = Math.max(4, startH + (rawH - startH) * sens);
          const baseSY = state3D.dragStartLayer.scaleY ?? 1;
          const nextSY = Math.max(0.2, Math.min(4.0, Math.round(baseSY * (newH / startH) * 1000) / 1000));
          const actualNewH = startH * (nextSY / baseSY);
          const shiftLocalY = sign * (actualNewH - startH) / 2;
          const shiftMmX = -shiftLocalY * Math.sin(rotRad);
          const shiftMmY = shiftLocalY * Math.cos(rotRad);

          if (nextSY !== (lyr.scaleY ?? 1)) {
            lyr.scaleY = nextSY;
            lyr.x = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.x + (shiftMmX / f.w) * 100) * 10) / 10));
            lyr.y = Math.max(-180, Math.min(180, Math.round((state3D.dragStartLayer.y + (shiftMmY / f.h) * 100) * 10) / 10));
            if (window.StudioAudio) window.StudioAudio.onScaleChange(Math.round(nextSY * 100), 20, 400, 3);
            const contTouched = syncCoplanarContinuations(f, lyr);
            api.onFaceMutated([f, ...contTouched], true);
            rebuildGizmo();
          }
        }
      } else if (state3D.dragMode === 'rotate') {
        const center = facePctToLocal(f, state3D.dragStartLayer.x, state3D.dragStartLayer.y);
        const curAngle = Math.atan2((pt.x - center.lx) * dirX, (pt.z - center.lz) * dirZ);
        let deltaDeg = ((curAngle - state3D.dragStartAngle) * 180) / Math.PI;
        // Normalizar delta a [-180..180] para evitar saltos al cruzar ±180°
        deltaDeg = ((deltaDeg + 180) % 360 + 360) % 360 - 180;
        const sens = state3D.precisionMode ? 0.25 : 1;
        let deg = (state3D.dragStartLayer.rot || 0) + deltaDeg * sens;
        deg = ((deg + 180) % 360 + 360) % 360 - 180;

        const effRotSnap = state3D.precisionMode
          ? (state3D.snapRotDeg > 0 ? Math.min(state3D.snapRotDeg, 0.5) : 0)
          : state3D.snapRotDeg;
        if (state3D.snapRotEnabled && effRotSnap > 0 && !e.altKey) {
          deg = Math.round(deg / effRotSnap) * effRotSnap;
        }
        const rounded = state3D.precisionMode ? Math.round(deg * 2) / 2 : Math.round(deg);
        if (rounded !== lyr.rot) {
          lyr.rot = rounded;
          if (window.StudioAudio) {
            if (rounded % 90 === 0 && state3D.lastSnapRot !== rounded) {
              window.StudioAudio.playSnap();
              state3D.lastSnapRot = rounded;
            } else {
              window.StudioAudio.onRotateChange(rounded, state3D.precisionMode ? 2 : 5);
            }
          }
          const contTouched = syncCoplanarContinuations(f, lyr);
          api.onFaceMutated([f, ...contTouched], true);
          rebuildGizmo();
        }
      }
    });

    window.addEventListener('mouseup', () => {
      if (!state3D.isDragging) return;
      state3D.isDragging = false;
      state3D.dragMode = null;
      state3D.dragFace = null;
      state3D.dragLayer = null;
      dom.style.cursor = '';
      if (window.StudioAudio) {
        window.StudioAudio.resetScaleTracker(null);
        window.StudioAudio.resetRotateTracker(null);
      }
    });

    // Drag & Drop de imágenes directo sobre cualquier cara 3D
    dom.addEventListener('dragover', e => {
      if (!isEditingActive()) return;
      e.preventDefault();
    });
    dom.addEventListener('drop', e => {
      if (!isEditingActive()) return;
      e.preventDefault();
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file || !file.type.startsWith('image/')) return;
      const res = raycastExternalFace(e.clientX, e.clientY);
      const targetFace = res ? res.face : api.getActiveFace();
      if (!targetFace) return;
      api.loadImageFile(file, img => {
        api.pushHistory();
        api.selectFaceFrom3D(targetFace.k);
        window.StudioLayers.ensureFaceLayers(targetFace);
        const lyr = window.StudioLayers.createImageLayer(img, {
          name: file.name.replace(/\.[^.]+$/, ''),
          fitMode: 'cover'
        });
        targetFace.layers.push(lyr);
        window.StudioLayers.extractPaletteFromImage(img, 5);
        api.selectLayer(lyr.id);
        api.onFaceMutated([targetFace], false);
        api.updateCoverageUI();
        rebuildGizmo();
        if (window.StudioAudio) window.StudioAudio.playAction('add');
        api.showToast(`Imagen soltada en ${targetFace.n} (3D)`);
      });
    });
  }

  window.Studio3DEdit = {
    init,
    setActive,
    setTool,
    getTool: () => state3D.tool,
    togglePrecisionMode,
    isPrecisionMode: () => state3D.precisionMode,
    toggleDims,
    updateDimensionLabels,
    rebuildGizmo,
    syncOverlayUI,
    syncCoplanarContinuations,
    cleanupContinuations,
    isActive: () => state3D.active
  };
})();
