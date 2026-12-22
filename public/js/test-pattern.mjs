// Test patterns for checking a TV. Everything is drawn on a canvas that has exactly one
// canvas pixel per display pixel, whatever the display's size and shape, so the patterns
// are right for 720p, 1080p, 4K and the odd ones (1366x768, 4:3, 5:4, ultrawide) alike.
//
//   /test-pattern?p=alignment|bars|sharpness|colors[&name=<what to call this display>]
//                [&until=<unix seconds>]#back=<address to return to after `until`>
//
// A Pi's driver opens this for a few minutes and then goes back to the board itself; the
// `back` address is only a fallback in case it does not. Opened by hand it is a preview:
// click or press an arrow key for the next pattern.
//
// A screen page shown by a plain browser (no driver) draws the same patterns over itself
// when the server asks: it imports this file and calls show() on a canvas of its own.

export const PATTERNS = {
    alignment: 'Geometry and overscan',
    bars: 'Color bars and gray steps',
    sharpness: 'Sharpness and scaling',
    colors: 'Solid colors',
};
const ORDER = Object.keys(PATTERNS);

// Sizes with a name people know them by.
const NAMED = {
    '1024x768': 'XGA', '1280x720': 'HD 720p', '1280x800': 'WXGA', '1280x1024': 'SXGA', '1360x768': 'HD-ready TV',
    '1366x768': 'HD-ready TV', '1440x900': 'WXGA+', '1600x900': 'HD+', '1680x1050': 'WSXGA+', '1920x1080': 'Full HD 1080p',
    '1920x1200': 'WUXGA', '2560x1080': 'Ultrawide Full HD', '2560x1440': 'QHD 1440p', '3440x1440': 'Ultrawide QHD',
    '3840x2160': '4K UHD', '4096x2160': 'DCI 4K', '5120x2880': '5K', '7680x4320': '8K UHD',
};
const SHAPES = [['16:9', 16 / 9], ['16:10', 1.6], ['4:3', 4 / 3], ['5:4', 1.25], ['21:9', 64 / 27], ['21:9', 43 / 18], ['17:9', 256 / 135], ['3:2', 1.5], ['1:1', 1]];

// What to say about a display of w by h pixels.
export function describe(w, h) {
    const name = NAMED[`${w}x${h}`] || null;
    const ratio = w / h;
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    const g = gcd(w, h) || 1;
    const exact = `${w / g}:${h / g}`;
    const near = SHAPES.map(([label, r]) => [label, Math.abs(ratio - r) / r]).sort((a, b) => a[1] - b[1])[0];
    const shape = SHAPES.some(([label]) => label === exact) ? exact
        : near[1] < 0.0005 ? near[0] : near[1] < 0.02 ? `about ${near[0]}` : (w / g <= 64 ? exact : `${ratio.toFixed(2)}:1`);
    return { name, shape, portrait: h > w };
}

// Where n equal bands start and end across `size` pixels: whole pixels, no gaps.
export const bands = (size, n) => Array.from({ length: n }, (_, i) => [Math.round((i * size) / n), Math.round(((i + 1) * size) / n)]);

// The test pattern page itself (test-pattern.html has the canvas "c").
if (typeof document !== 'undefined' && document.getElementById('c')) page(document.getElementById('c'));

function page(canvas) {
    const query = new URLSearchParams(location.search);
    const hash = new URLSearchParams(location.hash.slice(1));
    const until = Number(query.get('until')) || 0;
    window.testPattern = show(canvas, { pattern: query.get('p'), label: query.get('name') || '', until, preview: !until, title: true });
    // The driver takes the display back to the board when the time is up. If it has not a
    // little after that, go back from here, but only to a screen on this same server.
    if (until) {
        let back = null;
        try {
            const target = new URL(hash.get('back') || '', location.href);
            if (target.origin === location.origin && /\/s\/[^/]+$/.test(target.pathname)) back = target.href;
        } catch { /* no way back given */ }
        const timer = setInterval(() => {
            if (Date.now() / 1000 < until + 20) return;
            clearInterval(timer);
            if (back) location.replace(back);
        }, 5000);
    }
}

// Draws `pattern` on `canvas`, and keeps it right as the canvas changes size, until the
// returned stop() is called.
//   label    what to call this display, shown on the pattern
//   until    unix seconds at which the board comes back (only said on the pattern; whoever
//            called decides when to stop)
//   preview  step through the patterns with a click or the arrow keys
//   title    name the pattern in the page's title
export function show(canvas, { pattern, label = '', until = 0, preview = false, title = false } = {}) {
    label = String(label || '').slice(0, 60);
    let current = ORDER.includes(pattern) ? pattern : ORDER[0];
    let step = 0; // which solid color
    let W = 0;
    let H = 0;
    const undo = []; // what stop() has to take down

    const ctx = canvas.getContext('2d', { alpha: false });
    const FONT = "Roboto, 'Helvetica Neue', Arial, sans-serif";
    const hhmm = (sec) => new Date(sec * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

    // One canvas pixel per display pixel. The browser says how many display pixels the
    // canvas covers; the fallback rounds what the window reports.
    function resize(w, h) {
        if (w === W && h === H) return;
        W = w;
        H = h;
        canvas.width = w;
        canvas.height = h;
        draw();
    }
    // ---------- drawing helpers (all in display pixels) ----------
    const u = () => Math.min(W, H) / 1080; // 1 at 1080p, 2 at 4K, 0.67 at 720p
    const px = (n) => Math.max(1, Math.round(n * u()));
    const font = (size, bold = false) => { ctx.font = `${bold ? 700 : 400} ${Math.max(9, Math.round(size * u()))}px ${FONT}`; };
    const rect = (x, y, w, h, color) => { ctx.fillStyle = color; ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); };
    function text(str, x, y, { color = '#fff', align = 'left', base = 'alphabetic' } = {}) {
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.textBaseline = base;
        ctx.fillText(str, Math.round(x), Math.round(y));
    }
    // Breaks a sentence into lines no wider than `max` in the current font.
    function wrap(str, max) {
        const lines = [];
        let line = '';
        for (const word of str.split(' ')) {
            const next = line ? `${line} ${word}` : word;
            if (line && ctx.measureText(next).width > max) {
                lines.push(line);
                line = word;
            } else line = next;
        }
        if (line) lines.push(line);
        return lines;
    }
    // A frame one line thick whose outside is `inset` pixels in from every edge.
    function frame(inset, thick, color, dash = 0) {
        const [x0, y0, x1, y1] = [inset, inset, W - inset, H - inset];
        if (!dash) {
            rect(x0, y0, x1 - x0, thick, color);
            rect(x0, y1 - thick, x1 - x0, thick, color);
            rect(x0, y0, thick, y1 - y0, color);
            rect(x1 - thick, y0, thick, y1 - y0, color);
            return;
        }
        for (let x = x0; x < x1; x += dash * 2) {
            rect(x, y0, Math.min(dash, x1 - x), thick, color);
            rect(x, y1 - thick, Math.min(dash, x1 - x), thick, color);
        }
        for (let y = y0; y < y1; y += dash * 2) {
            rect(x0, y, thick, Math.min(dash, y1 - y), color);
            rect(x1 - thick, y, thick, Math.min(dash, y1 - y), color);
        }
    }
    function circle(cx, cy, r, color, thick) {
        ctx.strokeStyle = color;
        ctx.lineWidth = thick;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
    }
    function triangle(points, color) {
        ctx.fillStyle = color;
        ctx.beginPath();
        points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.fill();
    }
    // A tile of `size`-pixel lines or squares to fill an area with.
    function tile(kind, size) {
        const t = document.createElement('canvas');
        t.width = kind === 'h' ? 1 : size * 2;
        t.height = kind === 'v' ? 1 : size * 2;
        const c = t.getContext('2d');
        c.fillStyle = '#000';
        c.fillRect(0, 0, t.width, t.height);
        c.fillStyle = '#fff';
        if (kind === 'v') c.fillRect(0, 0, size, 1);
        else if (kind === 'h') c.fillRect(0, 0, 1, size);
        else {
            c.fillRect(0, 0, size, size);
            c.fillRect(size, size, size, size);
        }
        return ctx.createPattern(t, 'repeat');
    }
    const sizeLine = () => {
        const d = describe(W, H);
        return { size: `${W} × ${H}`, kind: [d.name, d.shape, d.portrait ? 'portrait' : null].filter(Boolean).join(' · ') };
    };
    // The line at the bottom: which pattern this is, and when the board comes back.
    function footer(color = '#9aa0a6', shade = 'rgba(0,0,0,0.6)', lift = 0) {
        font(20);
        const s = [`Test pattern: ${PATTERNS[current]}`, label || null, `${W} × ${H}`,
            preview ? 'Click or press → for the next pattern' : `Back to the board at ${hhmm(until)}`].filter(Boolean).join('   ·   ');
        const w = ctx.measureText(s).width + px(28);
        rect(W / 2 - w / 2, H - px(62) - lift, w, px(34), shade);
        text(s, W / 2, H - px(45) - lift, { color, align: 'center', base: 'middle' });
    }

    // ---------- the patterns ----------
    // Is the whole picture on the screen, and is it the right shape?
    function alignment() {
        const [cx, cy] = [Math.round(W / 2), Math.round(H / 2)];
        const short = Math.min(W, H);
        rect(0, 0, W, H, '#000');
        // A grid of squares, centered, so the same number is cut off on each side.
        const g = Math.max(8, Math.round(short / 18));
        const t = px(1);
        for (let x = cx % g; x < W; x += g) rect(x - Math.floor(t / 2), 0, t, H, '#5f6368');
        for (let y = cy % g; y < H; y += g) rect(0, y - Math.floor(t / 2), W, t, '#5f6368');
        rect(cx - Math.floor(t / 2), 0, t, H, '#9aa0a6');
        rect(0, cy - Math.floor(t / 2), W, t, '#9aa0a6');
        // Circles: ovals mean the picture is stretched.
        circle(cx, cy, short * 0.42, '#fff', px(2));
        const r = short * 0.11;
        const off = short * 0.16;
        for (const [x, y] of [[off, off], [W - off, off], [off, H - off], [W - off, H - off]]) circle(x, y, r, '#fff', px(2));
        // How much a TV may cut off: lines 5% and 2.5% in, then the very edge.
        const in5 = Math.round(short * 0.05);
        const in25 = Math.round(short * 0.025);
        frame(in5, px(2), '#34a853', px(14));
        frame(in25, px(2), '#fbbc04', px(14));
        font(18);
        text('5%', in5 + px(10), in5 + px(10), { color: '#34a853', base: 'top' });
        text('2.5%', in25 + px(64), in25 + px(6), { color: '#fbbc04', base: 'top' });
        // The outermost pixel on every side, with arrows that touch it.
        frame(0, 1, '#fff');
        const a = Math.round(short * 0.035);
        triangle([[cx, 0], [cx - a, a * 1.4], [cx + a, a * 1.4]], '#fff');
        triangle([[cx, H], [cx - a, H - a * 1.4], [cx + a, H - a * 1.4]], '#fff');
        triangle([[0, cy], [a * 1.4, cy - a], [a * 1.4, cy + a]], '#fff');
        triangle([[W, cy], [W - a * 1.4, cy - a], [W - a * 1.4, cy + a]], '#fff');
        for (const [x, y, dx, dy] of [[0, 0, 1, 1], [W, 0, -1, 1], [0, H, 1, -1], [W, H, -1, -1]]) {
            triangle([[x, y], [x + dx * a * 1.6, y], [x, y + dy * a * 1.6]], '#ea4335');
        }
        // What the display is, in the middle.
        const { size, kind } = sizeLine();
        const bw = Math.min(W * 0.86, short * 0.74);
        font(24);
        const help = wrap('The white line and the red corners must show on all four sides. If any are missing, the TV is cutting off the picture: turn off overscan in its picture settings (Just Scan, Screen Fit, 1:1 or Full Pixel).', bw - px(56));
        const zoom = Math.round(devicePixelRatio * 100);
        const lines = [
            label && { s: label, size: 44, bold: true, gap: 58 },
            { s: size, size: 64, bold: true, gap: 76 },
            { s: kind + (zoom !== 100 ? ` · display scale ${zoom}%` : ''), size: 30, gap: 50, color: '#bdc1c6' },
            ...help.map((s) => ({ s, size: 24, gap: 32, color: '#bdc1c6' })),
        ].filter(Boolean);
        const bh = lines.reduce((sum, l) => sum + px(l.gap), 0) + px(40);
        rect(cx - bw / 2, cy - bh / 2, bw, bh, '#000');
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = px(2);
        ctx.strokeRect(Math.round(cx - bw / 2), Math.round(cy - bh / 2), Math.round(bw), Math.round(bh));
        let y = cy - bh / 2 + px(24);
        for (const l of lines) {
            font(l.size, l.bold);
            text(l.s, cx, y + px(l.gap) / 2, { color: l.color || '#fff', align: 'center', base: 'middle' });
            y += px(l.gap);
        }
        footer('#9aa0a6', '#000', Math.round(a * 1.4) + px(8)); // clear of the arrow on the bottom edge
    }

    // Are the colors right, and can the darkest and brightest steps be told apart?
    function bars() {
        const rows = bands(H, 100);
        const top = (pct) => rows[Math.min(99, pct)][0];
        const row = (from, to, colors) => bands(W, colors.length).forEach(([x0, x1], i) => rect(x0, top(from), x1 - x0, (to === 100 ? H : top(to)) - top(from), colors[i]));
        row(0, 46, ['#bfbfbf', '#bfbf00', '#00bfbf', '#00bf00', '#bf00bf', '#bf0000', '#0000bf']);
        row(46, 58, ['#ffffff', '#ffff00', '#00ffff', '#00ff00', '#ff00ff', '#ff0000', '#0000ff', '#000000']);
        // A smooth ramp (stripes in it are banding), then eleven even steps.
        const ramp = ctx.createLinearGradient(0, 0, W, 0);
        ramp.addColorStop(0, '#000');
        ramp.addColorStop(1, '#fff');
        rect(0, top(58), W, top(70) - top(58), ramp);
        const gray = (v) => `rgb(${v},${v},${v})`;
        row(70, 84, Array.from({ length: 11 }, (_, i) => gray(Math.round(i * 25.5))));
        font(20);
        bands(W, 11).forEach(([x0, x1], i) => text(`${i * 10}%`, (x0 + x1) / 2, (top(70) + top(84)) / 2, { color: i < 6 ? '#fff' : '#000', align: 'center', base: 'middle' }));
        // Nearly black on black, and nearly white on white.
        const y0 = top(84);
        const h = H - y0;
        const half = Math.round(W / 2);
        rect(0, y0, half, h, '#000');
        rect(half, y0, W - half, h, '#fff');
        // Kept in the top of the strip, clear of the line at the bottom.
        const box = Math.round(Math.min(h * 0.34, W / 26));
        const patch = (x, levels, on) => levels.forEach((v, i) => {
            const bx = x + i * Math.round(box * 1.5);
            rect(bx, y0 + h * 0.07, box, box, gray(v));
            font(16);
            text(String(v), bx + box / 2, y0 + h * 0.07 + box + px(4), { color: on, align: 'center', base: 'top' });
        });
        patch(Math.round(W * 0.03), [4, 8, 12, 16, 24], '#5f6368');
        patch(half + Math.round(W * 0.03), [251, 247, 243, 239, 231], '#9aa0a6');
        font(20);
        const right = Math.round(W * 0.03) + 5 * Math.round(box * 1.5) + px(16);
        wrap('Brightness: the boxes marked 8 and up should be just visible.', half - right - px(20))
            .forEach((s, i) => text(s, right, y0 + h * 0.09 + i * px(26), { color: '#9aa0a6', base: 'top' }));
        wrap('Contrast: every box should be a little darker than the white around it.', half - right - px(20))
            .forEach((s, i) => text(s, half + right, y0 + h * 0.09 + i * px(26), { color: '#5f6368', base: 'top' }));
        footer('#e8eaed', 'rgba(0,0,0,0.75)');
    }

    // Is each pixel of the picture landing on one pixel of the display?
    function sharpness() {
        rect(0, 0, W, H, '#808080');
        const m = Math.round(Math.min(W, H) * 0.045);
        const { size, kind } = sizeLine();
        font(34, true);
        text(`${size}  ·  ${kind}`, m, m, { base: 'top' });
        font(22);
        const help = wrap('Each panel below is made of lines or squares one or two pixels wide. On a display showing the picture pixel for pixel they are an even gray, from edge to edge. Bands, waves or colored fringes mean the picture is being resized: set the Pi to the TV\'s own resolution, and turn off the TV\'s overscan and sharpness.', W - m * 2);
        help.forEach((s, i) => text(s, m, m + px(52) + i * px(30), { base: 'top' }));
        const topY = m + px(52) + help.length * px(30) + px(24);
        const cols = W >= H ? 3 : 2;
        const panels = [['v', 1, '1-pixel vertical lines'], ['h', 1, '1-pixel horizontal lines'], ['c', 1, '1-pixel squares'],
            ['v', 2, '2-pixel vertical lines'], ['h', 2, '2-pixel horizontal lines'], ['c', 2, '2-pixel squares']];
        const rowsN = Math.ceil(panels.length / cols);
        const gap = Math.round(m * 0.6);
        const areaH = Math.round((H - topY) * 0.58);
        // Even sizes, so every panel starts on the same phase of its pattern.
        const pw = Math.floor((W - m * 2 - gap * (cols - 1)) / cols / 4) * 4;
        const ph = Math.floor((areaH - gap * (rowsN - 1) - rowsN * px(34)) / rowsN / 4) * 4;
        panels.forEach(([kind2, n, name], i) => {
            const x = m + (i % cols) * (pw + gap);
            const y = topY + Math.floor(i / cols) * (ph + gap + px(34));
            ctx.save();
            ctx.translate(x, y);
            ctx.fillStyle = tile(kind2, n);
            ctx.fillRect(0, 0, pw, ph);
            ctx.restore();
            font(20);
            text(name, x, y + ph + px(8), { base: 'top' });
        });
        // Text in the sizes the board uses, both ways round.
        const ty = topY + areaH + px(10);
        const th = H - ty - px(84);
        const half = Math.round(W / 2);
        rect(0, ty, half, th, '#000');
        rect(half, ty, W - half, th, '#fff');
        let y = ty + px(14);
        for (const s of [14, 18, 24, 32, 44, 60]) {
            if (y + px(s) > ty + th) break;
            font(s, s >= 32);
            // As much of the sample as fits in half the width at this size.
            let sample = `${s === 14 ? 'Smallest: ' : ''}A11  P3  07:00-15:00  Hughes, Drew`;
            while (sample.includes('  ') && ctx.measureText(sample).width > half - m * 2) sample = sample.slice(0, sample.lastIndexOf('  '));
            text(sample, m, y, { color: '#fff', base: 'top' });
            text(sample, half + m, y, { color: '#000', base: 'top' });
            y += px(s * 1.35);
        }
        footer('#e8eaed', 'rgba(0,0,0,0.75)');
    }

    // One color over the whole display, for dead or stuck pixels and uneven backlight.
    const SOLID = [['White', '#ffffff'], ['Black', '#000000'], ['Red', '#ff0000'], ['Green', '#00ff00'], ['Blue', '#0000ff'], ['Gray', '#808080']];
    function colors() {
        const [name, color] = SOLID[step % SOLID.length];
        rect(0, 0, W, H, color);
        // The label moves to a different corner each time, so it never hides the same spot.
        font(20);
        const dark = name === 'White' || name === 'Green' || name === 'Gray';
        const s = `${name} · ${step % SOLID.length + 1} of ${SOLID.length} · look for dots that are the wrong color${preview ? '' : ` · back to the board at ${hhmm(until)}`}`;
        const corner = step % 4;
        const m = px(40);
        text(s, corner % 2 ? W - m : m, corner < 2 ? m : H - m, { color: dark ? '#000' : '#fff', align: corner % 2 ? 'right' : 'left', base: corner < 2 ? 'top' : 'bottom' });
    }

    const DRAW = { alignment, bars, sharpness, colors };
    function draw() {
        if (!W || !H) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = false;
        DRAW[current]();
        if (title) document.title = `Test pattern: ${PATTERNS[current]}`;
    }
    const cycle = setInterval(() => {
        if (current === 'colors') {
            step += 1;
            draw();
        }
    }, 5000);
    undo.push(() => clearInterval(cycle));

    // Preview: step through the patterns by hand.
    const go = (by) => {
        current = ORDER[(ORDER.indexOf(current) + by + ORDER.length) % ORDER.length];
        step = 0;
        draw();
    };
    if (preview) {
        document.body.style.cursor = 'default';
        const onClick = () => go(1);
        const onKey = (e) => {
            if (e.key === 'ArrowRight' || e.key === ' ') go(1);
            if (e.key === 'ArrowLeft') go(-1);
        };
        addEventListener('click', onClick);
        addEventListener('keydown', onKey);
        undo.push(() => { removeEventListener('click', onClick); removeEventListener('keydown', onKey); });
    }

    // Everything above is defined; now size the canvas and draw.
    const fallback = () => resize(Math.round(innerWidth * devicePixelRatio), Math.round(innerHeight * devicePixelRatio));
    try {
        const watch = new ResizeObserver((entries) => {
            const box = entries[0].devicePixelContentBoxSize && entries[0].devicePixelContentBoxSize[0];
            if (box) resize(box.inlineSize, box.blockSize);
            else fallback();
        });
        watch.observe(canvas, { box: 'device-pixel-content-box' });
        undo.push(() => watch.disconnect());
    } catch {
        addEventListener('resize', fallback);
        undo.push(() => removeEventListener('resize', fallback));
    }
    fallback();
    let stopped = false;
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => !stopped && draw());

    return {
        size: () => [W, H],
        current: () => current,
        stop() {
            stopped = true;
            for (const fn of undo.splice(0)) fn();
        },
    };
}
