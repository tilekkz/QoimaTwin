"""Writes plan-r2010.dxf and plan-r12.dxf: the same 40 x 24 m floor plan in millimetres, drawn
by ezdxf (an independent DXF writer) for tests/builder-dxf.spec.ts.

R2010 uses LWPOLYLINE and UTF-8; R12 uses POLYLINE and escapes Cyrillic layer names as \\U+XXXX.
Racks: a MINSERT row of 5 STANDARD blocks, one STANDARD block turned 90 deg, a SMALL rectangle
turned 30 deg, a 3.0 x 1.0 m rectangle that matches no rack type and an open polyline.

    pip install ezdxf && python make-dxf-fixture.py
"""
import math
from pathlib import Path

import ezdxf

HERE = Path(__file__).parent


def rect(cx, cy, w, d, deg=0.0):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return [(cx + x * c - y * s, cy + x * s + y * c) for x, y in ((-w / 2, -d / 2), (w / 2, -d / 2), (w / 2, d / 2), (-w / 2, d / 2))]


def build(version, name):
    doc = ezdxf.new(version, units=4)  # $INSUNITS 4 = millimetres
    msp = doc.modelspace()
    poly = (lambda pts, layer, closed=True: msp.add_lwpolyline(pts, close=closed, dxfattribs={"layer": layer})) if version != "R12" else (
        lambda pts, layer, closed=True: msp.add_polyline2d(pts, close=closed, dxfattribs={"layer": layer}))
    for layer in ("Стены", "Стеллажи", "Зона хранения", "Зона приёмки", "Ворота приёмки", "Ворота отгрузки", "Подписи"):
        doc.layers.add(layer)

    poly([(0, 0), (40000, 0), (40000, 24000), (0, 24000)], "Стены")
    block = doc.blocks.new("RACK_STD", base_point=(0, 0))
    block.add_polyline2d(rect(0, 0, 2800, 1400), close=True, dxfattribs={"layer": "0"})  # layer 0 takes the INSERT layer
    msp.add_blockref("RACK_STD", (6000, 8000), dxfattribs={"layer": "Стеллажи"}).grid(size=(1, 5), spacing=(0, 2900))
    msp.add_blockref("RACK_STD", (30000, 10000), dxfattribs={"layer": "Стеллажи", "rotation": 90})
    poly(rect(25000, 15000, 2400, 1000, 30), "Стеллажи")
    poly(rect(20000, 5000, 3000, 1000), "Стеллажи")
    poly([(1000, 1000), (2000, 1000), (2000, 2000)], "Стеллажи", closed=False)

    poly([(2000, 4000), (38000, 4000), (38000, 20000), (2000, 20000)], "Зона хранения")
    poly([(0, 20000), (12000, 20000), (12000, 24000), (0, 24000)], "Зона приёмки")
    msp.add_line((4000, 24000), (8000, 24000), dxfattribs={"layer": "Ворота приёмки"})
    msp.add_line((39700, 6000), (39700, 9500), dxfattribs={"layer": "Ворота отгрузки"})
    msp.add_text("Склад", dxfattribs={"layer": "Подписи", "insert": (20000, 22000)})
    msp.add_circle((35000, 22000), 500, dxfattribs={"layer": "Подписи"})
    doc.saveas(HERE / name)


build("R2010", "plan-r2010.dxf")
build("R12", "plan-r12.dxf")
