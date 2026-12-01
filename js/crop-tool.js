/**
 * StudioCropTool — Herramienta Interactiva de Recorte No Destructivo (Canvas 2D)
 * Permite recortar cualquier capa de imagen o sticker arrastrando esquinas/bordes,
 * con presets de proporción de las caras de la caja (Frente, Tapa, Bolsillo, 1:1, Libre).
 */
(function () {
  let activeImg = null;
  let onApplyCb = null;
  let crop = [0, 0, 1, 1]; // [u0, v0, u1, v1] normalizados 0..1
  let aspectLock = null;   // null (libre) o w/h (ej. 1, 55/62, 55/26, 27/83)

  let dragMode = null;     // 'move' | 'tl' | 'tr' | 'bl' | 'br' | 'l' | 'r' | 't' | 'b'
  let startMouse = [0, 0];
  let startCrop = [0, 0, 1, 1];

  function getCanvas() { return document.getElementById('crop-canvas'); }
  function getModal() { return document.getElementById('crop-modal'); }

  function getImgDrawRect(canvas) {
    if (!activeImg) return { x: 0, y: 0, w: 100, h: 100 };
    const pad = 28;
    const iw = activeImg.naturalWidth || activeImg.width || 100;
    const ih = activeImg.naturalHeight || activeImg.height || 100;
    const scale = Math.min((canvas.width - pad * 2) / iw, (canvas.height - pad * 2) / ih);
    const w = iw * scale;
    const h = ih * scale;
    return { x: (canvas.width - w) / 2, y: (canvas.height - h) / 2, w, h };
  }

  function render() {
    const canvas = getCanvas();
    if (!canvas || !activeImg) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Fondo ajedrezado oscuro sutil para transparencias
    ctx.fillStyle = '#18181b';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const r = getImgDrawRect(canvas);
    ctx.drawImage(activeImg, r.x, r.y, r.w, r.h);

    const [u0, v0, u1, v1] = crop;
    const cx0 = r.x + u0 * r.w;
    const cy0 = r.y + v0 * r.h;
    const cx1 = r.x + u1 * r.w;
    const cy1 = r.y + v1 * r.h;
    const cw = cx1 - cx0;
    const ch = cy1 - cy0;

    // Oscurecer zonas fuera del recorte
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
    ctx.fillRect(r.x, r.y, r.w, cy0 - r.y);
    ctx.fillRect(r.x, cy1, r.w, (r.y + r.h) - cy1);
    ctx.fillRect(r.x, cy0, cx0 - r.x, ch);
    ctx.fillRect(cx1, cy0, (r.x + r.w) - cx1, ch);

    // Regla de tercios sutil dentro del recorte
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx0 + cw / 3, cy0); ctx.lineTo(cx0 + cw / 3, cy1);
    ctx.moveTo(cx0 + (cw * 2) / 3, cy0); ctx.lineTo(cx0 + (cw * 2) / 3, cy1);
    ctx.moveTo(cx0, cy0 + ch / 3); ctx.lineTo(cx1, cy0 + ch / 3);
    ctx.moveTo(cx0, cy0 + (ch * 2) / 3); ctx.lineTo(cx1, cy0 + (ch * 2) / 3);
    ctx.stroke();

    // Borde dorado del recorte
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx0, cy0, cw, ch);

    // 4 Esquinas + 4 Bordes (handles)
    const drawHandle = (x, y, isCorner) => {
      ctx.fillStyle = isCorner ? '#f59e0b' : '#ffffff';
      ctx.strokeStyle = '#18181b';
      ctx.lineWidth = 1.8;
      const s = isCorner ? 11 : 8;
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
      ctx.strokeRect(x - s / 2, y - s / 2, s, s);
    };
    drawHandle(cx0, cy0, true);
    drawHandle(cx1, cy0, true);
    drawHandle(cx0, cy1, true);
    drawHandle(cx1, cy1, true);
    drawHandle((cx0 + cx1) / 2, cy0, false);
    drawHandle((cx0 + cx1) / 2, cy1, false);
    drawHandle(cx0, (cy0 + cy1) / 2, false);
    drawHandle(cx1, (cy0 + cy1) / 2, false);

    // Info de tamaño en píxeles recortados
    const info = document.getElementById('crop-info-lbl');
    if (info) {
      const iw = activeImg.naturalWidth || activeImg.width || 100;
      const ih = activeImg.naturalHeight || activeImg.height || 100;
      info.textContent = `${Math.round((u1 - u0) * iw)} × ${Math.round((v1 - v0) * ih)} px (${Math.round((u1 - u0) * 100)}% × ${Math.round((v1 - v0) * 100)}%)`;
    }
  }

  function applyAspectPreset(ratio) {
    aspectLock = ratio;
    if (!activeImg || !ratio) { render(); return; }
    const iw = activeImg.naturalWidth || activeImg.width || 100;
    const ih = activeImg.naturalHeight || activeImg.height || 100;
    const imgRatio = iw / ih;
    // Centrar el recorte más grande posible con esa proporción
    let wNorm = 1, hNorm = 1;
    if (imgRatio > ratio) {
      wNorm = ratio / imgRatio;
    } else {
      hNorm = imgRatio / ratio;
    }
    crop = [(1 - wNorm) / 2, (1 - hNorm) / 2, (1 + wNorm) / 2, (1 + hNorm) / 2];
    render();
  }

  function open(img, currentCrop, onApply) {
    if (!img) return;
    activeImg = img;
    onApplyCb = onApply;
    aspectLock = null;
    crop = Array.isArray(currentCrop) && currentCrop.length === 4 ? [...currentCrop] : [0, 0, 1, 1];
    const modal = getModal();
    if (!modal) return;
    modal.classList.remove('hidden');
    syncPresetButtons('free');
    requestAnimationFrame(() => {
      const c = getCanvas();
      if (c && c.parentElement) {
        c.width = Math.max(320, c.parentElement.clientWidth);
        c.height = Math.max(280, Math.min(440, window.innerHeight * 0.56));
      }
      render();
    });
  }

  function close() {
    const modal = getModal();
    if (modal) modal.classList.add('hidden');
    activeImg = null;
    dragMode = null;
  }

  function syncPresetButtons(activeKey) {
    document.querySelectorAll('.crop-preset-btn').forEach(b => {
      const on = b.dataset.ratio === activeKey;
      b.className = `crop-preset-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${
        on
          ? 'bg-amber-600 text-white shadow-sm'
          : 'bg-stone-100 dark:bg-zinc-800 hover:bg-stone-200 dark:hover:bg-zinc-700 text-stone-700 dark:text-zinc-300'
      }`;
    });
  }

  function init() {
    const canvas = getCanvas();
    const modal = getModal();
    if (!canvas || !modal) return;

    const getPos = e => {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) * (canvas.width / Math.max(1, r.width)), (e.clientY - r.top) * (canvas.height / Math.max(1, r.height))];
    };

    canvas.addEventListener('mousedown', e => {
      if (!activeImg) return;
      const [mx, my] = getPos(e);
      const r = getImgDrawRect(canvas);
      const [u0, v0, u1, v1] = crop;
      const cx0 = r.x + u0 * r.w, cy0 = r.y + v0 * r.h;
      const cx1 = r.x + u1 * r.w, cy1 = r.y + v1 * r.h;
      const tol = 14;

      const near = (x, y) => Math.hypot(mx - x, my - y) <= tol;
      if (near(cx0, cy0)) dragMode = 'tl';
      else if (near(cx1, cy0)) dragMode = 'tr';
      else if (near(cx0, cy1)) dragMode = 'bl';
      else if (near(cx1, cy1)) dragMode = 'br';
      else if (near((cx0 + cx1) / 2, cy0)) dragMode = 't';
      else if (near((cx0 + cx1) / 2, cy1)) dragMode = 'b';
      else if (near(cx0, (cy0 + cy1) / 2)) dragMode = 'l';
      else if (near(cx1, (cy0 + cy1) / 2)) dragMode = 'r';
      else if (mx >= cx0 && mx <= cx1 && my >= cy0 && my <= cy1) dragMode = 'move';
      else return;

      startMouse = [mx, my];
      startCrop = [...crop];
    });

    window.addEventListener('mousemove', e => {
      if (!dragMode || !activeImg) return;
      const [mx, my] = getPos(e);
      const r = getImgDrawRect(canvas);
      const du = (mx - startMouse[0]) / Math.max(1, r.w);
      const dv = (my - startMouse[1]) / Math.max(1, r.h);
      const minSpan = 0.05;
      let [u0, v0, u1, v1] = startCrop;

      if (dragMode === 'move') {
        const w = u1 - u0, h = v1 - v0;
        u0 = Math.max(0, Math.min(1 - w, u0 + du));
        v0 = Math.max(0, Math.min(1 - h, v0 + dv));
        u1 = u0 + w;
        v1 = v0 + h;
      } else {
        if (dragMode.includes('l')) u0 = Math.max(0, Math.min(u1 - minSpan, u0 + du));
        if (dragMode.includes('r')) u1 = Math.min(1, Math.max(u0 + minSpan, u1 + du));
        if (dragMode.includes('t')) v0 = Math.max(0, Math.min(v1 - minSpan, v0 + dv));
        if (dragMode.includes('b')) v1 = Math.min(1, Math.max(v0 + minSpan, v1 + dv));

        if (aspectLock) {
          const iw = activeImg.naturalWidth || activeImg.width || 100;
          const ih = activeImg.naturalHeight || activeImg.height || 100;
          const normRatio = aspectLock / (iw / ih);
          const curW = u1 - u0;
          const targetH = curW / normRatio;
          if (dragMode.includes('t')) v0 = Math.max(0, v1 - targetH);
          else v1 = Math.min(1, v0 + targetH);
        }
      }
      crop = [u0, v0, u1, v1];
      render();
    });

    window.addEventListener('mouseup', () => { dragMode = null; });

    document.querySelectorAll('.crop-preset-btn').forEach(btn => {
      btn.onclick = () => {
        const key = btn.dataset.ratio;
        syncPresetButtons(key);
        if (key === 'free') { aspectLock = null; render(); }
        else if (key === 'reset') { aspectLock = null; crop = [0, 0, 1, 1]; syncPresetButtons('free'); render(); }
        else {
          const [rw, rh] = key.split(':').map(Number);
          applyAspectPreset(rw / rh);
        }
      };
    });

    const closeBtn = document.getElementById('crop-close-btn');
    const cancelBtn = document.getElementById('crop-cancel-btn');
    const applyBtn = document.getElementById('crop-apply-btn');
    if (closeBtn) closeBtn.onclick = close;
    if (cancelBtn) cancelBtn.onclick = close;
    modal.addEventListener('click', e => { if (e.target === modal) close(); });
    if (applyBtn) {
      applyBtn.onclick = () => {
        const isFull = crop[0] < 0.005 && crop[1] < 0.005 && crop[2] > 0.995 && crop[3] > 0.995;
        if (onApplyCb) onApplyCb(isFull ? null : crop.map(v => Math.round(v * 10000) / 10000));
        close();
      };
    }
  }

  window.StudioCropTool = { init, open, close };
})();
