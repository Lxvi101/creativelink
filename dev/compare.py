"""Compare CreativeLink JSON dumps (creativelink/1 or creativelink/2) node by node, by name path, and print the differences.

usage: compare.py first.json second.json [third.json ...]   (labels: --labels a,b,c)
Exit status 1 when any node of the first dump differs or is missing in another dump.
"""
import json
import math
import sys


def upgrade(nodes):
    for n in nodes or []:
        if n.get("kind") == "shape":
            if "fills" not in n:
                n["fills"] = [n["fill"]] if n.get("fill") else []
            if "strokes" not in n:
                n["strokes"] = [n["stroke"]] if n.get("stroke") else []
        upgrade(n.get("children"))


def flat(nodes, prefix=""):
    out = {}
    for n in nodes:
        key = prefix + n["name"]
        while key in out:
            key += "'"
        out[key] = n
        if n.get("children"):
            out.update(flat(n["children"], key + "/"))
    return out


def r(v, d=1):
    return round(v, d) + 0.0  # no -0.0


def bounds(n):
    pts = [p for s in n.get("subpaths", []) for p in s["points"]]
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return [r(min(xs)), r(min(ys)), r(max(xs)), r(max(ys))]


def paint(p):
    s = p["type"]
    if p.get("rgb"):
        s += " " + str([round(v) for v in p["rgb"]])
    if p["type"] == "gradient":
        ang = math.degrees(math.atan2(p["end"][1] - p["start"][1], p["end"][0] - p["start"][0]))
        if p["gradient"] == "linear":  # sliding the vector across its own direction changes nothing
            ux, uy = math.cos(math.radians(ang)), math.sin(math.radians(ang))
            where = f"at={r(p['start'][0] * ux + p['start'][1] * uy)}"
        else:
            where = f"start={[r(v) for v in p['start']]}"
        s += f" {p['gradient']} {round(ang)}deg len={r(math.dist(p['start'], p['end']))} {where}"
        s += " stops=" + str([(round(st["at"], 2), [round(v) for v in st["rgb"]], round(st.get("opacity", 1), 2)) for st in p["stops"]])
    op = p.get("opacity", 1)
    if op is not None and op < 0.995:
        s += f" @{round(op, 2)}"
    if p.get("blendMode", "normal") != "normal":
        s += " " + p["blendMode"]
    return s


def run(rn):
    s = f"{rn['from']}-{rn['to']} {rn['font']} {r(rn['size'])}pt {[round(v) for v in rn.get('rgb', [0, 0, 0])]}"
    if rn.get("tracking"):
        s += f" tr{round(rn['tracking'])}"
    if rn.get("leading") is not None:
        s += f" ld{r(rn['leading'])}"
    for k in ("caps", "baseline"):
        if rn.get(k, "normal") != "normal":
            s += " " + rn[k]
    for k in ("underline", "strike"):
        if rn.get(k):
            s += " " + k
    return s


def summary(n, with_hint=True):
    s = {"kind": n["kind"], "opacity": round(n.get("opacity", 1), 2), "blend": n.get("blendMode", "normal")}
    b = bounds(n)
    if b:
        s["bounds"] = b
    if n.get("subpaths"):
        s["ops"] = [sp.get("op") for sp in n["subpaths"]]
    if n["kind"] == "shape":
        s["fills"] = [paint(p) for p in n.get("fills", [])]
        s["strokes"] = [
            f"{r(st['width'], 2)} {st['join']} {st['cap']} {st.get('align', 'center')} dashes={[r(d) for d in st.get('dashes', [])]} {paint(st['paint'])}"
            for st in n.get("strokes", [])
        ]
    if n.get("hint") and with_hint:
        h = n["hint"]
        s["hint"] = f"{h['type']} {[r(h[k]) for k in ('x', 'y', 'width', 'height')]} rot={r(h.get('rotation', 0))}" + (
            f" radius={r(h['radius'][0])}" if h.get("radius") and h["radius"][0] else ""
        )
    if n["kind"] == "text":
        f = n["frame"]
        s["text"] = f"{f['type']} at {[r(f['x']), r(f['y'])]} rot={r(n.get('rotation', 0))} align={n.get('align')}"
        s["runs"] = [run(rn) for rn in n["runs"]]
    if n["kind"] in ("image", "sequence", "comp"):
        s["box"] = [r(n[k]) for k in ("x", "y", "width", "height")]
        if n.get("rotation"):
            s["rotation"] = r(n["rotation"])
    if n.get("mask"):
        s["mask"] = f"{len(n['mask'])} subpath(s) {bounds({'subpaths': n['mask']})}"
    if n.get("effects"):
        s["effects"] = [
            f"{e['type']} {[round(v) for v in e.get('rgb', [0, 0, 0])]} @{round(e.get('opacity', 1), 2)} x={r(e.get('x', 0))} y={r(e.get('y', 0))} blur={r(e.get('blur', 0))}"
            for e in n["effects"]
        ]
    return s


def main(argv):
    labels = None
    if "--labels" in argv:
        i = argv.index("--labels")
        labels = argv[i + 1].split(",")
        argv = argv[:i] + argv[i + 2 :]
    docs = [json.load(open(p)) for p in argv]
    labels = labels or ["illustrator", "photoshop", "roundtrip"][: len(docs)]
    for d in docs:
        upgrade(d.get("nodes"))
    maps = [flat(d.get("nodes", [])) for d in docs]
    bad = 0
    for name in maps[0]:
        hint = bool(maps[0][name].get("hint"))  # sources without hint detection don't fail on it
        rows = [summary(m[name], hint) if name in m else None for m in maps]
        same = all(row == rows[0] for row in rows)
        print(("  ok  " if same else "DIFF  ") + name)
        if not same:
            bad += 1
            for label, row in zip(labels, rows):
                if row is None:
                    print(f"        {label:11} (missing)")
                    continue
                keys = [k for k in row if any(o is None or o.get(k) != row.get(k) for o in rows)]
                print(f"        {label:11} {json.dumps({k: row.get(k) for k in (keys or row)})}")
    for m, label in zip(maps[1:], labels[1:]):
        extra = [k for k in m if k not in maps[0]]
        if extra:
            print(f"{label} has extra nodes: {extra}")
    for d, label in zip(docs, labels):
        if d.get("warnings"):
            print(label, "warnings:", d["warnings"])
    print(f"{len(maps[0]) - bad}/{len(maps[0])} identical")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
