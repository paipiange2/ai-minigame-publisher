// Host-neutral Canvas 2D gameplay module supporting Feed tap, Detail drag/tap,
// shared state handoff across scene switches, and clean Detail cold start.
export function createGame(host) {
  const persisted = host.storage?.load?.();
  let state = {
    orbsCollected: Math.max(host.score || 0, Number.isSafeInteger(persisted?.orbsCollected) ? persisted.orbsCollected : 0),
    phase: 0,
    targetIndex: Number.isSafeInteger(persisted?.targetIndex) ? persisted.targetIndex : 0,
    pulse: 0
  };
  let dragId = null;

  const spots = [
    [0.50, 0.52],
    [0.36, 0.44],
    [0.64, 0.48],
    [0.44, 0.60],
    [0.58, 0.40]
  ];

  function orbMetrics(box) {
    const [nx, ny] = spots[state.targetIndex % spots.length];
    if (host.scene === "feed") {
      return { x: host.width * nx, y: host.height * ny, r: 64 };
    }
    const w = Math.max(160, box.right - box.left);
    const h = Math.max(220, box.bottom - box.top - 160);
    return {
      x: box.left + w * nx,
      y: box.top + 140 + h * (ny - 0.1),
      r: 56
    };
  }

  function tryCollect(point) {
    const box = host.box;
    if (!box) return false;
    const orb = orbMetrics(box);
    if (Math.hypot(point.x - orb.x, point.y - orb.y) > orb.r + 32) return false;
    state.orbsCollected += 1;
    state.targetIndex = (state.targetIndex + 1) % spots.length;
    state.pulse = 1;
    host.setScore(state.orbsCollected);
    host.storage?.save?.({ orbsCollected: state.orbsCollected, targetIndex: state.targetIndex });
    host.vibrate();
    host.invalidate();
    return true;
  }

  return {
    getState() {
      return { ...state };
    },
    setState(saved) {
      if (!saved || !Number.isSafeInteger(saved.orbsCollected) || saved.orbsCollected < 0) return;
      state = {
        orbsCollected: saved.orbsCollected,
        phase: Number.isFinite(saved.phase) ? saved.phase : 0,
        targetIndex: Number.isSafeInteger(saved.targetIndex) ? saved.targetIndex : 0,
        pulse: 0
      };
      host.setScore(state.orbsCollected);
    },
    update(dt) {
      state.phase += dt * 3;
      if (state.pulse > 0) state.pulse = Math.max(0, state.pulse - dt * 4);
      return host.scene === "detail" || state.pulse > 0;
    },
    onTap(point) {
      tryCollect(point);
    },
    onPointer(type, point, e) {
      if (type === "pointerdown") {
        dragId = e?.pointerId ?? 1;
        tryCollect(point);
      } else if (type === "pointermove" && dragId !== null) {
        tryCollect(point);
      } else if (type === "pointerup" || type === "pointercancel") {
        dragId = null;
      }
    },
    cancelPress() {
      dragId = null;
    },
    render(ctx, box) {
      const safe = host.safe || box;
      const band = host.centeredBand(safe.top, safe.top + 160);
      ctx.fillStyle = "#f8fafc";
      host.drawFittedText("拾光星海", band.cx, safe.top + 44, band.width - 24, 60, {
        fontSize: 44, minFontSize: 26, fontWeight: "bold", fontFamily: host.font
      });
      ctx.fillStyle = "#38bdf8";
      const label = (host.scene === "detail" ? "详情模式" : "体验模式") + " · 已拾光 " + state.orbsCollected + " · 最高 " + host.best;
      host.drawFittedText(label, band.cx, safe.top + 104, band.width - 24, 44, {
        fontSize: 26, minFontSize: 18, fontWeight: "600", fontFamily: host.font
      });

      const orb = orbMetrics(box);
      const wobble = host.scene === "detail" ? Math.sin(state.phase) * 8 : 0;
      const radius = orb.r + state.pulse * 12;
      ctx.beginPath();
      ctx.arc(orb.x, orb.y + wobble, radius + 12, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(56, 189, 248, 0.22)";
      ctx.fill();

      ctx.beginPath();
      ctx.arc(orb.x, orb.y + wobble, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#38bdf8";
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#e0f2fe";
      ctx.stroke();

      ctx.fillStyle = "#082f49";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = "bold 32px " + host.font;
      ctx.fillText("✦", orb.x, orb.y + wobble + 2);
    }
  };
}
