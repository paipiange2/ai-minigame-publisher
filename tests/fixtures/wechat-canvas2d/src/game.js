import { ROUND_SECONDS, nextPoint } from "./scoring.js";

function drawRoundedBox(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function createGame(host) {
  const saved = host.storage?.load?.();
  const initialBest = Math.max(host.best || 0, Number.isSafeInteger(saved?.best) ? saved.best : 0);
  if (initialBest > host.best) host.setScore(initialBest);

  const state = {
    score: 0,
    best: initialBest,
    totalHits: Number.isSafeInteger(saved?.totalHits) ? saved.totalHits : 0,
    tapHits: 0,
    dragHits: 0,
    timeLeft: ROUND_SECONDS,
    roundSeconds: ROUND_SECONDS,
    elapsed: 0,
    playing: true,
    hits: 0,
    pulse: 0
  };
  let dragId = null;

  function arena() {
    const safe = host.safe || host.box;
    return {
      x: safe.left + 12,
      y: safe.top + 150,
      w: Math.max(180, safe.right - safe.left - 24),
      h: Math.max(220, safe.bottom - safe.top - 280)
    };
  }

  function starTarget() {
    const a = arena();
    const [nx, ny] = nextPoint(state.hits);
    const pad = 64;
    return {
      x: a.x + pad + Math.max(1, a.w - pad * 2) * nx,
      y: a.y + pad + Math.max(1, a.h - pad * 2) * ny,
      r: 48
    };
  }

  function restartButton() {
    const safe = host.safe || host.box;
    const btn = host.placeCenteredHitbox({
      width: Math.min(280, safe.right - safe.left - 24),
      height: 84,
      preferredY: safe.bottom - 52,
      hardMinWidth: 160,
      minHeight: 84,
      bottomGap: 16
    });
    return { left: btn.x, top: btn.y, width: btn.width, height: btn.height, cx: btn.cx, cy: btn.cy };
  }

  function inRect(pt, r) {
    return pt.x >= r.left && pt.x <= r.left + r.width && pt.y >= r.top && pt.y <= r.top + r.height;
  }

  function resetRound() {
    state.score = 0;
    state.timeLeft = ROUND_SECONDS;
    state.elapsed = 0;
    state.playing = true;
    state.hits = 0;
    state.pulse = 0;
    host.setScore(0);
    host.invalidate();
  }

  function hitStar(pt, viaDrag) {
    if (!state.playing) return false;
    const star = starTarget();
    if (Math.hypot(pt.x - star.x, pt.y - star.y) > star.r + 20) return false;
    state.score += 1;
    state.hits += 1;
    state.totalHits += 1;
    if (viaDrag) state.dragHits += 1;
    else state.tapHits += 1;
    state.pulse = 1;
    if (state.score > state.best) state.best = state.score;
    host.setScore(state.score);
    host.storage?.save?.({ best: state.best, totalHits: state.totalHits });
    host.vibrate();
    host.invalidate();
    return true;
  }

  return {
    getState() {
      return { ...state };
    },
    getHitTargets() {
      const star = starTarget();
      const btn = restartButton();
      return {
        star: { x: star.x, y: star.y, r: star.r },
        restart: { x: btn.cx, y: btn.cy, width: btn.width, height: btn.height }
      };
    },
    update(dt) {
      if (state.pulse > 0) state.pulse = Math.max(0, state.pulse - dt * 4);
      if (!state.playing) return state.pulse > 0;
      state.elapsed += dt;
      const rem = Math.max(0, ROUND_SECONDS - Math.floor(state.elapsed));
      if (rem !== state.timeLeft) {
        state.timeLeft = rem;
        if (state.timeLeft <= 0) {
          state.playing = false;
          host.storage?.save?.({ best: Math.max(state.best, state.score), totalHits: state.totalHits });
        }
        host.invalidate();
      }
      return true;
    },
    onPointer(type, pt, e) {
      if (type === "pointerdown") {
        if (inRect(pt, restartButton())) {
          resetRound();
          return;
        }
        if (state.playing) {
          dragId = e?.pointerId ?? 0;
          hitStar(pt, false);
        }
        return;
      }
      if (type === "pointermove" && dragId !== null && (!e || e.pointerId === dragId)) {
        hitStar(pt, true);
      } else if (type === "pointerup" || type === "pointercancel") {
        dragId = null;
      }
    },
    cancelPress() {
      dragId = null;
    },
    render(ctx) {
      const safe = host.safe || host.box;
      const a = arena();
      const btn = restartButton();
      const band = host.centeredBand(safe.top, a.y);

      ctx.fillStyle = "#f8fafc";
      host.drawFittedText("星轨捕手", band.cx, safe.top + 40, band.width - 24, 54, {
        fontSize: 40, minFontSize: 24, fontWeight: "bold", fontFamily: host.font
      });
      ctx.fillStyle = "#38bdf8";
      host.drawFittedText(
        "得分 " + state.score + " · 剩余 " + state.timeLeft + "s · 最高 " + state.best,
        band.cx, safe.top + 96, band.width - 24, 42,
        { fontSize: 26, minFontSize: 18, fontWeight: "600", fontFamily: host.font }
      );

      drawRoundedBox(ctx, a.x, a.y, a.w, a.h, 24);
      ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
      ctx.fill();

      if (state.playing) {
        const star = starTarget();
        ctx.beginPath();
        ctx.arc(star.x, star.y, star.r + state.pulse * 10, 0, Math.PI * 2);
        ctx.fillStyle = "#38bdf8";
        ctx.fill();
        ctx.fillStyle = "#082f49";
        ctx.font = "bold 32px " + host.font;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("✦", star.x, star.y + 2);
      } else {
        ctx.fillStyle = "#f8fafc";
        host.drawFittedText("本局得分：" + state.score, a.x + a.w / 2, a.y + a.h * 0.48, a.w - 32, 56, {
          fontSize: 38, minFontSize: 24, fontWeight: "bold", fontFamily: host.font
        });
      }

      drawRoundedBox(ctx, btn.left, btn.top, btn.width, btn.height, 42);
      ctx.fillStyle = "#38bdf8";
      ctx.fill();
      ctx.fillStyle = "#082f49";
      host.drawFittedText("重新开始", btn.cx, btn.cy, btn.width - 24, btn.height - 16, {
        fontSize: 28, minFontSize: 20, fontWeight: "bold", fontFamily: host.font
      });
    }
  };
}
