// ═══════════════════════════════════════════════════════
//  Laughing Man AR — Ghost in the Shell
//  Real-time face detection + overlay + CCTV filter
// ═══════════════════════════════════════════════════════

// ── DOM references ──────────────────────────────────────
const video = document.getElementById('video');
const canvas = document.getElementById('overlay');
const ctx = canvas.getContext('2d');
const loadingText = document.getElementById('loading');
const facesContainer = document.getElementById('faces-container');
const mainContainer = document.getElementById('main-container');
const cctvOverlay = document.getElementById('cctv-overlay');
const cctvToggleBtn = document.getElementById('cctv-toggle');
const cctvTimestamp = document.getElementById('cctv-timestamp');

// ── Config ──────────────────────────────────────────────
const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/';
const LERP = 0.25;   // Smoothing factor (0=frozen, 1=instant)
const VELOCITY_THRESH = 4.5;    // px/frame threshold to trigger glitch
const GLITCH_HOLD_MS = 350;    // ms to keep glitch after movement stops
const FACE_HOLD_MS = 600;    // ms to keep overlay after detection is lost
const DETECT_INTERVAL = 40;     // ms between detection calls (~25 fps)

// ── State ───────────────────────────────────────────────
let trackedFaces = [];
let cctvOn = false;

// Helper: linear interpolation
const lerp = (a, b, t) => a + (b - a) * t;

// ── CCTV toggle ─────────────────────────────────────────
cctvToggleBtn.addEventListener('click', () => {
    cctvOn = !cctvOn;
    mainContainer.classList.toggle('cctv-active', cctvOn);
    cctvOverlay.classList.toggle('hidden', !cctvOn);
    cctvToggleBtn.classList.toggle('active', cctvOn);
    cctvToggleBtn.querySelector('.btn-label').textContent = cctvOn ? 'CCTV ON' : 'CCTV';
});

// Update timestamp display every second
function updateCCTVTimestamp() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    cctvTimestamp.textContent =
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}  ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
updateCCTVTimestamp();
setInterval(updateCCTVTimestamp, 1000);

// ── Model loading ────────────────────────────────────────
faceapi.nets.tinyFaceDetector
    .loadFromUri(MODEL_URL)
    .then(startCamera)
    .catch(err => { loadingText.innerText = '❌ Model load failed: ' + err.message; });

// ── Camera initialization ────────────────────────────────
function startCamera() {
    loadingText.innerText = 'Starting camera...';

    if (!navigator.mediaDevices?.getUserMedia) {
        loadingText.innerHTML = 'Camera API unavailable. Use HTTPS.';
        return;
    }

    navigator.mediaDevices.getUserMedia({ video: true, audio: false })
        .then(stream => {
            video.srcObject = stream;
            video.onloadedmetadata = () => {
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                video.play().then(begin).catch(() => {
                    loadingText.innerHTML = 'Click anywhere to start.';
                    document.body.addEventListener('click', () => video.play().then(begin), { once: true });
                });
            };
        })
        .catch(err => {
            const friendlyMsg = {
                NotAllowedError: 'Camera permission denied. Please allow access and refresh.',
                NotFoundError: 'No camera device found.',
                NotReadableError: 'Camera is in use by another application.',
            };
            loadingText.innerHTML = '⚠️ ' + (friendlyMsg[err.name] ?? err.message);
        });
}

function begin() {
    loadingText.style.display = 'none';
    renderLoop();
    detectLoop();
}

// ── Detection loop (~25 fps) ─────────────────────────────
async function detectLoop() {
    if (video.readyState >= 2) {
        try {
            const W = canvas.width, H = canvas.height;
            const raw = await faceapi.detectAllFaces(
                video,
                new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 })
            );
            const dets = faceapi.resizeResults(raw, { width: W, height: H });

            const targets = dets.map(({ box: { x, y, width: bw, height: bh } }) => {
                const mirX = W - x - bw; // Mirror X for canvas flip

                // Large box for Laughing Man overlay (includes hair area)
                const padX = bw * 0.35;
                const padTop = bh * 0.55;
                const padBot = bh * 0.25;
                const imgX = mirX - padX, imgY = y - padTop;
                const imgW = bw + padX * 2, imgH = bh + padTop + padBot;

                // Tight box for glitch effect (face only, no hair)
                const gPad = bw * 0.08;
                const faceX = mirX - gPad, faceY = y - gPad;
                const faceW = bw + gPad * 2, faceH = bh + gPad * 2;

                return {
                    x: imgX, y: imgY, w: imgW, h: imgH,
                    cx: imgX + imgW / 2, cy: imgY + imgH / 2,
                    faceX, faceY, faceW, faceH
                };
            });

            reconcileFaces(targets);
        } catch (e) {
            console.warn('Detection error:', e);
        }
    }
    setTimeout(detectLoop, DETECT_INTERVAL);
}

// ── Face reconciliation (nearest-neighbor + hold) ────────
function reconcileFaces(targets) {
    const now = performance.now();

    // Reset match flags
    trackedFaces.forEach(f => f._matched = false);

    // Match each new detection to the nearest existing tracked face
    for (const t of targets) {
        let best = null, bestDist = Infinity;
        for (const f of trackedFaces) {
            if (f._matched) continue;
            const dx = (f.smooth.cx ?? 0) - t.cx;
            const dy = (f.smooth.cy ?? 0) - t.cy;
            const d = dx * dx + dy * dy;
            if (d < bestDist) { bestDist = d; best = f; }
        }

        const matchRadius = ((best?.smooth?.faceW ?? 200) ** 2) * 4;
        if (best && bestDist < matchRadius) {
            // Matched — if previously held, trigger glitch on re-entry
            if (best.isHeld) {
                best.glitchUntil = now + GLITCH_HOLD_MS * 2;
                best.isHeld = false;
            }
            best.target = t;
            best.lastSeenAt = now;
            best._matched = true;
        } else {
            // New face — create overlay element
            const img = document.createElement('img');
            img.src = './laughing-man.svg';
            img.className = 'face-overlay';
            facesContainer.appendChild(img);
            trackedFaces.push({
                smooth: { ...t },
                target: t,
                vel: 0,
                glitchUntil: now + GLITCH_HOLD_MS, // Brief glitch on first appearance
                lastSeenAt: now,
                isHeld: false,
                _matched: true,
                el: img,
            });
        }
    }

    // Remove stale faces; mark unmatched-but-held faces
    trackedFaces = trackedFaces.filter(f => {
        if (now - f.lastSeenAt < FACE_HOLD_MS) {
            if (!f._matched) f.isHeld = true; // Lost detection → enter hold
            return true;
        }
        f.el.remove();
        return false;
    });
}

// ── Render loop (60 fps) ─────────────────────────────────
function renderLoop() {
    const W = canvas.width, H = canvas.height;
    const now = performance.now();

    // 1. Draw mirrored camera frame
    ctx.save();
    ctx.translate(W, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, W, H);
    ctx.restore();

    // 2. Process each tracked face
    for (const face of trackedFaces) {
        const s = face.smooth;
        const t = face.target;

        // Capture center before lerp to compute velocity
        const prevCx = s.cx, prevCy = s.cy;

        // Interpolate all tracked values
        s.x = lerp(s.x, t.x, LERP);
        s.y = lerp(s.y, t.y, LERP);
        s.w = lerp(s.w, t.w, LERP);
        s.h = lerp(s.h, t.h, LERP);
        s.cx = lerp(s.cx, t.cx, LERP);
        s.cy = lerp(s.cy, t.cy, LERP);
        s.faceX = lerp(s.faceX ?? t.faceX, t.faceX, LERP);
        s.faceY = lerp(s.faceY ?? t.faceY, t.faceY, LERP);
        s.faceW = lerp(s.faceW ?? t.faceW, t.faceW, LERP);
        s.faceH = lerp(s.faceH ?? t.faceH, t.faceH, LERP);

        // Velocity: distance moved by smoothed center this frame
        const dx = s.cx - prevCx, dy = s.cy - prevCy;
        face.vel = Math.hypot(dx, dy);
        if (face.vel > VELOCITY_THRESH) face.glitchUntil = now + GLITCH_HOLD_MS;

        if (now < face.glitchUntil) {
            // Glitch mode: draw barcode effect on canvas
            face.el.style.display = 'none';
            drawGlitch(s.faceX, s.faceY, s.faceW, s.faceH);
        } else {
            // Normal mode: position the Laughing Man SVG overlay
            face.el.style.display = '';
            face.el.style.left = (s.x / W * 100) + '%';
            face.el.style.top = (s.y / H * 100) + '%';
            face.el.style.width = (s.w / W * 100) + '%';
            face.el.style.height = (s.h / H * 100) + '%';
        }
    }

    requestAnimationFrame(renderLoop);
}

// ── Glitch effect: random-width black & white vertical bars ──
function drawGlitch(x, y, w, h) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();

    // Opaque black base
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, w, h);

    // Random-width alternating bars
    let curX = x;
    let isWhite = Math.random() < 0.5;
    while (curX < x + w) {
        const barW = 4 + Math.floor(Math.random() * 14);
        ctx.fillStyle = Math.random() < 0.08 ? '#555'           // Occasional grey
            : isWhite ? '#fff' : '#000';
        ctx.fillRect(curX, y, barW, h);
        curX += barW;
        isWhite = !isWhite;
    }

    ctx.restore();
}
