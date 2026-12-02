"""Gera o modelo de exemplo do TexBaked: caixa militar aberta com um barril dentro.
Saída: public/demo/caixa.obj e texturas no padrão do Substance Painter
(PBR Metallic Roughness, normal OpenGL): Caixa_Caixa_BaseColor.png etc.
Uso: python3 tools/make_demo.py
"""
import math, os
import numpy as np
from PIL import Image

OUT = os.path.join(os.path.dirname(__file__), '..', 'public', 'demo')
RES = 1024
PADPX = 10
rng = np.random.default_rng(7)

quads = []  # cada item: dict(kind, corners(4x3), normals(4x3) opcional, w, h)

def quad(kind, o, a, b, want=None):
    o, a, b = map(np.array, (o, a, b))
    n = np.cross(a, b); n = n / np.linalg.norm(n)
    if want is not None and np.dot(n, want) < 0:  # inverte a orientação
        o = o + b; b = -b; n = -n
    quads.append(dict(kind=kind, o=o, a=a, b=b, n=n, w=np.linalg.norm(a), h=np.linalg.norm(b)))

W, H, T = 2.0, 1.2, 0.12   # caixa: largura, altura, espessura
x0, x1, z0, z1 = -1, 1, -1, 1
# por fora
quad('out', (x0, 0, z1), (W, 0, 0), (0, H, 0), (0, 0, 1))
quad('out', (x1, 0, z0), (-W, 0, 0), (0, H, 0), (0, 0, -1))
quad('out', (x1, 0, z1), (0, 0, -W), (0, H, 0), (1, 0, 0))
quad('out', (x0, 0, z0), (0, 0, W), (0, H, 0), (-1, 0, 0))
quad('bottom', (x0, 0, z0), (W, 0, 0), (0, 0, W), (0, -1, 0))
# por dentro
ix0, ix1, iz0, iz1, iy = x0 + T, x1 - T, z0 + T, z1 - T, T
IW, IH = W - 2 * T, H - T
quad('in', (ix1, iy, iz1), (-IW, 0, 0), (0, IH, 0), (0, 0, -1))
quad('in', (ix0, iy, iz0), (IW, 0, 0), (0, IH, 0), (0, 0, 1))
quad('in', (ix1, iy, iz0), (0, 0, IW), (0, IH, 0), (-1, 0, 0))
quad('in', (ix0, iy, iz1), (0, 0, -IW), (0, IH, 0), (1, 0, 0))
quad('floor', (ix0, iy, iz1), (IW, 0, 0), (0, 0, -IW), (0, 1, 0))
# borda de cima
quad('rim', (x0, H, z1), (W, 0, 0), (0, 0, -T), (0, 1, 0))
quad('rim', (x1, H, z0), (-W, 0, 0), (0, 0, T), (0, 1, 0))
quad('rim', (x1, H, iz1), (0, 0, -IW), (-T, 0, 0), (0, 1, 0))
quad('rim', (x0, H, iz0), (0, 0, IW), (T, 0, 0), (0, 1, 0))

# barril
BR, BH, SEG = 0.36, 1.55, 32
bc = np.array([0.32, iy, 0.22])

# ---------- empacotamento da UV (prateleiras) ----------
items = [dict(q=q, w=q['w'], h=q['h']) for q in quads]
items.append(dict(barrel='side', w=2 * math.pi * BR, h=BH))
items.append(dict(barrel='cap', w=2 * BR, h=2 * BR))

def pack(scale):
    pad = PADPX / RES
    x = y = pad; row = 0; out = []
    for it in sorted(items, key=lambda i: -i['h']):
        w, h = it['w'] * scale, it['h'] * scale
        if x + w + pad > 1:
            x = pad; y += row + pad; row = 0
        out.append((it, x, y, w, h))
        x += w + pad; row = max(row, h)
    return out, y + row + pad

lo, hi = 0.05, 1.0
for _ in range(40):
    mid = (lo + hi) / 2
    _, used = pack(mid)
    lo, hi = (mid, hi) if used <= 1 else (lo, mid)
placed, _ = pack(lo)
SCALE = lo

# ---------- OBJ ----------
V, VT, VN, F = [], [], [], []
def add_v(p, t, n):
    V.append(p); VT.append(t); VN.append(n); return len(V)

for it, ux, uy, uw, uh in placed:
    if 'q' in it:
        q = it['q']; o, a, b, n = q['o'], q['a'], q['b'], q['n']
        ids = [add_v(o + a * s + b * t, (ux + uw * s, uy + uh * t), n) for s, t in ((0, 0), (1, 0), (1, 1), (0, 1))]
        F.append((ids[0], ids[1], ids[2])); F.append((ids[0], ids[2], ids[3]))
        it['rect'] = (ux, uy, uw, uh)
    elif it['barrel'] == 'side':
        it['rect'] = (ux, uy, uw, uh)
        rows = []
        for j in range(2):
            row = []
            for i in range(SEG + 1):
                ang = -2 * math.pi * i / SEG
                n = np.array([math.cos(ang), 0, math.sin(ang)])
                p = bc + n * BR + np.array([0, BH * j, 0])
                row.append(add_v(p, (ux + uw * i / SEG, uy + uh * j), n))
            rows.append(row)
        for i in range(SEG):
            a, b, c, d = rows[0][i], rows[0][i + 1], rows[1][i + 1], rows[1][i]
            F.append((a, b, c)); F.append((a, c, d))
    else:
        it['rect'] = (ux, uy, uw, uh)
        cx, cy = ux + uw / 2, uy + uh / 2
        n = np.array([0, 1, 0]); top = bc + np.array([0, BH, 0])
        c = add_v(top, (cx, cy), n)
        ring = []
        for i in range(SEG + 1):
            ang = 2 * math.pi * i / SEG
            ring.append(add_v(top + np.array([math.cos(ang) * BR, 0, -math.sin(ang) * BR]),
                              (cx + math.cos(ang) * uw / 2, cy + math.sin(ang) * uh / 2), n))
        for i in range(SEG):
            F.append((c, ring[i], ring[i + 1]))

os.makedirs(OUT, exist_ok=True)
with open(os.path.join(OUT, 'caixa.obj'), 'w') as f:
    f.write('# TexBaked demo: caixa militar com barril\nmtllib caixa.mtl\no Caixa\n')
    for p in V: f.write('v %.5f %.5f %.5f\n' % tuple(p))
    for t in VT: f.write('vt %.6f %.6f\n' % tuple(t))
    for n in VN: f.write('vn %.5f %.5f %.5f\n' % tuple(n))
    f.write('usemtl Caixa\ns 1\n')
    for a, b, c in F: f.write('f %d/%d/%d %d/%d/%d %d/%d/%d\n' % (a, a, a, b, b, b, c, c, c))
with open(os.path.join(OUT, 'caixa.mtl'), 'w') as f:
    f.write('newmtl Caixa\nKd 0.8 0.8 0.8\n')

# ---------- texturas ----------
base = np.zeros((RES, RES, 3)); rough = np.full((RES, RES), 0.6); metal = np.zeros((RES, RES))
height = np.zeros((RES, RES)); ao = np.ones((RES, RES))

def noise(shape, scale, octaves=4):
    out = np.zeros(shape)
    amp = 1; tot = 0
    for o in range(octaves):
        s = max(2, int(shape[0] / scale * 2 ** o)), max(2, int(shape[1] / scale * 2 ** o))
        small = rng.random(s)
        img = Image.fromarray((small * 255).astype(np.uint8)).resize((shape[1], shape[0]), Image.BICUBIC)
        out += np.asarray(img) / 255 * amp; tot += amp; amp *= 0.5
    return out / tot

grime = noise((RES, RES), 40)
fine = noise((RES, RES), 6, 3)

def region(rect):
    ux, uy, uw, uh = rect
    x0, x1 = int(ux * RES) - PADPX // 2, int((ux + uw) * RES) + PADPX // 2
    y0, y1 = int(uy * RES) - PADPX // 2, int((uy + uh) * RES) + PADPX // 2
    x0, y0 = max(x0, 0), max(y0, 0); x1, y1 = min(x1, RES), min(y1, RES)
    ys, xs = np.mgrid[y0:y1, x0:x1]
    s = ((xs + 0.5) / RES - ux) / uw; t = ((ys + 0.5) / RES - uy) / uh
    return (slice(y0, y1), slice(x0, x1)), np.clip(s, 0, 1), np.clip(t, 0, 1)

OLIVE = np.array([0.075, 0.09, 0.035]); OLIVE_D = np.array([0.045, 0.055, 0.022])
STEEL = np.array([0.50, 0.49, 0.46]); YEL = np.array([0.62, 0.36, 0.02]); RED = np.array([0.30, 0.025, 0.015])

for it, *_ in placed:
    sl, s, t = region(it['rect'])
    w, h = it['w'], it['h']
    ds = np.minimum(s, 1 - s) * w; dt = np.minimum(t, 1 - t) * h; de = np.minimum(ds, dt)  # distância à borda (m)
    g = grime[sl]; fn = fine[sl]
    kind = it['q']['kind'] if 'q' in it else 'barrel_' + it['barrel']
    if kind.startswith('barrel'):
        col = RED * (0.85 + 0.3 * fn[..., None])
        hgt = np.zeros_like(s); r = np.full_like(s, 0.5); m = np.zeros_like(s)
        if kind == 'barrel_side':
            y = t * BH
            for ry in (0.35, 1.2):
                hgt += np.clip(1 - np.abs(y - ry) / 0.05, 0, 1) ** 2 * 0.02
            band = (np.abs(y - 0.78) < 0.12)
            col = np.where(band[..., None], np.array([0.7, 0.7, 0.62]) * (0.9 + 0.1 * fn[..., None]), col)
            wear = (y > BH - 0.07 - 0.06 * g) | (y < 0.05 + 0.05 * g) | ((np.abs(y - 0.35) < 0.03) & (g > 0.5)) | ((np.abs(y - 1.2) < 0.03) & (g > 0.45))
        else:
            rr = np.hypot(s - 0.5, t - 0.5) * 2 * BR
            hgt += np.clip(1 - np.abs(rr - BR * 0.92) / 0.025, 0, 1) * 0.012
            bung = np.hypot(s - 0.7, t - 0.5) * 2 * BR
            hgt += np.where(bung < 0.06, 0.012, 0) - np.where(np.abs(bung - 0.06) < 0.008, 0.006, 0)
            wear = (rr > BR - 0.04 - 0.03 * g) | (bung < 0.06)
        col = np.where(wear[..., None], STEEL * (0.8 + 0.3 * fn[..., None]), col)
        m = np.where(wear, 1.0, 0.0); r = np.where(wear, 0.32 + 0.15 * fn, 0.55 + 0.2 * g)
    else:
        inner = kind in ('in', 'floor')
        col = (OLIVE_D if inner else OLIVE) * (0.82 + 0.35 * fn[..., None]) * (0.85 + 0.25 * g[..., None])
        hgt = np.zeros_like(s)
        bev = 0.03
        hgt += np.clip(de / bev, 0, 1) * 0.01                         # chanfro na borda
        if kind in ('out', 'in', 'floor', 'bottom'):
            # painéis com sulcos
            inset = 0.12
            ps = np.minimum(ds, dt)
            hgt -= np.where(np.abs(ps - inset) < 0.012, 0.006, 0)
            # rebites nos cantos
            for cs in (inset / 2, w - inset / 2):
                for ct in (inset / 2, h - inset / 2):
                    d = np.hypot(s * w - cs, t * h - ct)
                    hgt += np.sqrt(np.clip(1 - (d / 0.025) ** 2, 0, 1)) * 0.01
                    ao[sl] *= np.clip(0.6 + 0.4 * np.clip((d - 0.024) / 0.02, 0, 1), 0, 1)
        if kind == 'out':
            # faixa amarela de aviso
            yb = t * h
            band = (yb > 0.82) & (yb < 0.98)
            stripes = ((s * w * 6 + yb * 6) % 1) < 0.5
            col = np.where((band & stripes)[..., None], YEL * (0.85 + 0.2 * fn[..., None]), col)
            col = np.where((band & ~stripes)[..., None], np.array([0.012, 0.012, 0.011]), col)
        wear = de < (0.004 + 0.022 * g ** 3)
        wear |= ((g > 0.78) & (fn > 0.55)) & (not inner)
        col = np.where(wear[..., None], STEEL * (0.75 + 0.35 * fn[..., None]), col)
        m = np.where(wear, 1.0, 0.0)
        r = np.where(wear, 0.3 + 0.15 * fn, 0.62 + 0.2 * g - (0.1 if not inner else 0))
        # sujeira no fundo de dentro
        if inner:
            dirt = np.clip(1 - (t * h if kind == 'in' else 0.3) / 0.35, 0, 1) * g
            col = col * (1 - 0.45 * dirt[..., None]) + np.array([0.03, 0.022, 0.012]) * 0.45 * dirt[..., None]
    base[sl] = col; height[sl] = hgt; metal[sl] = m; rough[sl] = np.clip(r, 0.05, 1)

# normal (OpenGL: verde = +v) a partir da altura em metros
px = 1 / (SCALE * RES)  # metros por pixel
gy, gx = np.gradient(height, px)
strength = 1.0
nx, ny, nz = -gx * strength, -gy * strength, np.ones_like(gx)
ln = np.sqrt(nx ** 2 + ny ** 2 + nz ** 2)
nrm = np.stack([nx / ln, ny / ln, nz / ln], -1) * 0.5 + 0.5

def save(arr, name, srgb=False):
    a = np.clip(arr, 0, 1)
    if srgb:
        a = np.where(a <= 0.0031308, a * 12.92, 1.055 * a ** (1 / 2.4) - 0.055)
    img = (a * 255 + 0.5).astype(np.uint8)
    img = img[::-1]  # linha 0 da imagem = v 1
    Image.fromarray(img).save(os.path.join(OUT, name), optimize=True)

save(base, 'Caixa_Caixa_BaseColor.png', srgb=True)
save(nrm, 'Caixa_Caixa_Normal.png')
save(rough, 'Caixa_Caixa_Roughness.png')
save(metal, 'Caixa_Caixa_Metallic.png')
save(ao, 'Caixa_Caixa_Mixed_AO.png')
print('ok', len(V), 'vértices', len(F), 'triângulos, escala UV', round(SCALE, 4))
