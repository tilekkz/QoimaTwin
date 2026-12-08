# Writes small-warehouse.openpyxl.xlsx with openpyxl (shared strings, typed cells, as Excel saves them).
# The expected spec is spelled out in tests/builder-xlsx.spec.ts. Rerun only if that test changes.
from openpyxl import Workbook
wb = Workbook()
rows = {
    "building": [["width_x_m", "length_z_m", "clear_height_m"], [40, 24.5, 9]],
    "rack_types": [["rack_type", "label", "outer_x_m", "outer_y_m", "outer_z_m", "deck_top_y_m", "bay_centres_x_m",
                    "cell_x_m", "cell_y_m", "cell_z_m", "cell_payload_kg", "module_payload_kg", "access"],
                   ["PAL", "Паллетный «тест»", 2.7, 4.8, 1.1, "0.15; 1.65; 3.15", "-0.675; 0.675", 1.25, 1.4, 1, 1000, 6000, "forklift"]],
    "zones": [["zone_id", "kind", "label", "min_x_m", "min_z_m", "max_x_m", "max_z_m"],
              ["S1", "storage", "Хранение & резерв", 0, 0, 40, 20], ["IN", "inbound", None, 0, 20, 40, 24.5]],
    "rack_rows": [["row_id", "rack_type", "zone_id", "start_x_m", "start_z_m", "count", "pitch_m", "direction_deg", "yaw_deg"],
                  ["R1", "PAL", "S1", 3, 4, 10, 2.8, 0, 90]],
    "ports": [["port_id", "kind", "x_m", "z_m", "width_m", "vehicle"], ["D1", "inbound", 20, 24.5, 4, True], ["D2", "outbound", 0, 10, "3,5", False]],
}
wb.remove(wb.active)
for name, data in rows.items():
    ws = wb.create_sheet(name)
    for r in data:
        ws.append(r)
wb.save("small-warehouse.openpyxl.xlsx")
